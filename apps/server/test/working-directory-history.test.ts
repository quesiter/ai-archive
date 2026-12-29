import { beforeEach, describe, expect, it, vi } from "vitest";
import { backfillHistoryWorkingDirectories } from "../src/services/working-directory-history.js";
const mocks = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("../src/db.js", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("../src/services/redaction.js", () => ({ loadEnabledCustomRedactionRules: vi.fn(async () => []),
  redactSensitiveTextForStorage: vi.fn((text: string) => ({ text })) }));
function database(rows: unknown[][]) {
  const set = vi.fn(() => ({ where: vi.fn(async () => undefined) }));
  const tx = { execute: vi.fn(async () => []), update: vi.fn(() => ({ set })), select: vi.fn(() => {
    const chain = { from: () => chain, where: () => chain, limit: async () => rows.shift() ?? [] };
    return chain;
  }) };
  mocks.transaction.mockImplementation((run) => run(tx));
  return { tx, set };
}
describe("working directory metadata backfill", () => {
  beforeEach(() => vi.clearAllMocks());
  it("only fills an existing archive's missing directory and leaves its other facts untouched", async () => {
    const { tx, set } = database([[{ id: "conversation-id", workingDirectory: null }]]);
    expect(await backfillHistoryWorkingDirectories({ directories: [{ provider: "codex", sessionId: "thread", workingDirectory: "F:\\AI_IDE\\ChatArchive" }] }, "source-device"))
      .toEqual({ updated: 1, unchanged: 0, notFound: 0, rejected: 0 });
    expect(tx.update).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith({ workingDirectory: "F:\\AI_IDE\\ChatArchive" });
  });
  it("reports identical, missing and conflicting archived sources without overwriting a known directory", async () => {
    const { tx } = database([[{ id: "one", workingDirectory: "/repo/app" }], [], [{ id: "two", workingDirectory: "/repo/other" }]]);
    expect(await backfillHistoryWorkingDirectories({ directories: ["one", "missing", "two"].map((sessionId) => ({ provider: "claude_code", sessionId, workingDirectory: "/repo/app" })) }, "source-device"))
      .toEqual({ updated: 0, unchanged: 1, notFound: 1, rejected: 1 });
    expect(tx.update).not.toHaveBeenCalled();
  });
  it("rejects relative paths and oversized batches before opening a transaction", async () => {
    for (const directories of [[{ provider: "codex", sessionId: "thread", workingDirectory: "../repo" }],
      Array.from({ length: 501 }, () => ({ provider: "codex", sessionId: "thread", workingDirectory: "/repo/app" }))]) {
      await expect(backfillHistoryWorkingDirectories({ directories }, "source-device")).rejects.toThrow();
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
