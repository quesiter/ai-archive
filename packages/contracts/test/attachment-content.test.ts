import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { ATTACHMENT_PART_BYTES, isVideoAttachment } from "../src/index.js";
import { browserFileDigest, uploadBrowserParts } from "../src/browser-file.js";

it("blocks video names, media types and disguised containers without blocking audio and images", () => {
  for (const name of ["clip.MP4", "movie.mov", "a.avi ", "movie.webm", "show.mkv", "a.m2ts", "a.3gp"])
    expect(isVideoAttachment(name)).toBe(true);
  expect(isVideoAttachment("a.bin", undefined, "video/mp4")).toBe(true);
  for (const header of ["....ftypmp42", "....ftypisom", "RIFF....AVI ", "\x1a\x45\xdf\xa3"])
    expect(isVideoAttachment("x.pdf", Buffer.from(header, "latin1"))).toBe(true);
  for (const header of ["....ftypM4A ", "....ftypavif", "....ftypheic", "RIFF....WAVE", "RIFF....WEBP"])
    expect(isVideoAttachment("x.bin", Buffer.from(header, "latin1"))).toBe(false);
  expect(isVideoAttachment("src.ts", Buffer.from("export const title = 'test'"))).toBe(false);
});

it("sends the exact bytes including the short last chunk and stops on a wrong part receipt", async () => {
  const a = new Uint8Array(ATTACHMENT_PART_BYTES).fill(131);
  const b = new Uint8Array([7, 8, 9]);
  const file = new Blob([a,b]);
  const digest = await browserFileDigest(file);
  expect(digest).toBe(createHash("sha256").update(a).update(b).digest("hex"));
  const body = createHash("sha256");
  const saved = await uploadBrowserParts(file, digest, async (part, data, count) => {
    body.update(Buffer.from(data, "base64"));
    return { digest, part, done: part === count - 1 };
  });
  expect(saved.done).toBe(true);
  expect(body.digest("hex")).toBe(digest);
  await expect(uploadBrowserParts(file, digest, async () => ({ digest, part: 5 }))).rejects.toThrow("回执");
});
