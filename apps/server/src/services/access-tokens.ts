import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { db } from "../db.js";
import { archiveAccessTokens, users, type UserRole } from "../schema.js";
import {
  decryptSecret,
  encryptSecret,
  hmacSha256Hex,
  randomToken,
  safeStringEqual,
  sha256,
} from "./crypto.js";
import { writeOperationLog } from "./operation-log.js";
import { parseBearerToken } from "./archive-credentials.js";
import { loadEnabledCustomRedactionRules, redactForCloud, type CompiledCustomRedactionRule } from "./redaction.js";

export interface ReadOnlyAccessContext {
  user: { id: string; username: string; displayName: string | null; role: UserRole };
  tokenId: string;
  tokenName: string;
  keyId: string | null;
  signingSecret: string | null;
  encryptionEnabled: boolean;
  allowedProjectIds: string[] | null;
  projectContextLinks?: Set<string>;
}

const TIMESTAMP_WINDOW_MS = 60_000;
const LAST_USED_THROTTLE_MS = 60_000;
const READ_ONLY_TOKEN_PREFIX = "chatarchive_ro_";

const lastUsedTouchCache = new Map<string, number>();

// The unique key arbitrates concurrent requests across all app instances.
// Only verified signatures reach this point. PostgreSQL supplies the shared clock.
async function reserveNonce(tokenId: string, nonce: string, timestamp: number): Promise<boolean> {
  const [claimed] = await db.execute(sql`
    with bounds as (
      select statement_timestamp() as checked_at, to_timestamp(${timestamp}::float8 / 1000) as signed_at,
             ${TIMESTAMP_WINDOW_MS}::int * interval '1 millisecond' as tolerance
    )
    insert into archive_request_nonces (token_id, nonce_hash, expires_at)
    select ${tokenId}, ${sha256(nonce)}, greatest(checked_at, signed_at) + tolerance
    from bounds where signed_at between checked_at - tolerance and checked_at + tolerance
    on conflict (token_id, nonce_hash) do update set expires_at = excluded.expires_at
      where archive_request_nonces.expires_at < statement_timestamp()
    returning 1`);
  return Boolean(claimed);
}

export async function pruneExpiredNonces(): Promise<void> {
  await db.execute(sql`delete from archive_request_nonces where expires_at < statement_timestamp()`);
}

export function buildHmacCanonicalString(input: {
  method: string;
  url: string;
  timestamp: string;
  nonce: string;
  bodyText: string;
}): string {
  const bodyHash = sha256(input.bodyText);
  return `${input.method.toUpperCase()}\n${input.url}\n${input.timestamp}\n${input.nonce}\n${bodyHash}`;
}

export async function createReadOnlyAccessToken(input: {
  userId: string;
  name: string;
  encryptionEnabled?: boolean;
  allowedProjectIds?: string[] | null;
  expiresInDays?: number | null;
}) {
  const token = READ_ONLY_TOKEN_PREFIX + randomToken(24);
  const keyId = `ak_${randomToken(12)}`;
  const signingSecret = randomToken(32);
  const expiresAt =
    input.expiresInDays && input.expiresInDays > 0
      ? new Date(Date.now() + input.expiresInDays * 86_400_000)
      : null;

  const [created] = await db
    .insert(archiveAccessTokens)
    .values({
      userId: input.userId,
      name: input.name.trim(),
      tokenHash: sha256(token),
      keyId,
      signingSecretEncrypted: encryptSecret(signingSecret),
      encryptionEnabled: Boolean(input.encryptionEnabled),
      allowedProjectIds: input.allowedProjectIds ?? null,
      expiresAt,
    })
    .returning({
      id: archiveAccessTokens.id,
      name: archiveAccessTokens.name,
      keyId: archiveAccessTokens.keyId,
      encryptionEnabled: archiveAccessTokens.encryptionEnabled,
      allowedProjectIds: archiveAccessTokens.allowedProjectIds,
      expiresAt: archiveAccessTokens.expiresAt,
      createdAt: archiveAccessTokens.createdAt,
    });

  if (!created) throw new Error("Failed to create access token");

  await writeOperationLog({
    scope: "system",
    message: `创建只读访问密钥：${created.name}`,
    status: "active",
    entityType: "access_token",
    entityId: created.id,
    metadata: {
      keyId: created.keyId,
      encryptionEnabled: created.encryptionEnabled,
      scopedProjects: created.allowedProjectIds?.length ?? 0,
    },
  });

  return {
    ...created,
    token,
    signingSecret,
  };
}

