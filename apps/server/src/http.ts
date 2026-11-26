import type { FastifyReply, FastifyRequest } from "fastify";
import { db } from "./db.js";
import { sql } from "drizzle-orm";
import { sha256 } from "./services/crypto.js";
import { config } from "./config.js";
import { authenticateDevice, authenticateWebSession, WEB_SESSION_MAX_AGE } from "./services/auth.js";

export const SESSION_COOKIE = "archive_session";
export function setWebSessionCookie(reply: FastifyReply, token: string, expiresAt: Date): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/", httpOnly: true, secure: config.cookieSecure,
    sameSite: "lax", expires: expiresAt, maxAge: WEB_SESSION_MAX_AGE,
  });
}
const SAFE_WEB_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const READ_ONLY_ARCHIVE_ROUTES = new Set([
  "/api/v1/conversations",
  "/api/v1/conversations/:id",
  "/api/v1/conversations/:id/evidence",
  "/api/v1/search/messages",
  "/api/v1/reports",
  "/api/v1/reports/:id",
]);

export function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  const match = header?.match(/^Bearer[ \t]+([^\s,]+)[ \t]*$/i);
  return match?.[1];
}

function headerOrigin(value: string | string[] | undefined): string | null {
  const source = Array.isArray(value) ? value[0] : value;
  if (!source) return null;
  try {
    const url = new URL(source);
    if (!url.hostname || !["http:", "https:"].includes(url.protocol)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function isAllowedWebMutation(input: {
  method: string;
  origin?: string | string[] | undefined;
  referer?: string | string[] | undefined;
  secFetchSite?: string | string[] | undefined;
}): boolean {
  if (SAFE_WEB_METHODS.has(input.method.toUpperCase())) return true;
  const fetchSite = Array.isArray(input.secFetchSite)
    ? input.secFetchSite[0]
    : input.secFetchSite;
  if (fetchSite === "cross-site") return false;
  const claimedOrigin = headerOrigin(input.origin) ?? headerOrigin(input.referer);
  return claimedOrigin === config.appOrigin;
}

export async function requireSameOrigin(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  if (
    isAllowedWebMutation({
      method: request.method,
      origin: request.headers.origin,
      referer: request.headers.referer,
      secFetchSite: request.headers["sec-fetch-site"],
    })
  ) {
    return true;
  }
  await reply.code(403).send({ error: "Same-origin request required" });
  return false;
}

export async function requireWebUser(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<{ id: string; username: string } | null> {
  const accessToken = bearerToken(request);
  if (accessToken?.startsWith("archive_ro_")) {
    if (request.method !== "GET" || !READ_ONLY_ARCHIVE_ROUTES.has(request.routeOptions.url ?? "")) {
      await reply.code(403).send({ error: "此令牌仅可读取归档会话、消息搜索和报告" });
      return null;
    }
    const [owner] = await db.execute<{
      id: string;
      username: string;
    }>(sql`select u.id,u.username from archive_access_tokens t
      join users u on u.id=t.user_id where t.token_hash=${sha256(accessToken)}`);
    if (owner) return owner;
    await reply.code(401).send({ error: "只读令牌无效" });
    return null;
  }
  const token = request.cookies[SESSION_COOKIE];
  const user = await authenticateWebSession(token, (expiresAt) => {
    if (token) setWebSessionCookie(reply, token, expiresAt);
  });
  if (!user) {
    await reply.code(401).send({ error: "Authentication required" });
    return null;
  }
  if (!(await requireSameOrigin(request, reply))) return null;
  return user;
}

export async function requireDevice(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<{ id: string; name: string; kind: string } | null> {
  const device = await authenticateDevice(bearerToken(request));
  if (!device) {
    await reply.code(401).send({ error: "Valid device token required" });
    return null;
  }
  return device;
}

export function errorMessage(error: unknown): string {
  const record =
    typeof error === "object" && error ? (error as Record<string, unknown>) : {};
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const normalized = message.replace(/\s+/g, " ").trim();
  if (/^Failed query:/i.test(normalized) || normalized.includes(" params: ")) {
    const cause = record.cause;
    const causeMessage =
      cause && cause !== error ? errorMessage(cause) : "database rejected the query";
    return `Database query failed: ${causeMessage}`;
  }
  const fallback = normalized || "Unknown error";
  return fallback.length <= 1_000 ? fallback : `${fallback.slice(0, 1_000)}...`;
}
