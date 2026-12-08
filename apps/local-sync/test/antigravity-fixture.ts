import { DatabaseSync } from "node:sqlite";
import { basename } from "node:path";
import type { AntigravityStep } from "../src/antigravity.js";

const varint = (value: number) => {
  const bytes: number[] = [];
  let remaining = BigInt(value);
  do {
    bytes.push(Number(remaining & 127n) | (remaining > 127n ? 128 : 0));
    remaining >>= 7n;
  } while (remaining);
  return Buffer.from(bytes);
};
export const proto = (...fields: Array<[number, string | number | Uint8Array]>): Buffer => Buffer.concat(fields.map(([number, value]) => {
  if (typeof value === "number") return Buffer.concat([varint(number * 8), varint(value)]);
  const bytes = typeof value === "string" ? Buffer.from(value) : Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}));

export function step(idx: number, type: number, field: number, body: Uint8Array, status = 3, metadata?: Uint8Array): AntigravityStep {
  return {
    idx, step_type: type, status, step_format: 0,
    step_payload: proto([1, type], [4, status], [5, metadata ?? proto([1, proto([1, 1_795_680_000], [2, 123_000_000])])], [field, body]),
  };
}
export const prompt = (idx: number, text: string) => step(idx, 14, 19, proto([2, text], [3, proto([1, text])]));
export const answer = (idx: number, text: string, status = 3) => step(idx, 15, 20, proto([1, text]), status);

export function insertStep(database: DatabaseSync, row: AntigravityStep) {
  database.prepare("INSERT OR REPLACE INTO steps VALUES (?,?,?,?,?)").run(row.idx, row.step_type, row.status, row.step_format, row.step_payload);
}

export function createDatabase(path: string, rows: AntigravityStep[] = [prompt(0, "Question"), answer(1, "Answer")]) {
  const database = new DatabaseSync(path);
  database.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE trajectory_meta (cascade_id TEXT);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
  `);
  database.prepare("INSERT INTO trajectory_meta VALUES (?)").run(basename(path, ".db"));
  for (const row of rows) insertStep(database, row);
  return database;
}
