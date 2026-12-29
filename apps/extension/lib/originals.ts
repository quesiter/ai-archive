import { browserFileDigest, uploadBrowserParts } from "@chatarchive/contracts/browser-file";
import type { NativeConversation } from "./native-conversation";
import { ATTACHMENT_PROBE_BYTES, isVideoAttachment, MAX_INLINE_ATTACHMENT_BYTES, MAX_ATTACHMENT_BYTES as maxSize, type CaptureSnapshotV1 } from "@chatarchive/contracts";

export function retryDelay(response: Response): number {
  const raw = response.headers.get("Retry-After");
  if (!raw) return 0;
  const delay = Number.isFinite(Number(raw)) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : 0;
}

export type OriginalUpload = {
  revisionId: string; sessionId: string; messageKey: string; filename: string;
  size: number; digest: string; data?: string; part?: number; reuse?: true;
};

type Original = { id: string; filename: string; size?: number; messageKey: string; sandbox?: boolean; image?: boolean };
type Reader = (id: string, sandboxMessageKey?: string) => Promise<unknown>;
const plans = new WeakMap<NativeConversation, { files: Original[]; issues: string[]; read: Reader; sessionId: string }>();
const failures = new WeakMap<NativeConversation, string>();
export function originalFailure(native: NativeConversation) { return failures.get(native); }
export function hasOriginalPlan(native: NativeConversation) { return plans.has(native); }
const verifiedByMessage = new WeakMap<NativeConversation, Map<string, number>>();

export function verifiedOriginalCounts(native: NativeConversation) {
  return verifiedByMessage.get(native);
}

function obj(value: unknown) {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

// A generated file is scoped to the displayed assistant message. Never follow
// an arbitrary link in the transcript or request a user-supplied URL.
function generatedFiles(message: NativeConversation["messages"][number], messageKey: string): Original[] {
  if (message.role !== "assistant") return [];
  const found = new Map<string, Original>();
  for (const segment of message.segments) {
    if (segment.type !== "text") continue;
    const text = segment.content.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, "");
    for (const match of text.matchAll(/\]\(<?sandbox:(\/(?:mnt\/data|workspace\/scratch)\/[^<>\r\n)]{1,2048})>?\)/gi)) {
      try {
        const path = decodeURIComponent(match[1]!);
        const parts = path.slice(1).split("/");
        const filename = parts.at(-1)!;
        if (parts.some(part => !part.trim() || part === "." || part === ".." || /[\\?#%\x00-\x1f]/.test(part)) ||
            filename.length > 256) continue;
        found.set(path, { id: path, filename, messageKey, sandbox: true });
      } catch { /* Malformed paths cannot be fetched. Keep the source. */ }
    }
  }
  return [...found.values()];
}

function imageFormat(bytes: Uint8Array) {
  const head = Array.from(bytes.subarray(0, 12), b => b.toString(16).padStart(2, "0")).join("");
  if (head.startsWith("89504e470d0a1a0a")) return "png";
  if (head.startsWith("ffd8ff")) return "jpeg";
  if (/^47494638(37|39)61/.test(head)) return "gif";
  if (/^52494646.{8}57454250/.test(head)) return "webp";
  return "";
}

