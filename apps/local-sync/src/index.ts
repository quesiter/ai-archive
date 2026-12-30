#!/usr/bin/env node
import { writeSyncStatus, statusPagePath } from "./sync-status.js";
import { nativeTitle, recentConversations } from "./recent-conversations.js";
import { supervisedWindowsUpdate, WINDOWS_SYNC_RESTART_CODE } from "./windows-sync-update.js";
import {
  defaultMcpBridgeConfigPath,
  saveMcpBridgeConfig,
} from "./mcp-client.js";
import { CHATARCHIVE_REPLY_LANGUAGE, runMcpStdioServer } from "./mcp-server.js";
import { exportWikiToDirectory } from "./wiki-export.js";
import { connectLocalAiClients, runQueryCommand } from "./ai-connect.js";
import { atomicJson, pruneMissingFiles, SyncStateStore } from "./sync-state.js";
import { createHash, type Hash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { createReadStream } from "node:fs";
import { lstat, open, readFile, readdir } from "node:fs/promises";
import { homedir, platform, release } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import fg from "fast-glob";
import { readTranscript } from "./transcript-reader.js";
import { createSourceLookup, createTranscriptPathFilter, createTranscriptWatcher } from "./transcript-watcher.js";
import { scanCodexHistoryLineage, uploadCodexHistoryLineage } from "./codex-history-lineage.js";
import { scanHistoryWorkingDirectories, uploadHistoryWorkingDirectories } from "./working-directory-history.js";
import { AuthenticationRevoked } from "./sync-auth.js";
import { EmptyGrokBuildTranscriptError, GROK_BUILD_ADAPTER_VERSION, parseGrokBuildUpdates } from "./grok-build.js";
import { ANTIGRAVITY_ADAPTER_VERSION, EmptyAntigravityTranscriptError } from "./antigravity.js";
import { antigravitySourceInfo, readAntigravityDatabase } from "./antigravity-db.js";
import { z } from "zod";
import { uploadAttachments } from "./attachments.js";
import { ATTACHMENT_FORMAT_VERSION, createAttachmentUploader, sixMonthsAgo, type AttachmentProgress } from "./codex-attachments.js";
import { createCodexReview, type ReviewCursor } from "./codex-file-review.js";
import { archiveOrigins, availableChatArchiveOrigin, CHATARCHIVE_DIRECT_ORIGIN,
  CHATARCHIVE_RELAY_ORIGIN, fetchArchive } from "@chatarchive/contracts";
import type {
  CaptureDeltaV1,
  CapturePayloadV1,
  CaptureSnapshotV1,
} from "@chatarchive/contracts";
import {
  captureMessageFingerprint,
  CLAUDE_CODE_ADAPTER_VERSION,
  ClaudeTitleChanged,
  codexParentSessionId,
  EmptyOpenClawTranscriptError,
  IncompleteClaudeCodeDeltaError,
  MissingCodexUserMessagesError,
  parseClaudeCodeJsonl,
  createCodexAccumulator,
  parseLocalJsonlDelta,
  parseOpenClawJsonl,
} from "./parser.js";
import {
  captureIdempotencyKey,
  createCoalescedRunner,
  lfSeparatedLines,
  observedCaptureTime,
  retryDelayMs,
  retryableUploadStatus,
} from "./sync-runtime.js";

const gzipAsync = promisify(gzip);
const configPath =
  process.env.CHATARCHIVE_SYNC_CONFIG ?? join(homedir(), ".config", "chatarchive", "local-sync.json");
const statePath = join(dirname(configPath), "local-sync-state.json");
const stateStore = new SyncStateStore<string | LocalFileState>(statePath);
let lastSafetyFilterNotice = "";
let lastOpenClawSourceNotice = "";

const SAFE_RECENT_DAYS = 14;
const SAFE_MAX_FILES = 500;
const SAFE_MAX_FILE_MB = 50;
const SAFE_MAX_MESSAGES = 12_000;
const SAFE_DELAY_MS = 750;
const BYTES_PER_MIB = 1024 * 1024;
const MAX_DECOMPRESSED_TRANSCRIPT_BYTES = 200 * BYTES_PER_MIB;
const SYNC_AGENT_VERSION = "V2.9.2";
const MAX_UPLOAD_ATTEMPTS = 6;
const CODEX_LINEAGE_VERSION = 1;
const TRANSCRIPT_IGNORE_PATTERNS = [
  "**/*.bak",
  "**/*.deleted",
  "**/*.tmp",
  "**/*.lock",
  "**/*.migrated",
  "**/*.codex-app-server.json",
  "**/*.codex-app-server.json.*",
];

const ConfigSchema = z.object({
  serverUrl: z
    .string()
    .url()
    .refine((value) => {
      const url = new URL(value);
      return (
        url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "::1"].includes(url.hostname))
      );
    }, "Remote ChatArchive servers must use HTTPS"),
  deviceId: z.string().uuid(),
  deviceToken: z.string().min(20),
  openClawRoot: z.string().default(join(homedir(), ".openclaw")),
  codexRoots: z.array(z.string()).default([]),
  codexAttachments: z.boolean().default(true),
  claudeCodeRoots: z.array(z.string()).default([]),
  grokBuildRoots: z.array(z.string()).default([]),
  antigravityRoots: z.array(z.string()).default([]),
  scanSeconds: z.number().int().min(15).max(3600).default(60),
});
type SyncConfig = z.infer<typeof ConfigSchema>;

interface TranscriptSource {
  provider: "openclaw" | "codex" | "claude_code" | "grok_build" | "antigravity";
  path: string;
  titleBySessionId?: Record<string, string>;
}

interface LocalFileState {
  source: "openclaw" | "codex" | "claude_code" | "grok_build" | "antigravity";
  sourceStamp?: string | undefined;
  adapterVersion?: string | undefined;
  filePath: string;
  fileSize: number;
  modifiedAt: number;
  readOffset: number;
  cursorAnchor?: string | undefined;
  fileIdentity?: string | undefined;
  lastLineHash?: string | undefined;
  fullFileHash?: string | undefined;
  sessionId?: string | undefined;
  title?: string | undefined;
  nativeTitle?: string | undefined;
  syncedDeviceId?: string | undefined;
  revisionId?: string | undefined;
  conversationId?: string | undefined;
  attachments?: AttachmentProgress | undefined;
  baselineContentHash?: string | undefined;
  completeness?: "complete" | "partial" | undefined;
  branchFingerprint?: string | undefined;
  messageCount?: number | undefined;
  lastMessageId?: string | undefined;
  lastMessageTextHash?: string | undefined;
  lastSuccessfulSyncAt?: string | undefined;
  lastSkippedReason?: string | undefined;
  lastSkippedSyncAt?: string | undefined;
  codexLineageVersion?: number | undefined;
  parentSessionId?: string | undefined;
  workingDirectory?: string | undefined;
}

interface SyncState {
  legacyDesktopDeviceId?: string;
  codexReview?: ReviewCursor;
  files: Record<string, string | LocalFileState>;
  codexHistoryLineageVersion?: number;
  workingDirectoryHistoryRoots?: string;
}

interface SyncRunOptions {
  includeLarge: boolean;
  delayMs: number;
  resetState: boolean;
  skipInitialScan: boolean;
  recentDays?: number;
  maxFiles?: number;
  maxFileBytes?: number;
  maxMessages?: number;
}

function parseJsonText(value: string): unknown {
  return JSON.parse(value.replace(/^\uFEFF/, ""));
}

async function presentRoots(paths: string[]) {
  const result: string[] = [];
  for (const path of paths) if (await lstat(path).then(info => info.isDirectory() && !info.isSymbolicLink(), () => false)) result.push(path);
  return result;
}

async function defaultClaudeCodeRoots(): Promise<string[]> {
  const explicit = process.env.CHATARCHIVE_CLAUDE_CODE_ROOT;
  if (explicit) return [resolve(explicit)];
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (configDir) return [resolve(configDir, "projects")];
  // The watcher follows newly created directories, including an installation after pairing.
  return [join(homedir(), ".claude", "projects"), ...await presentRoots([join(homedir(), ".config", "claude", "projects")])];
}

async function ensureClaudeCodeRoots(): Promise<void> {
  const raw = parseJsonText(await readFile(configPath, "utf8")) as Record<string, unknown>;
  const config = ConfigSchema.parse(raw);
  if (config.claudeCodeRoots.length) return;
  const claudeCodeRoots = await defaultClaudeCodeRoots();
  await atomicJson(configPath, { ...raw, claudeCodeRoots });
  console.log(`Claude Code transcript directories configured: ${claudeCodeRoots.join(", ")}`);
}

async function loadConfig(): Promise<SyncConfig> {
  const raw = parseJsonText(await readFile(configPath, "utf8")) as Record<string, unknown>;
  const config = ConfigSchema.parse(raw);
  if (process.env.CHATARCHIVE_DESKTOP === "1") {
    // Only the two endpoints of the managed service share device credentials.
    if (!isDesktopOrigin(config.serverUrl)) throw new Error("Unsupported desktop sync profile");
    config.serverUrl = CHATARCHIVE_DIRECT_ORIGIN;
  }
  const claudeRoot = process.env.CHATARCHIVE_CLAUDE_CODE_ROOT;
  if (claudeRoot && !config.claudeCodeRoots.includes(claudeRoot)) config.claudeCodeRoots.push(claudeRoot);
  // A Claude installation also contains prompt history and diagnostics. Its
  // transcript root is projects/. Explicit directories of exported files still work.
  config.claudeCodeRoots = [...new Set(config.claudeCodeRoots.map(root =>
    basename(resolve(root)) === ".claude" || resolve(root) === resolve(homedir(), ".config", "claude")
      ? resolve(root, "projects") : resolve(root)))];
  const grokRoot = process.env.CHATARCHIVE_GROK_BUILD_ROOT;
  if (grokRoot && !config.grokBuildRoots.includes(grokRoot)) config.grokBuildRoots.push(grokRoot);
  // Upgrade existing pairings without rewriting credentials or sync progress.
  // An explicit empty array opts out of default discovery.
  if (!("antigravityRoots" in raw)) config.antigravityRoots = await presentRoots([join(homedir(), ".gemini", "antigravity")]);
  const antigravityRoot = process.env.CHATARCHIVE_ANTIGRAVITY_ROOT;
  if (antigravityRoot && !config.antigravityRoots.includes(antigravityRoot)) config.antigravityRoots.push(antigravityRoot);
  return config;
}

