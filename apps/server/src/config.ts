import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { z } from "zod";

for (const candidate of [
  resolve(process.cwd(), ".env"),
  resolve(process.cwd(), "../../.env"),
]) {
  if (existsSync(candidate)) {
    loadEnvFile(candidate);
    break;
  }
}

function defaultComponentReleaseDirectory(): string {
  return [
    resolve(process.cwd(), "release"),
    resolve(process.cwd(), "../../release"),
  ].find((candidate) => existsSync(candidate)) ?? resolve(process.cwd(), "release");
}

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().positive().default(8080),
    DATABASE_URL: z
      .string()
      .min(1)
      .default("postgres://chatarchive:chatarchive@localhost:5432/chatarchive"),
    APP_ORIGIN: z.string().url().default("http://localhost:5173"),
    APP_ALTERNATE_ORIGINS: z.string().default(""),
    APP_MASTER_KEY: z.string().optional(),
    COOKIE_SECURE: z
      .string()
      .optional()
      .transform((value) => value === "true"),
    TRUST_PROXY: z.string().default("false"),
    EXTENSION_ORIGINS: z
      .string()
      .default("chrome-extension://daolmhnfgimkgnnadojnmhkkjdolplfi,chrome-extension://dingehbjbnhdplhkmhpidpkdaffmklkj"),
    ALLOW_PRIVATE_NETWORK_TARGETS: z
      .string()
      .optional()
      .transform((value) => value === "true"),
    IMPORT_INBOX: z.string().default("./data/imports/inbox"),
    IMPORT_PROCESSED: z.string().default("./data/imports/processed"),
    IMPORT_FAILED: z.string().default("./data/imports/failed"),
    BACKUP_DIR: z.string().default("./data/backups"),
    EMBEDDING_MODEL: z.string().trim().default(""),
    RESTORE_STAGING: z.string().default("./data/restores"),
    RESTORE_FAILED_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
    IMPORT_PROCESSED_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
    IMPORT_FAILED_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
    COMPONENT_RELEASE_DIR: z.string().default(defaultComponentReleaseDirectory()),
    WINDOWS_SYNC_UPDATE_DIR: z.string().min(1).optional(),
    HOST_MONITOR_URL: z.string().url().or(z.literal("")).default(""),
    CHATARCHIVE_STORAGE_BUDGET_GB: z.preprocess(
      (value) => value === undefined || value === "" ? undefined : value,
      z.coerce.number().positive().optional(),
    ),
    TZ: z.string().default("Asia/Shanghai"),
    LOG_LEVEL: z.string().default("info"),
    WEB_DIST: z.string().default("../web/dist"),
  })
  .superRefine((value, context) => {
    const origin = new URL(value.APP_ORIGIN);
    if (
      !["http:", "https:"].includes(origin.protocol) ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash ||
      origin.username ||
      origin.password
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["APP_ORIGIN"],
        message: "APP_ORIGIN must contain only a scheme, host, and optional port",
      });
    }
    if (
      value.NODE_ENV === "production" &&
      origin.protocol !== "https:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["APP_ORIGIN"],
        message: "APP_ORIGIN must use HTTPS in production",
      });
    }
    if (value.NODE_ENV === "production") {
      const database = URL.parse(value.DATABASE_URL);
      if (!database || !["postgres:", "postgresql:"].includes(database.protocol) ||
          !database.hostname || ["chatarchive", "archive", "change-me", "replace-with-a-long-random-password"].includes(database.password)) {
        context.addIssue({
          code: z.ZodIssueCode.custom, path: ["DATABASE_URL"],
          message: "Set a PostgreSQL connection URL without sample credentials in production",
        });
      }
    }
    for (const alternate of value.APP_ALTERNATE_ORIGINS.split(",").map((entry) => entry.trim()).filter(Boolean)) {
      const alternateUrl = URL.parse(alternate);
      if (alternateUrl?.protocol !== "https:" || alternateUrl.origin !== alternate) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["APP_ALTERNATE_ORIGINS"],
          message: "Alternate origins must be exact HTTPS origins",
        });
        break;
      }
    }
    try {
      new Intl.DateTimeFormat("en", { timeZone: value.TZ }).format(new Date(0));
    } catch {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["TZ"],
        message: "TZ must be a valid IANA timezone",
      });
    }
  });

const env = EnvSchema.parse(process.env);

function parseTrustProxy(value: string): boolean | string {
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "false") return false;
  if (env.NODE_ENV === "production" && normalized.split(",").some(entry =>
    entry.trim() === "true" || /\/0+$/.test(entry.trim()))) {
    throw new Error("TRUST_PROXY must use explicit proxy addresses or limited CIDRs in production");
  }
  if (normalized === "true") return true;
  if (/^[0-9]+$/.test(normalized)) {
    throw new Error("TRUST_PROXY hop counts are no longer supported; configure explicit trusted proxy IP addresses/CIDRs or use false");
  }
  return value.trim();
}

function extensionOrigins(value: string): Set<string> {
  return new Set(
    value
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
      .map((origin) => {
        const match = origin.match(/^chrome-extension:\/\/([a-p]{32})\/?$/i);
        if (!match?.[1]) {
          throw new Error("EXTENSION_ORIGINS may contain only chrome-extension:// origins");
        }
        return `chrome-extension://${match[1].toLowerCase()}`;
      }),
  );
}

function resolveMasterKey(): Buffer {
  if (env.APP_MASTER_KEY) {
    const decoded = Buffer.from(env.APP_MASTER_KEY, "base64");
    if (decoded.length !== 32) {
      throw new Error("APP_MASTER_KEY must be exactly 32 bytes encoded as base64");
    }
    return decoded;
  }
  if (env.NODE_ENV === "production") {
    throw new Error("APP_MASTER_KEY is required in production");
  }
  return createHash("sha256").update("chatarchive-development-only-key").digest();
}

export const config = {
  ...env,
  appOrigin: new URL(env.APP_ORIGIN).origin,
  appOrigins: new Set([
    new URL(env.APP_ORIGIN).origin,
    ...env.APP_ALTERNATE_ORIGINS.split(",").map((entry) => entry.trim()).filter(Boolean),
  ]),
  trustProxy: parseTrustProxy(env.TRUST_PROXY),
  extensionOrigins: extensionOrigins(env.EXTENSION_ORIGINS),
  masterKey: resolveMasterKey(),
  cookieSecure: env.COOKIE_SECURE || env.NODE_ENV === "production",
};
