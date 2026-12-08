import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

export async function atomicJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(value) + "\n", { mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch(error => { if (!missing(error)) throw error; });
  }
}

type State<T> = { files: Record<string, T> };
type Change<T> = { files?: Record<string, T | null>; metadata?: Record<string, unknown> };

/** Each acknowledged update is durable before the next upload. A full scan
 * packs updates once. Watch events normally write just their changed cursors. */
export class SyncStateStore<T> {
  private readonly directory: string;
  private changesSincePack = 0;
  private serial = 0;
  constructor(private path: string) { this.directory = `${path}.changes`; }

  private async entries(): Promise<string[]> {
    try { return (await readdir(this.directory)).filter(name => name.endsWith(".json")).sort(); }
    catch (error) { if (missing(error)) return []; throw error; }
  }

  private async read(entries: string[]): Promise<State<T>> {
    let state: State<T>;
    try { state = JSON.parse((await readFile(this.path, "utf8")).replace(/^\uFEFF/, "")); }
    catch (error) { if (!missing(error)) throw error; state = { files: {} }; }
    for (const file of entries) {
      let change: Change<T>;
      try { change = JSON.parse(await readFile(join(this.directory, file), "utf8")); }
      catch (error) { if (missing(error)) return this.read(await this.entries()); throw error; }
      for (const [key, value] of Object.entries(change.files ?? {})) {
        if (value === null) delete state.files[key]; else state.files[key] = value;
      }
      Object.assign(state, change.metadata);
    }
    return state;
  }

  async load(): Promise<State<T>> {
    const entries = await this.entries();
    this.changesSincePack = entries.length;
    return this.read(entries);
  }

  async save(change: Change<T>) {
    // Independent filenames allow watcher and manual rebuild processes to write
    // concurrently without replacing each other's unrelated file cursors.
    const name = `${Date.now()}-${process.pid}-${String(this.serial++).padStart(9, "0")}-${randomUUID()}.json`;
    await atomicJson(join(this.directory, name), change);
    this.changesSincePack++;
  }

  async compact(size: number, force = false): Promise<void> {
    if (!this.changesSincePack || (!force && this.changesSincePack < Math.max(128, Math.ceil(size / 2)))) return;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const lock = join(this.directory, "packing");
    try { await writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // An interrupted pack leaves its immutable changes intact.
      const owner = Number(await readFile(lock, "utf8").catch(() => ""));
      if (Number.isSafeInteger(owner) && owner > 0) {
        try { process.kill(owner, 0); } catch (signalError) {
          if ((signalError as NodeJS.ErrnoException).code === "ESRCH") await unlink(lock).catch(() => {});
        }
      }
      return;
    }
    try {
      const entries = await this.entries();
      if (entries.length) {
        await atomicJson(this.path, await this.read(entries));
        for (const entry of entries) await unlink(join(this.directory, entry));
      }
      this.changesSincePack = 0;
    } finally { await unlink(lock); }
  }
}

export async function pruneMissingFiles<T>(files: Record<string, T>) {
  const removed: Record<string, null> = {};
  for (const path of Object.keys(files)) {
    try { await lstat(path); } catch (error) {
      if (missing(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
        delete files[path]; removed[path] = null;
      }
    }
  }
  return removed;
}
