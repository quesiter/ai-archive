import { createHash } from "node:crypto";
import { availableMemory } from "node:process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { getHeapStatistics } from "node:v8";
import { createGzip, gunzip, gzip } from "node:zlib";
import type { PgTable } from "drizzle-orm/pg-core";
import { getTableName } from "drizzle-orm/table";
import { getTableColumns } from "drizzle-orm/utils";
import { z } from "zod";
import { ATTACHMENT_PART_BYTES, MAX_ATTACHMENT_BYTES, MAX_INLINE_ATTACHMENT_BYTES, WorkingDirectorySchema } from "@ai-archive/contracts";
import { config } from "../config.js";
import { sqlClient } from "../db.js";
import {
  analysisRuns,
  attachmentParts,
  backgroundTasks,
  captureRuns,
  conversationAttachments,
  conversationProjects,
  conversationRevisions,
  conversationTags,
  conversations,
  devices,
  recaptureJobs,
  recaptureItems,
  importJobs,
  messageSegments,
  messages,
  operationLogs,
  projectKnowledgeItems,
  projects,
  redactionRules,
  reports,
  savedSearches,
  settings,
  tags,
} from "../schema.js";
import { APP_VERSION } from "../version.js";
import {
  compileCustomRedactionRules,
  redactSensitiveTextForStorage,
  redactSensitiveTextSequenceForStorage,
  redactSensitiveUrlForStorage,
} from "./redaction.js";
import { normalizeProjectName } from "./projects.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const BACKUP_FORMAT = "ai-conversation-archive.backup.v1";
const BACKUP_SCHEMA_VERSION = 1;
export const NDJSON_BACKUP_FORMAT = "ai-conversation-archive.backup.v2";
const EXPORT_CURSOR_BATCH_SIZE = 100;
export const MAX_BACKUP_COMPRESSED_BYTES = 512 * 1024 * 1024;
export const MAX_BACKUP_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;
export const MAX_BACKUP_ROWS_PER_TABLE = 2_000_000;
export const MAX_RECORD_BYTES = 2 * MAX_INLINE_ATTACHMENT_BYTES + 1024 * 1024;
const BACKUP_MEMORY_RESERVE_BYTES = 32 * 1024 * 1024;
// JSON decoding, schema validation, reference indexes and restore preparation
// retain several object graphs. Small JSON rows cost far more than their bytes.
const BACKUP_JSON_MEMORY_MULTIPLIER = 32;

function backupMemoryAllowance(): number {
  const heap = getHeapStatistics();
  return Math.max(0, Math.floor(Math.min(
    availableMemory(),
    heap.heap_size_limit - heap.used_heap_size,
  ) * 0.75 - BACKUP_MEMORY_RESERVE_BYTES));
}

function backupMemoryError(bytes: number, limit: number): Error {
  const mib = (value: number) => Math.ceil(value / (1024 * 1024));
  return new Error(
    `Insufficient memory to safely verify or restore this backup (${mib(bytes)} MiB; current safe limit ${mib(limit)} MiB). ` +
    "Increase the app and worker memory limits and retry, or use a PostgreSQL disaster recovery backup in an isolated environment.",
  );
}

export function assertBackupReadMemory(bytes: number): void {
  if (bytes > MAX_BACKUP_COMPRESSED_BYTES) {
    throw new Error("Backup exceeds the compressed size limit");
  }
  // Multipart buffering also needs space for the final concatenated Buffer.
  const limit = Math.floor(backupMemoryAllowance() / 2);
  if (bytes > limit) throw backupMemoryError(bytes, limit);
}

export type BackupRow = Record<string, unknown>;
type BackupTables = Record<string, BackupRow[]>;
type BackupSqlClient = Pick<typeof sqlClient, "unsafe">;

interface TableSpec {
  key: string;
  table: PgTable;
}