export async function listReadOnlyAccessTokens(userId: string) {
  return db
    .select({
      id: archiveAccessTokens.id,
      name: archiveAccessTokens.name,
      keyId: archiveAccessTokens.keyId,
      encryptionEnabled: archiveAccessTokens.encryptionEnabled,
      allowedProjectIds: archiveAccessTokens.allowedProjectIds,
      expiresAt: archiveAccessTokens.expiresAt,
      lastUsedAt: archiveAccessTokens.lastUsedAt,
      revokedAt: archiveAccessTokens.revokedAt,
      createdAt: archiveAccessTokens.createdAt,
    })
    .from(archiveAccessTokens)
    .where(eq(archiveAccessTokens.userId, userId))
    .orderBy(desc(archiveAccessTokens.createdAt));
}

export async function revokeReadOnlyAccessToken(userId: string, id: string): Promise<boolean> {
  const [revoked] = await db
    .update(archiveAccessTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(archiveAccessTokens.id, id),
        eq(archiveAccessTokens.userId, userId),
        isNull(archiveAccessTokens.revokedAt),
      ),
    )
    .returning({ id: archiveAccessTokens.id, name: archiveAccessTokens.name, keyId: archiveAccessTokens.keyId });

  if (!revoked) return false;

  await writeOperationLog({
    scope: "system",
    message: `吊销只读访问密钥：${revoked.name}`,
    status: "revoked",
    entityType: "access_token",
    entityId: revoked.id,
    metadata: { keyId: revoked.keyId },
  });
  return true;
}

function touchLastUsed(tokenId: string): void {
  const now = Date.now();
  const prev = lastUsedTouchCache.get(tokenId) ?? 0;
  if (now - prev < LAST_USED_THROTTLE_MS) return;
  lastUsedTouchCache.set(tokenId, now);
  void db
    .update(archiveAccessTokens)
    .set({ lastUsedAt: new Date(now) })
    .where(eq(archiveAccessTokens.id, tokenId))
    .catch(() => {
      /* non-fatal */
    });
}

