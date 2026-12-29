import { createHash } from "node:crypto";
import { basename } from "node:path";
import { claudePromptExcerpt, WorkingDirectorySchema } from "@chatarchive/contracts";
import type {
  CaptureDeltaV1,
  CaptureMessage,
  CaptureSnapshotV1,
  CaptureTriggerReason,
  MessageRole,
  MessageSegment,
  TokenUsage,
} from "@chatarchive/contracts";

const CODEX_TOOL_ARGUMENT_LIMIT = 1_200;
const CODEX_TOOL_OUTPUT_LIMIT = 600;
const CODEX_TOOL_BUDGET_BYTES = 10 * 1024 * 1024;
const TOOL_JSON_DEPTH_LIMIT = 6;
const TOOL_JSON_ARRAY_LIMIT = 40;
const TOOL_JSON_OBJECT_KEY_LIMIT = 80;
const TOOL_JSON_STRING_LIMIT = 2_000;
const OPENCLAW_ADAPTER_VERSION = "openclaw-jsonl-v3";
const CODEX_ADAPTER_VERSION = "codex-jsonl-v6";
export const CLAUDE_CODE_ADAPTER_VERSION = "claude-code-jsonl-v5";
const ANSI_ESCAPE_PATTERN = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const UNSUPPORTED_CONTROL_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export class EmptyOpenClawTranscriptError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super("OpenClaw transcript contains no textual messages");
    this.name = "EmptyOpenClawTranscriptError";
    this.sessionId = sessionId;
  }
}

export class MissingCodexUserMessagesError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super("Codex transcript contains no textual user messages");
    this.name = "MissingCodexUserMessagesError";
    this.sessionId = sessionId;
  }
}

export class IncompleteClaudeCodeDeltaError extends Error {
  readonly malformedLineNumbers: number[];

  constructor(malformedLineNumbers: number[]) {
    super(`${malformedJsonlReason(malformedLineNumbers)}; a full transcript import is required`);
    this.name = "IncompleteClaudeCodeDeltaError";
    this.malformedLineNumbers = [...malformedLineNumbers];
  }
}

function malformedJsonlReason(lineNumbers: number[]): string {
  const sample = lineNumbers.slice(0, 10).join(", ");
  const remaining = lineNumbers.length > 10 ? `, and ${lineNumbers.length - 10} more` : "";
  return `Transcript contains ${lineNumbers.length} malformed JSONL record${lineNumbers.length === 1 ? "" : "s"} at line${lineNumbers.length === 1 ? "" : "s"} ${sample}${remaining}`;
}

function omitted(label: string, detail?: string): string {
  return `[omitted ${label}${detail ? `: ${detail}` : ""}]`;
}

function sanitizeTranscriptText(value: string): string {
  return value
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(UNSUPPORTED_CONTROL_PATTERN, "");
}

function looksLikeEncodedBlob(value: string): boolean {
  const trimmed = value.trim();
  return (
    /^data:image\//i.test(trimmed) ||
    /^data:application\/octet-stream/i.test(trimmed) ||
    (trimmed.length > 4_096 &&
      /^[A-Za-z0-9+/=_-]+$/.test(trimmed) &&
      !/\s/.test(trimmed))
  );
}

function trimForTool(value: string, maxLength = TOOL_JSON_STRING_LIMIT): string {
  const sanitized = sanitizeTranscriptText(value);
  if (looksLikeEncodedBlob(sanitized)) {
    return omitted("encoded or binary content", `${sanitized.length} chars`);
  }
  return sanitized.length > maxLength
    ? `${sanitized.slice(0, maxLength)}\n[truncated ${sanitized.length - maxLength} chars]`
    : sanitized;
}

function text(value: unknown): string {
  if (typeof value === "string") return trimForTool(value, 200_000).trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (item && typeof item === "object") {
          const record = item as Record<string, unknown>;
          if (
            record.type === "image" ||
            record.type === "image_url" ||
            record.type === "input_image"
          ) {
            return "";
          }
          return text(
            record.text ??
              record.content ??
              record.output ??
              record.result ??
              record.parts ??
              "",
          );
        }
        return text(item);
      })
      .filter(Boolean)
      .join("\n");
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return text(
      record.text ??
        record.content ??
        record.output ??
        record.result ??
        record.parts ??
        "",
    );
  }
  return "";
}

function nonnegativeInteger(...values: unknown[]): number {
  for (const value of values) {
    const parsed =
      typeof value === "number"
        ? value
        : typeof value === "string" && value.trim()
          ? Number(value)
          : Number.NaN;
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsed));
    }
  }
  return 0;
}

