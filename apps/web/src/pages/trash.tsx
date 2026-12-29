import { formatTaskTime } from "../shared-ui.js";
import { useDialogs } from "../dialogs.js";
import type { PageEnvelope, Conversation } from "../api-types.js";
import { useState } from "react";
import { providerLabels } from "@chatarchive/contracts/presentation";
import type { Provider } from "@chatarchive/contracts";
import { api, jsonBody } from "../api.js";
import { Notice, useNotice, errorText, useLoad, Loading, ErrorBanner, Pagination, PageHeader } from "../shared-ui.js";

export function Trash() {
  const dialogs = useDialogs();
  const [offset, setOffset] = useState(0);
  const [message, setMessage] = useNotice();
  const state = useLoad(
    () => api<PageEnvelope<Conversation & { deletedAt: string }>>(`/api/v1/conversations/trash?limit=50&offset=${offset}`),
    [offset],
  );
  async function restore(id: string) {
    await api(`/api/v1/conversations/${id}/restore`, { method: "POST" });
    setMessage("会话已恢复");
    state.reload();
  }
  async function remove(id: string, title: string) {
    if (!await dialogs.confirm(`永久删除“${title}”及其归档？此操作无法撤销。`, "永久删除", true)) return;
    await api(`/api/v1/conversations/${id}/permanent`, { method: "DELETE", ...jsonBody({ confirmation: "DELETE" }) });
    setMessage("会话已永久删除");
    state.reload();
  }
  return <>
    <PageHeader title="会话回收站" subtitle="删除后保留 30 天，可恢复；到期由 Worker 自动永久清理" />
    <Notice value={message} />
    {state.loading ? <Loading /> : state.error ? <ErrorBanner message={state.error} /> : <section className="panel">
      <div className="run-list">{(state.data?.items ?? []).map((item) => <div className="run-row" key={item.id}>
        <div><strong>{item.title || item.externalSessionId}</strong><span>{providerLabels[item.provider as Provider] ?? item.provider} · 删除于 {formatTaskTime(item.deletedAt)}</span></div>
        <div className="button-group"><button className="secondary small" onClick={() => void restore(item.id).catch((reason) => setMessage(errorText(reason), "error"))}>恢复</button><button className="danger small" onClick={() => void remove(item.id, item.title || item.externalSessionId).catch((reason) => setMessage(errorText(reason), "error"))}>永久删除</button></div>
      </div>)}</div>
      {!state.data?.items?.length && <p className="muted">回收站为空</p>}
      <Pagination loading={state.loading} pagination={state.data?.pagination} onOffsetChange={setOffset} />
    </section>}
  </>;
}