async function saveFileProgress(state: SyncState, path: string) {
  const file = state.files[path];
  if (typeof file === "object" && file.source !== "antigravity" && file.baselineContentHash) {
    try {
      const metadata = await lstat(path);
      if (file.fileIdentity && fileIdentity(metadata) === file.fileIdentity && metadata.size >= file.readOffset) {
        file.cursorAnchor = await cursorAnchor(path, file.readOffset);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  await stateStore.save({ files: { [path]: file ?? null } });
}

function safeSyncOptions(): SyncRunOptions {
  return {
    includeLarge: false,
    delayMs: SAFE_DELAY_MS,
    resetState: false,
    skipInitialScan: false,
    recentDays: SAFE_RECENT_DAYS,
    maxFiles: SAFE_MAX_FILES,
    maxFileBytes: SAFE_MAX_FILE_MB * BYTES_PER_MIB,
    maxMessages: SAFE_MAX_MESSAGES,
  };
}

function fullSyncOptions(): SyncRunOptions {
  return {
    includeLarge: true,
    delayMs: SAFE_DELAY_MS,
    resetState: false,
    skipInitialScan: false,
  };
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function optionValue(args: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value?.startsWith(prefix)) return value.slice(prefix.length);
    if (value === `--${name}`) return args[index + 1];
  }
  return undefined;
}

function positiveNumberOption(args: string[], name: string): number | undefined {
  const rawValue = optionValue(args, name);
  if (rawValue === undefined) return undefined;
  const value = Number(rawValue);
  if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new Error(`--${name} must be a non-negative number`);
  }
  return value;
}

function parseSyncOptions(args: string[], defaults = safeSyncOptions()): SyncRunOptions {
  const full = hasFlag(args, "full") || hasFlag(args, "all");
  let options = full ? fullSyncOptions() : { ...defaults };

  const recentDays = positiveNumberOption(args, "recent-days");
  if (recentDays !== undefined) {
    if (recentDays === 0) {
      const { recentDays: _recentDays, ...rest } = options;
      options = rest;
    } else {
      options = { ...options, recentDays };
    }
  }

  const maxFiles = positiveNumberOption(args, "max-files");
  if (maxFiles !== undefined) {
    if (maxFiles === 0) {
      const { maxFiles: _maxFiles, ...rest } = options;
      options = rest;
    } else {
      options = { ...options, maxFiles: Math.floor(maxFiles) };
    }
  }

  const maxFileMb = positiveNumberOption(args, "max-file-mb");
  if (maxFileMb !== undefined) {
    if (maxFileMb === 0) {
      const { maxFileBytes: _maxFileBytes, ...rest } = options;
      options = rest;
    } else {
      options = { ...options, maxFileBytes: Math.floor(maxFileMb * BYTES_PER_MIB) };
    }
  }

  const maxMessages = positiveNumberOption(args, "max-messages");
  if (maxMessages !== undefined) {
    if (maxMessages === 0) {
      const { maxMessages: _maxMessages, ...rest } = options;
      options = rest;
    } else {
      options = { ...options, maxMessages: Math.floor(maxMessages) };
    }
  }

  const delayMs = positiveNumberOption(args, "delay-ms");
  if (delayMs !== undefined) options = { ...options, delayMs: Math.floor(delayMs) };

  return {
    ...options,
    includeLarge: options.includeLarge || hasFlag(args, "include-large"),
    resetState: options.resetState || hasFlag(args, "reset-state"),
    skipInitialScan: options.skipInitialScan || hasFlag(args, "skip-initial-scan"),
  };
}

function formatLimitSummary(options: SyncRunOptions): string {
  if (options.includeLarge) return "full mode: no safety size/message limits";
  const parts = [
    options.recentDays !== undefined ? `recent ${options.recentDays}d` : "all dates",
    options.maxFiles !== undefined ? `max ${options.maxFiles} files` : "unlimited files",
    options.maxFileBytes !== undefined
      ? `max ${Math.round(options.maxFileBytes / BYTES_PER_MIB)} MiB/file`
      : "unlimited file size",
    options.maxMessages !== undefined
      ? `max ${options.maxMessages} messages/session`
      : "unlimited messages",
    options.delayMs ? `${options.delayMs}ms delay` : "no delay",
  ];
  return `safe mode: ${parts.join(", ")}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function gzipJson(value: unknown): Promise<ArrayBuffer> {
  const compressed = await gzipAsync(Buffer.from(JSON.stringify(value)));
  return compressed.buffer.slice(
    compressed.byteOffset,
    compressed.byteOffset + compressed.byteLength,
  ) as ArrayBuffer;
}

async function readTranscriptTail(path: string, start: number, end: number): Promise<string> {
  if (start < 0 || !Number.isSafeInteger(start)) throw new Error("Transcript read offset is invalid");
  if (end <= start) return "";
  const chunks: string[] = [];
  for await (const chunk of createReadStream(path, { encoding: "utf8", start, end: end - 1 })) chunks.push(String(chunk));
  return chunks.join("");
}

async function cursorAnchor(path: string, offset: number): Promise<string> {
  const file = await open(path, "r");
  try {
    const hash = createHash("sha256");
    const size = Math.min(offset, 4096);
    const buffer = Buffer.alloc(size);
    for (const start of new Set([0, offset - size])) {
      const { bytesRead } = await file.read(buffer, 0, size, start);
      if (bytesRead !== size) throw new Error("Transcript changed while checking its cursor");
      hash.update(buffer);
    }
    return hash.digest("hex");
  } finally { await file.close(); }
}

function fileIdentity(metadata: Awaited<ReturnType<typeof lstat>>): string {
  return `${metadata.dev}:${metadata.ino}:${metadata.birthtimeMs}`;
}

async function matchesSavedCursor(path: string, previous: LocalFileState): Promise<boolean> {
  if (previous.cursorAnchor) return previous.cursorAnchor === await cursorAnchor(path, previous.readOffset);
  if (!previous.fullFileHash) return false;
  // One-time upgrade for older checkpoints with a complete-file SHA-256.
  const prefix = createHash("sha256");
  if (previous.readOffset) for await (const bytes of createReadStream(path, { end: previous.readOffset - 1 })) prefix.update(bytes);
  return prefix.digest("hex") === previous.fullFileHash;
}

function stateHash(value: string | LocalFileState | undefined): string | undefined {
  return typeof value === "string" ? value : value?.fullFileHash;
}

function stateOffset(value: string | LocalFileState | undefined): number {
  return typeof value === "object" && value ? value.readOffset : 0;
}

function isLocalFileState(value: string | LocalFileState | undefined): value is LocalFileState {
  return typeof value === "object" && value !== null;
}

function hasIncrementalBase(
  value: string | LocalFileState | undefined,
): value is LocalFileState & {
  sessionId: string;
  branchFingerprint: string;
  messageCount: number;
  baselineContentHash: string;
} {
  return (
    isLocalFileState(value) &&
    Boolean(value.sessionId) &&
    Boolean(value.branchFingerprint) &&
    value.completeness === "complete" &&
    Boolean(value.baselineContentHash) &&
    !value.lastSkippedReason &&
    typeof value.messageCount === "number" &&
    Boolean(value.lastMessageId || value.lastMessageTextHash)
  );
}

function tailHasCompleteLastRecord(content: string): boolean {
  const last = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  if (!last) return true;
  try {
    JSON.parse(last);
    return true;
  } catch {
    return false;
  }
}

async function parseCodexJsonlFile(source: TranscriptSource, capturedAt: Date, size: number, digest: Hash) {
  const archive = createCodexAccumulator({ path: source.path, capturedAt,
    ...(source.titleBySessionId ? { titleBySessionId: source.titleBySessionId } : {}) });
  async function* decoded() {
    const decoder = new StringDecoder("utf8");
    if (size) for await (const chunk of createReadStream(source.path, { end: size - 1 })) {
      digest.update(chunk);
      yield decoder.write(chunk);
    }
    yield decoder.end();
  }
  let pendingMalformedLine: number | null = null;
  let lineNumber = 0;
  for await (const line of lfSeparatedLines(decoded())) {
    lineNumber++;
    if (!line.trim()) continue;
    if (pendingMalformedLine !== null) throw new Error(`Malformed Codex JSONL at line ${pendingMalformedLine}`);
    let parsed: unknown;
    try { parsed = JSON.parse(line); }
    catch { pendingMalformedLine = lineNumber; continue; }
    if (parsed && typeof parsed === "object") archive.push(parsed as Record<string, unknown>);
  }
  return archive.finish(pendingMalformedLine !== null);
}

async function readCodexParentSessionId(path: string): Promise<string | undefined> {
  const input = createReadStream(path, { encoding: "utf8" });
  for await (const line of lfSeparatedLines(input)) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== "object") continue;
    const record = parsed as Record<string, unknown>;
    if (record.type === "session_meta") return codexParentSessionId(record.payload);
  }
  return undefined;
}

// Older servers return just the revision and source count. A proxy login page
// or unrelated JSON must never advance the durable read cursor.
const CaptureReceiptSchema = z.object({
  conversationId: z.guid().optional(),
  revisionId: z.guid(),
  messageCount: z.number().int().nonnegative(),
  completeness: z.enum(["complete", "partial"]).optional(),
  baselineContentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  archiveMessageCount: z.number().int().nonnegative().optional(),
  archiveCompleteness: z.enum(["complete", "partial"]).optional(),
});
type CaptureUploadResult = z.infer<typeof CaptureReceiptSchema> & { syncedDeviceId: string };
type CaptureUploader = (payload: CapturePayloadV1) => Promise<CaptureUploadResult>;
class InvalidCaptureReceipt extends Error {}

function uploadCountSummary(result: CaptureUploadResult): string {
  const captured = result.messageCount;
  return result.archiveMessageCount === undefined
    ? `${captured} messages`
    : `${captured} source messages; ${result.archiveMessageCount} archived (${result.archiveCompleteness ?? "partial"})`;
}

class IncrementalBaseMismatch extends Error {
  constructor(message = "Incremental base mismatch") {
    super(message);
    this.name = "IncrementalBaseMismatch";
  }
}

class CaptureUploadError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryAfter: string | null = null,
  ) {
    super(message);
    this.name = "CaptureUploadError";
  }
}

function formatError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.stack ?? error.message;
}

function warnRecoverableError(error: unknown): void {
  if (error instanceof AuthenticationRevoked) throw error;
  console.warn(formatError(error));
}

function reportAuthenticationRevoked(error: AuthenticationRevoked): void {
  console.error(error.message);
  process.exitCode = process.argv.includes("--auth-revoked-exit-success") ? 0 : 3;
}

function textFromHtmlResponse(value: string): string {
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/data:image\/[^;"'\s]+;base64,[A-Za-z0-9+/=\s]+/gi, "[embedded image omitted]")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function nonJsonResponseSummary(rawBody: string): string | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;
  const title = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const heading = trimmed.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const candidate = textFromHtmlResponse(title ?? heading ?? trimmed);
  if (!candidate) return `non-JSON response (${rawBody.length} bytes)`;
  const excerpt = candidate.slice(0, 500);
  return `non-JSON response: ${excerpt}${candidate.length > excerpt.length ? "..." : ""}`;
}

function formatUploadError(input: {
  status: number;
  body: Record<string, unknown>;
  fallback: string;
}): string {
  const details = [
    `Upload failed with status ${input.status}`,
    typeof input.body.error === "string" ? `error: ${input.body.error}` : null,
    typeof input.body.message === "string" ? `message: ${input.body.message}` : null,
    Array.isArray(input.body.issues)
      ? `issues: ${JSON.stringify(input.body.issues.slice(0, 10))}`
      : null,
    input.fallback && !Object.keys(input.body).length
      ? nonJsonResponseSummary(input.fallback)
      : null,
  ].filter(Boolean);
  return details.join("\n");
}

async function sendCaptureOnce(
  config: SyncConfig,
  idempotencyKey: string,
  encoded: ArrayBuffer,
): Promise<CaptureUploadResult> {
  const response = await fetchArchive(archiveOrigins(config.serverUrl), "/api/v1/captures", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.deviceToken}`,
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
      "Idempotency-Key": idempotencyKey,
    },
    body: encoded,
  }, { replay: true, timeoutMs: 180_000 });
  if (response.status === 401) {
    void response.body?.cancel().catch(() => undefined);
    throw new AuthenticationRevoked();
  }
  const rawBody = await response.text();
  const body = (() => {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  })();
  if (!response.ok) {
    if (response.status === 409 && body.requiresFullCapture) {
      throw new IncrementalBaseMismatch(typeof body.error === "string" ? body.error : undefined);
    }
    throw new CaptureUploadError(
      formatUploadError({
        status: response.status,
        body,
        fallback: rawBody,
      }),
      response.status,
      response.headers.get("Retry-After"),
    );
  }
  const receipt = CaptureReceiptSchema.safeParse(body);
  if (!receipt.success || body.error) {
    throw new InvalidCaptureReceipt(`Invalid capture receipt (HTTP ${response.status}). Check the ChatArchive server URL and reverse proxy. Sync progress was not advanced.`);
  }
  return { ...receipt.data, syncedDeviceId: config.deviceId };
}

