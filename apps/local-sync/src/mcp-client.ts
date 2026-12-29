import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { archiveOrigins, fetchArchive } from "@chatarchive/contracts";

export const McpBridgeConfigSchema = z.object({
  serverUrl: z.string().url(),
  keyId: z.string().min(1).optional(),
  signingSecret: z.string().min(1).optional(),
  token: z.string().min(1).optional(),
  encryptResponse: z.boolean().default(true),
});

export type McpBridgeConfig = z.infer<typeof McpBridgeConfigSchema>;

export function defaultMcpBridgeConfigPath(): string {
  return (
    process.env.CHATARCHIVE_MCP_CONFIG ??
    join(homedir(), ".config", "chatarchive", "mcp-bridge.json")
  );
}

export function normalizeMcpServerUrl(raw: string): string {
  const url = new URL(raw.trim());
  const isLocalhost =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "::1" ||
    url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalhost)) {
    throw new Error("Remote ChatArchive server must use HTTPS (HTTP is only allowed for localhost).");
  }
  return url.origin;
}

export async function loadMcpBridgeConfig(
  configPath = defaultMcpBridgeConfigPath(),
): Promise<McpBridgeConfig> {
  const raw = await readFile(configPath, "utf8");
  return McpBridgeConfigSchema.parse(JSON.parse(raw));
}

export async function saveMcpBridgeConfig(
  config: McpBridgeConfig,
  configPath = defaultMcpBridgeConfigPath(),
): Promise<void> {
  const validated = McpBridgeConfigSchema.parse({
    ...config,
    serverUrl: normalizeMcpServerUrl(config.serverUrl),
  });
  await mkdir(dirname(configPath), { recursive: true });
  const tempPath = `${configPath}.tmp-${process.pid}`;
  await writeFile(tempPath, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(tempPath, configPath);
  await chmod(configPath, 0o600).catch(() => {
    /* Windows ignores POSIX chmod bits */
  });
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function derivePayloadKey(secret: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(secret, "utf8"),
      Buffer.from("chatarchive-mcp-payload-v1", "utf8"),
      Buffer.from("aes-256-gcm", "utf8"),
      32,
    ),
  );
}

export function decryptMcpPayload<T = unknown>(
  secret: string,
  envelope: { v: number; iv: string; tag: string; ciphertext: string },
): T {
  if (envelope.v !== 1) {
    throw new Error(`Unsupported encrypted payload version: ${envelope.v}`);
  }
  const key = derivePayloadKey(secret);
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.iv, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8");
  return JSON.parse(plaintext) as T;
}

export function encryptMcpPayloadForTest(
  secret: string,
  payload: unknown,
): { v: 1; iv: string; tag: string; ciphertext: string } {
  const key = derivePayloadKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    v: 1,
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
  };
}

export function buildSignedHeaders(
  cfg: McpBridgeConfig,
  method: string,
  pathAndQuery: string,
  bodyText: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (cfg.keyId && cfg.signingSecret) {
    const timestamp = String(Date.now());
    const nonce = randomBytes(16).toString("base64url");
    const canonical = `${method.toUpperCase()}\n${pathAndQuery}\n${timestamp}\n${nonce}\n${sha256Hex(bodyText)}`;
    const signature = createHmac("sha256", cfg.signingSecret)
      .update(canonical, "utf8")
      .digest("hex");
    headers["X-ChatArchive-Key-Id"] = cfg.keyId;
    headers["X-ChatArchive-Timestamp"] = timestamp;
    headers["X-ChatArchive-Nonce"] = nonce;
    headers["X-ChatArchive-Signature"] = signature;
  } else if (cfg.token) {
    headers.Authorization = `Bearer ${cfg.token}`;
  } else {
    throw new Error("MCP bridge config must provide either keyId+signingSecret or token.");
  }
  if (cfg.encryptResponse && cfg.signingSecret) {
    headers["X-ChatArchive-Accept-Enc"] = "aes-256-gcm-v1";
  }
  return headers;
}

export async function signedArchiveFetch<T = unknown>(
  cfg: McpBridgeConfig,
  pathAndQuery: string,
  options: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const bodyText = options.body === undefined ? "" : JSON.stringify(options.body);
  const headers = buildSignedHeaders(cfg, method, pathAndQuery, bodyText);
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const response = await fetchArchive(
    archiveOrigins(normalizeMcpServerUrl(cfg.serverUrl)),
    pathAndQuery,
    {
      method,
      headers,
      ...(options.body !== undefined ? { body: bodyText } : {}),
    },
    { timeoutMs: options.timeoutMs ?? 20_000 },
  );
  const text = await response.text();
  if (!response.ok) {
    let detail = text;
    try {
      const errJson = JSON.parse(text) as { error?: string };
      if (errJson.error) detail = errJson.error;
    } catch {
      /* raw text */
    }
    throw new Error(`ChatArchive API ${response.status}: ${detail}`);
  }
  const parsed = JSON.parse(text) as unknown;
  const encHeader = response.headers.get("x-chatarchive-enc");
  if (encHeader === "aes-256-gcm-v1") {
    if (!cfg.signingSecret) {
      throw new Error("Received encrypted archive response without signingSecret.");
    }
    return decryptMcpPayload<T>(
      cfg.signingSecret,
      parsed as { v: number; iv: string; tag: string; ciphertext: string },
    );
  }
  return parsed as T;
}
