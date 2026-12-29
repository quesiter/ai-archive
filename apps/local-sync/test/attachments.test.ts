import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { uploadAttachments } from "../src/attachments.js";

afterEach(() => vi.unstubAllGlobals());

it("limits imports to the explicit manifest and checks both local bytes and the server receipt", async () => {
  const root = await mkdtemp(join(tmpdir(), "chatarchive-files-"));
  const file = join(root, "manifest.json");
  const item = { id: randomUUID(), conversationId: randomUUID(), filename: "test.txt", path: "001-test.txt", bytes: 3,
    sha256: createHash("sha256").update("abc").digest("hex") };
  const device = { serverUrl: "https://example.test", deviceToken: "test" };
  const receipt = { id: randomUUID(), conversationId: item.conversationId, sessionId: item.id,
    filename: item.filename, size: item.bytes, digest: item.sha256 };
  const send = vi.fn(async () => Response.json(receipt));
  vi.stubGlobal("fetch", send);
  try {
    await writeFile(join(root, item.path), "abc");
    for (const path of ["../other", "F:\\file", "/other", "a:stream"]) {
      await writeFile(file, JSON.stringify([{ ...item, path }]));
      await expect(uploadAttachments(file, device)).rejects.toThrow("清单路径无效");
    }
    await writeFile(file, JSON.stringify([item]));
    expect(await uploadAttachments(file)).toEqual({ verified: 1, total: 3 });
    await writeFile(join(root, item.path), "xyz");
    await expect(uploadAttachments(file, device)).rejects.toThrow("摘要不符");
    expect(send).not.toHaveBeenCalled();
    await writeFile(join(root, item.path), "abc");
    expect(await uploadAttachments(file, device)).toEqual({ verified: 1, total: 3 });
    send.mockResolvedValueOnce(Response.json({ ...receipt, conversationId: randomUUID() }));
    await expect(uploadAttachments(file, device)).rejects.toThrow("回执不匹配");
    send.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(uploadAttachments(file, device)).rejects.toThrow("限流");
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
