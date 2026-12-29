import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CaptureSnapshotV1Schema } from "@chatarchive/contracts";
import { antigravitySourceInfo, readAntigravityDatabase } from "../src/antigravity-db.js";
import { EmptyAntigravityTranscriptError, parseAntigravitySteps } from "../src/antigravity.js";
import { Proto } from "../src/antigravity-protobuf.js";
import { answer, createDatabase, insertStep, prompt, proto, step } from "./antigravity-fixture.js";

const capturedAt = new Date("2026-11-26T10:00:00Z");
const parse = (steps: Parameters<typeof parseAntigravitySteps>[0]["steps"]) => parseAntigravitySteps({ sessionId: "session", steps, capturedAt });
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

describe("Antigravity 2.35 SQLite step display fields", () => {
  it("captures conversation text and bounded tool summaries without model context, signatures or media", () => {
    const snapshot = parse([
      step(0, 14, 19, proto([2, "Question"], [3, proto([1, "Question"])], [12, proto([1, "private configuration"])], [9, "image bytes"])),
      step(1, 15, 20, proto([1, "Unmodified"], [8, "Displayed answer"], [3, "Displayed thought"], [16, "private raw thinking"],
        [14, "opaque signature"], [7, proto([2, "read_file"], [3, "private arguments"]) ])),
      step(2, 132, 140, proto([2, proto([1, "Result"], [6, "private payload"], [7, "private output uri"]) ]), 3,
        proto([4, proto([2, "read_file"], [3, "private arguments"]) ])),
      step(3, 101, 114, proto([1, "System notice"])),
    ]);
    expect(CaptureSnapshotV1Schema.safeParse(snapshot).success).toBe(true);
    expect(snapshot.messages.map(message => message.role)).toEqual(["user", "assistant", "tool", "system"]);
    expect(snapshot.messages[0]?.segments).toEqual([{ type: "text", content: "Question" }]);
    expect(snapshot.messages[1]?.segments).toEqual([
      { type: "reasoning", content: "Displayed thought" }, { type: "text", content: "Displayed answer" }, { type: "tool_status", content: "Tool: read_file" },
    ]);
    expect(snapshot.messages[2]?.segments[0]?.content).toBe("read_file (completed)\nResult");
    expect(snapshot.messages[0]?.createdAt).toBe("2026-11-26T08:00:00.123Z");
    expect(snapshot.completeness.status).toBe("partial");
    expect(JSON.stringify(snapshot)).not.toMatch(/private|signature|image bytes|Unmodified/);
  });

  it("retains step identity when an answer changes and excludes cleared trajectory steps", () => {
    const first = parse([prompt(0, "Question"), answer(1, "First", 2)]);
    const second = parse([answer(2, "Cleared", 5), answer(1, "First second"), prompt(0, "Question")]);
    expect(first.completeness).toMatchObject({ status: "partial", stable: false, bottomReached: false });
    expect(second.completeness.status).toBe("complete");
    expect(first.messages[1]?.externalMessageId).toBe(second.messages[1]?.externalMessageId);
    expect(second.messages.map(message => message.ordinal)).toEqual([0, 1]);
    expect(JSON.stringify(second)).not.toContain("Cleared");
  });

  it("marks unsupported or damaged records partial while retaining known messages", () => {
    const snapshot = parse([
      prompt(0, "Known prompt"), { ...answer(1, "Future format"), step_format: 1 },
      { ...answer(2, "Truncated"), step_payload: Buffer.from([0xa2, 1, 99]) },
      step(3, 999, 190, proto([1, "Unknown payload"])), answer(4, "Known answer"),
    ]);
    expect(snapshot.completeness).toMatchObject({ status: "partial", topReached: false, bottomReached: false });
    expect(snapshot.messages).toHaveLength(2);
    expect(JSON.stringify(snapshot)).not.toMatch(/Future format|Truncated|Unknown payload/);
    expect(() => parse([])).toThrow(EmptyAntigravityTranscriptError);
    expect(() => new Proto(Buffer.from([0x08, ...Array(11).fill(0xff)]))).toThrow();
    expect(() => new Proto(Buffer.from([0x0a, 0xff, 0x01]))).toThrow();
  });

  it("preserves renamed titles, child identity and an unambiguous workspace URI", () => {
    const snapshot = parseAntigravitySteps({
      sessionId: "child", capturedAt, steps: [prompt(0, "Prompt")], summary: { title: "Renamed" },
      trajectoryMetadata: proto([5, "parent"], [7, "file:///F:/work%20folder/project"], [1, proto([1, "file:///F:/work%20folder/project"]) ]),
    });
    expect(snapshot).toMatchObject({ title: "Renamed", parentSessionId: "parent", workingDirectory: "F:\\work folder\\project" });
    expect(CaptureSnapshotV1Schema.safeParse(snapshot).success).toBe(true);
    expect(parseAntigravitySteps({ sessionId: "multi", capturedAt, steps: [prompt(0, "Prompt")],
      trajectoryMetadata: proto([7, "file:///one"], [7, "file:///two"]) }).workingDirectory).toBeUndefined();
  });

  it("keeps attachment-only prompts with an explicit partial-content marker", () => {
    const snapshot = parse([step(0, 14, 19, proto([9, "opaque media"]))]);
    expect(snapshot.messages[0]?.role).toBe("user");
    expect(snapshot.completeness.status).toBe("partial");
    expect(JSON.stringify(snapshot)).not.toContain("opaque media");
  });

  it("includes visible errors without diagnostics or errors hidden by Antigravity", () => {
    const body = proto([3, proto([1, "Visible error"], [3, "private diagnostics"], [9, "private model error"])], [5, 1]);
    const snapshot = parse([prompt(0, "Question"), step(1, 17, 24, body), step(2, 17, 24, proto([3, proto([1, "Hidden error"]) ]))]);
    expect(snapshot.messages[1]?.segments[0]?.content).toBe("Visible error");
    expect(snapshot.completeness.status).toBe("complete");
    expect(JSON.stringify(snapshot)).not.toMatch(/private|Hidden error/);
  });
});

