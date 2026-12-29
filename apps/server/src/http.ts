import type { FastifyReply, FastifyRequest } from "fastify";
import type { UserRole } from "./schema.js";
import { config } from "./config.js";
import { parseBearerToken } from "./services/archive-credentials.js";
import { authenticateDevice, authenticateWebSession, WEB_SESSION_MAX_AGE } from "./services/auth.js";
import {
  authenticateReadOnlyAccessRequest,
  extractBearerRoToken,
  type ReadOnlyAccessContext,
} from "./services/access-tokens.js";

declare module "fastify" {
  interface FastifyRequest {
    readOnlyAccess?: ReadOnlyAccessContext;
  }
}

export const SESSION_COOKIE = "chatarchive_session";
export function setWebSessionCookie(reply: FastifyReply, token: string, expiresAt: Date): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/", httpOnly: true, secure: config.cookieSecure,
    sameSite: "lax", expires: expiresAt, maxAge: WEB_SESSION_MAX_AGE,
  });
}
const SAFE_WEB_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const READ_ONLY_ARCHIVE_ROUTES = new Set([
  "GET /api/v1/conversations",
  "GET /api/v1/conversations/:id",
  "GET /api/v1/conversations/:id/evidence",
  "GET /api/v1/search/messages",
  "POST /api/v1/search/ask",
  "GET /api/v1/projects",
  "GET /api/v1/projects/:id/context",
  "GET /api/v1/projects/:id/knowledge",
  "GET /api/v1/code-refs",
  "GET /api/v1/reports",
  "GET /api/v1/reports/:id",
]);

const READ_ONLY_RATE_LIMIT_MAX = 60;
const READ_ONLY_RATE_WINDOW_MS = 60_000;
const readOnlyRateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkReadOnlyRateLimit(tokenId: string): boolean {
  const now = Date.now();
  const bucket = readOnlyRateBuckets.get(tokenId);
  if (!bucket || bucket.resetAt <= now) {
    if (readOnlyRateBuckets.size > 2_000) readOnlyRateBuckets.clear();
    readOnlyRateBuckets.set(tokenId, { count: 1, resetAt: now + READ_ONLY_RATE_WINDOW_MS });
    return true;
  }
  if (bucket.count >= READ_ONLY_RATE_LIMIT_MAX) return false;
  bucket.count += 1;
  return true;
}

export function bearerToken(request: FastifyRequest): string | undefined {
  return parseBearerToken(request.headers.authorization);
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
  requestOrigin?: string | undefined;
}): boolean {
  if (SAFE_WEB_METHODS.has(input.method.toUpperCase())) return true;
  const fetchSite = Array.isArray(input.secFetchSite)
    ? input.secFetchSite[0]
    : input.secFetchSite;
  if (fetchSite === "cross-site") return false;
  // Referer is a fallback only when the browser omitted Origin entirely.
  const claimedOrigin = input.origin === undefined ? headerOrigin(input.referer) : headerOrigin(input.origin);
  const requestOrigin = input.requestOrigin ?? config.appOrigin;
  return claimedOrigin === requestOrigin && config.appOrigins.has(requestOrigin);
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
      requestOrigin: config.appOrigins.size > 1
        ? `${request.protocol}://${request.host.toLowerCase()}`
        : config.appOrigin,
    })
  ) {
    return true;
  }
  await reply.code(403).send({ error: "Same-origin request required" });
  return false;
}

function hasReadOnlyCredentials(request: FastifyRequest): boolean {
  if (
    request.headers["x-chatarchive-key-id"] ||
    request.headers["x-chatarchive-timestamp"] ||
    request.headers["x-chatarchive-nonce"] ||
    request.headers["x-chatarchive-signature"]
  ) {
    return true;
  }
  return Boolean(extractBearerRoToken(request));
}

function withinProjectScope(request: FastifyRequest, allowed: readonly string[]): boolean {
  if (!Array.isArray(allowed) || !allowed.length) return false;
  const includes = (value: unknown) => typeof value === "string" && allowed.includes(value);
  switch (request.routeOptions.url) {
    case "/api/v1/projects/:id/context":
    case "/api/v1/projects/:id/knowledge":
      return includes((request.params as { id?: unknown }).id);
    case "/api/v1/search/ask":
      return includes((request.body as { projectId?: unknown } | null)?.projectId);
    case "/api/v1/search/messages":
    case "/api/v1/code-refs":
      return includes((request.query as { projectId?: unknown }).projectId);
    case "/api/v1/conversations/:id":
    case "/api/v1/conversations/:id/evidence":
      // The route checks the stored assignment in the conversation lookup.
      return true;
    default:
      // Archive-wide aggregates and reports cannot be scoped by a query parameter.
      return false;
  }
}

export interface AuthenticatedWebUser {
  id: string;
  username: string;
  displayName?: string | null;
  role?: UserRole;
}

export function userIdOf(user: unknown): string | undefined {
  return user && typeof user === "object" && "id" in user && typeof (user as { id?: unknown }).id === "string"
    ? (user as { id: string }).id
    : undefined;
}

export async function requireWebUser(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<AuthenticatedWebUser | null> {
  if (hasReadOnlyCredentials(request)) {
    const routeKey = `${request.method.toUpperCase()} ${request.routeOptions.url ?? ""}`;
    if (!READ_ONLY_ARCHIVE_ROUTES.has(routeKey)) {
      await reply.code(403).send({ error: "此只读访问密钥无权访问该接口" });
      return null;
    }
  }
  const roAuth = await authenticateReadOnlyAccessRequest(request);
  if (roAuth) {
    if ("error" in roAuth) {
      await reply.code(roAuth.statusCode).send({ error: roAuth.error });
      return null;
    }
    if (!checkReadOnlyRateLimit(roAuth.context.tokenId)) {
      await reply.code(429).send({ error: "只读访问频率超出限制，请稍后重试" });
      return null;
    }
    const scope = roAuth.context.allowedProjectIds;
    if (scope !== null && !withinProjectScope(request, scope)) {
      await reply.code(403).send({ error: "请使用已授权的项目，项目密钥不能读取全库数据。" });
      return null;
    }
    request.readOnlyAccess = roAuth.context;
    return roAuth.context.user;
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

export async function requireAdminUser(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<AuthenticatedWebUser | null> {
  const user = await requireWebUser(request, reply);
  if (!user) return null;
  if (request.readOnlyAccess || user.role !== "admin") {
    await reply.code(403).send({ error: "需要管理员权限" });
    return null;
  }
  return user;
}

export async function requireDevice(
  request: FastifyRequest,
  reply: FastifyReply,
  ...options: [options?: { updateLastSeen?: boolean }]
): Promise<{ id: string; name: string; kind: string; userId: string | null } | null> {
  const device = await authenticateDevice(bearerToken(request), ...options);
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