function normalizedTokenUsage(
  value: unknown,
  scope: TokenUsage["scope"],
): TokenUsage | null {
  if (!value || typeof value !== "object") return null;
  const usage = value as Record<string, unknown>;
  const outputDetails =
    usage.output_tokens_details && typeof usage.output_tokens_details === "object"
      ? (usage.output_tokens_details as Record<string, unknown>)
      : undefined;
  const inputTokens = nonnegativeInteger(
    usage.inputTokens,
    usage.input_tokens,
    usage.promptTokens,
    usage.prompt_tokens,
    usage.input,
  );
  const cachedInputTokens = nonnegativeInteger(
    usage.cachedInputTokens,
    usage.cached_input_tokens,
    usage.cacheReadTokens,
    usage.cache_read_tokens,
    usage.cacheRead,
    usage.cache_read,
  );
  const cacheWriteInputTokens = nonnegativeInteger(
    usage.cacheWriteInputTokens,
    usage.cache_write_input_tokens,
    usage.cacheWriteTokens,
    usage.cache_write_tokens,
    usage.cacheWrite,
    usage.cache_write,
  );
  const outputTokens = nonnegativeInteger(
    usage.outputTokens,
    usage.output_tokens,
    usage.completionTokens,
    usage.completion_tokens,
    usage.output,
  );
  const reasoningOutputTokens = nonnegativeInteger(
    usage.reasoningOutputTokens,
    usage.reasoning_output_tokens,
    usage.reasoningTokens,
    usage.reasoning_tokens,
    outputDetails?.reasoning_tokens,
  );
  const reportedTotal = nonnegativeInteger(
    usage.totalTokens,
    usage.total_tokens,
    usage.total,
  );
  const totalTokens =
    reportedTotal ||
    inputTokens + cachedInputTokens + cacheWriteInputTokens + outputTokens;
  return {
    scope,
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

function addTokenUsage(
  left: TokenUsage | null,
  right: TokenUsage | null,
  scope: TokenUsage["scope"],
): TokenUsage | null {
  if (!left) return right ? { ...right, scope } : null;
  if (!right) return { ...left, scope };
  return {
    scope,
    inputTokens: left.inputTokens + right.inputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    cacheWriteInputTokens:
      left.cacheWriteInputTokens + right.cacheWriteInputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningOutputTokens:
      left.reasoningOutputTokens + right.reasoningOutputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

function openClawTokenUsage(
  records: Array<Record<string, unknown>>,
  scope: TokenUsage["scope"],
): TokenUsage | null {
  let result: TokenUsage | null = null;
  for (const record of records) {
    const nested =
      record.message && typeof record.message === "object"
        ? (record.message as Record<string, unknown>)
        : record;
    result = addTokenUsage(
      result,
      normalizedTokenUsage(nested.usage ?? record.usage, "incremental"),
      scope,
    );
  }
  return result;
}

function codexTokenUsage(
  records: Array<Record<string, unknown>>,
): TokenUsage | null {
  let latest: TokenUsage | null = null;
  for (const record of records) {
    if (record.type !== "event_msg") continue;
    const payload =
      record.payload && typeof record.payload === "object"
        ? (record.payload as Record<string, unknown>)
        : undefined;
    if (payload?.type !== "token_count") continue;
    const info =
      payload.info && typeof payload.info === "object"
        ? (payload.info as Record<string, unknown>)
        : undefined;
    latest =
      normalizedTokenUsage(info?.total_token_usage, "cumulative") ?? latest;
  }
  return latest;
}

function structuredContentSegments(value: unknown): {
  text: string;
  reasoning: string;
  tool: string;
} {
  if (!Array.isArray(value)) {
    return { text: text(value), reasoning: "", tool: "" };
  }
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolParts: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") {
      const content = text(item);
      if (content) textParts.push(content);
      continue;
    }
    const record = item as Record<string, unknown>;
    const type = String(record.type ?? "").toLowerCase();
    if (["thinking", "reasoning", "analysis"].includes(type)) {
      const content = text(
        record.thinking ?? record.reasoning ?? record.text ?? record.content,
      );
      if (content) reasoningParts.push(content);
      continue;
    }
    if (
      ["toolcall", "tool_call", "tooluse", "tool_use", "toolresult", "tool_result"].includes(
        type,
      )
    ) {
      const content = [
        text(record.name) && `tool: ${text(record.name)}`,
        text(record.input ?? record.arguments),
        text(record.result ?? record.output ?? record.content),
      ]
        .filter(Boolean)
        .join("\n");
      if (content) toolParts.push(content);
      continue;
    }
    const content = text(
      record.text ?? record.content ?? record.output ?? record.result,
    );
    if (content) textParts.push(content);
  }
  return {
    text: textParts.join("\n"),
    reasoning: reasoningParts.join("\n"),
    tool: toolParts.join("\n"),
  };
}

function normalizeRole(value: unknown, type: unknown): MessageRole {
  const candidate = `${typeof value === "string" ? value : ""} ${typeof type === "string" ? type : ""}`.toLowerCase();
  if (/\b(user|human|input)\b/.test(candidate)) return "user";
  if (/\b(assistant|model|agent|output)\b/.test(candidate)) return "assistant";
  if (/(^|[\s_-])(tool|function)([\s_-]|$)|\b(toolresult|tooluse|toolcall)\b/.test(candidate)) return "tool";
  if (/\b(system)\b/.test(candidate)) return "system";
  return "unknown";
}

function normalizedSegmentContent(type: string, content: string): string {
  return type === "code" ? content : content.replace(/\r\n/g, "\n").trim();
}

export function captureMessageFingerprint(message: {
  externalMessageId?: string | undefined;
  role: MessageRole;
  segments: CaptureMessage["segments"];
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        externalMessageId: message.externalMessageId ?? null,
        role: message.role,
        segments: message.segments.map((segment) => ({
          type: segment.type,
          content: normalizedSegmentContent(segment.type, segment.content),
          href: segment.href ?? null,
          language: segment.language ?? null,
        })),
      }),
    )
    .digest("hex");
}