// The scan loop is serial. Pace actual requests across scans, including failed
// uploads, without sleeping for unchanged files or delaying the final heartbeat.
function createCaptureUploader(config: SyncConfig, delayMs: number): CaptureUploader {
  let nextUploadAt = 0;
  return async (payload) => {
    const remaining = nextUploadAt - performance.now();
    if (remaining > 0) await delay(Math.ceil(remaining));
    try {
      return await sendCapture(payload, config, captureIdempotencyKey({
        provider: payload.provider, adapterVersion: payload.adapterVersion,
        captureMode: payload.captureMode, payload,
      }));
    } finally {
      nextUploadAt = performance.now() + delayMs;
    }
  };
}

async function sendCapture(
  payload: CapturePayloadV1,
  config: SyncConfig,
  idempotencyKey: string,
): Promise<CaptureUploadResult> {
  const encoded = await gzipJson(payload);
  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt += 1) {
    try {
      return await sendCaptureOnce(config, idempotencyKey, encoded);
    } catch (error) {
      if (error instanceof AuthenticationRevoked || error instanceof IncrementalBaseMismatch || error instanceof InvalidCaptureReceipt) {
        throw error;
      }
      const status = error instanceof CaptureUploadError ? error.status : null;
      const retryable = status === null || retryableUploadStatus(status);
      if (!retryable || attempt >= MAX_UPLOAD_ATTEMPTS) throw error;
      const wait = retryDelayMs(
        attempt,
        error instanceof CaptureUploadError ? error.retryAfter : null,
      );
      console.warn(
        `upload retry ${attempt}/${MAX_UPLOAD_ATTEMPTS - 1} in ${Math.ceil(wait / 1_000)}s (${status ?? "network"})`,
      );
      await delay(wait);
    }
  }
  throw new Error("Upload retry loop ended unexpectedly");
}

function latestSuccessfulSyncAt(state: SyncState): string | undefined {
  let latest: string | undefined;
  for (const value of Object.values(state.files)) {
    if (typeof value === "object" && value.lastSuccessfulSyncAt && (!latest || value.lastSuccessfulSyncAt > latest)) latest = value.lastSuccessfulSyncAt;
  }
  return latest;
}

async function sendHeartbeat(input: {
  config: SyncConfig;
  state: SyncState;
  trackedFiles: number;
  skippedFiles: number;
  codexFiles?: AttachmentSummary | undefined;
  codexReview?: ReviewCursor | undefined;
  lastError?: { at: string; code: string };
}): Promise<"relay" | "direct"> {
  const response = await fetchArchive(archiveOrigins(input.config.serverUrl), "/api/v1/devices/heartbeat", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.config.deviceToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      clientVersion: SYNC_AGENT_VERSION,
      os: `${platform()} ${release()}`,
      lastScanAt: new Date().toISOString(),
      lastSuccessfulSyncAt: latestSuccessfulSyncAt(input.state),
      lastErrorAt: input.lastError?.at ?? null,
      lastErrorCode: input.lastError?.code ?? null,
      trackedFiles: input.trackedFiles,
      skippedFiles: input.skippedFiles,
      codexFiles: input.codexFiles,
      codexReview: input.codexReview,
    }),
  }, { replay: true, timeoutMs: 15_000 });
  if (response.status === 401) throw new AuthenticationRevoked();
  if (!response.ok) throw new Error(`Device heartbeat failed with status ${response.status}`);
  return response.url.startsWith(CHATARCHIVE_RELAY_ORIGIN + "/") ? "relay" : "direct";
}

function stateFromSnapshot(input: {
  source: TranscriptSource;
  metadata: Awaited<ReturnType<typeof lstat>>;
  snapshot: CaptureSnapshotV1;
  result: CaptureUploadResult;
  indexedTitle?: unknown;
  fullFileHash?: string | undefined;
}): LocalFileState {
  const lastMessage = input.snapshot.messages.at(-1);
  return {
    source: input.source.provider,
    adapterVersion: input.snapshot.adapterVersion,
    filePath: input.source.path,
    fileSize: Number(input.metadata.size),
    modifiedAt: Number(input.metadata.mtimeMs),
    readOffset: Number(input.metadata.size),
    fileIdentity: fileIdentity(input.metadata),
    ...(input.fullFileHash ? { fullFileHash: input.fullFileHash } : {}),
    sessionId: input.snapshot.sessionId,
    syncedDeviceId: input.result.syncedDeviceId,
    nativeTitle: nativeTitle(input.snapshot, input.source.titleBySessionId?.[input.snapshot.sessionId] ?? input.indexedTitle),
    ...(input.source.provider === "claude_code" && input.snapshot.title ? { title: input.snapshot.title } : {}),
    ...(input.snapshot.parentSessionId ? { parentSessionId: input.snapshot.parentSessionId } : {}),
    ...(input.snapshot.workingDirectory ? { workingDirectory: input.snapshot.workingDirectory } : {}),
    ...(input.source.provider === "codex" ? { codexLineageVersion: CODEX_LINEAGE_VERSION } : {}),
    revisionId: input.result.revisionId,
    conversationId: input.result.conversationId,
    completeness: input.result.completeness ?? input.snapshot.completeness.status,
    ...(input.snapshot.completeness.status === "complete" && input.result.completeness === "complete" &&
        input.result.baselineContentHash && input.result.messageCount === input.snapshot.messages.length
      ? { baselineContentHash: input.result.baselineContentHash } : {}),
    branchFingerprint: input.snapshot.branchFingerprint,
    messageCount: input.result.messageCount,
    ...(lastMessage?.externalMessageId ? { lastMessageId: lastMessage.externalMessageId } : {}),
    ...(lastMessage ? { lastMessageTextHash: captureMessageFingerprint(lastMessage) } : {}),
    lastSuccessfulSyncAt: new Date().toISOString(),
  };
}

