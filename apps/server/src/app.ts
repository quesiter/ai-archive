import { createGunzip } from "node:zlib";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import { z, ZodError } from "zod";
import { config } from "./config.js";
import { sqlClient } from "./db.js";
import { activityRoutes } from "./routes/activity.js";
import { accessTokenRoutes } from "./routes/access-tokens.js";
import { authRoutes } from "./routes/auth.js";
import { archiveSearchRoutes } from "./routes/search.js";
import { maintenanceRoutes } from "./routes/maintenance.js";
import { backupRoutes } from "./routes/backups.js";
import { codeRefRoutes } from "./routes/code-refs.js";
import { captureRoutes } from "./routes/captures.js";
import { attachmentRoutes } from "./routes/attachments.js";
import { recaptureRoutes } from "./routes/recapture.js";
import { conversationRoutes } from "./routes/conversations.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { deviceRoutes } from "./routes/devices.js";
import { importRoutes } from "./routes/imports.js";
import { logRoutes } from "./routes/logs.js";
import { projectRoutes } from "./routes/projects.js";
import { reportRoutes } from "./routes/reports.js";
import { reliabilityRoutes } from "./routes/reliability.js";
import { savedSearchRoutes } from "./routes/saved-searches.js";
import { settingsRoutes } from "./routes/settings.js";
import { systemStatusRoutes } from "./routes/system-status.js";
import { tagRoutes } from "./routes/tags.js";
import { userRoutes } from "./routes/users.js";
import { APP_VERSION } from "./version.js";
import { maintenanceRestoreJob } from "./services/restore.js";
import { redactReadOnlyResponseForCloud } from "./services/access-tokens.js";
import { encryptPayloadJson } from "./services/crypto.js";
import { writeOperationLog } from "./services/operation-log.js";

const JSON_BODY_LIMIT = 50 * 1024 * 1024;