// Resolve references only for the parsed, mounted branch. File IDs and signed
// links never enter snapshots, logs, persisted extension state or the archive.
export function planOriginals(native: NativeConversation, raw: unknown, sessionId: string, read: Reader) {
  const data = obj(raw);
  if ((data.conversation_id ?? data.id) !== sessionId) return;
  const byId = new Map<string, Record<string, unknown>>();
  for (const node of Object.values(obj(data.mapping))) {
    const msg = obj(obj(node).message);
    if (typeof msg.id !== "string") continue;
    if (byId.has(msg.id)) return;
    byId.set(msg.id, msg);
  }
  const files: Original[] = [];
  const issues: string[] = [];
  for (const message of native.messages) {
    const messageKey = message.externalMessageId;
    if (!messageKey || !byId.has(messageKey)) return;
    const msg = byId.get(messageKey)!;
    files.push(...generatedFiles(message, messageKey));
    const attachments = obj(msg.metadata).attachments ?? [];
    if (!Array.isArray(attachments)) { issues.push("附件列表格式异常"); continue; }
    const parts = obj(msg.content).parts;
    const imageSizes = new Map<string, unknown>();
    if (Array.isArray(parts)) for (const part of parts) {
      const item = obj(part);
      if (item.content_type !== "image_asset_pointer") continue;
      const match = /^(?:sediment|file-service):\/\/(file[-_][a-zA-Z0-9_-]+)$/.exec(String(item.asset_pointer));
      if (match) imageSizes.set(match[1]!, item.size_bytes);
      else issues.push("图片缺少可核对的原件标识");
    }
    const ids = new Set<string>();
    for (const entry of attachments) {
      const a = obj(entry);
      const filename = a.name ?? a.filename;
      const id = a.id ?? a.file_id;
      if (typeof id !== "string" || !/^file[-_][a-zA-Z0-9_-]+$/.test(id) || ids.has(id) ||
          typeof filename !== "string" || !filename || filename.length > 256 || /[\\/\x00-\x1f]/.test(filename)) {
        issues.push("附件名称或标识无法核对");
        continue;
      }
      ids.add(id);
      const size = a.size ?? a.size_bytes ?? a.file_size ?? imageSizes.get(id);
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size > maxSize) {
        issues.push(filename + (typeof size === "number" && size > maxSize ? " 超过 512 MiB" : " 缺少原件大小"));
        continue;
      }
      files.push({ id, filename, size, messageKey });
    }
    for (const [id, size] of imageSizes) {
      if (ids.has(id)) continue;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size > maxSize) {
        issues.push("图片缺少有效大小或超过 512 MiB");
        continue;
      }
      files.push({ id, filename: "", size, messageKey, image: true });
    }
  }
  if (files.length || issues.length) plans.set(native, { files, issues, read, sessionId });
}

// A successful login/error page can also be text/html. Require the original
// name on an explicit file download as well as the existing exact size check.
function htmlFileResponse(response: Response, expected: string) {
  if (!/\.html?$/i.test(expected)) return false;
  const header = response.headers.get("content-disposition") ?? "";
  if (!/^attachment\s*;/i.test(header)) return false;
  const encoded = /;\s*filename\*=UTF-8'[^']*'([^;]+)/i.exec(header)?.[1];
  const plain = /;\s*filename=(?:"([^"]+)"|([^;]+))/i.exec(header);
  const filename = encoded ? decodeURIComponent(encoded.trim()) : plain?.[1] ?? plain?.[2]?.trim();
  return filename === expected;
}

