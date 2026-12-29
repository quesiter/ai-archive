import { ArchiveMarkdown, CodeBlock } from "../transcript-markdown.js";
import { revealMessage, useMessageHighlight } from "../use-message-highlight.js";
import { MessageResults } from "../message-search.js";
import { ConversationAttachments, filesForMessage, MessageAttachments, useAttachments, type Attachment } from "../conversation-attachments.js";
import { ConversationManagement } from "../conversation-management.js";
import type { ArchivedSegment, ArchivedMessage, ConversationDetailResponse } from "../api-types.js";
import { ConversationEvidence } from "../conversation-evidence.js";
import { CodexProcessRange } from "../codex-process-range.js";
import { conversationMessageQuery, conversationPageSearch, fallbackMessagePagination, messageTargetOrdinal, conversationTargetInEvidence, targetIndex } from "../conversation-pagination.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { providerLabels, stripInternalConversationMetadata } from "@chatarchive/contracts/presentation";
import type { Provider } from "@chatarchive/contracts";
import { api } from "../api.js";
import { sourceDeviceLabel } from "../source-device.js";
import { ConversationArchiveSummary, conversationMessageAnchor, withoutLegacyRevision } from "../conversation-archive.js";
import { ConversationParentLink, ConversationSubagents } from "../conversation-lineage.js";
import { useLoad, Loading, ErrorBanner, Pagination, PageHeader, statusLabel, captureModeLabels, triggerReasonLabels, formatTaskTime, safeExternalHref, splitSystemContext } from "../shared-ui.js";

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

function MessageHeader({ message }: { message: ArchivedMessage }) {
  const archived = messageTime(message.createdAt);
  const timestamp = messageTime(message.sourceCreatedAt) || (archived ? `发送时间未知 · 入库 ${archived}` : "发送时间未知");
  return <header className="message-header">
    <span className="speaker-chip">{speakerLabel(message)}</span>
    <span className="message-meta">#{message.ordinal} · {timestamp}</span>
  </header>;
}

export function cleanSegmentContent(segment: ArchivedSegment): string {
  return stripInternalConversationMetadata(String(segment.content ?? ""));
}


export function renderSegment(segment: ArchivedSegment, key: string) {
  return renderPreparedSegment({ ...segment, content: cleanSegmentContent(segment) }, key);
}

function renderPreparedSegment(segment: ArchivedSegment, key: string, codexFiles?: Attachment[] | null) {
  const content = segment.type === "text"
    ? segment.content.replace(/:chatgpt-content-reference\{index="\d+"(?: presentation="image")?\}/g, "")
    : segment.content;
  if (!content) return null;
  const href = safeExternalHref(segment.href);
  return <div key={key} className={`segment ${segment.type}`}>
    {segment.type !== "text" && <small className="segment-label">{segmentLabel(segment.type)}</small>}
    {segment.type === "code" ? <CodeBlock language={segment.language} code={content} /> : href ? <a href={href} target="_blank" rel="noopener noreferrer">{content}</a> : segment.type === "text" ? <ArchiveMarkdown text={content} codexFiles={codexFiles} /> : <p>{content}</p>}
  </div>;
}

function prepareTranscript(data: ConversationDetailResponse) {
  const displayMessages = data.messages.flatMap((message) => {
    const segments = message.segments.map(segment => ({ ...segment, content: cleanSegmentContent(segment) })).filter(segment => segment.content);
    const processSegments = segments.filter((segment) => segment.type === "tool_status" || segment.type === "reasoning");
    const contentSegments = segments.filter((segment) => segment.type !== "tool_status" && segment.type !== "reasoning");
    const isCodexInternal = data.conversation.provider === "codex" && (message.role === "tool" || message.role === "system");
    if (!contentSegments.length && !processSegments.length) return [];
    const processOnly = !contentSegments.length && (message.role === "assistant" || message.role === "tool");
    const fold = processOnly ? "process" : isCodexInternal ? "codex" : undefined;
    return [{ ...message, segments, contentSegments, processSegments, fold }];
  });
  const groups: (typeof displayMessages)[] = [];
  for (const message of displayMessages) {
    const last = groups.at(-1);
    const previous = last?.at(-1);
    // Ordinal gaps can contain separately loaded ranges or filtered messages.
    if (last && previous && message.fold && previous.fold === message.fold && message.ordinal === previous.ordinal + 1) last.push(message);
    else groups.push([message]);
  }
  const items = [
    ...groups.map(group => ({ ordinal: group[0]!.ordinal, group })),
    ...(data.processRanges ?? []).map(range => ({ ordinal: range.first, range })),
  ].sort((left, right) => left.ordinal - right.ordinal);
  return { displayMessages, items };
}

