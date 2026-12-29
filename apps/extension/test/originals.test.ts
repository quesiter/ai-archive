import { afterEach, expect, it, vi } from "vitest";
import type { CaptureSnapshotV1 } from "@chatarchive/contracts";
import { InlineImages, archiveOriginals, originalFailure, planOriginals, type OriginalUpload } from "../lib/originals";
import type { NativeConversation } from "../lib/native-conversation";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("leaves the original conversation intact and skips the download for a video", async () => {
  const native: NativeConversation = { messages: [{ externalMessageId: "m", ordinal: 0, role: "user",
    segments: [{ type: "text", content: "Video" }] }] };
  const snapshot = { messages: native.messages, sessionId: "s", provider: "chatgpt",
    sourceKind: "chatgpt_current_branch" } as CaptureSnapshotV1;
  const read = vi.fn(async () => ({}));
  planOriginals(native, { conversation_id: "s", mapping: { node: { message: {
    id: "m", metadata: { attachments: [{ id:"file-movie", name:"movie.MP4", size:15 }] }, content: { parts: [] },
  } } } }, "s", read);
  const upload = vi.fn();
  expect(await archiveOriginals(native, snapshot, "rev", () => true, upload)).toBe(0);
  expect(originalFailure(native)).toContain("视频不归档");
  expect(read).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
});

it.each([true, false])("distinguishes an MPEG transport stream from TypeScript before upload (video=%s)", async video => {
  const native: NativeConversation = { messages: [{ externalMessageId: "m", ordinal: 0, role: "user",
    segments: [{ type: "text", content: "File" }] }] };
  const snapshot = { messages: native.messages, sessionId: "s", provider: "chatgpt",
    sourceKind: "chatgpt_current_branch" } as CaptureSnapshotV1;
  const bytes = new Uint8Array(4 * 188);
  if (video) for (const offset of [0, 188, 376, 564]) bytes[offset] = 0x47;
  else bytes.set(new TextEncoder().encode("export const answer = 42;"));
  planOriginals(native, { conversation_id: "s", mapping: { node: { message: {
    id: "m", metadata: { attachments: [{ id: "file-ts", name: "stream.ts", size: bytes.length }] },
    content: { parts: [] },
  } } } }, "s", async () => ({ download_url: "https://chatgpt.com/stream" }));
  vi.stubGlobal("location", new URL("https://chatgpt.com/c/s"));
  vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes)));
  const upload = vi.fn(async (f: OriginalUpload) => ({ ...f, id: "saved" }));
  expect(await archiveOriginals(native, snapshot, "rev", () => true, upload)).toBe(video ? 0 : 1);
  expect(upload).toHaveBeenCalledTimes(video ? 0 : 1);
  if (video) expect(originalFailure(native)).toContain("视频不归档");
});

it("continues through a mixed batch but does not release deletion when any original is missing", async () => {
  const native: NativeConversation = { messages: [{ externalMessageId: "m", ordinal: 0, role: "user",
    segments: [{ type: "text", content: "Files" }] }] };
  const snapshot = { messages: native.messages, sessionId: "s", provider: "chatgpt",
    sourceKind: "chatgpt_current_branch" } as CaptureSnapshotV1;
  let now = 10000;
  vi.spyOn(Date, "now").mockImplementation(() => now += 1000);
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
    const file = { id: "file-example", size: scenario === "too-large" ? 536870913 : 3, name: "file.webp" };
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

it.each(["saved", "expired", "wrong-image", "partial-response", "rate-limit", "header-limit"])(
  "archives generated files by message without exposing temporary links: %s", async scenario => {
    const filename = "京台高速跨海大桥_北线俯视图.png";
    const path = "/workspace/scratch/c6e28e3d110c/" + filename;
    const text = "[俯视图](sandbox:" + encodeURI(path) + ")";
    const native: NativeConversation = { messages: [
      { externalMessageId: "u", ordinal: 0, role: "user", segments: [{ type: "text", content: text }] },
      { externalMessageId: "a", ordinal: 1, role: "assistant", segments: [
        { type: "text", content: text + "\n" + text + "\n[x](sandbox:/mnt/data/%2e%2e/private)" },
        { type: "code", content: "[x](sandbox:/mnt/data/code.txt)" },
      ] },
    ] };
    const snapshot = { messages: native.messages, sessionId: "s", provider: "chatgpt",
      sourceKind: "chatgpt_current_branch" } as CaptureSnapshotV1;
    const read = vi.fn(async () => scenario === "header-limit" ? { limited: true, retryAfterMs: 3000 } :
      { download_url: "https://files.openai.com/temporary?private" });
    planOriginals(native, { conversation_id: "s", mapping: {
      u: { message: { id: "u" } }, a: { message: { id: "a" } },
    } }, "s", read);
    vi.stubGlobal("location", new URL("https://chatgpt.com/c/s"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(scenario === "wrong-image" ? "error" :
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
      status: scenario === "expired" ? 403 : scenario === "rate-limit" ? 429 : scenario === "partial-response" ? 206 : 200,
      headers: { "Retry-After": "3" },
    })));
    const upload = vi.fn(async (f: OriginalUpload) => ({ ...f, id: "stored" }));
    const limited = vi.fn();
    const count = await archiveOriginals(native, snapshot, "r", () => true, upload, limited);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(path, "a");
    expect(count).toBe(scenario === "saved" ? 1 : 0);
    if (scenario === "saved") {
      expect(upload.mock.calls[0]?.[0]).toMatchObject({ filename, size: 8, messageKey: "a" });
      expect(JSON.stringify(upload.mock.calls)).not.toContain("private");
    } else expect(upload).not.toHaveBeenCalled();
    if (scenario.endsWith("-limit")) expect(limited).toHaveBeenCalledWith(3000);
  });

it("captures an image pointer with a declared size even without parallel metadata", async () => {
  const native: NativeConversation = { messages: [{ externalMessageId: "a", ordinal: 0, role: "assistant",
    segments: [{ type: "text", content: "[图片附件：原图未归档，请在原会话查看]" }] }] };
  const snapshot = { messages: native.messages, sessionId: "s", provider: "chatgpt",
    sourceKind: "chatgpt_current_branch" } as CaptureSnapshotV1;
  planOriginals(native, { conversation_id: "s", mapping: { a: { message: { id: "a", content: { parts: [
    { content_type: "image_asset_pointer", asset_pointer: "sediment://file-example", size_bytes: 8 },
  ] } } } } }, "s", async () => ({ download_url: "https://chatgpt.com/file" }));
  vi.stubGlobal("location", new URL("https://chatgpt.com/c/s"));
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]))));
  const upload = vi.fn(async (f: OriginalUpload) => ({ ...f, id: "stored" }));
  expect(await archiveOriginals(native, snapshot, "r", () => true, upload)).toBe(1);
  expect(upload.mock.calls[0]?.[0].filename).toMatch(/^inline-[a-f0-9]{64}\.png$/);
});
