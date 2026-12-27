import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { JSONParser } from "@streamparser/json";
import { BACKUP_FORMAT, NDJSON_BACKUP_FORMAT, MAX_BACKUP_COMPRESSED_BYTES, MAX_BACKUP_UNCOMPRESSED_BYTES,
  MAX_BACKUP_ROWS_PER_TABLE, MAX_RECORD_BYTES, tableSpecs, type BackupRow } from "./backup.js";

export interface BackupHeader {
  format: string;
  schemaVersion: number;
  exportedAt: string;
  metadata: { appVersion?: string; masterKeyFingerprint?: string };
  counts: Record<string, number>;
}

const allowed = new Set([...tableSpecs.map(s => s.key), "knowledgeItems", "knowledge_items"]);
const isRow = (value: unknown): value is BackupRow => Boolean(value && typeof value === "object" && !Array.isArray(value));
const validTable = (value: unknown): value is string => typeof value === "string" && allowed.has(value);

async function* decodedBackup(source: Readable, filename: string) {
  const iterator = source[Symbol.asyncIterator]();
  let prefix = Buffer.alloc(0);
  try {
    while (prefix.length < 2) {
      const next = await iterator.next();
      if (next.done) break;
      prefix = Buffer.concat([prefix, Buffer.from(next.value)]);
    }
    async function* boundedInput() {
      let size = 0;
      let chunk: Buffer | undefined = prefix;
      while (chunk) {
        size += chunk.length;
        if (size > MAX_BACKUP_COMPRESSED_BYTES) throw new Error("Backup exceeds the compressed size limit");
        yield chunk;
        const next = await iterator.next();
        chunk = next.done ? undefined : Buffer.from(next.value);
      }
    }
    const compressed = filename.toLowerCase().endsWith(".gz") || (prefix[0] === 0x1f && prefix[1] === 0x8b);
    const input = Readable.from(boundedInput(), { objectMode: false });
    const gunzip = compressed ? createGunzip() : null;
    const decoded = gunzip ?? input;
    // Keep the decompressor's error listener attached through teardown. A rejected
    // row can end iteration while zlib is still producing the next chunk.
    const pump = gunzip ? pipeline(input, gunzip).catch((error: unknown) => error) : undefined;
    let size = 0;
    try {
      for await (const chunk of decoded) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > MAX_BACKUP_UNCOMPRESSED_BYTES) throw new Error("Backup expands beyond the allowed size");
        for (let i = 0; i < bytes.length; i += 65_536) yield bytes.subarray(i, i + 65_536);
      }
      const failure = await pump;
      if (failure) throw failure;
    } finally {
      decoded.destroy();
      input.destroy();
      await pump;
    }
  } finally { await iterator.return?.(); }
}

/** V1 arrays release each row when emitted. V2 rows are separate JSON values.
 * Only a single input chunk and its completed rows wait for downstream COPY. */
export async function* readBackupRows(source: Readable, filename: string, header: BackupHeader) {
  const parser = new JSONParser({ paths: ["$", "$.tables.*", "$.tables.*.*"], separator: "", stringBufferSize: 16_384 });
  const counts: Record<string, number> = Object.create(null);
  const declared = new Set<string>();
  let expected: Record<string, number> | undefined;
  let ended = false;
  let pendingBytes = 0;
  let rows: Array<{ table: string; row: BackupRow }> = [];
  function row(table: unknown, value: unknown) {
    if (!validTable(table) || !isRow(value)) throw new Error("Unknown backup table or invalid row");
    if (expected && !Object.hasOwn(expected, table)) throw new Error("Backup row belongs to an undeclared table");
    counts[table] = (counts[table] ?? 0) + 1;
    if (counts[table]! > MAX_BACKUP_ROWS_PER_TABLE) throw new Error("Backup table exceeds the row limit");
    rows.push({ table, row: value });
    pendingBytes = 0;
  }
  parser.onValue = ({ value, key, parent, stack }) => {
    if (ended) throw new Error("Unexpected data after backup");
    if (stack.length === 3) {
      if (expected || !Array.isArray(parent) || typeof key !== "number") throw new Error("Invalid legacy backup table");
      row(stack[2]!.key, value);
      parent.length = 0;
      return;
    }
    if (stack.length === 2) {
      if (!validTable(key) || !Array.isArray(value) || declared.has(key)) throw new Error("Invalid or duplicate backup table");
      declared.add(key);
      counts[key] ??= 0;
      return;
    }
    if (!isRow(value)) throw new Error("Invalid backup record");
    if (expected) {
      if (value.end === true) { ended = true; return; }
      row(value.table, value.row);
      return;
    }
    if (value.format === NDJSON_BACKUP_FORMAT && value.schemaVersion === 2 && isRow(value.counts) && !declared.size) {
      expected = Object.create(null) as Record<string, number>;
      for (const [key, count] of Object.entries(value.counts)) {
        if (!validTable(key) || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 ||
            count > MAX_BACKUP_ROWS_PER_TABLE) throw new Error("Invalid backup manifest count");
        expected[key] = count;
        counts[key] = 0;
      }
    } else if (value.format === BACKUP_FORMAT && value.schemaVersion === 1 && isRow(value.tables)) {
      ended = true;
    } else throw new Error("Unknown backup format or schema version");
    if (typeof value.exportedAt !== "string") throw new Error("Missing backup export timestamp");
    const metadata = value.metadata;
    if (metadata !== undefined && !isRow(metadata)) throw new Error("Invalid backup metadata");
    header.format = value.format as string;
    header.schemaVersion = value.schemaVersion as number;
    header.exportedAt = value.exportedAt;
    header.metadata = {
      ...(typeof metadata?.appVersion === "string" ? { appVersion: metadata.appVersion } : {}),
      ...(typeof metadata?.masterKeyFingerprint === "string" ? { masterKeyFingerprint: metadata.masterKeyFingerprint } : {}),
    };
    pendingBytes = 0;
  };
  for await (const bytes of decodedBackup(source, filename)) {
    pendingBytes += bytes.length;
    if (pendingBytes > MAX_RECORD_BYTES) throw new Error("Backup record exceeds size limit");
    parser.write(bytes);
    yield* rows;
    rows = [];
  }
  parser.end();
  yield* rows;
  if (!ended) throw new Error("Incomplete backup");
  if (expected && Object.keys(expected).some(key => expected![key] !== counts[key])) throw new Error("Backup row counts do not match manifest");
  header.counts = counts;
}