export async function archiveOriginals(native: NativeConversation, snapshot: CaptureSnapshotV1,
  revisionId: string, active: () => boolean, upload: (input: OriginalUpload) => Promise<unknown>, onLimit?: (ms: number) => void) {
  const plan = plans.get(native);
  failures.delete(native);
  verifiedByMessage.delete(native);
  const counts = new Map<string, number>();
  if (!plan || snapshot.messages !== native.messages || snapshot.sourceKind !== "chatgpt_current_branch" ||
      snapshot.sessionId !== plan.sessionId || snapshot.provider !== "chatgpt") return 0;
  const issues = [...plan.issues];
  let savedCount = 0;
  let lastRequestAt = 0;
  for (const { id, messageKey, size, filename, sandbox, image } of plan.files) {
    // Keep source cleanup disabled when a video was intentionally excluded.
    if (isVideoAttachment(filename)) { issues.push("视频不归档，已保留原会话"); continue; }
    // Pace actual origin requests, including after a failed lookup.
    const wait = lastRequestAt + 500 - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastRequestAt = Date.now();
    if (!active()) { issues.push("页面变化，上传中止"); break; }
    let reason = "原站未返回可用下载地址";
    try {
      const info = obj(await plan.read(id, sandbox ? messageKey : undefined));
      if (info.limited === true) {
        onLimit?.(Number(info.retryAfterMs) || 0);
        issues.push("原站限制附件下载");
        break;
      }
      if (!active()) { issues.push("页面变化，上传中止"); break; }
      if (typeof info.download_url !== "string") throw new Error();
      const url = new URL(info.download_url, location.origin);
      if (url.protocol !== "https:" || url.username || url.password ||
          !(url.origin === location.origin || url.hostname.endsWith(".oaiusercontent.com") ||
            url.hostname === "files.openai.com")) throw new Error();
      reason = "原件下载失败";
      const response = await fetch(url, { credentials: "same-origin", redirect: "error",
        referrerPolicy: "no-referrer", signal: AbortSignal.timeout(30000) });
      if (response.status === 429) { onLimit?.(retryDelay(response)); issues.push("原站限制附件下载"); break; }
      if (response.status !== 200 || !response.body) {
        reason = "原件下载失败（HTTP " + response.status + "）";
        throw new Error();
      }
      if (/text\/html/i.test(response.headers.get("Content-Type") ?? "")) {
        reason = "返回网页，无法确认 HTML 附件名称";
        if (!htmlFileResponse(response, filename)) throw new Error();
      }
      reason = "原件为空、长度不符或超过 512 MiB";
      const declared = response.headers.has("content-encoding") ? null : response.headers.get("content-length");
      const expected = size ?? (declared === null ? undefined : Number(declared));
      if ((expected !== undefined && (!Number.isSafeInteger(expected) || expected <= 0 || expected > maxSize)) ||
          (declared !== null && Number(declared) !== expected)) {
        await response.body.cancel();
        throw new Error();
      }
      const chunks: Blob[] = [];
      let offset = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        offset += value.length;
        if (offset > (expected ?? maxSize) || !active()) { await reader.cancel(); throw new Error(); }
        chunks.push(new Blob([value as Uint8Array<ArrayBuffer>]));
      }
      if (!offset || (expected !== undefined && offset !== expected) || !active()) throw new Error();
      const file = new Blob(chunks);
      const bytes = new Uint8Array(await file.slice(0, ATTACHMENT_PROBE_BYTES).arrayBuffer());
      reason = "视频不归档，已保留原会话";
      if (isVideoAttachment(filename, bytes, response.headers.get("content-type") ?? "")) throw new Error();
      const ext = imageFormat(bytes);
      reason = "未取得可识别的原件内容";
      if (image && !ext) throw new Error();
      if (sandbox) {
        const suffix = /\.(png|jpe?g|webp|gif)$/i.exec(filename)?.[1]?.toLowerCase();
        if (suffix && ext !== (suffix === "jpg" ? "jpeg" : suffix)) throw new Error();
        if (/application\/(?:problem\+)?json/i.test(response.headers.get("content-type") ?? "") && !/\.json$/i.test(filename))
          throw new Error();
        if (!/\.html?$/i.test(filename) && /^\s*<(?:!doctype html|html)/i.test(new TextDecoder().decode(bytes.subarray(0, 256))))
          throw new Error();
      }
      reason = "服务器未返回匹配的校验回执";
      if (file.size <= MAX_INLINE_ATTACHMENT_BYTES) {
        await uploadVerified(new Uint8Array(await file.arrayBuffer()), snapshot.sessionId, revisionId, messageKey, upload, filename, ext);
      } else {
        const digest = await browserFileDigest(file);
        if (!active()) throw new Error();
        const base = { sessionId: snapshot.sessionId, revisionId, messageKey, digest, size: file.size,
          filename: filename || "inline-" + digest + "." + ext };
        const probe = await upload({ ...base, reuse: true });
        const saved = probe ? obj(probe) : await uploadBrowserParts(file, digest, async (part, data) => {
          if (!active()) throw new Error();
          return obj(await upload({ ...base, part, data }));
        });
        if (!saved.id || saved.revisionId !== revisionId || saved.digest !== digest ||
          saved.messageKey !== messageKey || saved.size !== file.size || saved.filename !== base.filename) throw new Error();
      }
      counts.set(messageKey, (counts.get(messageKey) ?? 0) + 1);
      savedCount++;
    } catch {
      issues.push((filename || "图片") + " " + reason);
    }
  }
  if (issues.length) {
    failures.set(native, "服务器已核验 " + savedCount + " 个原件。未核验项：" + issues.slice(0, 3).join("；") +
      (issues.length > 3 ? "，另有 " + (issues.length - 3) + " 项" : ""));
    return 0;
  }
  if (!active()) return 0;
  verifiedByMessage.set(native, counts);
  return plan.files.length;
}

