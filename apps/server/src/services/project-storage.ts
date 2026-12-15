import { lstat, opendir } from "node:fs/promises";
import { resolve } from "node:path";

export type DirectoryUsage = { bytes: number; files: number; incomplete: boolean };

function emptyUsage(): DirectoryUsage {
  return { bytes: 0, files: 0, incomplete: false };
}

export function totalUsage(...values: DirectoryUsage[]): DirectoryUsage {
  return values.reduce((total, usage) => ({
    bytes: total.bytes + usage.bytes,
    files: total.files + usage.files,
    incomplete: total.incomplete || usage.incomplete,
  }), emptyUsage());
}

// Scan each configured root once. Nested roots own their own files, and hard-linked
// backups count once. Only multi-link files need to stay in the inode set.
export async function measureStorageGroups<K extends string>(groups: Record<K, string>) {
  const result = {} as Record<K, DirectoryUsage>;
  const roots = new Map<string, DirectoryUsage>();
  for (const name of Object.keys(groups) as K[]) {
    const path = resolve(groups[name]);
    result[name] = emptyUsage();
    if (!roots.has(path)) roots.set(path, result[name]);
  }
  const links = new Set<string>();
  for (const [root, usage] of roots) {
    const pending = [root];
    while (pending.length) {
      const directory = pending.pop()!;
      try {
        if (!(await lstat(directory)).isDirectory()) {
          usage.incomplete = true;
          continue;
        }
        for await (const entry of await opendir(directory)) {
          const path = resolve(directory, entry.name);
          if (roots.has(path)) continue;
          if (entry.isDirectory()) pending.push(path);
          if (!entry.isFile()) continue;
          try {
            const stat = await lstat(path, { bigint: true });
            if (!stat.isFile()) continue;
            if (stat.nlink > 1n && stat.ino !== 0n) {
              const key = `${stat.dev}:${stat.ino}`;
              if (links.has(key)) continue;
              links.add(key);
            }
            usage.bytes += Number(stat.size);
            usage.files++;
          } catch {
            usage.incomplete = true;
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || directory !== root) usage.incomplete = true;
      }
    }
  }
  return result;
}

export async function measureImportStorage(paths: string[]): Promise<DirectoryUsage> {
  const groups = await measureStorageGroups(Object.fromEntries(paths.map((path, i) => [String(i), path])));
  return totalUsage(...Object.values(groups));
}
