import { afterEach, expect, it, vi } from "vitest";
import type { CaptureSnapshotV1 } from "@ai-archive/contracts";
import { InlineImages, archiveOriginals, originalFailure, planOriginals, type OriginalUpload } from "../lib/originals";
import type { NativeConversation } from "../lib/native-conversation";

afterEach(() => vi.unstubAllGlobals());

it("continues through a mixed batch but does not release deletion when any original is missing", async () => {
  const native: NativeConversation = { messages: [{ externalMessageId: "m", ordinal: 0, role: "user",
    segments: [{ type: "text", content: "Files" }] }] };
  const snapshot = { messages: native.messages, sessionId: "s", provider: "chatgpt",
    sourceKind: "chatgpt_current_branch" } as CaptureSnapshotV1;
  const attachments = Array.from({ length: 14 }, (_, i) => ({
    id: "file-" + i, name: i < 9 ? i + ".md" : i + ".png", size: i === 1 ? undefined : 3,
  }));
  planOriginals(native, { conversation_id: "s", mapping: { node: { message: {
    id: "m", metadata: { attachments }, content: { parts: [] },
  } } } }, "s", async id => {
    if (id === "file-0") throw new Error("private download URL");
    return { download_url: "https://chatgpt.com/original" };
  });
  vi.stubGlobal("location", new URL("https://chatgpt.com/c/s"));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("abc")));
  const upload = vi.fn(async (f: OriginalUpload) => ({ ...f, id: "saved" }));
  expect(await archiveOriginals(native, snapshot, "rev", () => true, upload)).toBe(0);
  expect(upload).toHaveBeenCalledTimes(12);
  expect(originalFailure(native)).toContain("1.md 缺少原件大小");
  expect(originalFailure(native)).toContain("0.md 原站未返回可用下载地址");
  expect(originalFailure(native)).not.toContain("private");
});

it.each(["ok", "missing", "mismatch", "too-large", "changed", "corrupt", "untrusted", "incomplete", "partial"])(
  "checks every original before cleanup: %s", async scenario => {
    const native: NativeConversation = { messages: [{ externalMessageId: "m", ordinal: 0, role: "user",
      segments: [{ type: "text", content: "Question" }] }] };
    const snapshot = { messages: native.messages, sessionId: "s", provider: "chatgpt",
      sourceKind: "chatgpt_current_branch" } as CaptureSnapshotV1;
    const file = { id: "file-example", size: scenario === "too-large" ? 17000000 : 3, name: "file.webp" };
    const raw = { conversation_id: "s", mapping: { node: { message: { id: "m",
      content: { parts: [{ content_type: "image_asset_pointer",
        asset_pointer: "sediment://" + (scenario === "mismatch" ? "file-other" : file.id) }] },
      metadata: { attachments: scenario === "missing" ? [] : [file, { ...file, id: "file-second" }] },
    } } } };
    vi.stubGlobal("location", new URL("https://chatgpt.com/c/s"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(scenario === "incomplete" ? "ab" : "abc")));
    planOriginals(native, raw, "s", async () => ({
      download_url: scenario === "untrusted" ? "https://not-trusted.example/file" : "https://chatgpt.com/file",
    }));
    let calls = 0;
    const upload = vi.fn(async (f: OriginalUpload) => {
      calls++;
      return { id: "saved", revisionId: "rev", size: f.size,
        digest: scenario === "corrupt" || (scenario === "partial" && calls === 2) ? "bad" : f.digest };
    });
    const count = await archiveOriginals(native, snapshot, "rev", () => scenario !== "changed", upload);
    expect(count).toBe(scenario === "ok" ? 2 : 0);
    if (scenario === "untrusted") expect(fetch).not.toHaveBeenCalled();
    if (scenario === "partial") {
      expect(calls).toBe(2);
      expect(originalFailure(native)).toContain("已核验 1 个原件");
    }
    if (scenario === "ok") expect(upload.mock.calls[0]?.[0].data).toBe("YWJj");
  },
);

it("binds unique inline bytes to the assistant message and requires an exact receipt", async () => {
  const images = new InlineImages();
  const snapshot = { messages: [{ externalMessageId: "a", role: "assistant" }], sessionId: "s",
    provider: "chatgpt", sourceKind: "chatgpt_current_branch" } as CaptureSnapshotV1;
  const svg = "data:image/svg+xml,%3Csvg%2F%3E";
  images.collect("a", svg);
  images.collect("a", svg);
  const upload = vi.fn(async (f: OriginalUpload) => ({ ...f, id: "saved" }));
  expect(await images.save(snapshot, "rev", () => true, upload)).toBe(1);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(upload.mock.calls[0]?.[0]).toMatchObject({ messageKey: "a", data: btoa("<svg/>"), size: 6 });
  await expect(images.save(snapshot, "rev", () => true, async f => ({ ...f, id: "saved", digest: "wrong" }))).rejects.toThrow();
  expect(images.collect("a", "data:image/png;base64,YWJj")).toBe(false);
  expect(images.changed).toBe(true);
  const other = new InlineImages();
  other.collect("other", svg);
  await expect(other.save(snapshot, "rev", () => true, upload)).rejects.toThrow();
  expect(upload).toHaveBeenCalledTimes(1);
});

it.each([
  ['attachment; filename="report.html"', 1],
  ["attachment; filename*=UTF-8''report.html", 1],
  ['attachment; filename="other.html"', 0],
  ['inline; filename="report.html"', 0],
  ['', 0],
] as const)("checks HTML file identity before upload %s", async (header, expected) => {
  const native: NativeConversation = { messages: [{ externalMessageId: "m", ordinal: 0, role: "user",
    segments: [{ type: "text", content: "Report" }] }] };
  const snapshot = { messages: native.messages, sessionId: "s", provider: "chatgpt",
    sourceKind: "chatgpt_current_branch" } as CaptureSnapshotV1;
  planOriginals(native, { conversation_id: "s", mapping: { node: { message: {
    id: "m", metadata: { attachments: [{ id: "file-r", name: "report.html", size: 6 }] }, content: { parts: [] },
  } } } }, "s", async () => ({ download_url: "https://chatgpt.com/file" }));
  vi.stubGlobal("location", new URL("https://chatgpt.com/c/s"));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", {
    headers: { "Content-Type": "text/html", "Content-Disposition": header },
  })));
  const upload = vi.fn(async (f: OriginalUpload) => ({ ...f, id: "saved" }));
  expect(await archiveOriginals(native, snapshot, "rev", () => true, upload)).toBe(expected);
  expect(upload).toHaveBeenCalledTimes(expected);
});
