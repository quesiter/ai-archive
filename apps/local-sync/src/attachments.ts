import { createHash } from "node:crypto";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import type { Stats } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { archiveOrigins, AttachmentNameSchema, ATTACHMENT_PART_BYTES, fetchArchive, isVideoAttachment,
  MAX_ATTACHMENT_BYTES, MAX_INLINE_ATTACHMENT_BYTES, type CodexAttachmentSource } from "@chatarchive/contracts";
import { z } from "zod";
import { AuthenticationRevoked } from "./sync-auth.js";

const entry = z.object({
  id: z.uuid(), conversationId: z.uuid(), filename: AttachmentNameSchema,
  path: z.string().min(1).max(4096), bytes: z.number().int().positive().max(MAX_ATTACHMENT_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), messageKey: z.string().min(1).max(256).optional(),
});
type Entry = z.infer<typeof entry>;
type Device = { serverUrl: string; deviceToken: string };
class VideoExcluded extends Error {}

type FileParts = { length: number; digest: string; read: (position: number) => Promise<Buffer> };
export type AttachmentBody = Buffer | FileParts;
export const bodyDigest = (data: AttachmentBody) => Buffer.isBuffer(data)
  ? createHash("sha256").update(data).digest("hex") : data.digest;

// Pin both passes to the same inspected file. Never retain a descriptor in
// the retry queue or allocate an entire installer just to calculate its hash.
export async function readLocalBody(path: string, stat: Stats): Promise<AttachmentBody> {
  if (!stat.isFile() || !stat.size || stat.size > MAX_ATTACHMENT_BYTES) throw new Error("附件大小无效");
  const chunked = stat.size > MAX_INLINE_ATTACHMENT_BYTES;
  function verify(current: Stats) {
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.mtimeMs !== stat.mtimeMs ||
      current.size !== stat.size || current.nlink !== stat.nlink || !current.isFile()) throw new Error("文件已变化");
  }
  async function read(position: number) {
    const length = Math.min(stat.size - position, chunked ? ATTACHMENT_PART_BYTES : stat.size);
    const file = await open(path, "r");
    try {
      verify(await file.stat());
      const data = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await file.read(data, offset, length - offset, position + offset);
        if (!bytesRead) throw new Error("文件读取不完整");
        offset += bytesRead;
      }
      verify(await file.stat());
      if (!position && isVideoAttachment(path, data)) throw new VideoExcluded("不采集视频文件");
      return data;
    } finally { await file.close(); }
  }
  if (!chunked) return read(0);
  const hash = createHash("sha256");
  for (let position = 0; position < stat.size; position += ATTACHMENT_PART_BYTES) hash.update(await read(position));
  return { length: stat.size, digest: hash.digest("hex"), read };
}

async function readVerified(root: string, item: Entry) {
  const parts = item.path.split(/[\\/]/);
  if (parts.some(p => !p || p === "." || p === ".." || /[:\x00-\x1f]/.test(p))) throw new Error("清单路径无效");
  const path = resolve(root, ...parts);
  const actual = await realpath(path);
  const rel = relative(root, actual);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw new Error("文件不在清单目录内");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size !== item.bytes) throw new Error("文件类型或长度不符");
  if (isVideoAttachment(item.filename)) throw new VideoExcluded("不采集视频文件");
  const payload = await readLocalBody(actual, stat);
  if (payload.length !== item.bytes || bodyDigest(payload) !== item.sha256)
    throw new Error("文件摘要不符");
  return payload;
}

export class AttachmentHttpError extends Error {
  constructor(readonly status: number, readonly retryAfter: string | null) {
    super(status === 429 ? "服务器限流，已停止请求，请稍后重新运行" : "上传失败（HTTP " + status + "）");
  }
}

type Destination = { sessionId: string; conversationId?: string | undefined; messageKey?: string | undefined;
  filename: string; digest: string; revisionId?: string; source?: CodexAttachmentSource; modifiedAt?: string };

