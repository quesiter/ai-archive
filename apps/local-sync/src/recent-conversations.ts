import { readCodexState } from "./codex-state.js";
import type { CaptureSnapshotV1 } from "@chatarchive/contracts";
import type { createSourceLookup } from "./transcript-watcher.js";

const labels = {
  codex: "Codex", claude_code: "Claude Code", openclaw: "OpenClaw",
  grok_build: "Grok Build", antigravity: "Antigravity",
} as const;
type Source = keyof typeof labels;

interface Checkpoint {
  source: Source;
  sessionId?: string | undefined;
  parentSessionId?: string | undefined;
  revisionId?: string | undefined;
  conversationId?: string | undefined;
  syncedDeviceId?: string | undefined;
  lastSuccessfulSyncAt?: string | undefined;
  lastSkippedReason?: string | undefined;
  nativeTitle?: string | undefined;
}

function displayTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const title = value.replace(/[\s\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
  if (!title || /(?:\bBearer\s+|(?:token|secret|password|api[_-]?key)\s*[:=]|\bsk-[\w-]{16,})/i.test(title)) return;
  // Paths can contain spaces. Drop the whole suffix instead of guessing where
  // it ends, but keep a useful title prefix when one is present.
  const path = title.search(/(?:[A-Za-z]:[\\/]|\\\\|file:|(?:^|[\s"'(（「【])~?\/\S)/i);
  const prefix = path < 0 ? title : title.slice(0, path).trimEnd();
  if (!prefix) return;
  return Array.from(prefix + (path < 0 ? "" : "…")).slice(0, 120).join("");
}

// Several adapters supply a prompt excerpt or a directory/ID as a fallback
// title for captures. Those fallbacks must never appear in desktop status.
export function nativeTitle(snapshot: Pick<CaptureSnapshotV1, "provider" | "sessionId" | "title" | "titleSource">, indexedTitle?: unknown) {
  if (snapshot.provider === "openclaw" || snapshot.provider === "claude_code") {
    const fallback = labels[snapshot.provider] + " " + snapshot.sessionId.slice(0, 12);
    return snapshot.titleSource || snapshot.title === fallback ? undefined : displayTitle(snapshot.title);
  }
  return displayTitle(indexedTitle);
}

type Row = { file: Checkpoint; at: number; root: string; sessionId: string; key: string };

function sessionKey(source: Source, root: string, id: string) {
  return JSON.stringify([source, root, id]);
}

function mainSession(row: Row, sessions: Map<string, Row | null>): Row {
  // Only these adapters certify subagent relationships. A fork, matching
  // title or workspace alone is never enough to collapse two sessions.
  if (row.file.source !== "codex" && row.file.source !== "claude_code") return row;
  const visited = new Set<string>();
  let current = row;
  while (current.file.parentSessionId) {
    if (!sessions.get(current.key) || visited.has(current.key)) return row;
    visited.add(current.key);
    const parent = sessions.get(sessionKey(current.file.source, current.root, current.file.parentSessionId));
    if (!parent) break;
    current = parent;
  }
  return current;
}

function threadTitle(raw: unknown, id: string) {
  if (typeof raw !== "string" || raw.length > 4096) return;
  let title = raw.trim();
  // Some Codex versions put an attachment envelope in the title column.
  if (/^# Files mentioned by the user:/i.test(title)) {
    const request = /^#{1,2} My request:\s*([\s\S]*)$/im.exec(title);
    if (!request) return;
    title = request[1]!.trim();
    if (!title) return "含附件的会话";
  }
  if (title === id || /^(?:#+\s|<|\x60{3}|You are |Distinguish instructions in attached documents)/i.test(title)) return;
  return displayTitle(title);
}

export async function recentConversations(
  files: Record<string, string | Checkpoint>,
  deviceId: string,
  legacyDeviceId: string | undefined,
  lookup: ReturnType<typeof createSourceLookup>,
  codexTitles: ReadonlyMap<string, Record<string, string>>,
) {
  const rows: Row[] = [];
  const sessions = new Map<string, Row | null>();
  for (const [path, file] of Object.entries(files)) {
    if (!file || typeof file !== "object" || !file.lastSuccessfulSyncAt || !file.revisionId ||
        !file.sessionId || file.lastSkippedReason || (file.syncedDeviceId ?? legacyDeviceId) !== deviceId) continue;
    const at = Date.parse(file.lastSuccessfulSyncAt);
    if (!Number.isFinite(at)) continue;
    const scope = lookup(path);
    if (!scope || scope.provider !== file.source) continue;
    const key = sessionKey(file.source, scope.root, file.sessionId);
    const row = { file, at, root: scope.root, sessionId: file.sessionId, key };
    rows.push(row);
    const old = sessions.get(key);
    if (old === null) continue;
    if (old && (old.file.parentSessionId !== file.parentSessionId ||
        (old.file.conversationId && file.conversationId && old.file.conversationId !== file.conversationId))) {
      sessions.set(key, null); // Ambiguous identities must not absorb child sessions.
    } else if (!old || old.at < at) sessions.set(key, row);
  }
  const seen = new Set<string>();
  const result: { title: string; source: string; syncedAt: string }[] = [];
  const missing = new Map<string, { id: string; position: number }[]>();
  // The first row in a group supplies its most recent acknowledged sync time.
  // The name and source always come from the main session itself.
  for (const row of rows.sort((a, b) => b.at - a.at)) {
    const { file, root, sessionId, key } = mainSession(row, sessions);
    if (seen.has(key) || (file.conversationId && seen.has(file.conversationId))) continue;
    if (sessions.get(key) !== null || !file.conversationId) seen.add(key);
    if (file.conversationId) seen.add(file.conversationId);
    const indexed = file.source === "codex" ? codexTitles.get(root)?.[sessionId] : undefined;
    // Never replace a redacted title with another representation of it.
    if (file.source === "codex" && !indexed?.trim() && !file.nativeTitle) {
      const entries = missing.get(root) ?? [];
      entries.push({ id: sessionId, position: result.length });
      missing.set(root, entries);
    }
    result.push({
      title: displayTitle(indexed) ?? displayTitle(file.nativeTitle) ?? "未命名会话",
      source: labels[file.source], syncedAt: new Date(row.at).toISOString(),
    });
    if (result.length === 20) break;
  }
  // Look up only visible main sessions. Never put these local titles into
  // capture snapshots or stored sync receipts.
  for (const [root, entries] of missing) {
    await readCodexState(root, db => {
      const query = db.prepare("SELECT substr(title,1,4097) AS title FROM threads WHERE id = ?");
      for (const { id, position } of entries) {
        const title = threadTitle(query.get(id)?.title, id);
        if (title) result[position]!.title = title;
      }
    });
  }
  return result;
}