export const tableSpecs = [
  { key: "devices", table: devices },
  { key: "conversations", table: conversations },
  { key: "attachmentParts", table: attachmentParts },
  { key: "conversationAttachments", table: conversationAttachments },
  { key: "recaptureJobs", table: recaptureJobs },
  { key: "recaptureItems", table: recaptureItems },
  { key: "conversationRevisions", table: conversationRevisions },
  { key: "messages", table: messages },
  { key: "messageSegments", table: messageSegments },
  { key: "captureRuns", table: captureRuns },
  { key: "projects", table: projects },
  { key: "conversationProjects", table: conversationProjects },
  { key: "projectKnowledgeItems", table: projectKnowledgeItems },
  { key: "tags", table: tags },
  { key: "conversationTags", table: conversationTags },
  { key: "analysisRuns", table: analysisRuns },
  { key: "backgroundTasks", table: backgroundTasks },
  { key: "reports", table: reports },
  { key: "savedSearches", table: savedSearches },
  { key: "settings", table: settings },
  { key: "redactionRules", table: redactionRules },
  { key: "importJobs", table: importJobs },
  { key: "operationLogs", table: operationLogs },
] satisfies TableSpec[];


const BackupEnvelopeSchema = z.object({
  format: z.literal(BACKUP_FORMAT),
  schemaVersion: z.literal(BACKUP_SCHEMA_VERSION),
  exportedAt: z.string(),
  metadata: z.object({
    appVersion: z.string().optional(),
    masterKeyFingerprint: z.string().optional(),
  }).default({}),
  tables: z.record(z.string(), z.array(z.record(z.string(), z.unknown())).max(MAX_BACKUP_ROWS_PER_TABLE)),
}).superRefine((value, context) => {
  const allowedTables = new Set(tableSpecs.map((spec) => spec.key));
  const legacyIgnoredTables = new Set(["knowledgeItems", "knowledge_items"]);
  for (const key of Object.keys(value.tables)) {
    if (!allowedTables.has(key) && !legacyIgnoredTables.has(key)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tables", key],
        message: "Unknown backup table",
      });
    }
  }
});

export type ParsedBackupArchive = z.infer<typeof BackupEnvelopeSchema>;

export type BackupImportResult = {
  ok: true;
  importedAt: string;
  counts: Record<string, number>;
  warnings: string[];
};

export type BackupPhase =
  | "validating"
  | "validated"
  | "restoring"
  | "rebuilding_search"
  | "verifying";

export type BackupVerificationResult = {
  ok: boolean;
  format: string;
  schemaVersion: number;
  exportedAt: string;
  sourceAppVersion: string | null;
  masterKeyMatches: boolean | null;
  counts: Record<string, number>;
  errors: string[];
  warnings: string[];
};

function appVersion(): string {
  return APP_VERSION;
}

export function masterKeyFingerprint(): string {
  return createHash("sha256").update(config.masterKey).digest("hex").slice(0, 16);
}

function backupFilename(extension = "json.gz"): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `ai-conversation-archive-backup-${stamp}.${extension}`;
}

async function exportTables(client: BackupSqlClient): Promise<BackupTables> {
  const entries: Array<readonly [string, BackupRow[]]> = [];
  for (const spec of tableSpecs) {
    const rows = await client.unsafe(selectRowsSql(spec.table));
    entries.push([spec.key, [...rows] as BackupRow[]] as const);
  }
  return Object.fromEntries(entries) as BackupTables;
}

async function exportCounts(client: BackupSqlClient): Promise<Record<string, number>> {
  const entries: Array<readonly [string, number]> = [];
  for (const spec of tableSpecs) {
    const rows = await client.unsafe(
      `select count(*)::int as count from ${quotedTableName(spec.table)}`,
    );
    const first = rows[0] as { count?: unknown } | undefined;
    entries.push([spec.key, Number(first?.count ?? 0)] as const);
  }
  return Object.fromEntries(entries);
}

