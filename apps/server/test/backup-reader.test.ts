import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readBackupRows, type BackupHeader } from "../src/services/backup-reader.js";
import { BACKUP_FORMAT, NDJSON_BACKUP_FORMAT } from "../src/services/backup.js";

const metadata = { appVersion: "fixture" };
const exportedAt = "2026-11-01T00:00:00Z";
const header = { format: NDJSON_BACKUP_FORMAT, schemaVersion: 2, exportedAt, metadata, counts: { settings: 2 } };
const rows = [{ key: "归档", value: 'first\nline\t"quote"\\' }, { key: "reading", value: null }];
const records = [header, ...rows.map(row => ({ table: "settings", row })), { end: true }];

async function parse(bytes: Buffer, name: string, chunkSize: number) {
  const meta: BackupHeader = { format: "", schemaVersion: 0, exportedAt: "", metadata: {}, counts: {} };
  function* chunks() {
    for (let pos = 0; pos < bytes.length; pos += chunkSize) yield bytes.subarray(pos, pos + chunkSize);
  }
  const read = [];
  for await (const row of readBackupRows(Readable.from(chunks()), name, meta)) read.push(row);
  return { meta, rows: read };
}
const lines = (list: unknown[]) => Buffer.from(list.map(item => JSON.stringify(item)).join("\n") + "\n");

describe("streaming backup reader", () => {
  it("closes gzip safely when a consumer rejects a row before the stream ends", async () => {
    const bytes = gzipSync(lines([header, records[1], { table: "settings", row: { value: "a".repeat(120_000) } }, { end: true }]));
    const source = Readable.from([bytes]);
    const read = async () => {
      for await (const _row of readBackupRows(source, "backup.gz", { ...header })) throw new Error("invalid attachment");
    };
    await expect(read()).rejects.toThrow("invalid attachment");
    expect(source.destroyed).toBe(true);
  });

  it("detects gzip by magic bytes across single-byte chunks and preserves multibyte rows", async () => {
    const result = await parse(gzipSync(lines(records)), "upload", 1);
    expect(result.meta).toEqual(header);
    expect(result.meta.format).toBe("chatarchive.backup.v2");
    expect(result.rows).toEqual(records.slice(1, -1));
  });

  it("streams legacy arrays even when metadata follows the table data", async () => {
    const data = Array.from({ length: 900 }, (_, i) => ({ key: String(i), value: "row" }));
    const legacy = { tables: { settings: data, devices: [] }, metadata, schemaVersion: 1, format: BACKUP_FORMAT, exportedAt };
    const result = await parse(Buffer.from(JSON.stringify(legacy)), "backup.json", 47);
    expect(result.meta).toMatchObject({ format: BACKUP_FORMAT, counts: { settings: 900, devices: 0 }, metadata });
    expect(result.rows.map(item => item.row)).toEqual(data);
  });

  it("rejects truncated gzip, a missing trailer, unexpected rows, wrong counts and trailing records", async () => {
    await expect(parse(gzipSync(lines(records)).subarray(0, -7), "backup.gz", 10)).rejects.toThrow();
    await expect(parse(lines(records.slice(0, -1)), "backup.ndjson", 9)).rejects.toThrow(/Incomplete/);
    await expect(parse(lines([header, { table: "archiveAccessTokens", row: {} }]), "backup.ndjson", 10)).rejects.toThrow(/Unknown/);
    await expect(parse(lines([header, { end: true }]), "backup.ndjson", 7)).rejects.toThrow(/counts/);
    await expect(parse(lines([...records, { end: true }]), "backup.ndjson", 64)).rejects.toThrow(/after backup/);
  });
});
