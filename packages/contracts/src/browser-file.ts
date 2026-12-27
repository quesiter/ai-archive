import { sha256 } from "@noble/hashes/sha2.js";
import { ATTACHMENT_PART_BYTES } from "./index.js";

export async function browserFileDigest(file: Blob) {
  const hash = sha256.create();
  for (let pos = 0; pos < file.size; pos += ATTACHMENT_PART_BYTES)
    hash.update(new Uint8Array(await file.slice(pos, pos + ATTACHMENT_PART_BYTES).arrayBuffer()));
  return Array.from(hash.digest(), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function uploadBrowserParts<T extends { part?: unknown; digest?: unknown }>(
  file: Blob, digest: string, send: (part: number, data: string, count: number) => Promise<T>,
) {
  const count = Math.ceil(file.size / ATTACHMENT_PART_BYTES);
  for (let part = 0; part < count; part++) {
    const pos = part * ATTACHMENT_PART_BYTES;
    const data = new Uint8Array(await file.slice(pos, pos + ATTACHMENT_PART_BYTES).arrayBuffer());
    let binary = "";
    for (let i = 0; i < data.length; i += 32768) binary += String.fromCharCode(...data.subarray(i, i+32768));
    const receipt = await send(part, btoa(binary), count);
    if (receipt?.digest !== digest) throw new Error("分片摘要不匹配");
    if (part === count - 1) return receipt;
    if (receipt.part !== part) throw new Error("分片回执不匹配");
  }
  throw new Error("缺少完整附件回执");
}
