import { useState, type ReactNode } from "react";
import { api } from "./api.js";
import type { ArchivedMessage, ArchivedSegment, ConversationDetailResponse } from "./api-types.js";
import { ErrorBanner, Loading, Pagination, useLoad } from "./shared-ui.js";

type ProcessProps = {
  conversationId: string;
  revisionId: string;
  snapshotHash?: string | undefined;
  target?: ArchivedMessage | null | undefined;
  renderSegment: (segment: ArchivedSegment, key: string) => ReactNode;
  reload: () => void;
};

function ProcessSegments({ message, renderSegment }: Pick<ProcessProps, "renderSegment"> & { message: ArchivedMessage }) {
  const segments = message.segments.map((segment, i) => renderSegment(segment, segment.id ?? `${message.id}-${i}`)).filter(Boolean);
  return <div className="message-segments">{segments.length ? segments : <p className="muted">此记录仅含归档元数据。</p>}</div>;
}

function LoadProcessMessage({ ordinal, conversationId, revisionId, snapshotHash, renderSegment, reload }: ProcessProps & { ordinal: number }) {
  const state = useLoad(() => api<ConversationDetailResponse>(
    `/api/v1/conversations/${conversationId}?messageView=raw&messageLimit=1&messageOffset=${ordinal}`,
  ), [conversationId, revisionId, snapshotHash, ordinal]);
  if (state.loading) return <Loading label="正在读取过程记录…" />;
  if (state.error) return <><ErrorBanner message={state.error} /><button type="button" onClick={state.reload}>重试</button></>;
  const message = state.data?.messages[0];
  if (!message || message.ordinal !== ordinal || state.data?.selectedRevision?.id !== revisionId ||
      (snapshotHash && state.data.selectedRevision.snapshotHash !== snapshotHash)) {
    return <p>会话内容已更新。 <button type="button" onClick={reload}>刷新正文</button></p>;
  }
  return <ProcessSegments message={message} renderSegment={renderSegment} />;
}

function ProcessMessage({ ordinal, ...props }: ProcessProps & { ordinal: number }) {
  const target = props.target?.ordinal === ordinal ? props.target : null;
  const [read, setRead] = useState(Boolean(target));
  return <details id={`message-${ordinal}`} className="tool-details hidden-process" open={target ? true : undefined}
    onToggle={event => { if (event.currentTarget.open) setRead(true); }}>
    <summary><span>Codex 工具过程</span><small>消息 #{ordinal}</small></summary>
    {target ? <ProcessSegments message={target} renderSegment={props.renderSegment} /> :
      read && <LoadProcessMessage {...props} ordinal={ordinal} />}
  </details>;
}

const PROCESS_WINDOW = 50;

export function CodexProcessRange({ first, last, ...props }: ProcessProps & { first: number; last: number }) {
  const count = last - first + 1;
  const target = props.target;
  const [open, setOpen] = useState(Boolean(target));
  const [offset, setOffset] = useState(target ? Math.floor((target.ordinal - first) / PROCESS_WINDOW) * PROCESS_WINDOW : 0);
  if (count === 1) return <ProcessMessage {...props} ordinal={first} />;
  return <details className="tool-details tool-chain" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><span>Codex 工具链 · {count} 条</span><small>消息 #{first}–#{last}</small></summary>
    {open && <div className="tool-chain-messages">
      {Array.from({ length: Math.min(PROCESS_WINDOW, count - offset) }, (_, i) => {
        const ordinal = first + offset + i;
        return <ProcessMessage {...props} key={ordinal} ordinal={ordinal} />;
      })}
      {count > PROCESS_WINDOW && <Pagination pagination={{ total: count, limit: PROCESS_WINDOW, offset, hasMore: offset + PROCESS_WINDOW < count }}
        onOffsetChange={setOffset} countLabel="工具记录" />}
    </div>}
  </details>;
}
