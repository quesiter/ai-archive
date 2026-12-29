import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { archiveOrigins, fetchArchive } from "@chatarchive/contracts";
import { basename, posix, win32 } from "node:path";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import fg from "fast-glob";
import { claudeTranscriptIdentity, sourceWorkingDirectory } from "./parser.js";
import { AuthenticationRevoked } from "./sync-auth.js";

type Directory = { provider: "codex" | "claude_code"; sessionId: string; workingDirectory: string };
function directoryKey(directory: string): string {
  return (/^[a-z]:[/\\]/i.test(directory) || /^[/\\]{2}[^/\\]+[/\\]+[^/\\]+/.test(directory)
    ? win32.normalize(directory).replaceAll("\\", "/").toLowerCase() : posix.normalize(directory)).replace(/\/+$/, "");
}

/** Native transcript metadata only. Never infers a source directory from text or tool arguments. */
export async function scanHistoryWorkingDirectories(config: { codexRoots: string[]; claudeCodeRoots: string[] }) {
  const directories = new Map<string, Directory>();
  const conflicts = new Set<string>();
  const files: Array<{ path: string; key: string; workingDirectory?: string }> = [];
  for (const [provider, roots, patterns] of [
    ["codex", config.codexRoots, ["sessions/**/*.jsonl", "archived_sessions/**/*.jsonl"]],
    ["claude_code", config.claudeCodeRoots, ["**/*.jsonl", "**/*.jsonl.*"]],
  ] as const) {
    for (const root of roots) {
      const paths = await fg([...patterns], { cwd: root, absolute: true, onlyFiles: true, followSymbolicLinks: false,
        ignore: ["**/*.bak", "**/*.deleted", "**/*.tmp", "**/*.lock", "**/*.migrated", "**/*key*", "**/*token*", "**/*cookie*", "**/*credential*"] });
      for (const path of paths) {
        const metadata = await lstat(path);
        if (!metadata.isFile() || metadata.isSymbolicLink()) continue;
        const stream = createReadStream(path);
        const decoded = /\.gz$/i.test(path) ? stream.pipe(createGunzip()) : stream;
        const reader = createInterface({ input: decoded, crlfDelay: Infinity });
        let sessionId: string | undefined;
        let workingDirectory: string | undefined;
        try {
          for await (const line of reader) {
            if (!line.trim()) continue;
            let record: Record<string, unknown>;
            try { record = JSON.parse(line.replace(/^\uFEFF/, "")) as Record<string, unknown>; } catch { continue; }
            if (!record || typeof record !== "object") continue;
            if (provider === "codex") {
              if (record.type !== "session_meta") continue;
              const payload = record.payload as Record<string, unknown> | undefined;
              if (typeof payload?.id === "string") sessionId = payload.id;
              workingDirectory = sourceWorkingDirectory(payload?.cwd);
              break;
            }
            const id = record.sessionId ?? record.session_id ?? record.conversationId ?? record.conversation_id;
            if (typeof id === "string") sessionId ??= id;
            workingDirectory = sourceWorkingDirectory(record.cwd);
            if (workingDirectory) break;
          }
        } finally { reader.close(); decoded.destroy(); stream.destroy(); }
        sessionId = provider === "claude_code" ? claudeTranscriptIdentity(path, sessionId).sessionId
          : sessionId ?? basename(path).replace(/\.jsonl(?:\..+)?$/i, "");
        const key = `${provider}:${sessionId}`;
        files.push({ path, key, ...(workingDirectory ? { workingDirectory } : {}) });
        if (!workingDirectory || !sessionId || sessionId.length > 1_024) continue;
        const previous = directories.get(key);
        if (previous && directoryKey(previous.workingDirectory) !== directoryKey(workingDirectory)) conflicts.add(key);
        directories.set(key, { provider, sessionId, workingDirectory });
      }
    }
  }
  for (const key of conflicts) directories.delete(key);
  return { directories: [...directories.values()], files: files.map(({ path, key, workingDirectory }) =>
    ({ path, ...(!conflicts.has(key) && workingDirectory ? { workingDirectory } : {}) })), conflicts: [...conflicts] };
}

export async function uploadHistoryWorkingDirectories(input: {
  serverUrl: string; deviceToken: string; directories: Directory[];
}) {
  const totals = { updated: 0, unchanged: 0, notFound: 0, rejected: 0 };
  for (let offset = 0; offset < input.directories.length; offset += 500) {
    const response = await fetchArchive(archiveOrigins(input.serverUrl), "/api/v1/captures/working-directories", {
      method: "POST", headers: { Authorization: `Bearer ${input.deviceToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ directories: input.directories.slice(offset, offset + 500) }),
    }, { timeoutMs: 60_000 });
    if (response.status === 401) throw new AuthenticationRevoked();
    if (!response.ok) throw new Error(`Working directory metadata upload failed: HTTP ${response.status}`);
    const result = await response.json() as Record<string, unknown>;
    for (const key of ["updated", "unchanged", "notFound", "rejected"] as const) {
      if (typeof result[key] !== "number" || !Number.isSafeInteger(result[key]) || result[key] < 0) throw new Error("Invalid working directory metadata response");
      totals[key] += result[key];
    }
  }
  return totals;
}