export function quoteIdentifier(identifier: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
    throw new Error(`Unsafe SQL identifier: ${identifier}`);
  }
  return `"${identifier.replace(/"/g, '""')}"`;
}

export function quotedTableName(table: PgTable): string {
  return quoteIdentifier(getTableName(table));
}

function selectRowsSql(table: PgTable): string {
  const columns = Object.entries(getTableColumns(table)) as Array<
    [string, { name: string }]
  >;
  const selectList = columns
    .map(([fieldName, column]) => {
      let source = quoteIdentifier(column.name);
      if (table === conversationRevisions && fieldName === "searchText") source = "''";
      // Use bytea's explicit hex input format regardless of the server's bytea_output.
      if (table === attachmentParts && fieldName === "payload") {
        source = "chr(92) || 'x' || encode(payload, 'hex')";
      }
      return `${source} as ${quoteIdentifier(fieldName)}`;
    })
    .join(", ");
  return `select ${selectList} from ${quotedTableName(table)}` + (table === attachmentParts ? " order by digest,part" : "");
}

async function* streamBackupRecords(client: Awaited<ReturnType<typeof sqlClient.reserve>>, counts: Record<string, number>) {
  yield JSON.stringify({ format: NDJSON_BACKUP_FORMAT, schemaVersion: 2, exportedAt: new Date().toISOString(),
    metadata: { appVersion: appVersion(), masterKeyFingerprint: masterKeyFingerprint(), snapshotIsolation: "repeatable read" }, counts }) + "\n";
  for (const spec of tableSpecs) {
    const batchSize = spec.table === attachmentParts ? 1 : EXPORT_CURSOR_BATCH_SIZE;
    const cursor = client.unsafe(selectRowsSql(spec.table)).cursor(batchSize) as AsyncIterable<BackupRow[]>;
    for await (const batch of cursor) for (const row of batch) {
      const record = JSON.stringify({ table: spec.key, row }) + "\n";
      if (Buffer.byteLength(record) > MAX_RECORD_BYTES) throw new Error("备份单条记录超过恢复上限，请使用 PostgreSQL 灾备。");
      yield record;
    }
  }
  yield '{"end":true}\n';
}

function sanitizeBackupValue(
  value: unknown,
  rules: ReturnType<typeof compileCustomRedactionRules>,
): unknown {
  if (typeof value === "string") {
    return redactSensitiveTextForStorage(value, rules).text;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeBackupValue(item, rules));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, sanitizeBackupValue(item, rules)]),
    );
  }
  return value;
}

const redactedTextFields: Record<string, string[]> = {
  conversations: ["title"], conversationRevisions: ["completenessReason", "capturedTitle"], messageSegments: ["content"],
  captureRuns: ["error"], projects: ["name", "description"], conversationProjects: ["suggestedName"],
  projectKnowledgeItems: ["title", "summary"],
  tags: ["name", "normalizedName"], analysisRuns: ["error"], backgroundTasks: ["message", "error"],
  reports: ["title", "summary", "bodyMarkdown", "emailError"], savedSearches: ["name", "normalizedName"],
  importJobs: ["error"], operationLogs: ["message"],
};

