import { copyFile, lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseAntigravitySteps, type AntigravityStep, type AntigravitySummary } from "./antigravity.js";

const MAX_DATABASE_BYTES = 200 * 1024 * 1024;
const MAX_STEPS = 100_000;
const summaryCache = new Map<string, { stamp: string; rows: Map<string, AntigravitySummary> }>();

async function databaseFiles(path: string, optional = false) {
  const files = await Promise.all(["", "-wal", "-journal"].map(async suffix => {
    try {
      const info = await lstat(path + suffix);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("Antigravity database must be a regular file");
      return { path: path + suffix, suffix, info };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && (optional || suffix)) return null;
      throw error;
    }
  }));
  return files.filter((file): file is NonNullable<typeof file> => file !== null);
}

function stamp(files: Awaited<ReturnType<typeof databaseFiles>>) {
  return files.map(file => `${file.suffix}:${file.info.dev}:${file.info.ino}:${file.info.size}:${file.info.mtimeMs}:${file.info.ctimeMs}`).join("|");
}

/** Include live WAL and title changes even when the main DB hasn't checkpointed. */
export async function antigravitySourceInfo(path: string) {
  const files = await databaseFiles(path);
  const summary = await databaseFiles(join(dirname(dirname(path)), "conversation_summaries.db"), true);
  return {
    stamp: `${stamp(files)};summary:${stamp(summary)}`,
    size: files.reduce((sum, file) => sum + file.info.size, 0),
    // A shared title-index change must not make every old conversation recent.
    modifiedAt: Math.max(...files.map(file => file.info.mtimeMs)),
  };
}

/** Read a consistent private copy. SQLite may create SHM files even for a
 * read-only WAL connection, so never open the application's database directly.
 * Check both sides of the copy and retry if a transaction/checkpoint raced us.
 */
async function readDatabase<T>(path: string, read: (database: DatabaseSync) => T): Promise<T> {
  const { DatabaseSync } = await import("node:sqlite").catch(() => {
    throw new Error("Antigravity collection requires Node.js 22.13+ (node:sqlite)");
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await databaseFiles(path);
    if (before.reduce((sum, file) => sum + file.info.size, 0) > MAX_DATABASE_BYTES) throw new Error("Antigravity database exceeds the 200 MiB read limit");
    if (before.some(file => file.suffix === "-journal" && file.info.size > 0)) throw new Error("Antigravity database has an active rollback journal; retry after the transaction");
    const directory = await mkdtemp(join(tmpdir(), "chatarchive-antigravity-"));
    try {
      const target = join(directory, "snapshot.db");
      await Promise.all(before.filter(file => file.suffix !== "-journal").map(file => copyFile(file.path, target + file.suffix)));
      if (stamp(before) !== stamp(await databaseFiles(path))) continue;
      const database = new DatabaseSync(target, { readOnly: true });
      try {
        database.exec("PRAGMA query_only=ON");
        return read(database);
      } finally { database.close(); }
    } catch (error) {
      if (stamp(before) === stamp(await databaseFiles(path))) throw error;
    } finally {
      // This path is returned by mkdtemp, never taken from a transcript/config.
      await rm(directory, { recursive: true, force: true });
    }
  }
  throw new Error("Antigravity database changed during the read; retry on the next scan");
}

async function readSummary(root: string, sessionId: string): Promise<AntigravitySummary | undefined> {
  const path = join(root, "conversation_summaries.db");
  const files = await databaseFiles(path, true);
  if (!files.some(file => !file.suffix)) return undefined;
  const key = stamp(files);
  const cached = summaryCache.get(path);
  if (cached?.stamp === key) return cached.rows.get(sessionId);
  const rows = await readDatabase(path, database => database.prepare(
    "SELECT conversation_id, title, parent_conversation_id FROM conversation_summaries LIMIT 100001",
  ).all());
  if (rows.length > 100_000) throw new Error("Antigravity summary index exceeds the read limit");
  const index = new Map<string, AntigravitySummary>();
  for (const row of rows) {
    if (typeof row.conversation_id === "string") index.set(row.conversation_id, {
      ...(typeof row.title === "string" ? { title: row.title } : {}),
      ...(typeof row.parent_conversation_id === "string" ? { parent_conversation_id: row.parent_conversation_id } : {}),
    });
  }
  if (summaryCache.size >= 8) summaryCache.delete(summaryCache.keys().next().value!);
  summaryCache.set(path, { stamp: key, rows: index });
  return index.get(sessionId);
}

export async function readAntigravityDatabase(path: string, capturedAt: Date, onNativeTitle?: (title?: string) => void) {
  const sessionId = basename(path, ".db");
  const data = await readDatabase(path, database => {
    const trajectory = database.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 2").all();
    if (trajectory.length !== 1 || trajectory[0]?.cascade_id !== sessionId) throw new Error("Antigravity conversation identity does not match its database filename");
    const steps = database.prepare(
      "SELECT idx, step_type, status, step_format, step_payload FROM steps ORDER BY idx LIMIT 100001",
    ).all() as unknown as AntigravityStep[];
    if (steps.length > MAX_STEPS) throw new Error("Antigravity conversation exceeds the 100000-step read limit");
    const row = database.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
    return { steps, ...(row?.data instanceof Uint8Array ? { trajectoryMetadata: row.data } : {}) };
  });
  const summary = await readSummary(dirname(dirname(path)), sessionId);
  onNativeTitle?.(summary?.title);
  return parseAntigravitySteps({ sessionId, ...data, ...(summary ? { summary } : {}), capturedAt });
}