function stateFromDelta(input: {
  source: TranscriptSource;
  metadata: Awaited<ReturnType<typeof lstat>>;
  previous: LocalFileState;
  delta: CaptureDeltaV1;
  result: CaptureUploadResult;
  tailHash: string;
}): LocalFileState {
  const lastMessage = input.delta.appendedMessages.at(-1);
  return {
    ...input.previous,
    source: input.source.provider,
    adapterVersion: input.delta.adapterVersion,
    filePath: input.source.path,
    fileSize: Number(input.metadata.size),
    modifiedAt: Number(input.metadata.mtimeMs),
    readOffset: Number(input.metadata.size),
    fileIdentity: fileIdentity(input.metadata),
    lastLineHash: input.tailHash,
    fullFileHash: undefined,
    sessionId: input.delta.sessionId,
    syncedDeviceId: input.result.syncedDeviceId,
    nativeTitle: input.previous.syncedDeviceId === input.result.syncedDeviceId ? input.previous.nativeTitle : undefined,
    ...(input.delta.parentSessionId ? { parentSessionId: input.delta.parentSessionId } : {}),
    ...(input.delta.workingDirectory ? { workingDirectory: input.delta.workingDirectory } : {}),
    ...(input.source.provider === "codex" ? { codexLineageVersion: CODEX_LINEAGE_VERSION } : {}),
    revisionId: input.result.revisionId,
    conversationId: input.result.conversationId ?? input.previous.conversationId,
    completeness: input.result.completeness,
    baselineContentHash: input.result.completeness === "complete" &&
      input.result.messageCount === input.delta.baseMessageCount + input.delta.appendedMessages.length
      ? input.result.baselineContentHash : undefined,
    branchFingerprint: input.delta.branchFingerprint,
    messageCount: input.result.messageCount,
    lastMessageId: lastMessage?.externalMessageId ?? input.previous.lastMessageId,
    lastMessageTextHash: lastMessage
      ? captureMessageFingerprint(lastMessage)
      : input.previous.lastMessageTextHash,
    lastSuccessfulSyncAt: new Date().toISOString(),
  };
}

async function readGrokBuildSummary(path: string): Promise<unknown> {
  try {
    const summaryPath = join(dirname(path), "summary.json");
    const metadata = await lstat(summaryPath);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > BYTES_PER_MIB) return undefined;
    return parseJsonText(await readFile(summaryPath, "utf8"));
  } catch { return undefined; }
}

function retrySkippedFile(previous: LocalFileState, options: SyncRunOptions): boolean {
  if (!previous.lastSkippedReason) return false;
  if (options.includeLarge) return true;
  // Older Antigravity checkpoints recorded the count only in the reason.
  const count = previous.messageCount ?? Number(/^message count (\d+) exceeds safe max /.exec(previous.lastSkippedReason)?.[1]);
  return Number.isFinite(count) && (options.maxMessages === undefined || count <= options.maxMessages);
}

async function uploadAntigravity(
  source: TranscriptSource, submit: CaptureUploader, state: SyncState, options: SyncRunOptions,
): Promise<void> {
  const info = await antigravitySourceInfo(source.path);
  const previous = state.files[source.path];
  if (typeof previous === "object" && previous.adapterVersion === ANTIGRAVITY_ADAPTER_VERSION &&
      previous.sourceStamp === info.stamp && !retrySkippedFile(previous, options)) return;
  const metadata = await lstat(source.path);
  let snapshot: CaptureSnapshotV1 | undefined;
  let indexedTitle: string | undefined;
  let reason: string | undefined;
  try {
    snapshot = await readAntigravityDatabase(source.path, new Date(info.modifiedAt), title => { indexedTitle = title; });
    if (!options.includeLarge && options.maxMessages !== undefined && snapshot.messages.length > options.maxMessages) {
      reason = `message count ${snapshot.messages.length} exceeds safe max ${options.maxMessages}`;
    }
  } catch (error) {
    if (!(error instanceof EmptyAntigravityTranscriptError)) throw error;
    reason = "no readable messages";
  }
  if (reason) {
    state.files[source.path] = {
      source: "antigravity", adapterVersion: ANTIGRAVITY_ADAPTER_VERSION,
      filePath: source.path, fileSize: info.size, modifiedAt: info.modifiedAt, readOffset: 0,
      sourceStamp: info.stamp, sessionId: basename(source.path, ".db"),
      messageCount: snapshot?.messages.length,
      lastSkippedReason: reason, lastSkippedSyncAt: new Date().toISOString(),
    };
    await saveFileProgress(state, source.path);
    console.warn(`skipped antigravity:${basename(source.path, ".db")}: ${reason}`);
    return;
  }
  if (!snapshot) throw new Error("Antigravity did not produce a snapshot");
  // SQLite checkpoints/WAL rewrites are not conversation changes. Hash the
  // normalized display content, independent of physical pages and capture time.
  const hash = createHash("sha256").update(JSON.stringify({ ...snapshot, capturedAt: undefined })).digest("hex");
  if (typeof previous === "object" && previous.adapterVersion === ANTIGRAVITY_ADAPTER_VERSION && previous.fullFileHash === hash) {
    state.files[source.path] = { ...previous, sourceStamp: info.stamp };
    await saveFileProgress(state, source.path);
    return;
  }
  const result = await submit(snapshot);
  state.files[source.path] = { ...stateFromSnapshot({ source, metadata, snapshot, result, indexedTitle, fullFileHash: hash }), sourceStamp: info.stamp };
  await saveFileProgress(state, source.path);
  console.log(`synced antigravity:${snapshot.sessionId} (${uploadCountSummary(result)})`);
}

