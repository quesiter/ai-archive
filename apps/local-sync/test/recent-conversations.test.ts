import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { nativeTitle, recentConversations } from "../src/recent-conversations.js";
import { createSourceLookup } from "../src/transcript-watcher.js";

const root = resolve("fixtures/codex");
const lookup = createSourceLookup({ openClawRoot: resolve("fixtures/openclaw"), codexRoots: [root], claudeCodeRoots: [] });
const path = (name: string) => join(root, "sessions", name + ".jsonl");
const item = {
  source: "codex", sessionId: "thread", revisionId: "receipt", conversationId: "chat",
  lastSuccessfulSyncAt: "2026-12-28T09:00:00.000Z",
} as const;

describe("recent desktop conversations", () => {
  it("recovers names for migrated Codex receipts and refreshes renamed titles without changing sync time", async () => {
    const files = { [path("old")]: { ...item, filePath: "private", title: "sensitive prompt" } };
    const titles = new Map([[root, { thread: "  规划\n发布  " }]]);
    const report = () => recentConversations(files, "current", "current", lookup, titles);
    expect(await report()).toEqual([{ source: "Codex", title: "规划 发布", syncedAt: item.lastSuccessfulSyncAt }]);
    titles.set(root, { thread: "修订版本" });
    expect(await report()).toEqual([{ source: "Codex", title: "修订版本", syncedAt: item.lastSuccessfulSyncAt }]);
    expect(await recentConversations(files, "new", "current", lookup, titles)).toEqual([]);
    expect(await recentConversations(files, "new", "", lookup, titles)).toEqual([]);
  });

  it("excludes failures, unrelated roots, other devices and duplicate sessions or receipts", async () => {
    const files = {
      [path("legacy")]: "hash",
      [path("ignored")]: { ...item, lastSkippedReason: "too large" },
      [path("not-acknowledged")]: { ...item, revisionId: undefined },
      [path("invalid")]: { ...item, lastSuccessfulSyncAt: "bad date" },
      [path("foreign")]: { ...item, syncedDeviceId: "old" },
      [resolve("outside.jsonl")]: item,
      [path("first")]: { ...item, sessionId: "other" },
      [path("duplicate")]: { ...item, conversationId: undefined },
      [path("latest")]: {
        ...item, syncedDeviceId: "current", nativeTitle: "Last success", lastSuccessfulSyncAt: "2026-12-28T10:00:00Z",
      },
    };
    expect(await recentConversations(files, "current", "current", lookup, new Map())).toEqual([
      { source: "Codex", title: "Last success", syncedAt: "2026-12-28T10:00:00.000Z" },
    ]);
    expect(await recentConversations(files, "new", "current", lookup, new Map())).toEqual([]);
  });

  it("retains the newest 20 receipts in descending order, independent of local file changes", async () => {
    const files = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [path(String(i)), {
      ...item, sessionId: String(i), conversationId: undefined, modifiedAt: 1000 - i,
      lastSuccessfulSyncAt: new Date(1000 * i).toISOString(),
    }]));
    const result = await recentConversations(files, "same", "same", lookup, new Map());
    expect(result).toHaveLength(20);
    expect(result[0]).toEqual({ source: "Codex", title: "未命名会话", syncedAt: new Date(24_000).toISOString() });
    expect(result.at(-1)?.syncedAt).toBe(new Date(5_000).toISOString());
  });

  it("groups acknowledged nested subagents before limiting, keeping independent forks and the latest group time", async () => {
    const agent = (id: string, parent: string | undefined, seconds: number) => ({
      ...item, sessionId: id, conversationId: id, parentSessionId: parent,
      lastSuccessfulSyncAt: new Date(seconds * 1000).toISOString(),
    });
    const files = {
      [path("main")]: agent("main", undefined, 1),
      [path("fork")]: agent("fork", undefined, 2),
      [path("other")]: agent("other", undefined, 3),
      [path("child")]: agent("child", "main", 4),
      ...Object.fromEntries(Array.from({ length: 25 }, (_, i) =>
        [path("nested" + i), agent("nested" + i, "child", i + 5)])),
    };
    const titles = new Map([[root, { main: "Main", fork: "Main", child: "Agent", other: "Other" }]]);
    expect(await recentConversations(files, "current", "current", lookup, titles)).toEqual([
      { title: "Main", source: "Codex", syncedAt: new Date(29_000).toISOString() },
      { title: "Other", source: "Codex", syncedAt: new Date(3_000).toISOString() },
      { title: "Main", source: "Codex", syncedAt: new Date(2_000).toISOString() },
    ]);
  });

  it("keeps a child title when the parent is missing, belongs to another device, or is in a different root", async () => {
    const second = resolve("fixtures/second");
    const scopes = createSourceLookup({ openClawRoot: resolve("fixtures/openclaw"), codexRoots: [root, second], claudeCodeRoots: [] });
    const child = { ...item, sessionId: "child", conversationId: "child", parentSessionId: "thread", nativeTitle: "Child" };
    const files = {
      [path("child")]: child,
      [path("parent")]: { ...item, syncedDeviceId: "old" },
      [path("no-ack")]: { ...item, revisionId: undefined },
      [join(second, "sessions/a.jsonl")]: { ...item, nativeTitle: "Unrelated" },
    };
    const rows = await recentConversations(files, "new", "new", scopes, new Map());
    expect(rows.map(row => row.title).sort()).toEqual(["Child", "Unrelated"]);
  });

  it("does not fold cycles or ambiguous parents into a false conversation", async () => {
    const files = {
      [path("a")]: { ...item, sessionId: "a", conversationId: "1", parentSessionId: "b", nativeTitle: "A" },
      [path("b")]: { ...item, sessionId: "b", conversationId: "2", parentSessionId: "a", nativeTitle: "B" },
      [path("first")]: { ...item, conversationId: "3", nativeTitle: "First" },
      [path("second")]: { ...item, conversationId: "4", nativeTitle: "Second" },
      [path("c")]: { ...item, sessionId: "c", conversationId: "5", parentSessionId: "thread", nativeTitle: "C" },
    };
    const rows = await recentConversations(files, "current", "current", lookup, new Map());
    expect(rows.map(row => row.title).sort()).toEqual(["A", "B", "C", "First", "Second"]);
  });

  it("reads missing titles from the latest local Codex WAL without exposing attachment headers", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dir = await mkdtemp(join(tmpdir(), "codex-title-"));
    const scope = createSourceLookup({ openClawRoot: resolve("fixtures/openclaw"), codexRoots: [dir], claudeCodeRoots: [] });
    const db = new DatabaseSync(join(dir, "state_10.sqlite"));
    try {
      new DatabaseSync(join(dir, "state_9.sqlite")).close();
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT)");
      db.prepare("INSERT INTO threads VALUES (?,?)").run("thread", "图片预览");
      const report = async (indexed?: string, nativeTitle?: string) => {
        const rows = await recentConversations({
          [join(dir, "sessions", "main.jsonl")]: { ...item, nativeTitle },
        }, "same", "same", scope, new Map([[dir, indexed ? { thread: indexed } : {}]]));
        return rows[0]?.title;
      };
      expect(await report()).toBe("图片预览");
      expect(await report("重命名", "已保存")).toBe("重命名");
      expect(await report(undefined, "已保存")).toBe("已保存");
      expect(await report("token=secret")).toBe("未命名会话");
      const update = db.prepare("UPDATE threads SET title = ?");
      const header = "# Files mentioned by the user:\n## log: C:\\private\\log\n# My request:";
      update.run(header.replace("# My request:", "## My request:"));
      expect(await report()).toBe("含附件的会话");
      update.run(header + "\n检查同步");
      expect(await report()).toBe("检查同步");
      for (const title of ["C:\\private\\log", "token=secret", "# AGENTS.md instructions", "<environment_context>", "thread"]) {
        update.run(title);
        expect(await report()).toBe("未命名会话");
      }
      db.exec("DROP TABLE threads");
      expect(await report()).toBe("未命名会话");
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("only accepts native titles, never generated prompt fallbacks, credentials, paths or identifiers", () => {
    const info = { sessionId: "session", title: "Private user message" };
    for (const provider of ["grok_build", "antigravity", "codex"] as const) {
      expect(nativeTitle({ ...info, provider })).toBeUndefined();
      expect(nativeTitle({ ...info, provider }, "Official name")).toBe("Official name");
    }
    expect(nativeTitle({ ...info, provider: "claude_code", titleSource: "first_user_message" })).toBeUndefined();
    for (const title of ["OpenClaw session", "C:\\private\\transcript.jsonl", "/Users/test", "Bearer abc", "apiKey=abc"]) {
      expect(nativeTitle({ ...info, provider: "openclaw", title })).toBeUndefined();
    }
    expect(nativeTitle({ ...info, provider: "claude_code", title: "新会话" })).toBe("新会话");
    expect(nativeTitle({ ...info, provider: "codex" }, "排查启动 C:\\private files\\test")).toBe("排查启动…");
    expect(nativeTitle({ ...info, provider: "codex" }, "部署 /srv/hidden config")).toBe("部署…");
    expect(nativeTitle({ ...info, provider: "codex" }, "排查服务 token=private")).toBeUndefined();
    expect(nativeTitle({ ...info, provider: "openclaw", title: "📦".repeat(130) })).toBe("📦".repeat(120));
  });
});
