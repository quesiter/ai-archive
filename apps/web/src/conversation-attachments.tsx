import { useRef, useState } from "react";
import { ATTACHMENT_PROBE_BYTES, codexMessageKey, isVideoAttachment, MAX_ATTACHMENT_BYTES,
  MAX_INLINE_ATTACHMENT_BYTES } from "@chatarchive/contracts";
import { browserFileDigest, uploadBrowserParts } from "@chatarchive/contracts/browser-file";
import { api } from "./api.js";
import type { ArchivedMessage } from "./api-types.js";
import { ErrorBanner, errorText, useLoad } from "./shared-ui.js";
import "./conversation-attachments.css";

export type Attachment = {
  id: string; messageKey: string | null; filename: string; size: number; digest: string; previewType: string | null;
  collectedAt?: string; modifiedAt?: string | null; changedSinceMessage?: boolean | null;
};

export function useAttachments(id: string) {
  const path = `/api/v1/conversations/${id}/attachments`;
  return { path, ...useLoad(() => api<Attachment[]>(path), [path]) };
}

function AttachmentPreview({ href, filename }: { href: string; filename: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <small>预览不可用</small>;
  return <a href={href} target="_blank" rel="noopener noreferrer" aria-label={"预览 " + filename}>
    <img loading="lazy" width={144} height={100} src={href} alt="" onError={() => setFailed(true)} />
  </a>;
}

function AttachmentList({ files, inline = false }: { files: Attachment[]; inline?: boolean }) {
  return <ul className="attachment-files">{files.map(file => {
    const url = `/api/v1/attachments/${file.id}`;
    return <li key={file.id}>
      {file.previewType && <AttachmentPreview href={url + "?preview=1"} filename={file.filename} />}
      <div>
        <a href={url} download>{file.filename}</a>
        <small title={"SHA-256 " + file.digest}>
          {file.size.toLocaleString()} 字节 · {inline || file.messageKey ? "已关联消息" : "会话附件"} · SHA-256 {file.digest.slice(0, 12)}…
        </small>
        {file.changedSinceMessage && file.modifiedAt
          ? <small className="attachment-note">文件在原消息之后修改，保存的是补采时版本（修改于 {new Date(file.modifiedAt).toLocaleString()}）</small>
          : file.messageKey?.startsWith("codex:") && file.collectedAt && <small>采集于 {new Date(file.collectedAt).toLocaleString()}</small>}
      </div>
      <a className="attachment-download" download href={url} aria-label={"下载 " + file.filename}>下载</a>
    </li>;
  })}</ul>;
}

function keyFor(message: ArchivedMessage, codex: boolean) {
  return message.externalMessageId || (codex && !message.id.includes(":") ? codexMessageKey(message.id) : "");
}

export function filesForMessage(message: ArchivedMessage, files: Attachment[] | null, codex: boolean) {
  const key = keyFor(message, codex);
  return files && key ? files.filter(file => file.messageKey === key) : files && [];
}

export function MessageAttachments({ message, files, linked = filesForMessage(message, files, false) }: {
  message: ArchivedMessage; files: Attachment[] | null; linked?: Attachment[] | null;
}) {
  if (!files) return null;
  const referenced = message.segments.some(segment => segment.type === "text" &&
    /sandbox:\/|原图未归档|原文件未归档|:chatgpt-content-reference\{[^}]*presentation="image"/i.test(segment.content));
  if (linked?.length) return <AttachmentList files={linked} inline />;
  if (!referenced) return null;
  return <small className="attachment-note">此消息含附件引用，尚未关联原件。{files.length ? "可在上方会话附件中核对。" : "可在上方补传原件。"}</small>;
}

async function upload(path: string, file: File, messageKey: string, progress?: (n: number, total: number) => void) {
  if (!file.size || file.size > MAX_ATTACHMENT_BYTES) throw new Error("请选择非空且不超过 512 MiB 的文件");
  if (isVideoAttachment(file.name, new Uint8Array(await file.slice(0, ATTACHMENT_PROBE_BYTES).arrayBuffer()), file.type))
    return false;
  const digest = await browserFileDigest(file);
  const metadata = { filename: file.name, size: file.size, digest, messageKey: messageKey || undefined };
  let saved = await api<Attachment | undefined>(path, { method: "POST", body: JSON.stringify({ ...metadata, reuse: true }) });
  if (!saved && file.size <= MAX_INLINE_ATTACHMENT_BYTES) {
    const body = new FormData();
    body.append("metadata", JSON.stringify(metadata));
    body.append("file", file);
    saved = await api<Attachment>(path, { method: "POST", body });
  } else if (!saved) {
    saved = await uploadBrowserParts(file, digest, (part, data, count) => {
      progress?.(part+1, count);
      return api<Attachment & { part?: number }>(path, {
        method: "POST", body: JSON.stringify({ ...metadata, part, data }),
      });
    });
  }
  if (!saved?.id || saved.filename !== file.name || saved.digest !== digest || saved.size !== file.size ||
      (messageKey && saved.messageKey !== messageKey)) throw new Error("服务器回执与所选原件不符，请重试");
  return true;
}

export function ConversationAttachments({ state, messages, codex = false }: {
  state: ReturnType<typeof useAttachments>; messages: ArchivedMessage[]; codex?: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const options = messages.filter(m => ["user", "assistant"].includes(m.role))
    .map(message => ({ message, key: keyFor(message, codex) })).filter(({ key }) => key && key.length <= 256);
  const messageKey = options.some(option => option.key === selected) ? selected : "";
  async function submit(files: File[]) {
    if (busy || !files.length) return;
    setBusy(true);
    setNotice("");
    setError("");
    let saved = 0, skipped = 0;
    try {
      for (const file of files) {
        const index = saved + skipped + 1;
        setNotice(`正在核验 ${index}/${files.length}${messageKey ? "，将关联所选消息" : ""}`);
        const stored = await upload(state.path, file, messageKey,
          (n, total) => setNotice(`正在上传 ${index}/${files.length}，分片 ${n}/${total}`));
        if (stored) saved++;
        else skipped++;
      }
      setNotice(`服务器已核验 ${saved} 个文件` + (skipped ? `，已跳过 ${skipped} 个视频` : ""));
      setSelected("");
    } catch (reason) {
      setNotice("");
      setError(`已核验 ${saved} 个，${files[saved+skipped]?.name} 补传中止。${errorText(reason)}`);
    } finally {
      setBusy(false);
      state.reload();
    }
  }
  const files = state.data;
  return <section className="archive-attachments" aria-label="会话附件">
    <div className="attachment-toolbar">
      <button type="button" className="secondary small" aria-expanded={open} onClick={() => { if (open) setSelected(""); setOpen(!open); }}>
        {open ? "收起附件" : "会话附件"}{files ? `（${files.length}）` : ""}
      </button>
      <span className="muted">{state.loading ? "正在读取附件…" : files?.length ? "已保存在服务器" : files ? "暂无已保存的原件" : ""}</span>
      <button type="button" className="secondary small" disabled={busy} onClick={() => { setOpen(true); picker.current?.click(); }}>
        {busy ? "正在补传…" : "补传附件"}
      </button>
      <input type="file" multiple hidden ref={picker} onChange={event => {
        const chosen = Array.from(event.target.files ?? []);
        event.target.value = "";
        void submit(chosen);
      }} />
    </div>
    {state.error && <><ErrorBanner message={"附件列表读取失败，" + state.error} />
      <button type="button" className="secondary small" onClick={state.reload}>重试加载附件</button></>}
    {error && <ErrorBanner message={error} />}
    {notice && <span role="status">{notice}</span>}
    {open && <div className="attachment-panel">
      <label>补传位置 <select disabled={busy} value={messageKey} onChange={e => setSelected(e.target.value)}>
        <option value="">当前会话</option>
        {options.map(({ message: m, key }) => <option key={m.id} value={key}>#{m.ordinal} · {m.role === "user" ? "你" : "AI"} · {m.segments[0]?.content.slice(0, 26)}</option>)}
      </select></label>
      <p className="muted">可选择本页消息后再补传。单件最多 512 MiB，视频不归档。选择文件后立即上传，相同内容只存一份。</p>
      {!!files?.length && <AttachmentList files={files} />}
    </div>}
  </section>;
}
