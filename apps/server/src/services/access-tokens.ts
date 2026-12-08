import { and, desc, eq, isNull, sql } from "drizzle-orm";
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
import { loadEnabledCustomRedactionRules, redactForCloud, type CompiledCustomRedactionRule } from "./redaction.js";

export interface ReadOnlyAccessContext {
  user: { id: string; username: string; displayName: string | null; role: UserRole };
  tokenId: string;
  tokenName: string;
  keyId: string | null;
  signingSecret: string | null;
  encryptionEnabled: boolean;
  allowedProjectIds: string[] | null;
}

const TIMESTAMP_WINDOW_MS = 60_000;
const MAX_NONCE_CACHE_SIZE = 10_000;
const LAST_USED_THROTTLE_MS = 60_000;

const seenNonces = new Map<string, number>();
const lastUsedTouchCache = new Map<string, number>();

function pruneNonces(now: number): void {
  if (seenNonces.size < MAX_NONCE_CACHE_SIZE) return;
  for (const [key, expiresAt] of seenNonces) {
    if (expiresAt <= now) {
      seenNonces.delete(key);
    }
    if (seenNonces.size < MAX_NONCE_CACHE_SIZE * 0.8) break;
  }
  if (seenNonces.size >= MAX_NONCE_CACHE_SIZE) {
    const oldest = seenNonces.keys().next().value;
    if (oldest) seenNonces.delete(oldest);
  }
}

export function clearReplayNonceCacheForTests(): void {
  seenNonces.clear();
  lastUsedTouchCache.clear();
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
  const token = `archive_ro_${randomToken(24)}`;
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
      allowedProjectIds: input.allowedProjectIds?.length ? input.allowedProjectIds : null,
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
  const header = request.headers.authorization;
  const match = header?.match(/^Bearer[ \t]+([^\s,]+)[ \t]*$/i);
  const token = match?.[1];
  return token?.startsWith("archive_ro_") ? token : undefined;
}

export async function authenticateReadOnlyAccessRequest(
  request: FastifyRequest,
): Promise<{ context: ReadOnlyAccessContext } | { error: string; statusCode: 401 } | null> {
  const keyId = headerStr(request.headers["x-archive-key-id"]);
  const timestamp = headerStr(request.headers["x-archive-timestamp"]);
  const nonce = headerStr(request.headers["x-archive-nonce"]);
  const signature = headerStr(request.headers["x-archive-signature"]);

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
    const nonceKey = `${keyId}:${nonce}`;
    const existingExpiry = seenNonces.get(nonceKey);
    if (existingExpiry && existingExpiry > now) {
      return { error: "检测到重放请求", statusCode: 401 };
    }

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
      .where(eq(archiveAccessTokens.keyId, keyId))
      .limit(1);

    if (!row || row.disabledAt || row.revokedAt || (row.expiresAt && row.expiresAt.getTime() <= now) || !row.signingSecretEncrypted) {
      return { error: "只读访问密钥无效、已过期或已吊销", statusCode: 401 };
    }

    const secret = decryptSecret(row.signingSecretEncrypted);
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
    const expected = hmacSha256Hex(secret, canonical);
    if (!safeStringEqual(expected, signature)) {
      return { error: "HMAC 签名校验失败", statusCode: 401 };
    }

    pruneNonces(now);
    seenNonces.set(nonceKey, now + TIMESTAMP_WINDOW_MS);
    touchLastUsed(row.tokenId);

    return {
      context: {
        user: {
          id: row.userId,
          username: row.username,
          displayName: row.displayName ?? row.username,
          role: row.role ?? "member",
        },
        tokenId: row.tokenId,
        tokenName: row.tokenName,
        keyId: row.keyId,
        signingSecret: secret,
        encryptionEnabled: row.encryptionEnabled,
        allowedProjectIds: row.allowedProjectIds ?? null,
      },
    };
  }

  const roToken = extractBearerRoToken(request);
  if (!roToken) return null;

  const now = Date.now();
  const [row] = await db.execute<{
    id?: string;
    tokenId?: string;
    tokenName?: string;
    keyId?: string | null;
    signingSecretEncrypted?: string | null;
    encryptionEnabled?: boolean;
    allowedProjectIds?: string[] | null;
    expiresAt?: Date | string | null;
    revokedAt?: Date | string | null;
    userId?: string;
    username: string;
    displayName?: string | null;
    role?: UserRole;
    disabledAt?: Date | string | null;
  }>(sql`select t.id as "tokenId", t.name as "tokenName", t.key_id as "keyId",
    t.signing_secret_encrypted as "signingSecretEncrypted", t.encryption_enabled as "encryptionEnabled",
    t.allowed_project_ids as "allowedProjectIds", t.expires_at as "expiresAt", t.revoked_at as "revokedAt",
    u.id as "userId", u.username as "username", u.display_name as "displayName", u.role as "role", u.disabled_at as "disabledAt"
    from archive_access_tokens t join users u on u.id = t.user_id
    where t.token_hash = ${sha256(roToken)} limit 1`);

  if (
    !row ||
    row.disabledAt ||
    row.revokedAt ||
    (row.expiresAt && new Date(row.expiresAt).getTime() <= now)
  ) {
    return { error: "只读令牌无效、已过期或已吊销", statusCode: 401 };
  }

  const secret = row.signingSecretEncrypted ? decryptSecret(row.signingSecretEncrypted) : null;
  if (row.tokenId) touchLastUsed(row.tokenId);

  return {
    context: {
      user: {
        id: row.userId ?? row.id ?? "",
        username: row.username,
        displayName: row.displayName ?? null,
        role: row.role ?? "admin",
      },
      tokenId: row.tokenId ?? "ro_token",
      tokenName: row.tokenName ?? "read-only",
      keyId: row.keyId ?? null,
      signingSecret: secret,
      encryptionEnabled: Boolean(row.encryptionEnabled),
      allowedProjectIds: row.allowedProjectIds ?? null,
    },
  };
}

const CLOUD_REDACT_TEXT_KEYS = new Set([
  "title",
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
): Promise<unknown> {
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => redactObjectFields(item, rules)));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string" && CLOUD_REDACT_TEXT_KEYS.has(k)) {
        out[k] = (await redactForCloud(v, rules)).text;
      } else {
        out[k] = await redactObjectFields(v, rules);
      }
    }
    return out;
  }
  return value;
}

export async function redactReadOnlyResponseForCloud(payload: unknown): Promise<unknown> {
  const rules = await loadEnabledCustomRedactionRules();
  return redactObjectFields(payload, rules);
}