async function upload(
  source: TranscriptSource,
  submit: CaptureUploader,
  state: SyncState,
  options: SyncRunOptions,
): Promise<void> {
  if (source.provider === "antigravity") return uploadAntigravity(source, submit, state, options);
  const metadata = await lstat(source.path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("Transcript path must be a regular file, not a symbolic link");
  }
  let previous = state.files[source.path];
  if (typeof previous === "object" && previous.fileIdentity && previous.fileIdentity !== fileIdentity(metadata)) {
    previous = undefined;
  }
  const adapterVersion = source.provider === "claude_code" ? CLAUDE_CODE_ADAPTER_VERSION
    : source.provider === "grok_build" ? GROK_BUILD_ADAPTER_VERSION : undefined;
  const adapterNeedsSync = adapterVersion !== undefined &&
    (typeof previous !== "object" || previous.adapterVersion !== adapterVersion);
  let lineageNeedsSync = false;
  let lineageState: Pick<LocalFileState, "codexLineageVersion" | "parentSessionId"> = {};
  if (source.provider === "codex" && previous) {
    lineageState = {
      codexLineageVersion: CODEX_LINEAGE_VERSION,
      parentSessionId: typeof previous === "object" ? previous.parentSessionId : undefined,
    };
    if (typeof previous !== "object" || previous.codexLineageVersion !== CODEX_LINEAGE_VERSION) {
      lineageState.parentSessionId = await readCodexParentSessionId(source.path);
      lineageNeedsSync = Boolean(lineageState.parentSessionId);
      if (typeof previous === "object") {
        previous = { ...previous, ...lineageState };
        // Root sessions have no relationship to upload. Children are marked current
        // only after a successful capture, so a failed backfill is retried.
        if (!lineageNeedsSync) {
          state.files[source.path] = previous;
          await saveFileProgress(state, source.path);
        }
      }
    }
  }
  if (
    !lineageNeedsSync &&
    !adapterNeedsSync &&
    typeof previous === "object" &&
    previous.fileSize === metadata.size &&
    previous.modifiedAt === metadata.mtimeMs &&
    !retrySkippedFile(previous, options)
  ) {
    return;
  }
  if (
    source.provider !== "grok_build" && !adapterNeedsSync && hasIncrementalBase(previous) &&
    source.provider === previous.source &&
    !/\.gz$/i.test(source.path) &&
    (metadata.size > previous.readOffset ||
      (lineageNeedsSync && metadata.size === previous.readOffset)) &&
    metadata.size >= previous.fileSize && await matchesSavedCursor(source.path, previous)
  ) {
    const tail = await readTranscriptTail(source.path, previous.readOffset, metadata.size);
    if (!tailHasCompleteLastRecord(tail)) return;
    const tailHash = createHash("sha256").update(tail).digest("hex");
    let delta: CaptureDeltaV1 | null = null;
    let requiresFullSnapshot = false;
    try {
      delta = parseLocalJsonlDelta({
        provider: source.provider,
        path: source.path,
        content: tail,
        capturedAt: observedCaptureTime({
          provider: source.provider,
          fileModifiedAt: metadata.mtime,
          hasPreviousSync: true,
        }),
        triggerReason: "local_file_appended",
        includeSessionMetadata: lineageNeedsSync,
        base: {
          revisionId: previous.revisionId,
          baselineContentHash: previous.baselineContentHash,
          sessionId: previous.sessionId,
          title: previous.title,
          parentSessionId: previous.parentSessionId,
          workingDirectory: previous.workingDirectory,
          branchFingerprint: previous.branchFingerprint,
          messageCount: previous.messageCount,
          lastMessageId: previous.lastMessageId,
          lastMessageTextHash: previous.lastMessageTextHash,
        },
      });
    } catch (error) {
      if (!(error instanceof IncompleteClaudeCodeDeltaError) && !(error instanceof ClaudeTitleChanged)) throw error;
      // Re-read to preserve damage evidence or resolve a title-only rename.
      requiresFullSnapshot = true;
    }
    if (delta) {
      const projectedMessageCount = delta.baseMessageCount + delta.appendedMessages.length;
      if (
        !options.includeLarge &&
        delta.appendedMessages.length > 0 &&
        options.maxMessages !== undefined &&
        projectedMessageCount > options.maxMessages
      ) {
        const reason = `message count ${projectedMessageCount} exceeds safe max ${options.maxMessages}`;
        state.files[source.path] = {
          ...previous,
          source: source.provider,
          filePath: source.path,
          fileSize: Number(metadata.size),
          modifiedAt: Number(metadata.mtimeMs),
          readOffset: Number(metadata.size),
          messageCount: projectedMessageCount,
          lastSkippedReason: reason,
          lastSkippedSyncAt: new Date().toISOString(),
        };
        await saveFileProgress(state, source.path);
        console.warn(
          `skipped ${delta.provider}:${delta.sessionId}: ${reason}; use full-rebuild or --include-large to force`,
        );
        return;
      }
      try {
        const result = await submit(delta);
        state.files[source.path] = stateFromDelta({
          source,
          metadata,
          previous,
          delta,
          result,
          tailHash,
        });
        await saveFileProgress(state, source.path);
        console.log(
          `synced ${delta.provider}:${delta.sessionId} (+${delta.appendedMessages.length} messages; ${uploadCountSummary(result)})`,
        );
        return;
      } catch (error) {
        if (!(error instanceof IncrementalBaseMismatch)) throw error;
      }
    } else if (!requiresFullSnapshot) {
      state.files[source.path] = {
        ...previous,
        source: source.provider,
        filePath: source.path,
        fileSize: metadata.size,
        modifiedAt: metadata.mtimeMs,
        readOffset: metadata.size,
        lastLineHash: tailHash,
      };
      await saveFileProgress(state, source.path);
      return;
    }
  }
  const content =
    source.provider === "codex"
      ? ""
      : await readTranscript(source.path, MAX_DECOMPRESSED_TRANSCRIPT_BYTES);
  const codexDigest = source.provider === "codex" ? createHash("sha256") : undefined;
  const sourceHash = () => codexDigest ? codexDigest.digest("hex") : createHash("sha256").update(content).digest("hex");
  const triggerReason =
    stateOffset(previous) > 0 && metadata.size > stateOffset(previous)
      ? "local_file_appended"
      : "local_file_rewritten";
  const capturedAt = observedCaptureTime({
    provider: source.provider,
    fileModifiedAt: metadata.mtime,
    hasPreviousSync: typeof previous === "object",
  });
  let snapshot: CaptureSnapshotV1;
  const summary = source.provider === "grok_build" ? await readGrokBuildSummary(source.path) : undefined;
  try {
    snapshot =
      source.provider === "codex"
        ? await parseCodexJsonlFile(source, capturedAt, metadata.size, codexDigest!)
        : source.provider === "grok_build"
          ? parseGrokBuildUpdates({ path: source.path, content, capturedAt, summary })
        : source.provider === "claude_code"
          ? parseClaudeCodeJsonl({
              path: source.path,
              content,
              capturedAt,
            })
          : parseOpenClawJsonl({
              path: source.path,
              content,
              capturedAt,
            });
  } catch (error) {
    if (!(error instanceof EmptyOpenClawTranscriptError) &&
        !(error instanceof EmptyGrokBuildTranscriptError) &&
        !(error instanceof MissingCodexUserMessagesError)) throw error;
    const reason = error instanceof MissingCodexUserMessagesError || error instanceof EmptyGrokBuildTranscriptError
      ? "no textual user messages"
      : "no textual messages";
    state.files[source.path] = {
      source: source.provider,
      filePath: source.path,
      fileSize: Number(metadata.size),
      modifiedAt: Number(metadata.mtimeMs),
      readOffset: Number(metadata.size),
      fullFileHash: sourceHash(),
      sessionId: error.sessionId,
      ...(source.provider === "codex" ? { codexLineageVersion: CODEX_LINEAGE_VERSION } : {}),
      lastSkippedReason: reason,
      lastSkippedSyncAt: new Date().toISOString(),
    };
    await saveFileProgress(state, source.path);
    console.warn(`skipped ${source.provider}:${error.sessionId}: ${reason}`);
    return;
  }
  const hash = sourceHash();
  if (!lineageNeedsSync && !adapterNeedsSync && !(isLocalFileState(previous) && previous.lastSkippedReason) && stateHash(previous) === hash) {
    state.files[source.path] = {
      ...(typeof previous === "object" ? previous : {}),
      source: source.provider,
      filePath: source.path,
      fileSize: metadata.size,
      modifiedAt: metadata.mtimeMs,
      readOffset: metadata.size,
      fullFileHash: hash,
      ...lineageState,
    };
    await saveFileProgress(state, source.path);
    return;
  }
  snapshot.captureMode = "import";
  snapshot.triggerReason = triggerReason;
  if (
    !options.includeLarge &&
    options.maxMessages !== undefined &&
    snapshot.messages.length > options.maxMessages
  ) {
    const reason = `message count ${snapshot.messages.length} exceeds safe max ${options.maxMessages}`;
    state.files[source.path] = {
      source: source.provider,
      adapterVersion: snapshot.adapterVersion,
      filePath: source.path,
      fileSize: Number(metadata.size),
      modifiedAt: Number(metadata.mtimeMs),
      readOffset: Number(metadata.size),
      sessionId: snapshot.sessionId,
      ...(source.provider === "codex"
        ? { codexLineageVersion: CODEX_LINEAGE_VERSION, parentSessionId: snapshot.parentSessionId }
        : {}),
      branchFingerprint: snapshot.branchFingerprint,
      messageCount: snapshot.messages.length,
      lastSkippedReason: reason,
      lastSkippedSyncAt: new Date().toISOString(),
    };
    await saveFileProgress(state, source.path);
    console.warn(
      `skipped ${snapshot.provider}:${snapshot.sessionId} (${snapshot.messages.length} messages): ${reason}; use full-rebuild or --include-large to force`,
    );
    return;
  }
  const result = await submit(snapshot);
  state.files[source.path] = stateFromSnapshot({
    source,
    metadata,
    snapshot,
    result,
    indexedTitle: (summary as { generated_title?: unknown } | null)?.generated_title,
    fullFileHash: hash,
  });
  await saveFileProgress(state, source.path);
  console.log(`synced ${snapshot.provider}:${snapshot.sessionId} (${uploadCountSummary(result)})`);
}

const titleIndexes = new Map<string, { size: number; mtimeMs: number; titles: Record<string, string> }>();
async function codexTitleIndex(root: string): Promise<Record<string, string>> {
  try {
    const path = join(root, "session_index.jsonl");
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return {};
    const cached = titleIndexes.get(root);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.titles;
    const lines = (await readFile(path, "utf8")).split(/\r?\n/);
    const titles = Object.fromEntries(
      lines.flatMap((line) => {
        if (!line.trim()) return [];
        try {
          const record = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
          return typeof record.id === "string" && typeof record.thread_name === "string"
            ? [[record.id, record.thread_name]]
            : [];
        } catch {
          return [];
        }
      }),
    );
    titleIndexes.set(root, { size: info.size, mtimeMs: info.mtimeMs, titles });
    return titles;
  } catch {
    return {};
  }
}

async function filterTranscriptFiles(
  sources: TranscriptSource[],
  options: SyncRunOptions,
): Promise<TranscriptSource[]> {
  const cutoffMs =
    options.recentDays !== undefined
      ? Date.now() - options.recentDays * 24 * 60 * 60 * 1000
      : null;
  let olderSkipped = 0;
  let largeSkipped = 0;
  let missingSkipped = 0;
  const rows: Array<{ source: TranscriptSource; modifiedAt: number; fileSize: number }> = [];

  for (const source of sources) {
    try {
      const metadata = await lstat(source.path);
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        missingSkipped += 1;
        continue;
      }
      const databaseInfo = source.provider === "antigravity" ? await antigravitySourceInfo(source.path) : undefined;
      const modifiedAt = databaseInfo?.modifiedAt ?? Number(metadata.mtimeMs);
      const fileSize = databaseInfo?.size ?? Number(metadata.size);
      if (cutoffMs !== null && modifiedAt < cutoffMs) {
        olderSkipped += 1;
        continue;
      }
      if (
        !options.includeLarge &&
        options.maxFileBytes !== undefined &&
        fileSize > options.maxFileBytes
      ) {
        largeSkipped += 1;
        continue;
      }
      rows.push({ source, modifiedAt, fileSize });
    } catch {
      missingSkipped += 1;
    }
  }

  rows.sort((left, right) => right.modifiedAt - left.modifiedAt);
  const maxFiles = options.includeLarge ? undefined : options.maxFiles;
  const countSkipped =
    maxFiles !== undefined && rows.length > maxFiles ? rows.length - maxFiles : 0;
  const selectedRows =
    maxFiles !== undefined && rows.length > maxFiles ? rows.slice(0, maxFiles) : rows;

  const notices = [
    olderSkipped ? `${olderSkipped} older` : "",
    largeSkipped ? `${largeSkipped} over-size` : "",
    countSkipped ? `${countSkipped} over-count` : "",
    missingSkipped ? `${missingSkipped} missing` : "",
  ].filter(Boolean);
  const notice = notices.length
    ? `Sync safety filter: selected ${selectedRows.length}/${sources.length}; skipped ${notices.join(", ")}.`
    : `Sync safety filter: selected ${selectedRows.length}/${sources.length}.`;
  if (notice !== lastSafetyFilterNotice) {
    console.log(notice);
    lastSafetyFilterNotice = notice;
  }

  return selectedRows.map((row) => row.source);
}

function isOpenClawTrajectoryPath(path: string): boolean {
  return /\.trajectory\.jsonl(?:\..+)?$/i.test(basename(path));
}

function openClawSourceKey(path: string): string {
  return join(
    dirname(path),
    basename(path)
      .replace(/\.gz$/i, "")
      .replace(/\.trajectory\.jsonl(?:\..+)?$/i, ".jsonl")
      .replace(/\.jsonl(?:\..+)?$/i, ".jsonl"),
  ).toLowerCase();
}

function preferOpenClawTranscriptSources(sources: TranscriptSource[]): TranscriptSource[] {
  const transcriptKeys = new Set(
    sources
      .filter((source) => !isOpenClawTrajectoryPath(source.path))
      .map((source) => openClawSourceKey(source.path)),
  );
  let skippedTrajectorySiblings = 0;
  const selected = sources.filter((source) => {
    if (
      isOpenClawTrajectoryPath(source.path) &&
      transcriptKeys.has(openClawSourceKey(source.path))
    ) {
      skippedTrajectorySiblings += 1;
      return false;
    }
    return true;
  });
  const notice = skippedTrajectorySiblings
    ? `OpenClaw source filter: skipped ${skippedTrajectorySiblings} trajectory sibling files because transcript files are present.`
    : "OpenClaw source filter: no duplicate trajectory siblings found.";
  if (notice !== lastOpenClawSourceNotice) {
    console.log(notice);
    lastOpenClawSourceNotice = notice;
  }
  return selected;
}