export function ConversationDetail() {
  const { id } = useParams();
  return <ConversationReader key={id} id={id!} />;
}

function ConversationReader({ id }: { id: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const legacyLocation = withoutLegacyRevision(location);
  const messageQuery = conversationMessageQuery(location.search, legacyLocation ? "" : location.hash);
  const attachments = useAttachments(id);
  const state = useLoad(() => api<ConversationDetailResponse>(`/api/v1/conversations/${id}?${messageQuery}`), [id, messageQuery]);
  const transcript = useRef<HTMLElement>(null);
  const [turn, setTurn] = useState<{
    fromKey: string; pathname: string; search: string; previous: ConversationDetailResponse; forward: boolean;
  } | null>(null);
  // Keep just the page that the reader is leaving, and only for this exact navigation.
  const pendingPage = turn?.pathname === location.pathname && turn.search === location.search ? turn : null;
  const visiblePage = state.data ?? pendingPage?.previous;
  useLayoutEffect(() => {
    if (!turn || turn.fromKey === location.key) return;
    if (!pendingPage) { setTurn(null); return; }
    if (!state.data) return;
    const section = transcript.current;
    const edge = turn.forward ? section?.firstElementChild : section?.lastElementChild;
    if (section && edge instanceof HTMLElement) {
      section.focus({ preventScroll: true });
      edge.scrollIntoView?.({ block: turn.forward ? "start" : "end" });
    }
    setTurn(null);
  }, [turn, location.key, pendingPage, state.data]);
  const [managementLoaded, setManagementLoaded] = useState(false);
  const readerParams = new URLSearchParams(location.search);
  const { conversationListSearch, conversationListAnchor, cursorTrail } = location.state ?? {};
  const listLink = { pathname: "/conversations", search: typeof conversationListSearch === "string" ? conversationListSearch : "" };
  const listState = { conversationListAnchor, cursorTrail };
  const backLink = <Link className="ghost small back-link" to={listLink} state={listState}>← 返回会话列表</Link>;

  const evidenceOffset = targetIndex(location.search, "evidence");
  const presentationOrdinal = targetIndex(location.search, "presentation");
  const targetOrdinal = messageTargetOrdinal(location.hash);
  const query = readerParams.get("q") ?? "";
  const transcriptAnchor = presentationOrdinal !== undefined ? `presented-${presentationOrdinal}`
    : targetOrdinal !== undefined ? `message-${targetOrdinal}` : "";
  useEffect(() => {
    if (legacyLocation || !state.data || !transcriptAnchor) return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(transcriptAnchor);
      if (target) revealMessage(target, query);
    });
    return () => cancelAnimationFrame(frame);
    // Refreshing tags or the project should never pull the reader back to the initial hit.
  }, [id, Boolean(legacyLocation), Boolean(state.data), transcriptAnchor, query]);
  useMessageHighlight(transcriptAnchor, query, state.data);

  const prepared = useMemo(() => visiblePage ? prepareTranscript(visiblePage) : null, [visiblePage]);
  const reader = readerParams.get("reader") ?? "";
  const find = readerParams.get("find") ?? "";
  function setReader(mode: string, query = "") {
    const params = new URLSearchParams(location.search);
    for (const name of ["presentation", "evidence", "source", "q", "resultOffset", "showTools"]) params.delete(name);
    if (mode) params.set("reader", mode); else params.delete("reader");
    if (query) params.set("find", query); else params.delete("find");
    navigate({ pathname: location.pathname, search: params.toString(), hash: "" }, { state: location.state });
  }

  if (legacyLocation) return <Navigate to={legacyLocation} state={location.state} replace />;
  if (state.loading && !visiblePage) return <Loading />;
  const error = state.error && <>
    <ErrorBanner message={pendingPage ? `翻页失败，仍显示原页。${state.error}` : state.data ? `会话刷新失败，当前显示上次读取的内容。${state.error}` : state.error} />
    <button type="button" className="secondary small" onClick={state.reload}>重新加载会话</button>
  </>;
  if (!visiblePage) return <>{backLink}{error}</>;
  const data = visiblePage;
  const codex = data.conversation.provider === "codex";
  const { displayMessages, items } = prepared!;
  const archive = data.selectedRevision;
  const pagination = data.messagePagination ?? fallbackMessagePagination(data.messages.length);
  const searchQuery = query;
  const anchoredMessages = data.processTarget ? [...data.messages, data.processTarget] : data.messages;
  const evidenceTarget = readerParams.get("source") !== "transcript" && conversationTargetInEvidence(anchoredMessages, targetOrdinal, searchQuery) ? targetOrdinal : undefined;
  function changeMessageOffset(offset: number): void {
    const search = conversationPageSearch(location.search, offset);
    if (search === location.search && state.error) { state.reload(); return; }
    setTurn({ fromKey: location.key, pathname: location.pathname, search, previous: data, forward: offset > pagination.offset });
    navigate({ pathname: location.pathname, search, hash: "" }, { state: location.state, replace: !!pendingPage });
  }
  const archiveReview = data.archiveReview;
  const countLabel = data.processRanges
    ? `正文分段（共 ${archive?.messageCount ?? pagination.total} 条原始消息）`
    : undefined;
  const assignedProject = data.projectAssignment;
  function transcriptId(message: ArchivedMessage) {
    return presentationOrdinal === message.ordinal ? `presented-${message.ordinal}` : conversationMessageAnchor(message);
  }
  function toolMessage(message: typeof displayMessages[number]) {
    return <details id={transcriptId(message)} className="tool-details hidden-process" data-presentation-ordinal={message.ordinal} key={message.id}>
      <summary><span>Codex 工具过程</span><small>消息 #{message.ordinal}</small></summary>
      <div className="message-segments">{message.segments.map((segment, i) => renderPreparedSegment(segment, segment.id ?? `${message.id}-process-${i}`))}</div>
    </details>;
  }
  return <>
    <div className="detail-top-nav">
      {backLink}
      {assignedProject?.projectId && assignedProject.projectName && (
        <Link className="pill detail-project-pill" to={`/conversations?projectId=${assignedProject.projectId}`}>
          项目：{assignedProject.projectName} ↗
        </Link>
      )}
    </div>
    <ConversationParentLink parent={data.parentConversation ?? null} />
    <PageHeader title={data.conversation.title || "未命名会话"} subtitle={`${providerLabels[data.conversation.provider as Provider]} · ${data.conversation.externalSessionId}`} />
    {(!pendingPage || !pendingPage.forward) && error}
    {pendingPage && state.loading && <span role="status" className="visually-hidden">正在加载{pendingPage.forward ? "下一页" : "上一页"}会话正文</span>}
    {state.refreshing && <p role="status" className="muted">正在刷新会话…</p>}
    <ConversationSubagents key={id} conversations={data.childConversations ?? []} formatTime={formatTaskTime} />
    <details className="panel reader-metadata" onToggle={event => {
      if (event.currentTarget.open) setManagementLoaded(true);
    }}>
      <summary>归档信息与管理</summary>
      {managementLoaded && <ConversationManagement key={data.conversation.id} data={data} disabled={state.loading || state.refreshing || Boolean(state.error)}
        reload={state.reload} onDeleted={() => navigate(listLink, { replace: true, state: listState })} />}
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
    <ConversationAttachments state={attachments} messages={data.messages} codex={codex} />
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
    <Pagination pagination={pagination} loading={state.loading} countLabel={countLabel} onOffsetChange={changeMessageOffset} />
    <section className="transcript" tabIndex={-1} ref={transcript} aria-label="会话正文" aria-busy={state.loading}>{items.map((item, index) => {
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
      if (message.fold === "process" && group.length > 1) {
        const segmentCount = group.reduce((total, entry) => total + entry.processSegments.length, 0);
        return <details className="tool-details tool-chain process-chain" key={message.id}>
          <summary>
            <span>过程信息 · {group.length} 条 · {segmentCount} 段</span>
            <small>消息 #{message.ordinal}–#{group.at(-1)!.ordinal}</small>
          </summary>
          {group.map(entry => <article key={entry.id} id={transcriptId(entry)} data-presentation-ordinal={entry.ordinal}
            className={`message ${entry.role}`}>
            <MessageHeader message={entry} />
            <div className="message-segments">{entry.processSegments.map((segment, i) =>
              renderPreparedSegment(segment, segment.id ?? `${entry.id}-process-${i}`))}</div>
            <MessageAttachments message={entry} files={attachments.data} />
          </article>)}
        </details>;
      }
      if (message.fold === "codex") {
        if (group.length === 1) return toolMessage(message);
        return <details className="tool-details tool-chain" key={message.id}>
          <summary><span>Codex 工具链 · {group.length} 条</span><small>消息 #{message.ordinal}–#{group.at(-1)!.ordinal}</small></summary>
          <div className="tool-chain-messages">{group.map(toolMessage)}</div>
        </details>;
      }
      const prior = items[index - 1];
      const previous = prior && "group" in prior && prior.group.length === 1 ? prior.group[0] : undefined;
      const sameSpeaker = Boolean(previous && previous.role === message.role);
      const firstText = message.contentSegments[0]?.content ?? "";
      const linked = filesForMessage(message, attachments.data, codex);
      const body = message.contentSegments.map((segment, i) =>
        renderPreparedSegment(segment, segment.id ?? `${message.id}-${i}`, codex ? linked : undefined));
      const sysCtx = message.role === "user" && firstText ? splitSystemContext(firstText) : { isSystemContext: false, label: "" };
      if (sysCtx.isSystemContext) {
        return <details id={transcriptId(message)} data-presentation-ordinal={message.ordinal} className="tool-details system-context-details" key={message.id}>
          <summary><span>{sysCtx.label}</span><small>消息 #{message.ordinal} · 点击展开</small></summary>
          <div className="message-segments">{body}</div>
          <MessageAttachments message={message} files={attachments.data} linked={linked} />
        </details>;
      }
      return <article id={transcriptId(message)} data-presentation-ordinal={message.ordinal} className={`message ${message.role} ${sameSpeaker ? "same-speaker" : "speaker-start"}`} key={message.id}>
        {!sameSpeaker && <MessageHeader message={message} />}
        <div className="message-segments">{body}</div>
        <MessageAttachments message={message} files={attachments.data} linked={linked} />
        {message.processSegments.length > 0 && <details className="tool-details inline-process">
          <summary><span>过程信息已折叠</span><small>{message.processSegments.length} 段 · 点击查看</small></summary>
          <div className="message-segments">{message.processSegments.map((segment, segmentIndex) => renderPreparedSegment(segment, segment.id ?? `${message.id}-process-${segmentIndex}`))}</div>
        </details>}
      </article>;
    })}</section>
    {pendingPage?.forward && error}
    <Pagination pagination={pagination} loading={state.loading} countLabel={countLabel} onOffsetChange={changeMessageOffset} />
    <ConversationEvidence key={id} conversationId={id} revisionId={archive?.id} targetOrdinal={evidenceTarget} targetEvidenceOffset={evidenceOffset} searchQuery={searchQuery} primaryMessageOrdinals={data.messages.map(message => message.storedOrdinal ?? message.ordinal)} primaryProcessRanges={data.processRanges} renderSegment={renderSegment} speakerLabel={speakerLabel} />
  </>}
  </>;
}


