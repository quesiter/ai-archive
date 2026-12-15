import type { ActivityResponse } from "../api-types.js";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api.js";
import { useTaskRefresh } from "../task-tray.js";
import { useLoad, Loading, ErrorBanner, Pagination, PageHeader, statusLabel, statusClass, formatTaskTime, formatTaskError } from "../shared-ui.js";

export function ActivityPage() {
  const [offset, setOffset] = useState(0);
  const state = useLoad(
    () => api<ActivityResponse>(`/api/v1/activity?limit=30&offset=${offset}`),
    [offset],
  );
  useTaskRefresh(undefined, state.reload);
  return <>
    <PageHeader title="活动" subtitle="后台任务、报告、导入和采集异常的统一时间线" actions={<button className="secondary small" disabled={state.loading || state.refreshing} onClick={state.reload}>{state.refreshing ? "刷新中…" : state.error ? "重试刷新" : "刷新"}</button>} />
    <ErrorBanner message={state.error} />
    {state.loading ? <Loading /> : state.data && <section className="panel">
      <div className="metric-grid">
        <article className="metric"><span>运行中</span><strong>{state.data?.summary?.active ?? 0}</strong></article>
        <article className="metric"><span>失败</span><strong>{state.data?.summary?.failed ?? 0}</strong></article>
        <article className="metric"><span>警告</span><strong>{state.data?.summary?.warnings ?? 0}</strong></article>
      </div>
      <div className="activity-list">
        {(state.data?.items ?? []).map((item) => {
          const err = formatTaskError(item.error);
          const hasAnomaly = item.status === "completed" && String(item.message ?? "").includes("异常");
          const targetHref = hasAnomaly ? "/conversations?completeness=partial" : (item.href || "/logs");
          return (
            <div className="activity-row" key={`${item.type}-${item.id}`}>
              <div className="activity-main">
                <Link to={targetHref}><strong>{item.title}</strong></Link>
                <span>{item.message || formatTaskTime(item.updatedAt)}</span>
                {hasAnomaly && <Link className="activity-anomaly-link" to="/conversations?completeness=partial">定位异常会话 →</Link>}
              </div>
              <div className="activity-meter">
                <div className="progress-bar"><span style={{width:`${Number(item.progress ?? 0)}%`}} /></div>
                <small>{err.summary || formatTaskTime(item.updatedAt)}</small>
                {err.detail && (
                  <details className="task-diag-details">
                    <summary>查看诊断详情</summary>
                    <pre>{err.detail}</pre>
                  </details>
                )}
              </div>
              <span className={`pill ${hasAnomaly ? "partial" : statusClass(item.status)}`}>
                {hasAnomaly ? "已完成 · 有异常" : statusLabel(item.status)}
              </span>
            </div>
          );
        })}
      </div>
      <Pagination loading={state.loading} pagination={state.data?.pagination} onOffsetChange={setOffset} />
    </section>}
  </>;
}