function payloadTooLargeError(): Error & { statusCode: number } {
  return Object.assign(new Error("Decompressed request body is too large"), {
    statusCode: 413,
  });
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      // Log route templates only. Query strings can contain private search text.
      serializers: {
        req: request => ({ method: request.method, route: request.routeOptions?.url }),
      },
    },
    bodyLimit: JSON_BODY_LIMIT,
    trustProxy: config.trustProxy,
  });

  await app.register(cookie);
  await app.register(cors, {
    credentials: true,
    origin(origin, callback) {
      if (
        !origin ||
        config.appOrigins.has(origin) ||
        config.extensionOrigins.has(origin) ||
        (config.NODE_ENV !== "production" && origin.startsWith("http://localhost:"))
      ) {
        callback(null, true);
      } else {
        callback(Object.assign(new Error("Origin not allowed"), { statusCode: 403 }), false);
      }
    },
  });
  await app.register(rateLimit, {
    max: 300,
    timeWindow: "1 minute",
    ban: 3,
    skipOnError: false,
  });
  await app.register(multipart, {
    limits: { fileSize: 512 * 1024 * 1024, files: 1 },
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("X-ChatArchive-Version", APP_VERSION);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "same-origin");
    reply.header("X-Frame-Options", "DENY");
    reply.header("X-XSS-Protection", "0");
    reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    reply.header("Cross-Origin-Opener-Policy", "same-origin");
    if (config.NODE_ENV === "production") {
      reply.header("Strict-Transport-Security", "max-age=31536000");
    }
    if (request.url.startsWith("/api/") || request.url === "/healthz") {
      reply.header("Cache-Control", "no-store");
    }
    reply.header(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    );
  });

  app.addHook("preParsing", async (request, _reply, payload) => {
    const encoding = request.headers["content-encoding"]?.toLowerCase().trim();
    if (!encoding || encoding === "identity") return payload;
    if (encoding !== "gzip") {
      throw Object.assign(new Error("Unsupported Content-Encoding"), {
        statusCode: 415,
      });
    }
    delete request.headers["content-encoding"];
    delete request.headers["content-length"];
    const gunzip = createGunzip();
    let decodedBytes = 0;
    gunzip.on("data", (chunk: Buffer) => {
      decodedBytes += chunk.length;
      if (decodedBytes > JSON_BODY_LIMIT) gunzip.destroy(payloadTooLargeError());
    });
    return payload.pipe(gunzip);
  });

  app.addHook("preHandler", async (request, reply) => {
    if (!request.url.startsWith("/api/v1/")) return;
    const params = request.params as Record<string, unknown> | null;
    if (
      typeof params?.id === "string" &&
      !z.guid().safeParse(params.id).success
    ) {
      return reply.code(400).send({
        error: "Request validation failed",
        issues: [{ path: ["id"], message: "Invalid UUID" }],
      });
    }
    const allowedDuringRestore =
      (request.method === "GET" && request.routeOptions.url === "/api/v1/tasks") ||
      request.url.startsWith("/api/v1/auth/") ||
      request.url.startsWith("/api/v1/backups/restores") ||
      request.url.startsWith("/api/v1/system/status");
    if (allowedDuringRestore) return;
    const activeRestore = await maintenanceRestoreJob();
    if (!activeRestore) return;
    reply.header("Retry-After", "10");
    return reply.code(503).send({
      error: "System is in maintenance mode while a backup is being restored",
      maintenance: true,
      restore: activeRestore,
    });
  });

  app.addHook("onSend", async (request, reply, payload) => {
    const ro = request.readOnlyAccess;
    if (!ro || reply.statusCode < 200 || reply.statusCode >= 300) return payload;
    const contentType = String(reply.getHeader("content-type") ?? "");
    const unavailable = () => {
      reply.code(503).type("application/json; charset=utf-8");
      reply.removeHeader("content-length");
      reply.removeHeader("x-chatarchive-enc");
      return JSON.stringify({ error: "只读响应保护暂不可用，请稍后重试。" });
    };
    if (!contentType.includes("application/json") || typeof payload !== "string") return unavailable();
    try {
      const parsed = JSON.parse(payload) as unknown;
      const redacted = await redactReadOnlyResponseForCloud(parsed, ro.projectContextLinks);
      const acceptEnc = request.headers["x-chatarchive-accept-enc"];
      const wantsEncryption =
        ro.encryptionEnabled ||
        (typeof acceptEnc === "string" && acceptEnc.toLowerCase() === "aes-256-gcm-v1");
      if (wantsEncryption) {
        if (!ro.signingSecret) return unavailable();
        reply.header("X-ChatArchive-Enc", "aes-256-gcm-v1");
        return JSON.stringify(encryptPayloadJson(ro.signingSecret, redacted));
      }
      return JSON.stringify(redacted);
    } catch {
      return unavailable();
    }
  });

  app.addHook("onResponse", async (request, reply) => {
    const ro = request.readOnlyAccess;
    if (!ro) return;
    void writeOperationLog({
      scope: "system",
      message: `只读密钥访问：${request.method} ${request.routeOptions.url ?? "unknown"}`,
      status: reply.statusCode < 400 ? "ok" : "error",
      entityType: "access_token",
      entityId: ro.tokenId,
      metadata: {
        keyId: ro.keyId,
        tokenName: ro.tokenName,
        statusCode: reply.statusCode,
        encrypted: Boolean(reply.getHeader("x-chatarchive-enc")),
      },
    }).catch(() => {
      /* non-fatal */
    });
  });

  app.get("/healthz", async (_request, reply) => {
    try {
      await sqlClient`select 1`;
      return { ok: true, version: APP_VERSION, time: new Date().toISOString() };
    } catch {
      return reply.code(503).send({
        ok: false,
        version: APP_VERSION,
        time: new Date().toISOString(),
      });
    }
  });

  // Fastify captures the active error handler when a route is registered.
  // Install this before registering route modules so request-schema errors from
  // every route are consistently returned as 400 responses.
  app.setErrorHandler((error, request, reply) => {
    const unknownError = error as {
      name?: unknown;
      issues?: unknown;
      message?: unknown;
      constructor?: { name?: unknown };
    };
    const zodLike =
      error instanceof ZodError ||
      unknownError.name === "ZodError" ||
      unknownError.constructor?.name === "ZodError" ||
      (typeof unknownError.message === "string" &&
        unknownError.message.trimStart().startsWith("[") &&
        unknownError.message.includes('"code"'));
    const zodIssues = Array.isArray(unknownError.issues)
      ? unknownError.issues
      : zodLike
        ? [{ message: String(unknownError.message ?? "Request validation failed") }]
        : null;
    if (zodLike && zodIssues) {
      return reply.code(400).send({
        error: "Request validation failed",
        issues: zodIssues,
      });
    }
    request.log.error(
      {
        errorName: error instanceof Error ? error.name : "UnknownError",
        statusCode: (error as { statusCode?: number }).statusCode ?? 500,
      },
      "request failed",
    );
    const candidate = error as { statusCode?: number; message?: string };
    const statusCode =
      candidate.statusCode && candidate.statusCode < 500
        ? candidate.statusCode
        : 500;
    return reply.code(statusCode).send({
      error:
        statusCode === 500
          ? "Internal server error"
          : candidate.message ?? "Request failed",
    });
  });

  await authRoutes(app);
  await userRoutes(app);
  await accessTokenRoutes(app);
  await deviceRoutes(app);
  await captureRoutes(app);
  await attachmentRoutes(app);
  await recaptureRoutes(app);
  await conversationRoutes(app);
  await projectRoutes(app);
  await tagRoutes(app);
  await dashboardRoutes(app);
  await activityRoutes(app);
  await logRoutes(app);
  await settingsRoutes(app);
  await systemStatusRoutes(app);
  await importRoutes(app);
  await backupRoutes(app);
  await maintenanceRoutes(app);
  await archiveSearchRoutes(app);
  await reportRoutes(app);
  await reliabilityRoutes(app);
  await savedSearchRoutes(app);
  await codeRefRoutes(app);

  const webRoot = resolve(config.WEB_DIST);
  if (existsSync(webRoot)) {
    await app.register(fastifyStatic, {
      root: webRoot,
      prefix: "/",
      wildcard: false,
      setHeaders: (response, filePath) => {
        if (/[\\/]assets[\\/][^\\/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i.test(filePath)) {
          response.header("Cache-Control", "public, max-age=31536000, immutable");
        } else if (filePath.endsWith("index.html")) {
          response.header("Cache-Control", "no-cache");
        }
      },
    });
    app.get("/*", async (request, reply) => {
      if (request.url.startsWith("/api/") || request.url === "/healthz") {
        return reply.code(404).send({ error: "Not found" });
      }
      return reply.sendFile("index.html");
    });
  }

  return app;
}
