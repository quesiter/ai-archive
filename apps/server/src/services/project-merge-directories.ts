import { posix, win32 } from "node:path";

type ProjectDirectories = { workingDirectories?: readonly string[] };

/** Compare source metadata without resolving paths on the server's filesystem.
 * A Windows drive/UNC path is case insensitive; a POSIX path is case sensitive.
 * Relative paths, home shortcuts and directory names alone cannot identify work.
 */
export function normalizeWorkingDirectory(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const directory = value.trim();
  if (!directory || /[\u0000-\u001f\u007f]/u.test(directory)) return null;
  if (/^[a-z]:[/\\]/iu.test(directory) || /^[/\\]{2}[^/\\]+[/\\]+[^/\\]+(?:[/\\]|$)/u.test(directory)) {
    const normalized = win32.normalize(directory).replaceAll("\\", "/").toLocaleLowerCase("en-US");
    return /^[a-z]:\/$/u.test(normalized) ? normalized : normalized.replace(/\/+$/u, "");
  }
  if (!directory.startsWith("/")) return null;
  const normalized = posix.normalize(directory);
  return normalized === "/" ? normalized : normalized.replace(/\/+$/u, "");
}

export function normalizedProjectDirectories(project: ProjectDirectories): string[] {
  return [...new Set((project.workingDirectories ?? []).map(normalizeWorkingDirectory)
    .filter((directory): directory is string => directory !== null))].sort();
}

export function projectDirectoryMatchReason(project: ProjectDirectories): string {
  const directories = normalizedProjectDirectories(project);
  return `来源工作目录相同：${directories.slice(0, 3).map((directory) => `“${directory}”`).join("、")}${directories.length > 3 ? `等 ${directories.length} 个目录` : ""}。`;
}

/** A shared directory cannot hide extra, conflicting source directories. */
export function projectDirectoryIdentity(
  left: ProjectDirectories,
  right: ProjectDirectories,
): "same" | "different" | "unknown" {
  const a = normalizedProjectDirectories(left);
  const b = normalizedProjectDirectories(right);
  if (!a.length || !b.length) return "unknown";
  return a.length === b.length && a.every((directory, index) => directory === b[index])
    ? "same" : "different";
}