const recent = new Set<string>();
export async function uploadAttachment(device: Device, item: Destination, bytes: AttachmentBody) {
  if (isVideoAttachment(item.filename, Buffer.isBuffer(bytes) ? bytes : undefined)) throw new Error("不采集视频文件");
  const send = async (fields: { reuse: true } | { data: string; part?: number }) => {
    const response = await fetchArchive(archiveOrigins(device.serverUrl), "/api/v1/captures/attachments", {
      method: "POST",
      headers: { Authorization: "Bearer " + device.deviceToken, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...item, ...(item.source ? { provider: "codex" } : {}), size: bytes.length, ...fields,
      }),
    }, { replay: true, timeoutMs: 180_000 });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw new AuthenticationRevoked();
      throw new AttachmentHttpError(response.status, response.headers.get("Retry-After"));
    }
    if (response.status === 204 && "reuse" in fields) return;
    const saved = await response.json() as Record<string, unknown>;
    if (response.status === 202) {
      if (!("part" in fields) || saved.part !== fields.part || saved.digest !== item.digest)
        throw new Error("分片回执不匹配");
      return;
    }
    return saved;
  };
  let saved = bytes.length >= 128 * 1024 || recent.has(item.digest) ? await send({ reuse: true }) : undefined;
  if (!saved) {
    if (Buffer.isBuffer(bytes)) saved = await send({ data: bytes.toString("base64") });
    else {
      for (let pos = 0; pos < bytes.length; pos += ATTACHMENT_PART_BYTES) {
        const chunk = await bytes.read(pos);
        saved = await send({ part: pos / ATTACHMENT_PART_BYTES, data: chunk.toString("base64") });
        if (saved && pos + chunk.length !== bytes.length) throw new Error("分片提前结束");
      }
    }
  }
  if (!saved) throw new Error("缺少完整附件回执");
  const source = saved.source as Partial<CodexAttachmentSource> | undefined;
  if (!z.uuid().safeParse(saved.id).success || !z.guid().safeParse(saved.conversationId).success ||
      (item.conversationId && saved.conversationId !== item.conversationId) ||
      saved.sessionId !== item.sessionId || saved.filename !== item.filename ||
      (item.source && (saved.provider !== "codex" || saved.revisionId !== item.revisionId ||
        source?.fingerprint !== item.source.fingerprint || source.role !== item.source.role ||
        source.createdAt !== item.source.createdAt || typeof saved.messageKey !== "string" ||
        !saved.messageKey.startsWith("codex:") || !z.guid().safeParse(saved.messageKey.slice(6)).success)) ||
      (item.messageKey && saved.messageKey !== item.messageKey) ||
      saved.digest !== item.digest || saved.size !== bytes.length) throw new Error("服务器回执不匹配");
  if (recent.size >= 8192) recent.clear();
  recent.add(item.digest);
}

// Manual ChatGPT imports use only the explicit manifest. A dry run needs no pairing.
export async function uploadAttachments(manifest: string, device?: Device) {
  const root = dirname(await realpath(manifest));
  const list = z.array(entry).min(1).safeParse(JSON.parse((await readFile(manifest, "utf8")).replace(/^\uFEFF/, "")));
  if (!list.success) throw new Error("附件清单格式不符，检查字段 " + list.error.issues[0]?.path.join("."));
  const items = list.data;
  let verified = 0;
  let skipped = 0;
  let total = 0;
  for (const item of items) {
    try {
      if (isVideoAttachment(item.filename) || isVideoAttachment(item.path)) throw new VideoExcluded();
      const bytes = await readVerified(root, item);
      if (device) {
        if (verified) await delay(420);
        await uploadAttachment(device, { sessionId: item.id, conversationId: item.conversationId,
          messageKey: item.messageKey, filename: item.filename, digest: item.sha256 }, bytes);
      }
      verified++;
      total += bytes.length;
      if (verified === 1 || verified % 10 === 0 || verified === items.length)
        console.log((device ? "服务器已核验 " : "本地已核验 ") + verified + "/" + items.length + "，共 " + total + " 字节");
    } catch (error) {
      if (error instanceof VideoExcluded) { skipped++; continue; }
      const detail = error instanceof Error && !("code" in error) ? error.message : "无法读取文件";
      throw new Error("第 " + (verified + skipped + 1) + " 项处理失败，已停止。" + detail + "。修复后可重复执行，已保存的附件会复用。");
    }
  }
  if (skipped) console.log("已跳过 " + skipped + " 个视频");
  return { verified, total };
}