async function transcriptFiles(
  config: SyncConfig,
  options: SyncRunOptions,
): Promise<TranscriptSource[]> {
  const openclawFiles = await fg("agents/*/sessions/*.jsonl{,.*}", {
    cwd: config.openClawRoot,
    absolute: true,
    onlyFiles: true,
    followSymbolicLinks: false,
    ignore: TRANSCRIPT_IGNORE_PATTERNS,
  }).catch(() => []);
  const sources: TranscriptSource[] = preferOpenClawTranscriptSources(
    openclawFiles.map((path) => ({
      provider: "openclaw",
      path,
    })),
  );
  for (const root of config.codexRoots) {
    const titleBySessionId = await codexTitleIndex(root);
    const files = await fg(["sessions/**/*.jsonl", "archived_sessions/*.jsonl"], {
      cwd: root,
      absolute: true,
      onlyFiles: true,
      followSymbolicLinks: false,
      ignore: TRANSCRIPT_IGNORE_PATTERNS,
    }).catch(() => []);
    sources.push(
      ...files.map((path) => ({ provider: "codex" as const, path, titleBySessionId })),
    );
  }
  for (const root of config.claudeCodeRoots) {
    const files = await fg(["**/*.jsonl", "**/*.jsonl.*"], {
      cwd: root,
      absolute: true,
      onlyFiles: true,
      followSymbolicLinks: false,
      ignore: [
        ...TRANSCRIPT_IGNORE_PATTERNS,
        "**/*key*",
        "**/*token*",
        "**/*cookie*",
        "**/*credential*",
      ],
    }).catch(() => []);
    sources.push(...files.map((path) => ({ provider: "claude_code" as const, path })));
  }
  for (const root of config.grokBuildRoots) {
    const files = await fg("sessions/*/*/updates.jsonl", {
      cwd: root, absolute: true, onlyFiles: true, followSymbolicLinks: false,
      ignore: TRANSCRIPT_IGNORE_PATTERNS,
    }).catch(() => []);
    sources.push(...files.map((path) => ({ provider: "grok_build" as const, path })));
  }
  for (const root of config.antigravityRoots) {
    const files = await fg("conversations/*.db", {
      cwd: root, absolute: true, onlyFiles: true, followSymbolicLinks: false,
    }).catch(() => []);
    sources.push(...files.map(path => ({ provider: "antigravity" as const, path })));
  }
  const allowedSource = createTranscriptPathFilter(config);
  return filterTranscriptFiles(sources.filter((source) => allowedSource(source.provider, source.path)), options);
}

async function reconcileCodexHistoryLineage(config: SyncConfig, state: SyncState): Promise<void> {
  if (state.codexHistoryLineageVersion === 1 || !config.codexRoots.length) return;
  const scan = await scanCodexHistoryLineage(config.codexRoots);
  if (scan.conflicts.length) throw new Error(`Conflicting Codex history metadata for ${scan.conflicts.length} sessions`);
  const result = await uploadCodexHistoryLineage({ ...config, relations: scan.relations });
  if (result.rejected) throw new Error(`Codex history lineage rejected ${result.rejected} cyclic relations`);
  state.codexHistoryLineageVersion = 1;
  await stateStore.save({ metadata: { codexHistoryLineageVersion: 1 } });
  console.log(`Codex history lineage: checked ${scan.files} files without age/size/count limits; updated ${result.updated}, unchanged ${result.unchanged}, not archived ${result.notFound}.`);
}

async function reconcileHistoryWorkingDirectories(config: SyncConfig, state: SyncState): Promise<void> {
  const roots = JSON.stringify({ version: 1, codex: [...config.codexRoots].sort(), claude: [...config.claudeCodeRoots].sort() });
  if (state.workingDirectoryHistoryRoots === roots || (!config.codexRoots.length && !config.claudeCodeRoots.length)) return;
  const scan = await scanHistoryWorkingDirectories(config);
  if (!scan.directories.length) return;
  const result = await uploadHistoryWorkingDirectories({ ...config, directories: scan.directories });
  const updates: Record<string, LocalFileState> = {};
  for (const file of scan.files) {
    const previous = state.files[file.path];
    if (typeof previous === "object" && file.workingDirectory && file.workingDirectory !== previous.workingDirectory) {
      previous.workingDirectory = file.workingDirectory;
      updates[file.path] = previous;
    }
  }
  state.workingDirectoryHistoryRoots = roots;
  await stateStore.save({ metadata: { workingDirectoryHistoryRoots: roots }, files: updates });
  console.log(`Working directory history: checked ${scan.files.length} files without age/size/count limits; updated ${result.updated}, unchanged ${result.unchanged}, not archived ${result.notFound}, conflicts ${scan.conflicts.length + result.rejected}.`);
}

type AttachmentSummary = { checked: number; verified: number; skipped: number; pending: number };

// The transcript cursor remains authoritative. Revisit acknowledged Codex files
// independently of the normal age/count filter, never sending old chat bodies.
function createCodexAttachmentScan(config: SyncConfig, options: SyncRunOptions) {
  const collect = createAttachmentUploader(config, options.delayMs);
  const allowed = createTranscriptPathFilter(config);
  return async (state: SyncState, paths?: Set<string>, budgetMs = Infinity) => {
    if (!config.codexAttachments || !config.codexRoots.length) return;
    const since = sixMonthsAgo(new Date());
    const deadline = Date.now() + budgetMs;
    const summary: AttachmentSummary = { checked: 0, verified: 0, skipped: 0, pending: 0 };
    const candidates = Object.values(state.files).filter((f): f is LocalFileState =>
      typeof f === "object" && f.source === "codex" && !f.lastSkippedReason && f.modifiedAt >= since &&
      (!paths || paths.has(f.filePath)) && allowed("codex", f.filePath) &&
      (f.attachments?.formatVersion !== ATTACHMENT_FORMAT_VERSION || f.attachments.offset < f.readOffset ||
        f.attachments.pending.some(ref => !ref.retryAt || ref.retryAt <= Date.now())));
    for (const file of candidates.sort((a, b) => b.modifiedAt - a.modifiedAt)) {
      if (Date.now() >= deadline) break;
      const { filePath, sessionId, revisionId, attachments } = file;
      if (!sessionId || !revisionId || state.files[filePath] !== file) continue;
      try {
        const info = await lstat(filePath);
        if (!info.isFile() || info.isSymbolicLink() || info.size < file.readOffset ||
            (file.fileIdentity && file.fileIdentity !== fileIdentity(info)) ||
            (file.cursorAnchor || file.fullFileHash ? !await matchesSavedCursor(filePath, file)
              : info.size !== file.fileSize || info.mtimeMs !== file.modifiedAt)) continue;
        const verified = attachments?.verified ?? 0, skipped = attachments?.skipped ?? 0;
        file.attachments = await collect(filePath, { ...file, sessionId, revisionId }, attachments, since);
        summary.checked++;
        summary.verified += file.attachments.verified - verified;
        summary.skipped += file.attachments.skipped - skipped;
        summary.pending += file.attachments.pending.length;
        await stateStore.save({ files: { [filePath]: file } });
      } catch (error) {
        if (error instanceof AuthenticationRevoked) throw error;
        summary.skipped++;
      }
    }
    if (summary.checked || summary.skipped) {
      console.log(`Codex 附件：检查 ${summary.checked} 份记录，核验 ${summary.verified} 件，跳过 ${summary.skipped} 项，待重试 ${summary.pending} 件`);
      return summary;
    }
    return undefined;
  };
}