function isoDate(value: unknown): string | undefined {
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  if (typeof value === "number") {
    const date = new Date(value < 10_000_000_000 ? value * 1_000 : value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

function messageFromRecord(
  record: Record<string, unknown>,
  ordinal: number,
): CaptureMessage | null {
  const nested =
    record.message && typeof record.message === "object"
      ? (record.message as Record<string, unknown>)
      : record;
  const role = normalizeRole(
    nested.role ??
      (nested.author && typeof nested.author === "object"
        ? (nested.author as Record<string, unknown>).role
        : undefined),
    record.type ?? nested.type,
  );
  const segments: MessageSegment[] = [];
  const structured = structuredContentSegments(nested.content);
  const main = [structured.text, text(nested.text ?? nested.message)]
    .filter(Boolean)
    .join("\n");
  const reasoning = [
    structured.reasoning,
    text(nested.reasoning ?? nested.reasoning_content ?? record.reasoning),
  ]
    .filter(Boolean)
    .join("\n");
  const toolName = text(nested.toolName ?? nested.tool_name ?? record.toolName);
  const toolInput = text(nested.toolInput ?? nested.tool_input ?? record.toolInput);
  const toolResult = text(nested.toolResult ?? nested.tool_result ?? record.toolResult);
  if (main) segments.push({ type: "text", content: main });
  if (reasoning) segments.push({ type: "reasoning", content: reasoning });
  if (structured.tool || toolName || toolInput || toolResult) {
    segments.push({
      type: "tool_status",
      content: [structured.tool, toolName && `tool: ${toolName}`, toolInput, toolResult]
        .filter(Boolean)
        .join("\n"),
    });
  }
  if (!segments.length) return null;
  const externalId = nested.id ?? record.id ?? record.messageId;
  const model = nested.model ?? record.model;
  const createdAt = isoDate(
    nested.createdAt ?? nested.created_at ?? nested.timestamp ?? record.timestamp,
  );
  return {
    ordinal,
    role,
    ...(typeof externalId === "string" ? { externalMessageId: externalId } : {}),
    ...(typeof model === "string" ? { model } : {}),
    ...(createdAt ? { createdAt } : {}),
    segments,
  };
}

export function parseOpenClawJsonl(input: {
  path: string;
  content: string;
  capturedAt?: Date;
}): CaptureSnapshotV1 {
  const records: Array<Record<string, unknown>> = [];
  const lines = input.content.split(/\r?\n/);
  const lastNonEmptyLine = lines.reduce(
    (last, line, index) => (line.trim() ? index : last),
    -1,
  );
  let trailingPartial = false;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object") records.push(parsed as Record<string, unknown>);
    } catch {
      if (index === lastNonEmptyLine) {
        trailingPartial = true;
        continue;
      }
      throw new Error(`Malformed OpenClaw JSONL at line ${index + 1}`);
    }
  }
  const header = records[0] ?? {};
  const nestedSession =
    header.session && typeof header.session === "object"
      ? (header.session as Record<string, unknown>)
      : undefined;
  const sessionId = String(
    header.sessionId ??
      header.session_id ??
      header.id ??
      nestedSession?.id ??
      nestedSession?.sessionId ??
      basename(input.path).replace(/\.jsonl(?:\..+)?$/i, ""),
  );
  const messages = records
    .map((record, ordinal) => messageFromRecord(record, ordinal))
    .filter((message): message is CaptureMessage => Boolean(message))
    .map((message, ordinal) => ({ ...message, ordinal }));
  if (!messages.length) throw new EmptyOpenClawTranscriptError(sessionId);
  const tokenUsage = openClawTokenUsage(records, "cumulative");
  const fingerprint = createHash("sha256")
    .update(
      messages
        .map((message) => `${message.role}:${JSON.stringify(message.segments)}`)
        .join("\n"),
    )
    .digest("hex");
  return {
    schemaVersion: 1,
    provider: "openclaw",
    sessionId,
    branchFingerprint: fingerprint,
    title:
      typeof header.title === "string"
        ? header.title
        : `OpenClaw ${sessionId.slice(0, 12)}`,
    adapterVersion: OPENCLAW_ADAPTER_VERSION,
    capturedAt: (input.capturedAt ?? new Date()).toISOString(),
    captureMode: "import",
    triggerReason: "local_file_rewritten",
    ...(tokenUsage ? { tokenUsage } : {}),
    completeness: {
      status: trailingPartial ? "partial" : "complete",
      topReached: true,
      bottomReached: true,
      stable: !trailingPartial,
      ...(trailingPartial ? { reason: "Transcript ended with a partial JSONL record" } : {}),
    },
    messages,
  };
}

function jsonlRecords(content: string): {
  records: Array<Record<string, unknown>>;
  trailingPartial: boolean;
} {
  const records: Array<Record<string, unknown>> = [];
  const lines = content.split(/\r?\n/);
  const lastNonEmptyLine = lines.reduce(
    (last, line, index) => (line.trim() ? index : last),
    -1,
  );
  let trailingPartial = false;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object") records.push(parsed as Record<string, unknown>);
    } catch {
      if (index === lastNonEmptyLine) {
        trailingPartial = true;
        continue;
      }
      throw new Error(`Malformed JSONL at line ${index + 1}`);
    }
  }
  return { records, trailingPartial };
}