export function sanitizeBackupRow(key: string, row: BackupRow, rules: ReturnType<typeof compileCustomRedactionRules>, privateKeyState?: { inside: boolean }) {
  const next = { ...row };
  for (const field of redactedTextFields[key] ?? []) {
    if (typeof next[field] === "string") next[field] = key === "messageSegments" && privateKeyState
      ? redactSensitiveTextSequenceForStorage([next[field]], rules, privateKeyState).texts[0]
      : redactSensitiveTextForStorage(next[field], rules).text;
  }
  if (key === "conversations" && next.workingDirectory !== undefined) {
    const directory = next.workingDirectory;
    next.workingDirectory = typeof directory === "string" && WorkingDirectorySchema.safeParse(directory).success &&
      redactSensitiveTextForStorage(directory, rules).text === directory ? directory : null;
  }
  const urlField = key === "conversations" ? "canonicalUrl" : key === "conversationRevisions" ? "capturedCanonicalUrl"
    : key === "messageSegments" ? "href" : undefined;
  if (urlField && typeof next[urlField] === "string") next[urlField] = redactSensitiveUrlForStorage(next[urlField], rules).text;
  const jsonFields = key === "conversationRevisions" ? ["mergeEvidence"] : key === "savedSearches" ? ["query"] :
    ["analysisRuns","backgroundTasks","operationLogs","importJobs"].includes(key) ? ["stats","metadata"] : [];
  for (const field of jsonFields) if (next[field] !== undefined) next[field] = sanitizeBackupValue(next[field], rules);
  if (key === "conversationRevisions") next.searchText = "";
  if (key === "messages") next.fingerprint = null;
  return next;
}

export function sanitizeRestoredBackupTables(tables: BackupTables): BackupTables {
  const rules = compileCustomRedactionRules((tables.redactionRules ?? []).flatMap(row =>
    typeof row.pattern === "string" && typeof row.replacement === "string"
      ? [{ pattern: row.pattern, replacement: row.replacement, enabled: row.enabled !== false }] : []));
  const sanitized = Object.fromEntries(Object.entries(tables).map(([key, rows]) =>
    [key, rows.map(row => sanitizeBackupRow(key, row, rules))])) as BackupTables;

  const originalRevisionById = new Map(
    (tables.conversationRevisions ?? []).flatMap((row) =>
      typeof row.id === "string" ? [[row.id, row] as const] : [],
    ),
  );
  const messageRevisionById = new Map(
    (tables.messages ?? []).flatMap((row) =>
      typeof row.id === "string" && typeof row.revisionId === "string"
        ? [[row.id, row.revisionId] as const]
        : [],
    ),
  );
  const invalidatedRevisionIds = new Set<string>();
  for (const [index, row] of (sanitized.messageSegments ?? []).entries()) {
    const before = (tables.messageSegments ?? [])[index];
    if (before && (before.content !== row.content || before.href !== row.href)) {
      const revisionId = typeof row.messageId === "string"
        ? messageRevisionById.get(row.messageId)
        : undefined;
      if (revisionId) invalidatedRevisionIds.add(revisionId);
    }
  }
  sanitized.conversationRevisions = (sanitized.conversationRevisions ?? []).map((row) => {
    const before = typeof row.id === "string" ? originalRevisionById.get(row.id) : undefined;
    const changed = before && (
      before.completenessReason !== row.completenessReason ||
      before.capturedTitle !== row.capturedTitle ||
      before.capturedCanonicalUrl !== row.capturedCanonicalUrl ||
      JSON.stringify(before.mergeEvidence) !== JSON.stringify(row.mergeEvidence)
    );
    if ((typeof row.id === "string" && invalidatedRevisionIds.has(row.id)) || changed) {
      return { ...row, contentIntegrityHash: null, bodyHashState: null };
    }
    return row;
  });
  return sanitized;
}

function isGzip(buffer: Buffer, filename: string): boolean {
  return (
    filename.toLowerCase().endsWith(".gz") ||
    (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b)
  );
}

export async function createBackupArchive(): Promise<{
  filename: string;
  buffer: Buffer;
  counts: Record<string, number>;
}> {
  const client = await sqlClient.reserve();
  let tables: BackupTables;
  try {
    await client.unsafe("begin isolation level repeatable read read only");
    tables = await exportTables(client);
    await client.unsafe("commit");
  } catch (error) {
    await client.unsafe("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  const counts = Object.fromEntries(
    tableSpecs.map((spec) => [spec.key, tables[spec.key]?.length ?? 0]),
  );
  const envelope = {
    format: BACKUP_FORMAT,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    metadata: {
      appVersion: appVersion(),
      masterKeyFingerprint: masterKeyFingerprint(),
      snapshotIsolation: "repeatable read",
    },
    tables,
  };
  const buffer = await gzipAsync(Buffer.from(JSON.stringify(envelope)));
  return { filename: backupFilename(), buffer, counts };
}

function limitBackupBytes(limit: number) {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > limit) return done(new Error("备份超过 Web 恢复容量上限，请使用 PostgreSQL 灾备。"));
      done(null, chunk);
    },
  });
}

