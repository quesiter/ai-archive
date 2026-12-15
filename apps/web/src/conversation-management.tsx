import { type FormEvent, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, jsonBody } from "./api.js";
import type { ConversationDetailResponse, ProjectOption, Tag } from "./api-types.js";
import { useDialogs } from "./dialogs.js";
import { SearchableSelect } from "./searchable-select.js";
import { ErrorBanner, ExportLinks, errorText, safeExternalHref, useLoad } from "./shared-ui.js";

type ManagementProps = {
  data: ConversationDetailResponse;
  disabled: boolean;
  reload: () => void;
  onDeleted: () => void;
};

export function ConversationManagement({ data, disabled, reload, onDeleted }: ManagementProps) {
  const dialogs = useDialogs();
  const { id, canonicalUrl } = data.conversation;
  const sourceUrl = safeExternalHref(canonicalUrl);
  const path = `/api/v1/conversations/${id}`;
  const projects = useLoad(() => api<ProjectOption[]>("/api/v1/projects/options"), [], "/api/v1/projects/options");
  const attachments = useLoad(() => api<{ id: string; filename: string; size: number; digest: string }[]>(
    `${path}/attachments`), [path]);
  const [actionError, setActionError] = useState("");
  const [pending, setPending] = useState("");
  const controls = useRef<HTMLDivElement>(null);
  const busy = disabled || Boolean(pending);
  const assignment = data.projectAssignment;
  const currentProject = projects.data?.find(project => project.id === assignment?.projectId);
  const options = (projects.data ?? [])
    .filter(project => !project.archived || project.id === assignment?.projectId)
    .map(project => ({ value: project.id, label: project.name + (project.archived ? "（已归档）" : "") }));

  async function mutate(suffix: string, init: RequestInit) {
    if (busy) return false;
    const deleting = !suffix && init.method === "DELETE";
    setActionError("");
    setPending(deleting ? "正在移入回收站…" : "正在保存…");
    try {
      await api(path + suffix, init);
      // The user may already have opened another conversation or message page.
      if (!controls.current) return false;
      if (deleting) onDeleted(); else reload();
      return true;
    } catch (reason) {
      setActionError(errorText(reason));
      return false;
    } finally {
      setPending("");
    }
  }

  async function removeConversation() {
    if (await dialogs.confirm("确认将这个会话移入回收站？30 天内可以恢复。", "移入回收站", true)) {
      await mutate("", { method: "DELETE" });
    }
  }

  function changeProject(projectId: string | null, mode: "lock" | "auto") {
    if (currentProject?.archived && currentProject.id === projectId) {
      setActionError("当前项目已归档，请先恢复项目或改为待归类。");
      return;
    }
    void mutate("/project", { method: "PUT", ...jsonBody({ projectId, mode }) });
  }

  async function addConversationTag(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = event.currentTarget.elements.namedItem("name") as HTMLInputElement;
    const draft = input.value;
    const name = draft.trim();
    if (!name) {
      setActionError("请输入标签名称。");
      input.focus();
      return;
    }
    const saved = await mutate("/tags", { method: "POST", ...jsonBody({ name, lockedByUser: true }) });
    // Allow typing the next tag while the previous request is in flight.
    if (saved && input.value === draft) input.value = "";
  }

  return <>
    <div className="button-group" ref={controls}>
      <ExportLinks path={`${path}/export`} />
      {sourceUrl && <a className="button-link" href={sourceUrl} target="_blank" rel="noopener noreferrer">打开原会话</a>}
      <button className="danger" disabled={busy} onClick={() => void removeConversation()}>移入回收站</button>
      {pending && <span role="status" className="muted">{pending}</span>}
    </div>
    <ErrorBanner message={actionError} />
    {projects.error ? <>
      <ErrorBanner message={`项目列表加载失败，${projects.error}`} />
      <button type="button" className="secondary small" onClick={projects.reload}>重试加载项目</button>
    </> : <div className="toolbar conversation-detail-toolbar">
      <div className="detail-project-picker">
        <span>项目（选择后人工锁定）</span>
        <SearchableSelect ariaLabel="选择所属项目" disabled={projects.loading || busy}
          value={assignment?.projectId ?? ""} onChange={value => changeProject(value || null, "lock")}
          options={options} emptyLabel={projects.loading ? "正在读取项目…" : "待归类"} placeholder="搜索项目…" />
      </div>
      {assignment?.lockedByUser ? <>
        <span className="pill complete">人工锁定</span>
        <button className="secondary small" disabled={projects.loading || busy}
          onClick={() => changeProject(assignment.projectId, "auto")}>交还 AI 调整</button>
      </> : <span className="pill">AI 可动态调整</span>}
    </div>}
    <section className="panel conversation-tags-panel">
      <div className="section-title-row">
        <div><h2>标签</h2><p className="panel-subtitle">人工标签默认锁定；自动整理不会覆盖人工或已锁定关联。</p></div>
        <form className="inline-form" onSubmit={addConversationTag}>
          <input name="name" aria-label="新增标签" placeholder="新增标签" maxLength={100} required />
          <button disabled={busy}>添加</button>
        </form>
      </div>
      <div className="conversation-tag-editor">
        {(data.tags ?? []).map((tag: Tag) => {
          const sourceInfo = tag.source === "manual" ? "人工添加" : `AI 置信度 ${typeof tag.confidence === "number" ? Math.round(tag.confidence * 100) + "%" : "未知"}`;
          return (
            <span
              className={`tag-editor-chip ${tag.lockedByUser ? "locked" : ""}`}
              key={tag.id}
              title={`${sourceInfo}${tag.lockedByUser ? " · 已人工固定" : " · AI 可调整"}`}
            >
              <Link to={`/conversations?tagIds=${tag.id}`}>{tag.name}</Link>
              <button
                type="button"
                className="ghost small tag-chip-lock"
                aria-label={tag.lockedByUser ? `将标签 ${tag.name} 交还 AI 管理` : `人工固定标签 ${tag.name}`}
                disabled={busy}
                title={tag.lockedByUser ? "已人工固定（点击交还 AI 管理）" : "点击人工固定"}
                onClick={() => void mutate(`/tags/${tag.id}`, { method: "PATCH", ...jsonBody({ lockedByUser: !tag.lockedByUser }) })}
              >
                {tag.lockedByUser ? "🔒" : "🔓"}
              </button>
              <button
                type="button"
                className="ghost small tag-chip-remove"
                aria-label={`移除标签 ${tag.name}`}
                disabled={busy}
                onClick={() => void mutate(`/tags/${tag.id}`, { method: "DELETE" })}
              >
                ×
              </button>
            </span>
          );
        })}
        {!data.tags?.length && <span className="muted">暂无标签</span>}
      </div>
    </section>
    {attachments.loading ? <p className="muted" role="status">正在读取归档原件…</p> : attachments.error ? <>
      <ErrorBanner message={`原件列表加载失败，${attachments.error}`} />
      <button type="button" className="secondary small" onClick={attachments.reload}>重试加载原件</button>
    </> : !!attachments.data?.length && <section className="panel">
      <h2>已归档原件</h2>
      <p className="muted">下列文件已单独校验并保存。消息正文保留采集时的附件提示。</p>
      {attachments.data.map(file => <p key={file.id} style={{ overflowWrap: "anywhere" }}>
        <a download href={`/api/v1/attachments/${file.id}`}>{file.filename}</a> · {file.size.toLocaleString()} 字节
        <small title={file.digest}> · SHA-256 {file.digest.slice(0, 12)}…</small>
      </p>)}
    </section>}
  </>;
}