describe("Antigravity database snapshots", () => {
  it("reads committed WAL-only updates and titles without changing source databases", async () => {
    const directory = await mkdtemp(join(tmpdir(), "antigravity-test-")); directories.push(directory);
    await mkdir(join(directory, "conversations"));
    const path = join(directory, "conversations", "session.db");
    const database = createDatabase(path);
    const summaries = new DatabaseSync(join(directory, "conversation_summaries.db"));
    summaries.exec("PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, parent_conversation_id TEXT); INSERT INTO conversation_summaries VALUES ('session','Original title','')");
    const hashes = async () => Promise.all([path, path + "-wal"].map(async file => createHash("sha256").update(await readFile(file)).digest("hex")));
    try {
      const before = await hashes();
      const info = await antigravitySourceInfo(path);
      expect((await readAntigravityDatabase(path, capturedAt)).messages).toHaveLength(2);
      expect(await hashes()).toEqual(before);
      const names = await readdir(join(directory, "conversations"));
      insertStep(database, answer(1, "Updated answer"));
      expect((await antigravitySourceInfo(path)).stamp).not.toBe(info.stamp);
      const update = await readAntigravityDatabase(path, capturedAt);
      expect(update.messages[1]?.segments[0]?.content).toBe("Updated answer");
      expect(update.title).toBe("Original title");
      summaries.exec("UPDATE conversation_summaries SET title='Renamed title'");
      expect((await readAntigravityDatabase(path, capturedAt)).title).toBe("Renamed title");
      expect(await readdir(join(directory, "conversations"))).toEqual(names);
      database.exec("UPDATE trajectory_meta SET cascade_id='different'");
      await expect(readAntigravityDatabase(path, capturedAt)).rejects.toThrow("identity");
    } finally { summaries.close(); database.close(); }
  });
});