export async function createBackupArchiveStream(): Promise<{
  filename: string;
  stream: Readable;
  counts: Record<string, number>;
}> {
  const client = await sqlClient.reserve();
  try {
    await client.unsafe("begin isolation level repeatable read read only");
  } catch (error) {
    client.release();
    throw error;
  }
  let counts: Record<string, number>;
  try {
    counts = await exportCounts(client);
    if (Object.values(counts).some(count => count > MAX_BACKUP_ROWS_PER_TABLE)) {
      throw new Error("备份记录数超过 Web 恢复上限，请使用 PostgreSQL 灾备。");
    }
  } catch (error) {
    await client.unsafe("rollback").catch(() => undefined);
    client.release();
    throw error;
  }
  const stream = limitBackupBytes(MAX_BACKUP_COMPRESSED_BYTES);
  // pipeline propagates disconnects/errors back to the cursor and releases its snapshot.
  void pipeline(Readable.from(streamBackupRecords(client, counts)),
    limitBackupBytes(MAX_BACKUP_UNCOMPRESSED_BYTES), createGzip(), stream).then(
    () => client.unsafe("commit"), () => client.unsafe("rollback"),
  ).catch(() => undefined).finally(() => client.release());
  return { filename: backupFilename("ndjson.gz"), stream, counts };
}

let pendingBackupParse: Promise<void> = Promise.resolve();

export function parseBackupArchive(
  filename: string,
  buffer: Buffer,
): Promise<ParsedBackupArchive> {
  // Concurrent gzip requests must not each reserve the same free memory.
  const parsing = pendingBackupParse.then(() => decodeBackupArchive(filename, buffer));
  pendingBackupParse = parsing.then(() => undefined, () => undefined);
  return parsing;
}

async function decodeBackupArchive(
  filename: string,
  buffer: Buffer,
): Promise<ParsedBackupArchive> {
  if (buffer.length > MAX_BACKUP_COMPRESSED_BYTES) {
    throw new Error("Backup exceeds the compressed size limit");
  }
  const memoryLimit = Math.floor(backupMemoryAllowance() / BACKUP_JSON_MEMORY_MULTIPLIER);
  const outputLimit = Math.min(MAX_BACKUP_UNCOMPRESSED_BYTES, memoryLimit);
  if (outputLimit < 1) throw backupMemoryError(buffer.length, outputLimit);
  let payload: Buffer;
  try {
    payload = isGzip(buffer, filename)
      ? await gunzipAsync(buffer, { maxOutputLength: outputLimit })
      : buffer;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" && memoryLimit < MAX_BACKUP_UNCOMPRESSED_BYTES) {
      throw backupMemoryError(outputLimit + 1, memoryLimit);
    }
    throw error;
  }
  if (payload.length > MAX_BACKUP_UNCOMPRESSED_BYTES) {
    throw new Error("Backup expands beyond the allowed size");
  }
  const parseLimit = Math.min(memoryLimit, Math.floor(backupMemoryAllowance() / BACKUP_JSON_MEMORY_MULTIPLIER));
  if (payload.length > parseLimit) throw backupMemoryError(payload.length, parseLimit);
  const parsed = JSON.parse(payload.toString("utf8").replace(/^\uFEFF/, ""));
  return BackupEnvelopeSchema.parse(parsed);
}

function backupIdSet(tables: BackupTables, key: string): Set<string> {
  return new Set((tables[key] ?? []).flatMap((row) => typeof row.id === "string" ? [row.id] : []));
}

