import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scanHistoryWorkingDirectories, uploadHistoryWorkingDirectories } from "../src/working-directory-history.js";

const roots: string[] = [];
afterEach(async () => { vi.unstubAllGlobals(); await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function fixture() { const root = await mkdtemp(join(tmpdir(), "cwd-history-")); roots.push(root); return root; }
async function transcript(root: string, path: string, record: unknown) {
  const file = join(root, path);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, JSON.stringify(record) + "\nDO NOT PARSE THE MESSAGE BODY\n");
  await utimes(file, new Date("2020-01-01"), new Date("2020-01-01"));
}

describe("native source working directory history", () => {
  it("reads metadata across every old/archived Codex and Claude file without sampling messages", async () => {
    const root = await fixture();
    const claude = await fixture();
    await transcript(root, "sessions/2020/thread.jsonl", { type: "session_meta", payload: { id: "thread", cwd: "F:\\AI_IDE\\ChatArchive" } });
    await transcript(root, "archived_sessions/old.jsonl", { type: "session_meta", payload: { id: "old", cwd: "/repo/archive" } });
    await transcript(claude, "projects/very/old/claude.jsonl", { sessionId: "claude", cwd: "/repo/claude" });
    await transcript(claude, "projects/very/old/claude/subagents/agent-abc.jsonl", { sessionId: "claude", cwd: "/repo/worktree" });
    const result = await scanHistoryWorkingDirectories({ codexRoots: [root], claudeCodeRoots: [claude] });
    expect(result.files).toHaveLength(4);
    expect(result.directories).toEqual(expect.arrayContaining([
      { provider: "codex", sessionId: "thread", workingDirectory: "F:\\AI_IDE\\ChatArchive" },
      { provider: "codex", sessionId: "old", workingDirectory: "/repo/archive" },
      { provider: "claude_code", sessionId: "claude", workingDirectory: "/repo/claude" },
      { provider: "claude_code", sessionId: "claude:agent-abc", workingDirectory: "/repo/worktree" },
    ]));
  });

  it("excludes conflicting source records and never interprets quoted paths as metadata", async () => {
    const root = await fixture();
    await transcript(root, "sessions/one.jsonl", { type: "session_meta", payload: { id: "same", cwd: "/repo/one" } });
    await transcript(root, "archived_sessions/two.jsonl", { type: "session_meta", payload: { id: "same", cwd: "/repo/two" } });
    await transcript(root, "sessions/quoted.jsonl", { type: "session_meta", payload: { id: "quoted", text: "<cwd>/repo/one</cwd>" } });
    const result = await scanHistoryWorkingDirectories({ codexRoots: [root], claudeCodeRoots: [] });
    expect(result.conflicts).toEqual(["codex:same"]);
    expect(result.directories).toEqual([]);
    expect(result.files.every((file) => !file.workingDirectory)).toBe(true);
  });

  it("recognizes Windows spelling variants as the same source directory", async () => {
    const root = await fixture();
    await transcript(root, "sessions/one.jsonl", { type: "session_meta", payload: { id: "same", cwd: "F:\\AI_IDE\\ChatArchive\\" } });
    await transcript(root, "archived_sessions/two.jsonl", { type: "session_meta", payload: { id: "same", cwd: "f:/ai_ide/chatarchive" } });
    const result = await scanHistoryWorkingDirectories({ codexRoots: [root], claudeCodeRoots: [] });
    expect(result.conflicts).toEqual([]);
    expect(result.directories).toHaveLength(1);
  });

  it("uploads bounded metadata batches and rejects an unsupported server response", async () => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const count = JSON.parse(String(init.body)).directories.length;
      return new Response(JSON.stringify({ updated: count, unchanged: 0, notFound: 0, rejected: 0 }));
    });
    vi.stubGlobal("fetch", fetch);
    const directories = Array.from({ length: 501 }, (_, index) => ({ provider: "codex" as const, sessionId: `thread-${index}`, workingDirectory: "/repo/app" }));
    expect(await uploadHistoryWorkingDirectories({ serverUrl: "https://example.test", deviceToken: "test-only", directories })).toMatchObject({ updated: 501 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({ directories: directories.slice(0, 500) });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ version: "old" }))));
    await expect(uploadHistoryWorkingDirectories({ serverUrl: "https://example.test", deviceToken: "test-only", directories })).rejects.toThrow("Invalid");
  });
});
