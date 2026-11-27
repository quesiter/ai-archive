import { ArchiveMarkdown, CodeBlock } from "../transcript-markdown.js";
import { useMessageHighlight } from "../use-message-highlight.js";
import { MessageResults } from "../message-search.js";
import { useDialogs } from "../dialogs.js";
import type { ArchivedSegment, ArchivedMessage, ConversationDetailResponse, ProjectOption, Tag } from "../api-types.js";
import { ConversationEvidence } from "../conversation-evidence.js";
import { CodexProcessRange } from "../codex-process-range.js";
import { conversationMessageQuery, conversationPageSearch, fallbackMessagePagination, messageTargetOrdinal, conversationTargetInEvidence, targetIndex } from "../conversation-pagination.js";
import { FormEvent, useEffect, useMemo, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { providerLabels, stripInternalConversationMetadata } from "@ai-archive/contracts/presentation";
import type { Provider } from "@ai-archive/contracts";
import { api, jsonBody } from "../api.js";
import { sourceDeviceLabel } from "../source-device.js";
import { ConversationArchiveSummary, conversationMessageAnchor, withoutLegacyRevision } from "../conversation-archive.js";
import { ConversationParentLink, ConversationSubagents } from "../conversation-lineage.js";
import { SearchableSelect } from "../searchable-select.js";
import { errorText, useLoad, Loading, ErrorBanner, Pagination, PageHeader, statusLabel, captureModeLabels, triggerReasonLabels, formatTaskTime, ExportLinks, safeExternalHref, splitSystemContext } from "../shared-ui.js";

export function speakerLabel(message: Pick<ArchivedMessage, "role" | "model">): string {
  switch (message.role) {
    case "user":
      return "你";
    case "assistant":
      return typeof message.model === "string" && message.model.trim()
        ? message.model
        : "AI";
    case "tool":
      return "工具";
    case "system":
      return "系统";
    default:
      return "消息";
  }
}

export function segmentLabel(type: unknown): string {
  const labels: Record<string, string> = {
    reasoning: "思考摘要",
    tool_status: "工具过程",
    code: "代码",
    citation: "引用",
  };
  return labels[String(type)] ?? String(type);
}

export function messageTime(value: unknown): string {
  if (typeof value !== "string") return "";
  const date = new Date(value);
  return formatTaskTime(date);
}

export function cleanSegmentContent(segment: ArchivedSegment): string {
  return stripInternalConversationMetadata(String(segment.content ?? ""));
}


export function renderSegment(segment: ArchivedSegment, key: string) {
  return renderPreparedSegment({ ...segment, content: cleanSegmentContent(segment) }, key);
}

function renderPreparedSegment(segment: ArchivedSegment, key: string) {
  const content = segment.content;
  if (!content) return null;
  const href = safeExternalHref(segment.href);
  return <div key={key} className={`segment ${segment.type}`}>
    {segment.type !== "text" && <small className="segment-label">{segmentLabel(segment.type)}</small>}
    {segment.type === "code" ? <CodeBlock language={segment.language} code={content} /> : href ? <a href={href} target="_blank" rel="noopener noreferrer">{content}</a> : segment.type === "text" ? <ArchiveMarkdown text={content} /> : <p>{content}</p>}
  </div>;
}

function prepareTranscript(data: ConversationDetailResponse) {
  const displayMessages = data.messages.flatMap((message) => {
    const segments = message.segments.map(segment => ({ ...segment, content: cleanSegmentContent(segment) })).filter(segment => segment.content);
    const processSegments = segments.filter((segment) => segment.type === "tool_status" || segment.type === "reasoning");
    const contentSegments = segments.filter((segment) => segment.type !== "tool_status" && segment.type !== "reasoning");
    const isCodexInternal = data.conversation.provider === "codex" && (message.role === "tool" || message.role === "system");
    if (!contentSegments.length && !processSegments.length) return [];
    return [{ ...message, segments, contentSegments, processSegments, isCodexInternal }];
  });
  const groups: (typeof displayMessages)[] = [];
  for (const message of displayMessages) {
    const last = groups.at(-1);
    if (message.isCodexInternal && last?.[0]?.isCodexInternal) last.push(message);
    else groups.push([message]);
  }
  const items = [
    ...groups.map(group => ({ ordinal: group[0]!.ordinal, group })),
    ...(data.processRanges ?? []).map(range => ({ ordinal: range.first, range })),
  ].sort((left, right) => left.ordinal - right.ordinal);
  return { displayMessages, items };
}

export function ConversationDetail() {
  const dialogs = useDialogs();
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const legacyLocation = withoutLegacyRevision(location);
  const messageQuery = conversationMessageQuery(location.search, legacyLocation ? "" : location.hash);
  const state = useLoad(() => api<ConversationDetailResponse>(`/api/v1/conversations/${id}?${messageQuery}`), [id, messageQuery]);
  const projectsState = useLoad(() => api<ProjectOption[]>("/api/v1/projects/options"), [], "/api/v1/projects/options");
  const [actionError, setActionError] = useState("");

  const evidenceOffset = targetIndex(location.search, "evidence");
  const presentationOrdinal = targetIndex(location.search, "presentation");
  const targetOrdinal = messageTargetOrdinal(location.hash);
  const query = new URLSearchParams(location.search).get("q") ?? "";
  const transcriptAnchor = presentationOrdinal !== undefined ? `presented-${presentationOrdinal}`
    : targetOrdinal !== undefined ? `message-${targetOrdinal}` : "";
  useEffect(() => {
    if (legacyLocation || state.loading || !transcriptAnchor) return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(transcriptAnchor);
      for (let parent = target; parent; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement) parent.open = true;
      }
      target?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [Boolean(legacyLocation), state.loading, state.data, transcriptAnchor]);
  useMessageHighlight(transcriptAnchor, query, state.data);

  async function assignProject(projectId: string): Promise<void> {
    setActionError("");
    try {
      await api(`/api/v1/conversations/${id}/project`, {
        method: "PUT",
        ...jsonBody({ projectId: projectId || null, mode: "lock" }),
      });
      state.reload();
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function releaseProjectLock(): Promise<void> {
    setActionError("");
    try {
      await api(`/api/v1/conversations/${id}/project`, {
        method: "PUT",
        ...jsonBody({
          projectId: data.projectAssignment?.projectId ?? null,
          mode: "auto",
        }),
      });
      state.reload();
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function addConversationTag(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    setActionError("");
    try {
      await api(`/api/v1/conversations/${id}/tags`, {
        method: "POST",
        ...jsonBody({ name: form.get("name"), lockedByUser: true }),
      });
      formElement.reset();
      state.reload();
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function toggleConversationTag(tag: Tag) {
    setActionError("");
    try {
      await api(`/api/v1/conversations/${id}/tags/${tag.id}`, {
        method: "PATCH",
        ...jsonBody({ lockedByUser: !tag.lockedByUser }),
      });
      state.reload();
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function removeConversationTag(tag: Tag) {
    setActionError("");
    try {
      await api(`/api/v1/conversations/${id}/tags/${tag.id}`, { method: "DELETE" });
      state.reload();
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function removeConversation(): Promise<void> {
    if (!await dialogs.confirm("确认将这个会话移入回收站？30 天内可以恢复。", "移入回收站", true)) return;
    await api(`/api/v1/conversations/${id}`, { method: "DELETE" });
    navigate("/conversations");
  }

  const prepared = useMemo(() => state.data ? prepareTranscript(state.data) : null, [state.data]);
  const readerParams = new URLSearchParams(location.search);
  const reader = readerParams.get("reader") ?? "";
  const find = readerParams.get("find") ?? "";
  function setReader(mode: string, query = "") {
    const params = new URLSearchParams(location.search);
    params.delete("presentation");
    params.delete("evidence");
    params.delete("q");
    if (mode) params.set("reader", mode); else params.delete("reader");
    if (query) params.set("find", query); else params.delete("find");
    navigate({ pathname: location.pathname, search: params.toString(), hash: "" });
  }

  if (legacyLocation) return <Navigate to={legacyLocation} replace />;
  if (state.loading) return <Loading />;
  if (state.error) return <ErrorBanner message={state.error} />;
  const data = state.data!;
  const { displayMessages, items } = prepared!;
  const archive = data.selectedRevision;
  const pagination = data.messagePagination ?? fallbackMessagePagination(data.messages.length);
  const searchQuery = query;
  const anchoredMessages = data.processTarget ? [...data.messages, data.processTarget] : data.messages;
  const evidenceTarget = conversationTargetInEvidence(anchoredMessages, targetOrdinal, searchQuery) ? targetOrdinal : undefined;
  function changeMessageOffset(offset: number): void {
    navigate({ pathname: location.pathname, search: conversationPageSearch(location.search, offset), hash: "" });
  }
  const archiveReview = data.archiveReview;
  const countLabel = data.processRanges
    ? `正文分段（共 ${archive?.messageCount ?? pagination.total} 条原始消息）`
    : undefined;
  const projectOptions = (projectsState.data ?? [])
    .filter((project) => !project.archived || project.id === data.projectAssignment?.projectId)
    .map((project) => ({
      value: project.id,
      label: `${project.name}${project.archived ? "（已归档）" : ""}`,
    }));
  const assignedProject = data.projectAssignment?.projectId
    ? projectsState.data?.find((project) => project.id === data.projectAssignment?.projectId)
    : null;
  function transcriptId(message: ArchivedMessage) {
    return presentationOrdinal === message.ordinal ? `presented-${message.ordinal}` : conversationMessageAnchor(message);
  }
  function toolMessage(message: typeof displayMessages[number]) {
    return <details id={transcriptId(message)} className="tool-details hidden-process" data-presentation-ordinal={message.ordinal} key={message.id}>
      <summary><span>Codex 工具过程</span><small>消息 #{message.ordinal}</small></summary>
      <div className="message-segments">{message.segments.map((segment, i) => renderPreparedSegment(segment, segment.id ?? `${message.id}-process-${i}`))}</div>
    </details>;
  }
  const canonicalUrl = safeExternalHref(data.conversation.canonicalUrl);
  return <>
    <div className="detail-top-nav">
      <Link className="ghost small back-link" to="/conversations">← 返回会话列表</Link>
      {assignedProject && (
        <Link className="pill detail-project-pill" to={`/conversations?projectId=${assignedProject.id}`}>
          项目：{assignedProject.name} ↗
        </Link>
      )}
    </div>
    <ConversationParentLink parent={data.parentConversation ?? null} />
    <PageHeader title={data.conversation.title || "未命名会话"} subtitle={`${providerLabels[data.conversation.provider as Provider]} · ${data.conversation.externalSessionId}`} />
    <ErrorBanner message={actionError} />
    <ConversationSubagents key={id} conversations={data.childConversations ?? []} formatTime={formatTaskTime} />
    <details className="panel reader-metadata"><summary>归档信息与管理</summary>
      <div className="button-group"><ExportLinks path={`/api/v1/conversations/${id}/export`} />
        {canonicalUrl && <a className="button-link" href={canonicalUrl} target="_blank" rel="noopener noreferrer">打开原会话</a>}
        <button className="danger" onClick={() => void removeConversation().catch(reason => setActionError(errorText(reason)))}>移入回收站</button></div>
    <div className="toolbar conversation-detail-toolbar"><div className="detail-project-picker"><span>项目（选择后人工锁定）</span><SearchableSelect ariaLabel="选择所属项目" disabled={projectsState.loading} value={data.projectAssignment?.projectId ?? ""} onChange={(nextProjectId) => void assignProject(nextProjectId)} options={projectOptions} emptyLabel="待归类" placeholder="搜索项目…" /></div>{data.projectAssignment?.lockedByUser ? <><span className="pill complete">人工锁定</span><button className="secondary small" onClick={() => void releaseProjectLock()}>交还 AI 调整</button></> : <span className="pill">AI 可动态调整</span>}</div>
    <section className="panel conversation-tags-panel">
      <div className="section-title-row">
        <div><h2>标签</h2><p className="panel-subtitle">人工标签默认锁定；自动整理不会覆盖人工或已锁定关联。</p></div>
        <form className="inline-form" onSubmit={addConversationTag}>
          <input name="name" aria-label="新增标签" placeholder="新增标签" required />
          <button>添加</button>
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
                aria-label={tag.lockedByUser ? "交还 AI 管理" : "人工固定"}
                title={tag.lockedByUser ? "已人工固定（点击交还 AI 管理）" : "点击人工固定"}
                onClick={() => void toggleConversationTag(tag)}
              >
                {tag.lockedByUser ? "🔒" : "🔓"}
              </button>
              <button
                type="button"
                className="ghost small tag-chip-remove"
                aria-label={`移除标签 ${tag.name}`}
                onClick={() => void removeConversationTag(tag)}
              >
                ×
              </button>
            </span>
          );
        })}
        {!data.tags?.length && <span className="muted">暂无标签</span>}
      </div>
    </section>
    {archive && <ConversationArchiveSummary
      messageCount={archive.messageCount ?? data.messages.length}
      capturedAt={formatTaskTime(archive.capturedAt)}
      status={statusLabel(archive.completeness)}
      captureMode={captureModeLabels[String(archive.captureMode)] ?? archive.captureMode}
      triggerReason={triggerReasonLabels[String(archive.triggerReason)] ?? "未记录"}
      sourceDevice={sourceDeviceLabel(archive)}
      reason={archive.completenessReason ?? ""}
      archiveReview={archiveReview}
      manualCompletion={archive.mergeEvidence?.manualCompletion}
      currentMessageCount={pagination.total}
      reviewedAt={archiveReview ? formatTaskTime(archiveReview.verifiedAt) : undefined}
    />}
    </details>
    <div className="reader-tools">
      <div className="button-group" role="group" aria-label="阅读方式">{[["", "全文"], ["outline", "消息大纲"], ["questions", "只看我的提问"]].map(([mode, label]) =>
        <button className="secondary small" key={mode} aria-pressed={reader === mode} onClick={() => setReader(mode!)}>{label}</button>)}</div>
      <form role="search" aria-label="会话内搜索" onSubmit={event => {
        event.preventDefault(); const value = String(new FormData(event.currentTarget).get("find") ?? "").trim();
        setReader(value ? "find" : "", value);
      }}><input type="search" name="find" aria-label="在此会话中搜索" key={find} defaultValue={find} maxLength={500} placeholder="在此会话中搜索" /><button className="secondary small">查找</button></form>
    </div>
    {["find", "outline", "questions"].includes(reader) ? <MessageResults key={`${id}:${reader}:${find}`} conversationId={id}
      role={reader === "questions" ? "user" : undefined} query={reader === "find" ? find : ""} /> : <>
    <Pagination pagination={pagination} countLabel={countLabel} onOffsetChange={changeMessageOffset} />
    <section className="transcript">{items.map((item, index) => {
      if ("range" in item) {
        const { first, last } = item.range;
        const target = data.processTarget;
        const match = target && target.ordinal >= first && target.ordinal <= last ? target : null;
        return <CodexProcessRange key={`${archive?.id}:${archive?.snapshotHash}:${first}-${last}:${match?.ordinal ?? ""}`}
          first={first} last={last} target={match} conversationId={data.conversation.id} revisionId={archive!.id}
          snapshotHash={archive!.snapshotHash} renderSegment={renderSegment} reload={state.reload} />;
      }
      const group = item.group;
      const message = group[0]!;
      if (message.isCodexInternal) {
        if (group.length === 1) return toolMessage(message);
        return <details className="tool-details tool-chain" key={message.id}>
          <summary><span>Codex 工具链 · {group.length} 条</span><small>消息 #{message.ordinal}–#{group.at(-1)!.ordinal}</small></summary>
          <div className="tool-chain-messages">{group.map(toolMessage)}</div>
        </details>;
      }
      const prior = items[index - 1];
      const previous = prior && "group" in prior ? prior.group.at(-1) : undefined;
      const sameSpeaker = Boolean(previous && previous.role === message.role);
      const sourceTimestamp = messageTime(message.sourceCreatedAt);
      const archivedTimestamp = messageTime(message.createdAt);
      const timestamp = sourceTimestamp || (archivedTimestamp ? `发送时间未知 · 入库 ${archivedTimestamp}` : "发送时间未知");
      const firstText = message.contentSegments[0]?.content ?? "";
      const sysCtx = message.role === "user" && firstText ? splitSystemContext(firstText) : { isSystemContext: false, label: "" };
      if (sysCtx.isSystemContext) {
        return <details id={transcriptId(message)} data-presentation-ordinal={message.ordinal} className="tool-details system-context-details" key={message.id}>
          <summary><span>{sysCtx.label}</span><small>消息 #{message.ordinal} · 点击展开</small></summary>
          <div className="message-segments">{message.contentSegments.map((segment, segmentIndex) => renderPreparedSegment(segment, segment.id ?? `${message.id}-${segmentIndex}`))}</div>
        </details>;
      }
      return <article id={transcriptId(message)} data-presentation-ordinal={message.ordinal} className={`message ${message.role} ${sameSpeaker ? "same-speaker" : "speaker-start"}`} key={message.id}>
        {!sameSpeaker && <header className="message-header"><span className="speaker-chip">{speakerLabel(message)}</span><span className="message-meta">#{message.ordinal}{timestamp ? ` · ${timestamp}` : ""}</span></header>}
        <div className="message-segments">{message.contentSegments.map((segment, segmentIndex) => renderPreparedSegment(segment, segment.id ?? `${message.id}-${segmentIndex}`))}</div>
        {message.processSegments.length > 0 && <details className="tool-details inline-process">
          <summary><span>过程信息已折叠</span><small>{message.processSegments.length} 段 · 点击查看</small></summary>
          <div className="message-segments">{message.processSegments.map((segment, segmentIndex) => renderPreparedSegment(segment, segment.id ?? `${message.id}-process-${segmentIndex}`))}</div>
        </details>}
      </article>;
    })}</section>
    <Pagination pagination={pagination} countLabel={countLabel} onOffsetChange={changeMessageOffset} />
    <ConversationEvidence key={id} conversationId={id!} revisionId={archive?.id} targetOrdinal={evidenceTarget} targetEvidenceOffset={evidenceOffset} searchQuery={searchQuery} primaryMessageOrdinals={data.messages.map(message => message.storedOrdinal ?? message.ordinal)} primaryProcessRanges={data.processRanges} renderSegment={renderSegment} speakerLabel={speakerLabel} />
  </>}
  </>;
}