export async function verifyBackupArchive(
  filename: string,
  buffer: Buffer,
): Promise<BackupVerificationResult> {
  const { verifyBackupStream } = await import("./backup-stream.js");
  return verifyBackupStream(filename, Readable.from([buffer]));
}

export function validAttachment(row: BackupRow): boolean {
  const value = row.payload;
  if (typeof value !== "string" || !value.startsWith("\\x") ||
      value.length < 4 || value.length > 2 + 2 * MAX_INLINE_ATTACHMENT_BYTES || value.length % 2) return false;
  const bytes = Buffer.from(value.slice(2), "hex");
  return bytes.length * 2 === value.length - 2 && createHash("sha256").update(bytes).digest("hex") === row.digest;
}

// Accept the old single-payload representation or an ordered group of
// bounded parts. Recompute the file digest as well as the part hashes.
export function attachmentVerifier() {
  let digest = "", index = 0, bytes = 0;
  let hash = createHash("sha256");
  const fail = (): never => { throw new Error("会话附件内容或摘要无效"); };
  function finish() {
    if (digest && (hash.digest("hex") !== digest || bytes > MAX_ATTACHMENT_BYTES ||
      (index > 1 && bytes <= MAX_INLINE_ATTACHMENT_BYTES))) fail();
  }
  return {
    finish,
    add(row: BackupRow) {
      if (typeof row.digest !== "string" || !/^[a-f0-9]{64}$/.test(row.digest) ||
        !validAttachment({ digest: row.partHash, payload: row.payload })) return fail();
      if (row.digest !== digest) {
        finish();
        digest = row.digest;
        index = bytes = 0;
        hash = createHash("sha256");
      }
      const data = Buffer.from((row.payload as string).slice(2), "hex");
      if (row.part !== index || index >= 128 || bytes !== index * ATTACHMENT_PART_BYTES ||
        (index > 0 && data.length > ATTACHMENT_PART_BYTES)) fail();
      hash.update(data);
      bytes += data.length;
      index++;
    },
  };
}