function tolerantJsonlRecords(content: string): {
  records: Array<Record<string, unknown>>;
  trailingPartial: boolean;
  malformedLineNumbers: number[];
} {
  const records: Array<Record<string, unknown>> = [];
  const malformedLineNumbers: number[] = [];
  const lines = content.split(/\r?\n/);
  const lastNonEmptyLine = lines.reduce(
    (last, line, index) => (line.trim() ? index : last),
    -1,
  );
  let trailingPartial = false;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object") records.push(parsed as Record<string, unknown>);
    } catch {
      if (index === lastNonEmptyLine) trailingPartial = true;
      else malformedLineNumbers.push(index + 1);
    }
  }
  return { records, trailingPartial, malformedLineNumbers };
}

function contentItemsText(value: unknown): string {
  if (!Array.isArray(value)) return text(value);
  return value
    .map((item) => {
      if (!item || typeof item !== "object") return text(item);
      const record = item as Record<string, unknown>;
      if (isCodexImage(record)) return "";
      return text(record.text ?? record.content ?? record.output ?? record.result ?? "");
    })
    .filter(Boolean)
    .join("\n");
}

function codexRole(value: unknown): MessageRole | null {
  if (value === "user") return "user";
  if (value === "assistant") return "assistant";
  if (value === "system") return "system";
  if (value === "tool") return "tool";
  return null;
}

