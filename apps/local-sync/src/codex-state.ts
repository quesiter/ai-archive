import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";

// Only use the newest local state file. Older clients may lack this index.
export async function readCodexState(root: string, read: (db: DatabaseSync) => void) {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite) return;
  try {
    if (!isAbsolute(root) || /^[/\\]{2}/.test(root) || relative(root, await realpath(root))) return;
    const files = (await readdir(root)).filter(f => /^state_\d+\.sqlite$/.test(f))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
    if (!files[0]) return;
    const path = join(root, files[0]);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return;
    const db = new sqlite.DatabaseSync(path, { readOnly: true });
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
      read(db);
    } finally { db.close(); }
  } catch { /* Optional index is unavailable. */ }
}
