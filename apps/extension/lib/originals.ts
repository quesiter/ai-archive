import type { NativeConversation } from "./native-conversation";
import type { CaptureSnapshotV1 } from "@ai-archive/contracts";

export function retryDelay(response: Response): number {
  const raw = response.headers.get("Retry-After");
  if (!raw) return 0;
  const delay = Number.isFinite(Number(raw)) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : 0;
}

export type OriginalUpload = {
  revisionId: string; sessionId: string; messageKey: string; filename: string;
  size: number; digest: string; data: string;
};

type Original = { id: string; filename: string; size: number; messageKey: string };
type Reader = (id: string) => Promise<unknown>;
const plans = new WeakMap<NativeConversation, { files: Original[]; issues: string[]; read: Reader; sessionId: string }>();
const failures = new WeakMap<NativeConversation, string>();
export function originalFailure(native: NativeConversation) { return failures.get(native); }
const maxSize = 16 * 1024 * 1024;
const verifiedByMessage = new WeakMap<NativeConversation, Map<string, number>>();

export function verifiedOriginalCounts(native: NativeConversation) {
  return verifiedByMessage.get(native);
}

function obj(value: unknown) {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

// Resolve references only for the parsed, mounted branch. File IDs and signed
// links never enter snapshots, logs, persisted extension state or the archive.
export function planOriginals(native: NativeConversation, raw: unknown, sessionId: string, read: Reader) {
  const data = obj(raw);
  if ((data.conversation_id ?? data.id) !== sessionId || native.incompleteReason) return;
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
        issues.push(filename + (typeof size === "number" && size > maxSize ? " 超过 16 MiB" : " 缺少原件大小"));
        continue;
      }
      files.push({ id, filename, size, messageKey });
    }
    for (const key of imageSizes.keys()) if (!ids.has(key)) issues.push("图片未对应到原始文件");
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
  for (const { id, messageKey, size, filename } of plan.files) {
    if (!active()) { issues.push("页面变化，上传中止"); break; }
    let reason = "原站未返回可用下载地址";
    try {
      const info = obj(await plan.read(id));
      if (typeof info.download_url !== "string") throw new Error();
      const url = new URL(info.download_url, location.origin);
      if (url.protocol !== "https:" || url.username || url.password ||
          !(url.origin === location.origin || url.hostname.endsWith(".oaiusercontent.com") ||
            url.hostname === "files.openai.com")) throw new Error();
      reason = "原件下载失败";
      const response = await fetch(url, { credentials: "same-origin", redirect: "error",
        referrerPolicy: "no-referrer", signal: AbortSignal.timeout(30000) });
      if (response.status === 429) { onLimit?.(retryDelay(response)); issues.push("原站限制附件下载"); break; }
      if (!response.ok || !response.body) {
        reason = "原件下载失败（HTTP " + response.status + "）";
        throw new Error();
      }
      if (/text\/html/i.test(response.headers.get("Content-Type") ?? "")) {
        reason = "返回网页，无法确认 HTML 附件名称";
        if (!htmlFileResponse(response, filename)) throw new Error();
      }
      reason = "原件长度不符";
      const bytes = new Uint8Array(size);
      let offset = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (offset + value.length > size || !active()) { await reader.cancel(); throw new Error(); }
        bytes.set(value, offset);
        offset += value.length;
      }
      if (offset !== size || !active()) throw new Error();
      reason = "服务器未返回匹配的校验回执";
      await uploadVerified(bytes, snapshot.sessionId, revisionId, messageKey, upload, filename);
      counts.set(messageKey, (counts.get(messageKey) ?? 0) + 1);
      savedCount++;
    } catch {
      issues.push(filename + " " + reason);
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
    if (this.total >= 64 || src.length > maxSize * 3) { this.changed = true; return false; }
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
        if (!bytes.length || bytes.length > maxSize || !active()) throw new Error("内嵌图片大小异常或页面已变化");
        await uploadVerified(bytes, snapshot.sessionId, revisionId, key, upload, "",
          format === "svg+xml" ? "svg.txt" : format);
      }
    }
    return this.total;
  }
}