export function verifyParsedBackupArchive(backup: ParsedBackupArchive): BackupVerificationResult {
  const prepared = prepareRestoredBackupTables(backup.tables);
  const tables = prepared.tables;
  const errors: string[] = [];
  const warnings = [...prepared.warnings];
  const missingTables = tableSpecs
    .map((spec) => spec.key)
    .filter((key) => !["conversationAttachments", "attachmentParts", "projectKnowledgeItems"].includes(key) && !Object.prototype.hasOwnProperty.call(tables, key));
  if (!tables.conversationAttachments) warnings.push("旧版备份未包含会话附件。");
  if (tables.attachmentParts) {
    const links = new Set((tables.conversationAttachments ?? []).map(row => row.digest));
    const parts = new Set(tables.attachmentParts.map(row => row.digest));
    if (links.size !== parts.size || [...links].some(digest => !parts.has(digest))) errors.push("会话附件引用无效");
    const verifier = attachmentVerifier();
    try {
      for (const row of [...tables.attachmentParts].sort((a,b) => String(a.digest).localeCompare(String(b.digest)) ||
        Number(a.part) - Number(b.part))) verifier.add(row);
      verifier.finish();
    } catch { errors.push("会话附件内容或摘要无效"); }
  } else if (tables.conversationAttachments?.some(row => !validAttachment(row))) errors.push("会话附件内容或摘要无效");
  if (missingTables.length) errors.push(`缺少业务表：${missingTables.join(", ")}`);

  const conversationIds = backupIdSet(tables, "conversations");
  const revisionIds = backupIdSet(tables, "conversationRevisions");
  const messageIds = backupIdSet(tables, "messages");
  const deviceIds = backupIdSet(tables, "devices");
  const projectIds = backupIdSet(tables, "projects");
  const tagIds = backupIdSet(tables, "tags");
  const revisionConversation = new Map(
    (tables.conversationRevisions ?? []).flatMap((row) =>
      typeof row.id === "string" && typeof row.conversationId === "string"
        ? [[row.id, row.conversationId] as const]
        : [],
    ),
  );
  const checkReference = (
    table: string,
    field: string,
    targets: Set<string>,
    nullable = false,
  ) => {
    for (const [index, row] of (tables[table] ?? []).entries()) {
      const value = row[field];
      if (nullable && (value === null || value === undefined)) continue;
      if (typeof value !== "string" || !targets.has(value)) {
        errors.push(`${table}[${index}].${field} 引用不存在`);
        if (errors.length >= 100) return;
      }
    }
  };
  checkReference("conversationRevisions", "conversationId", conversationIds);
  checkReference("conversationAttachments", "conversationId", conversationIds);
  checkReference("messages", "revisionId", revisionIds);
  checkReference("messageSegments", "messageId", messageIds);
  checkReference("captureRuns", "deviceId", deviceIds, true);
  checkReference("recaptureJobs", "deviceId", deviceIds);
  checkReference("recaptureItems", "jobId", backupIdSet(tables, "recaptureJobs"));
  checkReference("recaptureItems", "conversationId", conversationIds, true);
  checkReference("conversationProjects", "conversationId", conversationIds);
  checkReference("conversationProjects", "projectId", projectIds, true);
  checkReference("projectKnowledgeItems", "projectId", projectIds);
  checkReference("projectKnowledgeItems", "evidenceConversationId", conversationIds, true);
  checkReference("conversationTags", "conversationId", conversationIds);
  checkReference("conversationTags", "tagId", tagIds);
  checkReference("reports", "projectId", projectIds, true);

  for (const [index, row] of (tables.conversationRevisions ?? []).entries()) {
    if (row.storageKind !== "delta") continue;
    const baseId = row.baseRevisionId;
    if (typeof baseId !== "string" || !revisionIds.has(baseId)) {
      errors.push(`conversationRevisions[${index}] 的增量基线不存在`);
      continue;
    }
    if (revisionConversation.get(baseId) !== row.conversationId) {
      errors.push(`conversationRevisions[${index}] 的增量基线跨会话`);
    }
  }
  const counts = Object.fromEntries(
    tableSpecs.map((spec) => [spec.key, tables[spec.key]?.length ?? 0]),
  );
  const sourceFingerprint = backup.metadata.masterKeyFingerprint;
  const masterKeyMatches = sourceFingerprint
    ? sourceFingerprint === masterKeyFingerprint()
    : null;
  if (masterKeyMatches === false) {
    warnings.push("备份使用不同 APP_MASTER_KEY；加密设置将在恢复时跳过。");
  }
  return {
    ok: errors.length === 0,
    format: backup.format,
    schemaVersion: backup.schemaVersion,
    exportedAt: backup.exportedAt,
    sourceAppVersion: backup.metadata.appVersion ?? null,
    masterKeyMatches,
    counts,
    errors: errors.slice(0, 100),
    warnings,
  };
}

