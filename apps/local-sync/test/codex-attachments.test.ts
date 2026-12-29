import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { codexFileLink } from "@chatarchive/contracts";
import { createAttachmentUploader, linkedFiles, readCodexFile, sixMonthsAgo } from "../src/codex-attachments.js";

const roots: string[] = [];
async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "codex-files-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it("recognizes only local Markdown references, including Windows drive letters and escaped names", () => {
  const result = Array.from(linkedFiles([
    "**[报告](outputs/历史%20报告.md#top)**", "[网页](C:/Users/test/outputs/a(1).HTML)",
    "![图片](<file:///C:/Users/test/outputs/image 2.png>)", "[图][id]", "", "[id]: ./image.jpg",
    "", "[remote](https://host/file.md) [share](//server/a.md) [bad](javascript:foo.html) [other](notes.txt)",
    "", "`[code](local.md)`", "~~~", "![code](local.webp)", "~~~",
  ].join("\n")));
  expect(result.map(f => f.path)).toEqual(["outputs/历史 报告.md", "C:/Users/test/outputs/a(1).HTML",
    "C:/Users/test/outputs/image 2.png", "notes.txt", "./image.jpg"]);
  expect(codexFileLink("C:%5CUsers%5Ctest%5Creport.htm")?.path).toBe("C:/Users/test/report.htm");
  expect(codexFileLink("file://other/remote.png")).toBeUndefined();
  expect(codexFileLink("data:image/png;base64,A")).toBeUndefined();
  expect(sixMonthsAgo(new Date(2026, 7, 31))).toBe(new Date(2026, 1, 28).getTime());
});

it("collects non-video deliverables and output citations without collecting sources or samples", () => {
  const types = "pdf docx pptx xls xlsx csv tsv json jsonl txt log zip tar.gz exe apk aab glb blend dxf wav mp3 srt patch diff mjs py ps1 sh cmd sql wsb ts opml sha256 js tgz".split(" ");
  const links = types.map(t => "[下载](outputs/a." + t + ")").join(" ");
  const citations = [
    ':codex-file-citation{path="F:/reports/result sheet.xlsx" artifact_kind="workbook" purpose="output"}',
    ':codex-file-citation{path="F:/reports/source.xlsx" purpose="source"}',
    '`:codex-file-citation{path="F:/reports/example.xlsx" purpose="output"}`',
    "[电影](test.MP4) [短片](a.webm) [链接](https://x.org/data.zip)",
    "[定位](src/main.ts#L1) [包信息](package.json) [下载](outputs/credentials.json)",
  ];
  expect([...linkedFiles([links, ...citations].join("\n\n"))].map(f => f.filename))
    .toEqual([...types.map(t => "a." + t), "result sheet.xlsx"]);
});

it("revisits old progress once for newly accepted files and preserves the prior image and report receipts", async () => {
  const cwd = await workspace(), path = join(cwd, "session.jsonl");
  const content = JSON.stringify({ type: "response_item", timestamp: new Date().toISOString(),
    payload: { type: "message", role: "assistant", content: "[报告](existing.md) [文档](new.pdf) [视频](skip.mp4)" } });
  await writeFile(path, content);
  for (const file of ["existing.md", "new.pdf", "skip.mp4"]) await writeFile(join(cwd,file), randomUUID());
  const file = { sessionId: randomUUID(), revisionId: randomUUID(), readOffset: Buffer.byteLength(content), workingDirectory: cwd };
  const send = vi.fn(async (_url: string, req: RequestInit) => Response.json({ ...JSON.parse(String(req.body)),
    id: randomUUID(), conversationId: randomUUID(), messageKey: "codex:" + randomUUID() }));
  vi.stubGlobal("fetch", send);
  const collect = createAttachmentUploader({ serverUrl: "https://example.test", deviceToken: "test" }, 0);
  const state = await collect(path, file, { offset: file.readOffset, pending: [], verified: 1, skipped: 0 }, 0);
  await collect(path, file, state, 0);
  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(send.mock.calls[0]![1].body)).filename).toBe("new.pdf");
  expect(state.verified).toBe(2);
});

it("rejects traversal, external files, hidden paths and junctions", async () => {
  const root = await workspace(), cwd = join(root, "project");
  await mkdir(cwd);
  await writeFile(join(root, "private.md"), "outside");
  await writeFile(join(cwd, "report.md"), "inside");
  await symlink(root, join(cwd, "escape"), "junction");
  for (const path of ["../private.md", join(root, "private.md"), ".git/config.md", "escape/private.md"]) {
    expect(await readCodexFile(cwd, path)).toBeUndefined();
  }
  expect((await readCodexFile(cwd, join(cwd, "report.md")))?.toString()).toBe("inside");
});

it("scans visible messages only, preserves CRLF image offsets and retries an unverified receipt", async () => {
  const cwd = await workspace();
  const png = Buffer.from("89504e470d0a1a0a0000", "hex").toString("base64");
  const image = { type: "input_image", image_url: "data:image/png;base64," + png };
  const sessionId = randomUUID(), revisionId = randomUUID();
  const since = sixMonthsAgo(new Date());
  const content = [
    { type: "session_meta", payload: { id: sessionId, cwd } },
    { type: "response_item", timestamp: new Date(since - 1).toISOString(), payload: { type: "message", role: "user", content: [image] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "看看 [报告](report.md)" }, image] } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: "[报告](report.md) [复制](report.md)" } },
    { type: "response_item", payload: { type: "function_call_output", output: [image] } },
  ].map(row => JSON.stringify(row)).join("\r\n");
  const path = join(cwd, "session.jsonl");
  await writeFile(path, content);
  await writeFile(join(cwd, "report.md"), "# 报告");
  const file = { sessionId, revisionId, readOffset: Buffer.byteLength(content), workingDirectory: cwd };
  const uploaded: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_: string, options: RequestInit) => {
    const entry = JSON.parse(String(options.body));
    uploaded.push(entry.data);
    return Response.json({ ...entry, id: randomUUID(), conversationId: randomUUID(), messageKey: "codex:" + randomUUID(),
      revisionId: uploaded.length === 1 ? randomUUID() : revisionId });
  }));
  const collect = createAttachmentUploader({ serverUrl: "https://example.test", deviceToken: "test" }, 0);
  const progress = await collect(path, file, undefined, since);
  expect(progress).toMatchObject({ verified: 1, skipped: 0, pending: [{ index: 1, attempts: 1 }] });
  expect(JSON.stringify(progress)).not.toContain(png);
  progress.pending[0]!.retryAt = 0;
  await collect(path, file, progress, since);
  expect(progress).toMatchObject({ verified: 2, skipped: 0, pending: [] });
  expect(uploaded).toEqual([png, Buffer.from("# 报告").toString("base64"), png]);
});