function headerStr(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function extractBearerRoToken(request: FastifyRequest): string | undefined {
  const token = parseBearerToken(request.headers.authorization);
  return token?.startsWith(READ_ONLY_TOKEN_PREFIX) ? token : undefined;
}

async function activeToken(filter: SQL): Promise<ReadOnlyAccessContext | null> {
  const [row] = await db
    .select({
      tokenId: archiveAccessTokens.id,
      tokenName: archiveAccessTokens.name,
      keyId: archiveAccessTokens.keyId,
      signingSecretEncrypted: archiveAccessTokens.signingSecretEncrypted,
      encryptionEnabled: archiveAccessTokens.encryptionEnabled,
      allowedProjectIds: archiveAccessTokens.allowedProjectIds,
      expiresAt: archiveAccessTokens.expiresAt,
      revokedAt: archiveAccessTokens.revokedAt,
      userId: users.id,
      username: users.username,
      displayName: users.displayName,
      role: users.role,
      disabledAt: users.disabledAt,
    })
    .from(archiveAccessTokens)
    .innerJoin(users, eq(users.id, archiveAccessTokens.userId))
    .where(filter)
    .limit(1);
  if (!row?.userId || !row.tokenId || row.disabledAt || row.revokedAt ||
      (row.expiresAt && row.expiresAt.getTime() <= Date.now())) return null;

  return {
    user: {
      id: row.userId,
      username: row.username,
      displayName: row.displayName ?? null,
      role: row.role ?? "member",
    },
    tokenId: row.tokenId,
    tokenName: row.tokenName,
    keyId: row.keyId,
    signingSecret: row.signingSecretEncrypted ? decryptSecret(row.signingSecretEncrypted) : null,
    encryptionEnabled: row.encryptionEnabled,
    allowedProjectIds: row.allowedProjectIds ?? null,
  };
}

export async function authenticateReadOnlyAccessRequest(
  request: FastifyRequest,
): Promise<{ context: ReadOnlyAccessContext } | { error: string; statusCode: 401 | 503 } | null> {
  const keyId = headerStr(request.headers["x-chatarchive-key-id"]);
  const timestamp = headerStr(request.headers["x-chatarchive-timestamp"]);
  const nonce = headerStr(request.headers["x-chatarchive-nonce"]);
  const signature = headerStr(request.headers["x-chatarchive-signature"]);

  if (keyId || timestamp || nonce || signature) {
    if (!keyId || !timestamp || !nonce || !signature) {
      return { error: "HMAC 认证头不完整", statusCode: 401 };
    }
    const tsMs = Number(timestamp);
    const now = Date.now();
    if (!Number.isFinite(tsMs) || Math.abs(now - tsMs) > TIMESTAMP_WINDOW_MS) {
      return { error: "请求时间戳超出允许窗口", statusCode: 401 };
    }
    if (nonce.length < 8 || nonce.length > 128) {
      return { error: "无效的 Nonce", statusCode: 401 };
    }

    const context = await activeToken(eq(archiveAccessTokens.keyId, keyId));
    if (!context?.signingSecret) {
      return { error: "只读访问密钥无效、已过期或已吊销", statusCode: 401 };
    }

    const bodyText =
      typeof request.body === "string"
        ? request.body
        : request.body == null
          ? ""
          : JSON.stringify(request.body);
    const canonical = buildHmacCanonicalString({
      method: request.method,
      url: request.url,
      timestamp,
      nonce,
      bodyText,
    });
    const expected = hmacSha256Hex(context.signingSecret, canonical);
    if (!safeStringEqual(expected, signature)) {
      return { error: "HMAC 签名校验失败", statusCode: 401 };
    }

    try {
      if (!await reserveNonce(context.tokenId, nonce, tsMs)) {
        return { error: "签名已过期或请求已使用", statusCode: 401 };
      }
    } catch {
      return { error: "暂时无法校验签名请求，请稍后重试", statusCode: 503 };
    }
    touchLastUsed(context.tokenId);
    return { context };
  }

  const roToken = extractBearerRoToken(request);
  if (!roToken) return null;
  const context = await activeToken(eq(archiveAccessTokens.tokenHash, sha256(roToken)));
  if (!context) return { error: "只读令牌无效、已过期或已吊销", statusCode: 401 };
  touchLastUsed(context.tokenId);
  return { context };
}

const CLOUD_REDACT_TEXT_KEYS = new Set([
  "title",
  "projectName",
  "capturedTitle",
  "excerpt",
  "passage",
  "content",
  "summary",
  "markdown",
  "answer",
  "text",
  "description",
  "contentMarkdown",
  "rawText",
]);

async function redactObjectFields(
  value: unknown,
  rules: CompiledCustomRedactionRule[],
  projectContextLinks?: ReadonlySet<string>,
): Promise<unknown> {
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => redactObjectFields(item, rules)));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string" && CLOUD_REDACT_TEXT_KEYS.has(k)) {
        out[k] = (await redactForCloud(v, rules, k === "markdown" ? projectContextLinks : undefined)).text;
      } else {
        out[k] = await redactObjectFields(v, rules);
      }
    }
    return out;
  }
  return value;
}

export async function redactReadOnlyResponseForCloud(
  payload: unknown, projectContextLinks?: ReadonlySet<string>,
): Promise<unknown> {
  const rules = await loadEnabledCustomRedactionRules();
  return redactObjectFields(payload, rules, projectContextLinks);
}