async function uploadVerified(bytes: Uint8Array<ArrayBuffer>, sessionId: string, revisionId: string,
  messageKey: string, upload: (input: OriginalUpload) => Promise<unknown>, filename: string, extension = "") {
  const size = bytes.byteLength;
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    b => b.toString(16).padStart(2, "0")).join("");
  let binary = "";
  for (let i = 0; i < size; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  filename ||= "inline-" + digest + "." + extension;
  const saved = obj(await upload({ sessionId, revisionId, messageKey,
    size, filename, data: btoa(binary), digest }));
  if (!saved.id || saved.revisionId !== revisionId || saved.digest !== digest || saved.size !== size) throw new Error();
}

// Scoped to one manual capture. Never serialize data URLs into a snapshot or outbox.
export class InlineImages {
  private sources = new Map<string, Set<string>>();
  private total = 0;
  private sealed = false;
  changed = false;
  seal() { this.sealed = true; }
  get count() { return this.total; }
  collect = (key: string, src: string) => {
    const group = this.sources.get(key) ?? new Set<string>();
    if (group.has(src)) return true;
    if (this.sealed) { this.changed = true; return false; }
    if (this.total >= 64 || src.length > MAX_INLINE_ATTACHMENT_BYTES * 3) { this.changed = true; return false; }
    group.add(src);
    this.sources.set(key, group);
    this.total++;
    return true;
  };

  async save(snapshot: CaptureSnapshotV1, revisionId: string, active: () => boolean,
    upload: (input: OriginalUpload) => Promise<unknown>) {
    this.sealed = true;
    if (snapshot.provider !== "chatgpt" || snapshot.sourceKind !== "chatgpt_current_branch" || !revisionId)
      throw new Error("缺少当前分支回执");
    for (const [key, sources] of this.sources) {
      const message = snapshot.messages.find(m => m.externalMessageId === key);
      if (message?.role !== "assistant") throw new Error("内嵌图片无法对应到回复");
      for (const src of sources) {
        if (!active()) throw new Error("页面发生变化");
        const format = /^data:image\/(png|jpeg|jpg|gif|webp|avif|svg\+xml)(?:;charset=[\w-]+|;utf8)?(?:;base64)?,/i.exec(src)?.[1]?.toLowerCase();
        if (!format) throw new Error("内嵌图片格式无法识别");
        // A data: URL is decoded locally. No request to the conversation site.
        const response = await fetch(src.replace(/^data:image\/svg\+xml;utf8,/i, "data:image/svg+xml;charset=utf-8,"), { redirect: "error", credentials: "omit" });
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (!bytes.length || bytes.length > MAX_INLINE_ATTACHMENT_BYTES || !active()) throw new Error("内嵌图片大小异常或页面已变化");
        await uploadVerified(bytes, snapshot.sessionId, revisionId, key, upload, "",
          format === "svg+xml" ? "svg.txt" : format);
      }
    }
    return this.total;
  }
}