export function prepareBackupRow(key: string, row: BackupRow): BackupRow {
  if (key === "projects" && !Object.hasOwn(row, "knowledgeExtractionStatus")) {
    return { ...row, knowledgeExtractionStatus: null };
  }
  if (key === "recaptureJobs") return { ...row,
    ...(row.status === "running" ? { status: "paused", message: "备份已恢复，请手动继续补采" } : {}), lastRunnerSeenAt: null };
  if (key === "recaptureItems") return { ...row, ...(row.status === "running" ? { status: "pending", startedAt: null } : {}),
    leaseToken: null, leaseExpiresAt: null };
  if (["backgroundTasks", "analysisRuns", "importJobs"].includes(key) && ["queued", "running", "processing"].includes(String(row.status))) {
    const diagnostic = "备份恢复后，原任务已结束，请重新运行。";
    return { ...row, status: "failed", completedAt: new Date().toISOString(),
      error: typeof row.error === "string" && row.error ? diagnostic + "\n" + row.error : diagnostic,
      ...(key === "backgroundTasks" ? { message: diagnostic } : {}) };
  }
  if (key === "conversationRevisions") return { ...row, searchText: "", presentationMessageCount: null,
    storedMessageCount: null, sourceContentPending: null, archiveReview: null, isAccumulated: row.isAccumulated === true,
    mergeEvidence: row.mergeEvidence && typeof row.mergeEvidence === "object" && !Array.isArray(row.mergeEvidence)
      ? row.mergeEvidence : { variants: [], warnings: [] }, metadataCaptured: row.metadataCaptured === true,
    revisionIdentityHash: typeof row.revisionIdentityHash === "string" ? row.revisionIdentityHash : null,
    contentIntegrityHash: typeof row.contentIntegrityHash === "string" ? row.contentIntegrityHash : null };
  if (key === "captureRuns") return { ...row, requestHash: typeof row.requestHash === "string" ? row.requestHash : null,
    receipt: row.receipt && typeof row.receipt === "object" && !Array.isArray(row.receipt) ? row.receipt : null };
  return row;
}

export function prepareRestoredBackupTables(input: BackupTables): {
  tables: BackupTables;
  warnings: string[];
} {
  const tables: BackupTables = { ...input };
  const warnings: string[] = [];
  const legacyDerivedRowCount =
    (tables.knowledgeItems?.length ?? 0) +
    (tables.knowledge_items?.length ?? 0);
  if (legacyDerivedRowCount > 0) {
    warnings.push(
      `旧版备份包含 ${legacyDerivedRowCount} 条项目知识数据，V2.1 已取消项目知识模块，该部分数据未导入。`,
    );
  }
  delete tables.knowledgeItems;
  delete tables.knowledge_items;
  for (const key of ["recaptureJobs", "recaptureItems", "conversationRevisions", "captureRuns"]) {
    tables[key] = (tables[key] ?? []).map(row => prepareBackupRow(key, row));
  }
  const usedProjectNames = new Set<string>();
  tables.projects = (tables.projects ?? []).map((row, index) => {
    const original = normalizeProjectName(typeof row.name === "string" ? row.name : "");
    let name = original.name || `未命名项目-${String(row.id ?? index).slice(0, 8)}`;
    let normalized = normalizeProjectName(name);
    let suffix = 2;
    while (usedProjectNames.has(normalized.normalizedName)) {
      normalized = normalizeProjectName(`${name} (${suffix})`);
      suffix += 1;
    }
    usedProjectNames.add(normalized.normalizedName);
    return { ...prepareBackupRow("projects", row), name: normalized.name, normalizedName: normalized.normalizedName };
  });
  const obsoleteBackgroundTaskCount = (tables.backgroundTasks ?? []).filter(
    (row) => row.kind === "knowledge_rebuild",
  ).length;
  if (obsoleteBackgroundTaskCount > 0) {
    tables.backgroundTasks = (tables.backgroundTasks ?? []).filter(
      (row) => row.kind !== "knowledge_rebuild",
    );
    warnings.push(
      `已忽略 ${obsoleteBackgroundTaskCount} 个旧版项目知识后台任务。`,
    );
  }
  tables.backgroundTasks = (tables.backgroundTasks ?? []).map(row => prepareBackupRow("backgroundTasks", row));
  return { tables, warnings };
}

export async function restoreBackupArchive(
  filename: string,
  buffer: Buffer,
  options: {
    onPhase?: (phase: BackupPhase, progress: number) => Promise<void>;
    restoreJobId?: string;
  } = {},
): Promise<BackupImportResult> {
  const { restoreBackupStream } = await import("./backup-stream.js");
  return restoreBackupStream(filename, Readable.from([buffer]), options);
}
