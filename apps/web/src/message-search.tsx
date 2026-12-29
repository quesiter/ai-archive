import { useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { providerLabels } from "@chatarchive/contracts/presentation";
import type { Provider } from "@chatarchive/contracts";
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

function Hits({ items, query, scoped, numbered, terms, grouped = false }: { items: MessageHit[]; query: string; scoped?: boolean; numbered?: boolean; terms?: string[] | undefined; grouped?: boolean }) {
  const location = useLocation();
  if (grouped && !scoped) {
    const groups: Array<{ conversationId: string; title: string; provider: Provider; hits: MessageHit[] }> = [];
    const indexByConversation = new Map<string, number>();
    for (const hit of items) {
      const existing = indexByConversation.get(hit.conversationId);
      if (existing !== undefined) {
        groups[existing]!.hits.push(hit);
      } else {
        indexByConversation.set(hit.conversationId, groups.length);
        groups.push({
          conversationId: hit.conversationId,
          title: hit.title || "未命名会话",
          provider: hit.provider,
          hits: [hit],
        });
      }
    }
    return (
      <ol className="message-hits">
        {groups.map((group) => {
          const lead = group.hits[0]!;
          return (
            <li key={group.conversationId} className="grouped-hit-card">
              <Link to={conversationArchiveHref(lead.conversationId, lead, query)}>
                <small>
                  {providerLabels[group.provider] ?? group.provider} · {group.title}
                  {group.hits.length > 1 ? ` · 本页命中 ${group.hits.length} 条` : ` · ${lead.source === "evidence" ? "历史采集" : "消息"} #${lead.displayOrdinal ?? lead.messageOrdinal}`}
                </small>
                <span><HighlightText text={lead.excerpt || "查看原消息"} query={query} terms={lead.highlightTerms ?? terms} /></span>
              </Link>
              {group.hits.length > 1 && (
                <div className="grouped-hit-anchors">
                  {group.hits.map((hit) => (
                    <Link
                      key={hit.messageId}
                      className="pill"
                      to={conversationArchiveHref(hit.conversationId, hit, query)}
                    >
                      #{hit.displayOrdinal ?? hit.messageOrdinal} {hit.role ? (speakers[hit.role] ?? hit.role) : ""}
                    </Link>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    );
  }
  return <ol className="message-hits">{items.map((hit, index) =>
    <li key={`${hit.conversationId}:${hit.source}:${hit.evidenceOffset ?? hit.presentationOrdinal ?? hit.messageOrdinal}:${hit.messageId}`}>
      <Link to={conversationArchiveHref(hit.conversationId, hit, query)} state={scoped ? location.state : undefined}>
        <small>{numbered && `[${index + 1}] `}{!scoped && `${providerLabels[hit.provider] ?? hit.provider} · ${hit.title || "未命名会话"} · `}
          {hit.source === "evidence" ? "历史采集" : "消息"} #{hit.displayOrdinal ?? hit.messageOrdinal}{hit.role && ` · ${speakers[hit.role] ?? hit.role}`}</small>
        <span><HighlightText text={hit.excerpt || "查看原消息"} query={query} terms={hit.highlightTerms ?? terms} /></span>
      </Link>
    </li>)}</ol>;
}

export function MessageResults({ query, mode = "keyword", conversationId, role, grouped = false }: {
  query: string; mode?: "keyword" | "hybrid"; conversationId?: string | undefined; role?: "user" | undefined; grouped?: boolean;
}) {
  const location = useLocation();
  const [search, setSearch] = useSearchParams();
  const limit = 30;
  const start = Number(search.get("resultOffset"));
  const offset = Number.isSafeInteger(start) && start > 0 && start % limit === 0 ? start : 0;
  const canHideTools = Boolean(conversationId && !role);
  const hideTools = canHideTools && search.get("showTools") !== "1";
  function changeResults(next: number, showTools?: boolean) {
    const updated = new URLSearchParams(search);
    if (next) updated.set("resultOffset", String(next)); else updated.delete("resultOffset");
    if (showTools === true) updated.set("showTools", "1");
    if (showTools === false) updated.delete("showTools");
    setSearch(updated, { state: location.state });
  }
  const params = new URLSearchParams({ q: query, limit: String(limit), offset: String(offset), mode,
    ...(hideTools ? { hideTools: "1" } : {}),
    ...(conversationId ? { conversationId } : {}), ...(role ? { role } : {}) });
  const path = `/api/v1/search/messages?${params}`;
  const state = useLoad(() => api<{items: MessageHit[]; hasMore: boolean; retrieval?: Retrieval; highlightTerms?: string[]}>(path), [path]);
  const items = state.data?.items ?? [];
  return <>
    {canHideTools && (
      <div className="message-results-toolbar">
        <span className="muted" role="status">{!state.loading && !state.error && `本页${query ? "命中" : ""} ${items.length} 条`}</span>
        <label className="inline-checkbox">
          <input type="checkbox" checked={hideTools} onChange={(event) => changeResults(0, !event.target.checked)} />
          <span>仅看对话正文</span>
        </label>
      </div>
    )}
    {state.loading ? <Loading label="正在读取消息…" /> : state.error ? <>
      <ErrorBanner message={state.error} /><button type="button" className="secondary small" onClick={state.reload}>重试</button>
    </> : <>
    {state.data?.retrieval?.notice && <p className="muted" role="status">{state.data.retrieval.notice}</p>}
    {items.length ? <Hits items={items} query={query} scoped={Boolean(conversationId)} grouped={grouped} terms={state.data?.highlightTerms ?? state.data?.retrieval?.highlightTerms} />
    : <p className="empty-state">{offset ? "本页已无消息，请返回上一页。" : hideTools ? "没有符合条件的正文，取消“仅看对话正文”可查看工具和系统消息。" :
        query ? "没有命中，请尝试缩短关键词。" : role ? "这个会话没有归档你的提问。" : "这个会话尚无消息。"}</p>}
    </>}
    {(offset > 0 || state.data?.hasMore) && <div className="dialog-actions">
      <span className="muted">第 {offset / limit + 1} 页</span>
      <button className="secondary" disabled={!offset || state.loading} onClick={() => changeResults(offset - limit)}>上一页</button>
      <button className="secondary" disabled={!state.data?.hasMore || state.loading} onClick={() => changeResults(offset + limit)}>下一页</button></div>}
  </>;
}

export function ArchiveSearch() {
  const [params, setParams] = useSearchParams();
  const query = params.get("q")?.trim() ?? "";
  const mode = params.get("mode") === "hybrid" ? "hybrid" : "keyword";
  const [activeTab, setActiveTab] = useState<"search" | "ask">("search");
  const [groupByConversation, setGroupByConversation] = useState(true);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [answer, setAnswer] = useState<{answer: string; sources: MessageHit[]; retrieval?: Retrieval; answered?: boolean} | null>(null);
  return <>
    <PageHeader title="消息检索与问答" />
    <div className="ui-tablist search-mode-tabs" role="tablist" aria-label="检索与问答模式">
      <button type="button" role="tab" aria-selected={activeTab === "search"} className="ui-tab" onClick={() => setActiveTab("search")}>全文与语义检索</button>
      <button type="button" role="tab" aria-selected={activeTab === "ask"} className="ui-tab" onClick={() => setActiveTab("ask")}>向归档提问</button>
    </div>
    {activeTab === "search" ? (
      <section className="panel" role="tabpanel" aria-label="全文与语义检索">
        <form className="search-controls" role="search" onSubmit={event => {
          event.preventDefault(); const data = new FormData(event.currentTarget);
          setParams({ q: String(data.get("q") ?? "").trim(), mode: String(data.get("mode") ?? "keyword") });
        }}>
          <label htmlFor="archive-search">搜索归档消息<input id="archive-search" key={query} name="q" type="search" required maxLength={500} defaultValue={query} /></label>
          <label>检索模式<select key={mode} name="mode" defaultValue={mode}><option value="keyword">全文相关性</option><option value="hybrid">语义与全文</option></select></label>
          <label className="inline-checkbox search-group-toggle"><input type="checkbox" checked={groupByConversation} onChange={(event) => setGroupByConversation(event.target.checked)} /><span>按会话折叠</span></label>
          <button>搜索</button>
        </form>
        {query && <MessageResults key={`${mode}:${query}`} query={query} mode={mode} grouped={groupByConversation} />}
      </section>
    ) : (
      <section className="panel" role="tabpanel" aria-label="向归档提问">
        <h2>向归档提问</h2>
        <form className="search-controls" onSubmit={async event => {
          event.preventDefault(); if (!question.trim() || busy) return;
          setBusy(true); setError(""); setAnswer(null);
          try { setAnswer(await api("/api/v1/search/ask", { method: "POST", ...jsonBody({ question: question.trim() }) })); }
          catch (reason) { setError(errorText(reason)); } finally { setBusy(false); }
        }}>
          <label htmlFor="archive-question">问题<input id="archive-question" value={question} onChange={event => setQuestion(event.target.value)} required maxLength={500} placeholder="例如：之前我是怎么配置 Caddy 反向代理的？" /></label>
          <button disabled={busy}>{busy ? "正在检索与回答…" : "生成回答"}</button>
        </form><ErrorBanner message={error} />
        {answer && <article className="archive-answer">{answer.retrieval?.notice && <p className="muted" role="status">{answer.retrieval.notice}</p>}<ArchiveMarkdown text={answer.answer} />
          {answer.sources.length > 0 && <><h3>{answer.answered === false ? "相关消息" : "引用消息"}</h3><Hits items={answer.sources} query="" numbered /></>}</article>}
      </section>
    )}
  </>;
}
