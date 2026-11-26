import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { providerLabels } from "@ai-archive/contracts/presentation";
import type { Provider } from "@ai-archive/contracts";
import { api, jsonBody } from "./api.js";
import { conversationArchiveHref } from "./conversation-archive.js";
import { ErrorBanner, Loading, PageHeader, errorText, useLoad } from "./shared-ui.js";
import { searchPattern } from "./search-text.js";
import { ArchiveMarkdown } from "./transcript-markdown.js";

interface Retrieval { mode: "keyword" | "hybrid"; notice?: string; highlightTerms?: string[] }

interface MessageHit {
  conversationId: string; title: string | null; messageId: string; messageOrdinal: number;
  provider: Provider; role?: string; excerpt: string; source?: "transcript" | "evidence";
  displayOrdinal?: number; presentationOrdinal?: number | null; evidenceOffset?: number | null;
  highlightTerms?: string[];
}
const speakers: Record<string, string> = { user: "你", assistant: "AI", system: "系统", tool: "工具" };

export function HighlightText({ text, query, terms }: { text: string; query: string; terms?: string[] | undefined }) {
  const pattern = searchPattern(query, terms);
  if (!pattern) return <>{text}</>;
  const parts = text.split(pattern);
  return <>{parts.map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part)}</>;
}

function Hits({ items, query, scoped, numbered, terms }: { items: MessageHit[]; query: string; scoped?: boolean; numbered?: boolean; terms?: string[] | undefined }) {
  return <ol className="message-hits">{items.map((hit, index) =>
    <li key={`${hit.conversationId}:${hit.source}:${hit.evidenceOffset ?? hit.presentationOrdinal ?? hit.messageOrdinal}:${hit.messageId}`}>
      <Link to={conversationArchiveHref(hit.conversationId, hit, query)}>
        <small>{numbered && `[${index + 1}] `}{!scoped && `${providerLabels[hit.provider] ?? hit.provider} · ${hit.title || "未命名会话"} · `}
          {hit.source === "evidence" ? "历史采集" : "消息"} #{hit.displayOrdinal ?? hit.messageOrdinal}{hit.role && ` · ${speakers[hit.role] ?? hit.role}`}</small>
        <span><HighlightText text={hit.excerpt || "查看原消息"} query={query} terms={hit.highlightTerms ?? terms} /></span>
      </Link>
    </li>)}</ol>;
}

export function MessageResults({ query, mode = "keyword", conversationId, role }: {
  query: string; mode?: "keyword" | "hybrid"; conversationId?: string | undefined; role?: "user" | undefined;
}) {
  const [offset, setOffset] = useState(0);
  const limit = 30;
  const params = new URLSearchParams({ q: query, limit: String(limit), offset: String(offset), mode,
    ...(conversationId ? { conversationId } : {}), ...(role ? { role } : {}) });
  const path = `/api/v1/search/messages?${params}`;
  const state = useLoad(() => api<{items: MessageHit[]; hasMore: boolean; retrieval?: Retrieval; highlightTerms?: string[]}>(path), [path]);
  if (state.loading) return <Loading label="正在读取消息…" />;
  if (state.error) return <ErrorBanner message={state.error} />;
  return <>{state.data?.retrieval?.notice && <p className="muted" role="status">{state.data.retrieval.notice}</p>}
    {state.data?.items.length ? <Hits items={state.data.items} query={query} scoped={Boolean(conversationId)} terms={state.data.highlightTerms ?? state.data.retrieval?.highlightTerms} />
    : <p className="empty-state">{query ? "没有命中，可以缩短关键词再试。" : role ? "这个会话没有归档你的提问。" : "这个会话尚无消息。"}</p>}
    {(offset > 0 || state.data?.hasMore) && <div className="dialog-actions"><button className="secondary" disabled={!offset} onClick={() => setOffset(offset - limit)}>上一页</button>
      <button className="secondary" disabled={!state.data?.hasMore} onClick={() => setOffset(offset + limit)}>下一页</button></div>}
  </>;
}

export function ArchiveSearch() {
  const [params, setParams] = useSearchParams();
  const query = params.get("q")?.trim() ?? "";
  const mode = params.get("mode") === "hybrid" ? "hybrid" : "keyword";
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [answer, setAnswer] = useState<{answer: string; sources: MessageHit[]; retrieval?: Retrieval; answered?: boolean} | null>(null);
  return <>
    <PageHeader title="消息检索与问答" />
    <section className="panel"><form className="search-controls" role="search" onSubmit={event => {
      event.preventDefault(); const data = new FormData(event.currentTarget);
      setParams({ q: String(data.get("q") ?? "").trim(), mode: String(data.get("mode") ?? "keyword") });
    }}>
      <label htmlFor="archive-search">搜索归档消息<input id="archive-search" key={query} name="q" type="search" required maxLength={500} defaultValue={query} /></label>
      <label>排序<select key={mode} name="mode" defaultValue={mode}><option value="keyword">全文相关性</option><option value="hybrid">语义与全文</option></select></label><button>搜索</button>
    </form>
    {query && <MessageResults key={`${mode}:${query}`} query={query} mode={mode} />}</section>
    <section className="panel"><h2>向归档提问</h2>
      <form className="search-controls" onSubmit={async event => {
        event.preventDefault(); if (!question.trim() || busy) return;
        setBusy(true); setError(""); setAnswer(null);
        try { setAnswer(await api("/api/v1/search/ask", { method: "POST", ...jsonBody({ question: question.trim() }) })); }
        catch (reason) { setError(errorText(reason)); } finally { setBusy(false); }
      }}>
        <label htmlFor="archive-question">问题<input id="archive-question" value={question} onChange={event => setQuestion(event.target.value)} required maxLength={500} /></label>
        <button disabled={busy}>{busy ? "正在检索与回答…" : "生成回答"}</button>
      </form><ErrorBanner message={error} />
      {answer && <article className="archive-answer">{answer.retrieval?.notice && <p className="muted" role="status">{answer.retrieval.notice}</p>}<ArchiveMarkdown text={answer.answer} />
        {answer.sources.length > 0 && <><h3>{answer.answered === false ? "相关消息" : "引用消息"}</h3><Hits items={answer.sources} query="" numbered /></>}</article>}
    </section>
  </>;
}