function sanitizeToolJson(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") return trimForTool(value);
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return omitted("circular reference");
  if (depth >= TOOL_JSON_DEPTH_LIMIT) return omitted("deep object");
  seen.add(value);

  if (Array.isArray(value)) {
    return [
      ...value.slice(0, TOOL_JSON_ARRAY_LIMIT).map((item) =>
        sanitizeToolJson(item, depth + 1, seen),
      ),
      ...(value.length > TOOL_JSON_ARRAY_LIMIT
        ? [omitted("array items", `${value.length - TOOL_JSON_ARRAY_LIMIT} more`)]
        : []),
    ];
  }

  const result: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [key, item] of entries.slice(0, TOOL_JSON_OBJECT_KEY_LIMIT)) {
    const lowerKey = key.toLowerCase();
    if (
      lowerKey === "_meta" ||
      lowerKey.includes("metadata_passthrough") ||
      lowerKey.includes("screenshot") ||
      lowerKey.includes("base64") ||
      lowerKey.includes("blob")
    ) {
      result[key] = omitted(key);
      continue;
    }
    result[key] = sanitizeToolJson(item, depth + 1, seen);
  }
  if (entries.length > TOOL_JSON_OBJECT_KEY_LIMIT) {
    result.__omittedKeys = entries.length - TOOL_JSON_OBJECT_KEY_LIMIT;
  }
  return result;
}

function conciseJson(value: unknown, maxLength = CODEX_TOOL_OUTPUT_LIMIT): string {
  const content =
    typeof value === "string"
      ? trimForTool(value)
      : JSON.stringify(sanitizeToolJson(value), null, 2) ?? "";
  return content.length > maxLength
    ? `${content.slice(0, maxLength)}\n[truncated ${content.length - maxLength} chars]`
    : content;
}

function fitCodexMessages(messages: CaptureMessage[]): CaptureMessage[] {
  const output: CaptureMessage[] = [];
  let toolBytes = 0;
  let omittedToolMessages = 0;

  const flushOmitted = () => {
    if (!omittedToolMessages) return;
    output.push({
      ordinal: output.length,
      role: "tool",
      segments: [
        {
          type: "tool_status",
          content: omitted(
            "Codex tool messages to keep the import payload small",
            `${omittedToolMessages} messages`,
          ),
        },
      ],
    });
    omittedToolMessages = 0;
  };

  for (const message of messages) {
    if (message.role !== "tool") {
      flushOmitted();
      output.push(message);
      continue;
    }

    const size = Buffer.byteLength(JSON.stringify(message));
    if (toolBytes + size <= CODEX_TOOL_BUDGET_BYTES) {
      flushOmitted();
      output.push(message);
      toolBytes += size;
    } else {
      omittedToolMessages += 1;
    }
  }
  flushOmitted();

  return output.map((message, ordinal) => ({ ...message, ordinal }));
}

export function isCodexImage(item: unknown): item is { type: string; image_url?: unknown; url?: unknown } {
  return !!item && typeof item === "object" && "type" in item &&
    ["image", "image_url", "input_image", "output_image"].includes(String(item.type));
}

export function codexMessageFromPayload(
  payload: Record<string, unknown>,
  ordinal: number,
  timestamp: unknown,
): CaptureMessage | null {
  const type = payload.type;
  if (type === "message") {
    const role = codexRole(payload.role);
    if (!role) return null;
    const content = contentItemsText(payload.content).trim() ||
      ((role === "user" || role === "assistant") && Array.isArray(payload.content) && payload.content.some(isCodexImage)
        ? "[图片]" : "");
    if (!content) return null;
    return {
      ordinal,
      role,
      ...(isoDate(timestamp) ? { createdAt: isoDate(timestamp)! } : {}),
      segments: [{ type: "text", content }],
    };
  }

  if (type === "reasoning") {
    const content = contentItemsText(payload.summary ?? payload.content).trim();
    if (!content) return null;
    return {
      ordinal,
      role: "assistant",
      ...(isoDate(timestamp) ? { createdAt: isoDate(timestamp)! } : {}),
      segments: [{ type: "reasoning", content }],
    };
  }

  if (type === "function_call" || type === "custom_tool_call") {
    const name = text(payload.name || type);
    const input = conciseJson(
      payload.arguments ?? payload.input ?? "",
      CODEX_TOOL_ARGUMENT_LIMIT,
    );
    const content = [name && `tool: ${name}`, input].filter(Boolean).join("\n");
    if (!content.trim()) return null;
    return {
      ordinal,
      role: "tool",
      ...(isoDate(timestamp) ? { createdAt: isoDate(timestamp)! } : {}),
      segments: [{ type: "tool_status", content }],
    };
  }

  if (type === "function_call_output" || type === "custom_tool_call_output") {
    const output = conciseJson(payload.output ?? payload.result ?? "", CODEX_TOOL_OUTPUT_LIMIT);
    if (!output.trim()) return null;
    return {
      ordinal,
      role: "tool",
      ...(isoDate(timestamp) ? { createdAt: isoDate(timestamp)! } : {}),
      segments: [{ type: "tool_status", content: output }],
    };
  }

  return null;
}