async function run(args: string[]): Promise<void> {
  const config = await loadConfig();
  const state = await stateStore.load() as SyncState;
  const desktop = process.env.CHATARCHIVE_DESKTOP === "1";
  if (desktop && state.legacyDesktopDeviceId === undefined) {
    // Pre-desktop checkpoints have receipts but no owner. Bind them once to
    // the existing profile. A fresh pairing explicitly excludes those rows.
    state.legacyDesktopDeviceId = config.deviceId;
    await stateStore.save({ metadata: { legacyDesktopDeviceId: config.deviceId } });
  }
  const options = parseSyncOptions(args);
  const submit = createCaptureUploader(config, options.delayMs);
  const scanAttachments = createCodexAttachmentScan(config, options);
  // Signal the desktop only after configuration and persisted progress load.
  if (desktop) process.stdout.write("R");
  await logVersionHandshake(config.serverUrl);
  console.log(formatLimitSummary(options));
  let stopping = false;
  const windowsUpdate = supervisedWindowsUpdate(process.argv[1]);
  const review = windowsUpdate && config.codexAttachments && config.codexRoots.length
    ? createCodexReview(config, process.argv[1]!, options.delayMs) : undefined;
  const lookup = createSourceLookup(config);
  const pending = new Set<string>();
  const pendingAntigravitySummaries = new Set<string>();
  let fullScan = !options.skipInitialScan;
  let previousSourceCount = Object.keys(state.files).length;
  const scan = createCoalescedRunner(async () => {
    if (stopping) return;
    const all = fullScan;
    fullScan = false;
    const paths = [...pending];
    pending.clear();
    const summaryRoots = [...pendingAntigravitySummaries];
    pendingAntigravitySummaries.clear();
    try {
      let sources: TranscriptSource[];
      if (all) {
        await reconcileCodexHistoryLineage(config, state).catch(warnRecoverableError);
        await reconcileHistoryWorkingDirectories(config, state).catch(warnRecoverableError);
        sources = await transcriptFiles(config, options);
        previousSourceCount = sources.length;
        const removed = await pruneMissingFiles(state.files);
        if (Object.keys(removed).length) await stateStore.save({ files: removed });
      } else {
        const candidates: TranscriptSource[] = [];
        for (const root of summaryRoots) paths.push(...await fg("conversations/*.db", {
          cwd: root, absolute: true, onlyFiles: true, followSymbolicLinks: false,
        }));
        for (const path of new Set(paths)) {
          const source = lookup(path);
          if (!source || (source.provider === "codex" && basename(path) === "session_index.jsonl")) continue;
          try { await lstat(path); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            if (Object.hasOwn(state.files, path)) {
              delete state.files[path]; await saveFileProgress(state, path);
            }
            continue;
          }
          if (source.provider === "openclaw" && isOpenClawTrajectoryPath(path)) {
            const siblings = await readdir(dirname(path));
            if (siblings.some(name => !isOpenClawTrajectoryPath(name) && lookup(join(dirname(path), name)) &&
                openClawSourceKey(join(dirname(path), name)) === openClawSourceKey(path))) continue;
          }
          candidates.push({ path, provider: source.provider, ...(source.provider === "codex"
            ? { titleBySessionId: await codexTitleIndex(source.root) } : {}) });
        }
        sources = await filterTranscriptFiles(candidates, options);
      }
      let lastError: { at: string; code: string } | undefined;
      for (const source of sources) {
        try {
          await upload(source, submit, state, options);
        } catch (error) {
          if (error instanceof AuthenticationRevoked) throw error;
          const code = error instanceof CaptureUploadError && error.status
            ? `HTTP_${error.status}`
            : "SYNC_FAILED";
          lastError = { at: new Date().toISOString(), code };
          console.error(`sync failed for ${source.provider}:${source.path}:\n${formatError(error)}`);
        }
      }
      const trackedFiles = all ? previousSourceCount : Object.keys(state.files).length;
      const skippedFiles = Object.values(state.files).filter(
        (value) => typeof value === "object" && Boolean(value.lastSkippedReason),
      ).length;
      const codexFiles = await scanAttachments(state, all ? undefined : new Set(paths), all ? 25_000 : 5_000);
      let codexReview: ReviewCursor | undefined;
      if (all && review) {
        try {
          codexReview = await review(state.codexReview, codexFiles?.verified ? 20_000 : 45_000);
          if (codexReview) {
            state.codexReview = codexReview;
            await stateStore.save({ metadata: { codexReview } });
          }
        } catch (error) {
          if (error instanceof AuthenticationRevoked) throw error;
          console.warn("历史附件检查暂缓，将在后台重试。");
        }
      }
      await stateStore.compact(trackedFiles, all);
      const route = await sendHeartbeat({ config, state, trackedFiles, skippedFiles, codexFiles, codexReview, ...(lastError ? { lastError } : {}) })
        .catch(warnRecoverableError);
      const connected = Boolean(route);
      const report = { trackedFiles, skippedFiles, lastSync: latestSuccessfulSyncAt(state), lastError: lastError?.code };
      if (desktop) {
        const indexes = new Map(await Promise.all(config.codexRoots.map(async root =>
          [resolve(root), await codexTitleIndex(root)] as const)));
        await atomicJson(join(dirname(configPath), "desktop-status.json"), {
          ...report, checkedAt: new Date().toISOString(), connected, route, pid: process.pid, deviceId: config.deviceId,
          recentConversations: await recentConversations(state.files, config.deviceId, state.legacyDesktopDeviceId, lookup, indexes),
          sources: ["OpenClaw", config.codexRoots.length && "Codex",
            config.claudeCodeRoots.length && "Claude Code", config.grokBuildRoots.length && "Grok Build",
            config.antigravityRoots.length && "Antigravity"].filter(Boolean),
        });
      } else await writeSyncStatus(configPath, { ...report, connected });
      if (windowsUpdate) {
        // Persist the current scan before asking the launcher to switch binaries.
        await windowsUpdate.reportReady().catch(warnRecoverableError);
        if (await windowsUpdate.check(config, SYNC_AGENT_VERSION).catch(error => {
          console.warn(`Windows sync update deferred: ${formatError(error)}`);
          return false;
        })) {
          await shutdown();
          process.exitCode = WINDOWS_SYNC_RESTART_CODE;
        }
      }
    } catch (error) {
      if (error instanceof AuthenticationRevoked) stopping = true;
      throw error;
    }
  });
  const watcher = await createTranscriptWatcher(config);
  let timer: ReturnType<typeof setInterval> | undefined;
  const shutdown = async () => {
    stopping = true;
    clearInterval(timer);
    await watcher.close();
  };
  let ready = false;
  const scanInBackground = () => {
    void scan().catch(async (error: unknown) => {
      if (error instanceof AuthenticationRevoked) {
        await shutdown();
        reportAuthenticationRevoked(error);
      } else {
        console.error(formatError(error));
      }
    });
  };
  const onFile = (path: string) => {
    const source = lookup(path);
    if (source?.provider === "antigravity") {
      if (/^conversation_summaries\.db(?:-wal|-journal)?$/.test(basename(path))) pendingAntigravitySummaries.add(source.root);
      else pending.add(resolve(path.replace(/-(?:wal|journal)$/, "")).replaceAll("\\", "/"));
    } else pending.add(resolve(path).replaceAll("\\", "/"));
    if (ready) scanInBackground();
  };
  watcher.on("add", onFile).on("change", onFile).on("unlink", onFile);
  try {
    await new Promise<void>((resolve, reject) => {
      watcher.once("ready", resolve);
      watcher.once("error", reject);
    });
    ready = true;
    if (fullScan || pending.size || pendingAntigravitySummaries.size) await scan();
    else {
      console.log("Initial and periodic scans skipped; only future filesystem changes will be watched.");
      if (!desktop) await writeSyncStatus(configPath, { trackedFiles: previousSourceCount, skippedFiles: Object.values(state.files).filter(file => typeof file === "object" && file.lastSkippedReason).length, lastSync: latestSuccessfulSyncAt(state) });
      await windowsUpdate?.reportReady().catch(warnRecoverableError);
    }
  } catch (error) { await shutdown(); throw error; }
  if (stopping) return;
  watcher.on("error", (error) => console.error(`Transcript watcher failed: ${formatError(error)}`));
  if (!options.skipInitialScan) timer = setInterval(() => { fullScan = true; scanInBackground(); }, config.scanSeconds * 1_000);
  process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
  if (!desktop) console.log(`Local sync status: ${statusPagePath(configPath)}`);
  console.log(
    `Local sync watching ${[config.openClawRoot, ...config.codexRoots, ...config.claudeCodeRoots, ...config.grokBuildRoots, ...config.antigravityRoots].join(", ")}`,
  );
}

async function rebuild(args: string[]): Promise<void> {
  const config = await loadConfig();
  const options = parseSyncOptions(args);
  const submit = createCaptureUploader(config, options.delayMs);
  const saved = await stateStore.load() as SyncState;
  const state: SyncState = options.resetState ? { files: {} } : saved;
  await reconcileCodexHistoryLineage(config, state).catch(warnRecoverableError);
  await reconcileHistoryWorkingDirectories(config, state).catch(warnRecoverableError);
  const files = await transcriptFiles(config, options);
  let failed = 0;
  await logVersionHandshake(config.serverUrl);
  console.log(formatLimitSummary(options));
  if (options.resetState) console.warn("State reset requested; all selected files will be evaluated again.");
  for (const source of files) {
    try {
      await upload(source, submit, state, options);
    } catch (error) {
      if (error instanceof AuthenticationRevoked) throw error;
      failed += 1;
      console.error(`sync failed for ${source.provider}:${source.path}:\n${formatError(error)}`);
    }
  }
  const removed = await pruneMissingFiles(state.files);
  if (options.resetState) for (const path of Object.keys(saved.files)) {
    if (!Object.hasOwn(state.files, path)) removed[path] = null;
  }
  if (Object.keys(removed).length) await stateStore.save({ files: removed });
  const codexFiles = await createCodexAttachmentScan(config, options)(state);
  await stateStore.compact(Object.keys(state.files).length, true);
  const skippedFiles = Object.values(state.files).filter(
    (value) => typeof value === "object" && Boolean(value.lastSkippedReason),
  ).length;
  await sendHeartbeat({
    config,
    state,
    trackedFiles: files.length,
    codexFiles,
    skippedFiles,
    ...(failed ? { lastError: { at: new Date().toISOString(), code: "SYNC_FAILED" } } : {}),
  }).catch(warnRecoverableError);
  await writeSyncStatus(configPath, { trackedFiles: files.length, skippedFiles, lastSync: latestSuccessfulSyncAt(state), lastError: failed ? "SYNC_FAILED" : undefined });
  console.log(
    `Rebuild completed from ${files.length} eligible transcript files${failed ? ` (${failed} failed)` : ""}`,
  );
}

function isDesktopOrigin(value: string) {
  const origin = value.trim().replace(/\/$/, "").toLowerCase();
  return origin === CHATARCHIVE_DIRECT_ORIGIN || origin === CHATARCHIVE_RELAY_ORIGIN;
}

function normalizedServerUrl(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "::1"].includes(url.hostname))
  ) {
    throw new Error("Remote ChatArchive servers must use HTTPS");
  }
  return url.origin;
}

async function logVersionHandshake(serverUrl: string): Promise<string | undefined> {
  console.log(`Local sync agent version: ${SYNC_AGENT_VERSION}`);
  try {
    const response = await fetchArchive(archiveOrigins(serverUrl), "/healthz", {
      headers: { Accept: "application/json" },
    }, { replay: true, timeoutMs: 5_000 });
    const payload = (await response.json().catch(() => null)) as {
      version?: unknown;
    } | null;
    const version =
      payload && typeof payload.version === "string" ? payload.version : "unknown";
    console.log(`ChatArchive server version: ${version} (${response.status})`);
    return response.ok ? version : undefined;
  } catch (error) {
    console.warn(
      `ChatArchive server version check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

async function pair(args: string[]): Promise<void> {
  const preserveConfig = hasFlag(args, "preserve-config");
  const previousRaw = preserveConfig
    ? parseJsonText(await readFile(configPath, "utf8")) as Record<string, unknown>
    : {};
  const previous = preserveConfig ? ConfigSchema.parse(previousRaw) : undefined;
  const optionValues = (name: string) =>
    args.flatMap((value, index) =>
      value === `--${name}` && args[index + 1] ? [args[index + 1]!] : [],
    );
  const desktop = process.env.CHATARCHIVE_DESKTOP === "1";
  if (desktop && previous && !isDesktopOrigin(previous.serverUrl)) throw new Error("Unsupported desktop sync profile");
  const serverUrl = desktop ? CHATARCHIVE_DIRECT_ORIGIN : optionValue(args, "server") ?? previous?.serverUrl;
  const code = optionValue(args, "code")?.trim();
  const openClawRoot = optionValue(args, "openclaw-root") ?? previous?.openClawRoot ?? join(homedir(), ".openclaw");
  const requestedCodexRoots = [
    ...optionValues("codex-root"),
    ...(args.includes("--with-codex") ? [join(homedir(), ".codex")] : []),
  ];
  const requestedClaudeCodeRoots = [
    ...optionValues("claude-code-root"),
    ...(args.includes("--with-claude-code")
      ? [join(homedir(), ".claude"), join(homedir(), ".config", "claude")]
      : []),
  ];
  const codexRoots = requestedCodexRoots.length ? requestedCodexRoots : previous?.codexRoots ?? await presentRoots([join(homedir(), ".codex")]);
  const claudeCodeRoots = requestedClaudeCodeRoots.length ? requestedClaudeCodeRoots : previous?.claudeCodeRoots ?? await defaultClaudeCodeRoots();
  const requestedGrokBuildRoots = [
    ...optionValues("grok-build-root"),
    ...(args.includes("--with-grok-build") ? [process.env.GROK_HOME ?? join(homedir(), ".grok")] : []),
  ];
  const grokBuildRoots = requestedGrokBuildRoots.length ? requestedGrokBuildRoots : previous?.grokBuildRoots ?? await presentRoots([process.env.GROK_HOME ?? join(homedir(), ".grok")]);
  const requestedAntigravityRoots = [
    ...optionValues("antigravity-root"),
    ...(args.includes("--with-antigravity") ? [join(homedir(), ".gemini", "antigravity")] : []),
  ];
  const antigravityRoots = requestedAntigravityRoots.length ? requestedAntigravityRoots : previous?.antigravityRoots ??
    await presentRoots([process.env.CHATARCHIVE_ANTIGRAVITY_ROOT ?? join(homedir(), ".gemini", "antigravity")]);
  if (!serverUrl || !code) {
    throw new Error(
      "Use a local sync agent pairing code from the Devices page. Usage: pair --server https://chatarchive.example.com --code ABCD1234 [--openclaw-root /path/to/.openclaw] [--with-codex | --codex-root /path/to/.codex]",
    );
  }
  const normalizedUrl = normalizedServerUrl(serverUrl);
  const version = await logVersionHandshake(normalizedUrl);
  // The hosted 2.8 deployment issues codes for the former device kind.
  // Choose before claiming so the single-use code is never posted twice.
  const kind = desktop && /^V2\.8\.\d$/.test(version ?? "") ? "openclaw_sync" : "local_sync";
  const response = await fetchArchive(archiveOrigins(normalizedUrl), "/api/v1/devices/claim", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, kind }),
  }, { timeoutMs: 15_000 });
  const payload = (await response.json()) as {
    deviceId?: string;
    token?: string;
    error?: string;
  };
  if (!response.ok || !payload.deviceId || !payload.token) {
    throw new Error(payload.error ?? "Pairing failed");
  }
  const nextConfig = {
    ...previousRaw,
    serverUrl: normalizedUrl,
    deviceId: payload.deviceId,
    deviceToken: payload.token,
    openClawRoot,
    codexRoots,
    claudeCodeRoots,
    ...(!preserveConfig || requestedGrokBuildRoots.length || "grokBuildRoots" in previousRaw ? { grokBuildRoots } : {}),
    ...(!preserveConfig || requestedAntigravityRoots.length || "antigravityRoots" in previousRaw ? { antigravityRoots } : {}),
    scanSeconds: previous?.scanSeconds ?? 60,
  };
  ConfigSchema.parse(nextConfig);
  if (desktop) await stateStore.save({ metadata: { legacyDesktopDeviceId: "" } });
  await atomicJson(configPath, nextConfig);
  console.log(`Paired device ${payload.deviceId}; config written to ${configPath}`);
}

function printUsage(): void {
  console.log(`知言归藏 ChatArchive 本地同步 ${SYNC_AGENT_VERSION}

Usage:
  chatarchive-sync pair --server https://chatarchive.example.com --code ABCD1234 [--openclaw-root /path/to/.openclaw] [--with-codex | --codex-root /path/to/.codex] [--with-grok-build | --grok-build-root /path/to/.grok] [--with-antigravity | --antigravity-root /path/to/.gemini/antigravity]
  chatarchive-sync pair --preserve-config --code ABCD1234
  chatarchive-sync ensure-claude-root
  chatarchive-sync status
  chatarchive-sync upload-attachments --manifest ./manifest.json [--dry-run]
  chatarchive-sync run [--recent-days 14] [--skip-initial-scan]
  chatarchive-sync rebuild [--recent-days 14] [--max-files 500]
  chatarchive-sync rebuild --recent-days 0 --max-files 0
  chatarchive-sync full-rebuild
  chatarchive-sync connect --server https://chatarchive.example.com --key-id ak_... --secret ... [--no-encrypt] [--dry-run]
  chatarchive-sync query <search|projects|context|knowledge|code|conversation|reports> ...
  chatarchive-sync mcp-init --server https://chatarchive.example.com --key-id ak_... --secret ... [--no-encrypt]
  chatarchive-sync mcp
  chatarchive-sync export-wiki --out /path/to/obsidian-vault [--project <projectId>]
`);
}

async function initMcpBridge(args: string[]): Promise<void> {
  const serverUrl = optionValue(args, "server") ?? "";
  const keyId = optionValue(args, "key-id");
  const signingSecret = optionValue(args, "secret");
  const token = optionValue(args, "token");
  const encryptResponse = !args.includes("--no-encrypt");
  if (!serverUrl || ((!keyId || !signingSecret) && !token)) {
    throw new Error(
      "用法：chatarchive-sync mcp-init --server https://chatarchive.example.com --key-id ak_... --secret ... [--no-encrypt]",
    );
  }
  const target = defaultMcpBridgeConfigPath();
  await saveMcpBridgeConfig(
    {
      serverUrl,
      ...(keyId ? { keyId } : {}),
      ...(signingSecret ? { signingSecret } : {}),
      ...(token ? { token } : {}),
      encryptResponse,
    },
    target,
  );
  console.log(`MCP 桥接配置已保存至 ${target}（响应加密${encryptResponse ? "已开启" : "已关闭"}）`);
}

async function main(): Promise<void> {
  const [, , command = "run", ...args] = process.argv;
  if (command === "desktop-entry" && process.env.CHATARCHIVE_DESKTOP === "1") {
    const origin = await availableChatArchiveOrigin();
    if (origin) process.stdout.write(origin);
    else process.exitCode = 1;
    return;
  }
  if (command === "help" || command === "--help" || command === "-h") {
    printUsage();
  } else if (command === "version" || command === "--version" || command === "-v") {
    console.log(SYNC_AGENT_VERSION);
  } else if (command === "pair") {
    await pair(args);
  } else if (command === "ensure-claude-root") {
    await ensureClaudeCodeRoots();
  } else if (command === "upload-attachments") {
    const manifest = optionValue(args, "manifest");
    if (!manifest) throw new Error("请用 --manifest 指定附件清单文件");
    await uploadAttachments(manifest, args.includes("--dry-run") ? undefined : await loadConfig());
  } else if (command === "status") {
    console.log(statusPagePath(configPath));
  } else if (command === "run") {
    await run(args);
  } else if (command === "rebuild") {
    await rebuild(args);
  } else if (command === "full-rebuild") {
    await rebuild(["--full", "--reset-state", ...args]);
  } else if (command === "mcp-init") {
    await initMcpBridge(args);
  } else if (command === "connect") {
    const serverUrl = optionValue(args, "server") ?? "";
    const keyId = optionValue(args, "key-id");
    const signingSecret = optionValue(args, "secret");
    const token = optionValue(args, "token");
    const encryptResponse = !args.includes("--no-encrypt");
    const dryRun = args.includes("--dry-run");
    if (!serverUrl || ((!keyId || !signingSecret) && !token)) {
      throw new Error(
        "用法：chatarchive-sync connect --server https://chatarchive.example.com --key-id ak_... --secret ... [--no-encrypt] [--dry-run]",
      );
    }
    const result = await connectLocalAiClients({
      serverUrl,
      keyId,
      signingSecret,
      token,
      encryptResponse,
      dryRun,
    });
    console.log(`${dryRun ? "凭证将保存到" : "凭证已保存到"}：${result.configPath}`);
    for (const skill of result.skillsInstalled) console.log(`${dryRun ? "将安装技能" : "已安装技能"}：${skill}`);
    for (const client of result.mcpConfigured) console.log(`${dryRun ? "将配置 MCP" : "已配置 MCP"}：${client}`);
    for (const client of result.skipped) console.log(`已跳过：${client}`);
    console.log(CHATARCHIVE_REPLY_LANGUAGE);
  } else if (command === "query") {
    const result = await runQueryCommand(args);
    console.log(JSON.stringify(result, null, 2));
  } else if (command === "mcp") {
    await runMcpStdioServer();
  } else if (command === "export-wiki") {
    const outDir = optionValue(args, "out");
    const projectId = optionValue(args, "project");
    if (!outDir?.trim() || outDir.startsWith("--") || (args.includes("--project") && !projectId) || projectId === "") {
      throw new Error("Usage: chatarchive-sync export-wiki --out /path/to/obsidian-vault [--project <projectId>]");
    }
    const summary = await exportWikiToDirectory({ outDir, projectId });
    console.log(`Exported ${summary.projectsExported} projects and ${summary.reportsExported} reports to ${summary.outDir}`);
  } else {
    throw new Error(`Unknown command: ${command}`);
  }
}

main().catch((error: unknown) => {
  if (error instanceof AuthenticationRevoked) {
    reportAuthenticationRevoked(error);
    return;
  }
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