export function codexParentSessionId(meta: unknown): string | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const record = meta as Record<string, unknown>;
  const source = record.source;
  if (!source || typeof source !== "object" || !("subagent" in source)) {
    return undefined;
  }
  const subagent = (source as Record<string, unknown>).subagent;
  if (!subagent || (typeof subagent !== "object" && typeof subagent !== "string")) {
    return undefined;
  }
  const subagentRecord = subagent && typeof subagent === "object"
    ? subagent as Record<string, unknown>
    : undefined;
  const spawn = subagentRecord?.thread_spawn;
  const spawnRecord = spawn && typeof spawn === "object"
    ? spawn as Record<string, unknown>
    : undefined;
  const parent = spawnRecord?.parent_thread_id ??
    subagentRecord?.parent_thread_id ?? record.parent_thread_id;
  if (
    typeof parent !== "string" || !parent.trim() || parent.length > 1_024 ||
    parent === record.id
  ) return undefined;
  return parent;
}

export function sourceWorkingDirectory(value: unknown): string | undefined {
  const parsed = WorkingDirectorySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

interface CodexFileInfo {
  path: string;
  capturedAt?: Date;
  titleBySessionId?: Record<string, string>;
}

/** Discard raw tool output as each line is parsed. Only archive-sized message
 * segments and the latest cumulative token counter survive this pass. */
export function createCodexAccumulator(input: CodexFileInfo) {
  let meta: Record<string, unknown> | undefined;
  let tokenUsage: TokenUsage | null = null;
  const pending: CaptureMessage[] = [];
  return {
    push(record: Record<string, unknown>) {
      if (!meta && record.type === "session_meta" && record.payload && typeof record.payload === "object") {
        meta = record.payload as Record<string, unknown>;
      } else if (record.type === "event_msg") {
        tokenUsage = codexTokenUsage([record]) ?? tokenUsage;
      } else if (record.type === "response_item") {
        const payload = record.payload && typeof record.payload === "object" ? record.payload as Record<string, unknown> : record;
        const message = codexMessageFromPayload(payload, pending.length, record.timestamp);
        if (message) pending.push(message);
      }
    },
    finish(trailingPartial = false): CaptureSnapshotV1 {
      const sessionId = String(
        meta?.id ?? basename(input.path).replace(/\.jsonl(?:\..+)?$/i, ""),
      );
      const parentSessionId = codexParentSessionId(meta);
      const cwd = sourceWorkingDirectory(meta?.cwd);
      const title =
        input.titleBySessionId?.[sessionId] ??
        (cwd ? `Codex ${basename(cwd)}` : `Codex ${sessionId.slice(0, 12)}`);
      const messages = fitCodexMessages(pending);
      const roleSet = new Set(messages.map((message) => message.role));
      if (!messages.length || !roleSet.has("user")) {
        throw new MissingCodexUserMessagesError(sessionId);
      }
      const hash = createHash("sha256");
      for (const message of messages) {
        if (message.ordinal) hash.update("\n");
        hash.update(`${message.role}:${JSON.stringify(message.segments)}`);
      }
      const fingerprint = hash.digest("hex");
      return {
        schemaVersion: 1,
        provider: "codex",
        sessionId,
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(cwd ? { workingDirectory: cwd } : {}),
        branchFingerprint: fingerprint,
        title,
        adapterVersion: CODEX_ADAPTER_VERSION,
        capturedAt: (input.capturedAt ?? new Date()).toISOString(),
        captureMode: "import",
        triggerReason: "local_file_rewritten",
        ...(tokenUsage ? { tokenUsage } : {}),
        completeness: {
          status: trailingPartial ? "partial" : "complete",
          topReached: true,
          bottomReached: true,
          stable: !trailingPartial,
          ...(trailingPartial ? { reason: "Transcript ended with a partial JSONL record" } : {}),
        },
        messages,
      };

    },
  };
}

export function parseCodexRecords(input: CodexFileInfo & { records: Array<Record<string, unknown>>; trailingPartial?: boolean }): CaptureSnapshotV1 {
  const reader = createCodexAccumulator(input);
  for (const record of input.records) reader.push(record);
  return reader.finish(input.trailingPartial);
}

export function parseCodexJsonl(input: {
  path: string;
  content: string;
  capturedAt?: Date;
  titleBySessionId?: Record<string, string>;
}): CaptureSnapshotV1 {
  const { records, trailingPartial } = jsonlRecords(input.content);
  return parseCodexRecords({ ...input, records, trailingPartial });
}

/** Native subagent files carry the parent's sessionId. Agent names are scoped to that parent. */
export function claudeTranscriptIdentity(path: string, recordedSessionId?: string) {
  const parts = path.replaceAll("\\", "/").split("/");
  const fileId = parts.at(-1)!.replace(/\.jsonl(?:\..+)?$/i, "");
  const parentSessionId = parts.at(-3);
  if (parentSessionId && parts.at(-2) === "subagents" && /^agent-[\w-]+$/.test(fileId)) {
    const sessionId = recordedSessionId && recordedSessionId !== parentSessionId
      ? recordedSessionId : `${parentSessionId}:${fileId}`;
    return { sessionId, parentSessionId };
  }
  return { sessionId: recordedSessionId ?? fileId };
}

function claudeMessageFromRecord(record: Record<string, unknown>, ordinal: number) {
  // A request blob caches model input, including copies of earlier messages.
  if (record.type === "api-request-blob") return null;
  const message = messageFromRecord(record, ordinal);
  // The model message id can span several streamed records with different blocks.
  if (message && typeof record.uuid === "string" && record.uuid) message.externalMessageId = record.uuid;
  return message;
}

function claudeNativeTitle(records: readonly Record<string, unknown>[], sessionId: string) {
  let custom: string | undefined;
  let automatic: string | undefined;
  let header: string | undefined;
  for (const record of records) {
    const owner = record.sessionId ?? record.session_id ?? record.conversationId ?? record.conversation_id;
    if (owner && owner !== sessionId) continue;
    const value = record.type === "custom-title" ? record.customTitle
      : record.type === "ai-title" ? record.aiTitle : owner === sessionId ? record.title : undefined;
    if (typeof value !== "string" || !value.trim()) continue;
    const title = value.trim().slice(0, 2048);
    if (record.type === "custom-title") custom = title;
    else if (record.type === "ai-title") automatic = title;
    else header = title;
  }
  return custom ?? automatic ?? header;
}

/** A full read resolves the latest rename against earlier user and automatic titles. */
export class ClaudeTitleChanged extends Error {}

export function parseClaudeCodeJsonl(input: {
  path: string;
  content: string;
  capturedAt?: Date;
}): CaptureSnapshotV1 {
  const { records, trailingPartial, malformedLineNumbers } = tolerantJsonlRecords(input.content);
  const incomplete = trailingPartial || malformedLineNumbers.length > 0;
  const reason = [
    ...(malformedLineNumbers.length ? [malformedJsonlReason(malformedLineNumbers)] : []),
    ...(trailingPartial ? ["Transcript ended with a partial JSONL record"] : []),
  ].join("; ");
  const header = records.find((record) =>
    record.sessionId || record.session_id || record.conversationId || record.conversation_id,
  ) ?? records.find((record) => record.uuid || record.id) ?? {};
  const recordedId = header.sessionId ?? header.session_id ?? header.conversationId ?? header.conversation_id;
  const identity = claudeTranscriptIdentity(input.path, typeof recordedId === "string" ? recordedId : undefined);
  const sessionId = !identity.parentSessionId && recordedId == null
    ? String(header.uuid ?? header.id ?? identity.sessionId) : identity.sessionId;
  const messages = records
    .map(claudeMessageFromRecord)
    .filter((message): message is CaptureMessage => Boolean(message))
    .map((message, ordinal) => ({ ...message, ordinal }));
  if (!messages.length) {
    throw new Error("Claude Code transcript contains no textual messages");
  }
  const fingerprint = createHash("sha256")
    .update(
      messages
        .map((message) => `${message.role}:${JSON.stringify(message.segments)}`)
        .join("\n"),
    )
    .digest("hex");
  const nativeTitle = claudeNativeTitle(records, sessionId);
  let excerpt: string | undefined;
  if (!nativeTitle) {
    for (const record of records) {
      if (record.isMeta || record.isCompactSummary) continue;
      if (record.type !== "user" && record.role !== "user") continue;
      const message = claudeMessageFromRecord(record, 0);
      excerpt = message?.segments.filter(segment => segment.type === "text")
        .map(segment => claudePromptExcerpt(segment.content)).find(Boolean);
      if (excerpt) break;
    }
  }
  const workingDirectory = records.map((record) => sourceWorkingDirectory(record.cwd)).find(Boolean);
  return {
    schemaVersion: 1,
    provider: "claude_code",
    sessionId,
    ...(identity.parentSessionId ? { parentSessionId: identity.parentSessionId } : {}),
    ...(workingDirectory ? { workingDirectory } : {}),
    branchFingerprint: fingerprint,
    title: nativeTitle ?? excerpt ?? `Claude Code ${sessionId.slice(0, 12)}`,
    ...(!nativeTitle && excerpt ? { titleSource: "first_user_message" as const } : {}),
    adapterVersion: CLAUDE_CODE_ADAPTER_VERSION,
    capturedAt: (input.capturedAt ?? new Date()).toISOString(),
    captureMode: "import",
    triggerReason: "local_file_rewritten",
    completeness: {
      status: incomplete ? "partial" : "complete",
      topReached: true,
      bottomReached: true,
      stable: !incomplete,
      ...(reason ? { reason } : {}),
    },
    messages,
  };
}

export function parseLocalJsonlDelta(input: {
  provider: "openclaw" | "codex" | "claude_code";
  path: string;
  content: string;
  capturedAt?: Date;
  triggerReason?: CaptureTriggerReason;
  includeSessionMetadata?: boolean;
  base: {
    revisionId?: string | undefined;
    baselineContentHash?: string | undefined;
    sessionId: string;
    title?: string | undefined;
    parentSessionId?: string | undefined;
    workingDirectory?: string | undefined;
    branchFingerprint: string;
    messageCount: number;
    lastMessageId?: string | undefined;
    lastMessageTextHash?: string | undefined;
  };
}): CaptureDeltaV1 | null {
  if (!input.base.baselineContentHash) return null;
  const parsed: ReturnType<typeof jsonlRecords> & { malformedLineNumbers?: number[] } = input.provider === "claude_code"
    ? tolerantJsonlRecords(input.content)
    : jsonlRecords(input.content);
  // Append captures cannot express partial completeness. Reimport the full file
  // so valid records are preserved and the server receives the missing-line evidence.
  if (parsed.malformedLineNumbers?.length) {
    throw new IncompleteClaudeCodeDeltaError(parsed.malformedLineNumbers);
  }
  if (parsed.trailingPartial) return null;
  if (input.provider === "claude_code") {
    const title = claudeNativeTitle(parsed.records, input.base.sessionId);
    if (title && title !== input.base.title) throw new ClaudeTitleChanged();
  }

  const messages = parsed.records
    .flatMap((record, sourceOrdinal) => {
      if (input.provider === "codex") {
        if (record.type !== "response_item") return [];
        const payload =
          record.payload && typeof record.payload === "object"
            ? (record.payload as Record<string, unknown>)
            : record;
        const message = codexMessageFromPayload(payload, sourceOrdinal, record.timestamp);
        return message ? [message] : [];
      }
      const message = input.provider === "claude_code"
        ? claudeMessageFromRecord(record, sourceOrdinal) : messageFromRecord(record, sourceOrdinal);
      return message ? [message] : [];
    })
    .map((message, index) => ({
      ...message,
      ordinal: input.base.messageCount + index,
    }));

  const tokenUsage =
    input.provider === "codex"
      ? codexTokenUsage(parsed.records)
      : openClawTokenUsage(parsed.records, "incremental");
  const parentSessionId = input.provider !== "openclaw" ? input.base.parentSessionId : undefined;
  const includeSessionMetadata = input.includeSessionMetadata &&
    Boolean(input.base.workingDirectory || parentSessionId);
  if (!messages.length && !tokenUsage && !includeSessionMetadata) return null;
  return {
    schemaVersion: 1,
    captureMode: "append",
    provider: input.provider,
    sessionId: input.base.sessionId,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(input.base.workingDirectory ? { workingDirectory: input.base.workingDirectory } : {}),
    branchFingerprint: input.base.branchFingerprint,
    adapterVersion:
      input.provider === "codex"
        ? CODEX_ADAPTER_VERSION
        : input.provider === "claude_code"
          ? CLAUDE_CODE_ADAPTER_VERSION
          : OPENCLAW_ADAPTER_VERSION,
    capturedAt: (input.capturedAt ?? new Date()).toISOString(),
    triggerReason: input.triggerReason ?? "local_file_appended",
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(input.base.revisionId ? { baseRevisionId: input.base.revisionId } : {}),
    baseContentHash: input.base.baselineContentHash,
    baseMessageCount: input.base.messageCount,
    ...(input.base.lastMessageId ? { baseLastMessageId: input.base.lastMessageId } : {}),
    ...(input.base.lastMessageTextHash
      ? { baseLastMessageTextHash: input.base.lastMessageTextHash }
      : {}),
    appendedMessages: messages,
  };
}
