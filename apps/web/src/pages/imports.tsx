import { ErrorBanner, Notice, useNotice, errorText, measuredProgress } from "../shared-ui.js";
import { useDialogs } from "../dialogs.js";
import type { ImportJob } from "../api-types.js";
import { FormEvent, useState } from "react";
import { useTaskListReload, useTaskRefresh } from "../task-tray.js";
import { providerLabels } from "@chatarchive/contracts/presentation";
import type { Provider } from "@chatarchive/contracts";
import { api, jsonBody } from "../api.js";
import { PageEnvelope, useLoad, Loading, Pagination, PageHeader, isActiveStatus, statusLabel, statusClass, stageLabel, formatTaskTime, compactErrorMessage } from "../shared-ui.js";

export function importJobPercent(job: ImportJob) {
  const { processed, total } = importJobStats(job);
  return measuredProgress(job.status, processed, total);
}

export function importJobStats(job: ImportJob) {
  const stats = job.stats ?? {};
  const imported = Number(stats.imported ?? 0);
  const unchanged = Number(stats.unchanged ?? 0);
  const total = Number(stats.snapshots ?? 0);
  const failed = Number(stats.failed ?? 0);
  const processed = imported + unchanged + failed;
  return {
    stats,
    imported: Number.isFinite(imported) ? imported : 0,
    unchanged: Number.isFinite(unchanged) ? unchanged : 0,
    total: Number.isFinite(total) ? total : 0,
    processed: Number.isFinite(processed) ? processed : 0,
    failed: Number.isFinite(failed) ? failed : 0,
  };
}

export function importJobText(job: ImportJob): string {
  const { stats, imported, unchanged, failed, total, processed } = importJobStats(job);
  if (job.status === "queued") return "已排队，等待开始导入";
  if (job.status === "failed") {
    return `导入失败${job.error ? `：${compactErrorMessage(job.error)}` : ""}`;
  }
  if (job.status === "partial") {
    return `部分完成：成功 ${imported}，未变化 ${unchanged}，失败 ${failed}，总数 ${total || processed}`;
  }
  if (job.status === "completed") {
    return `已完成 ${processed}/${total || processed}，新增 ${imported}，未变 ${unchanged}`;
  }
  if (stats.stage === "parsing" || total <= 0) {
    return "正在解析 ZIP，解析完成后会显示总会话数";
  }
  return `已处理 ${processed}/${total}，新增 ${imported}，未变 ${unchanged}${failed ? `，失败 ${failed}` : ""}`;
}

export function importJobMetaText(job: ImportJob): string {
  const { stats, imported, unchanged, total, processed } = importJobStats(job);
  const provider = job.provider
    ? providerLabels[job.provider as Provider] ?? job.provider
    : ["completed", "partial", "failed"].includes(String(job.status))
      ? "未知平台"
      : "平台检测中";
  const parts = [
    `来源 ${provider}`,
    total > 0 ? `快照 ${processed}/${total}` : "",
    total > 0 ? `新增 ${imported}` : "",
    total > 0 ? `未变 ${unchanged}` : "",
    stats.stage ? `阶段 ${stageLabel(stats.stage)}` : "",
    `更新 ${formatTaskTime(job.updatedAt ?? job.createdAt)}`,
  ].filter(Boolean);
  return parts.join(" · ");
}

export function Imports({ canCleanup = false }: { canCleanup?: boolean }) {
  const dialogs = useDialogs();
  const reloadTasks = useTaskListReload();
  const [pending, setPending] = useState("");
  const [offset, setOffset] = useState(0);
  const state = useLoad(
    () => api<PageEnvelope<ImportJob>>(`/api/v1/imports?limit=50&offset=${offset}`),
    [offset],
  );
  const [message, setMessage] = useNotice();
  const jobs = state.data?.items ?? [];
  const activeJobs = jobs.filter((job) => isActiveStatus(job.status));
  useTaskRefresh("import", state.reload);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const element = event.currentTarget;
    const form = new FormData(element);
    setPending("upload");
    setMessage("上传中…", "warning");
    try {
      const result = await api<{ duplicate?: boolean; retried?: boolean; job?: ImportJob }>("/api/v1/imports", { method: "POST", body: form });
      element.reset();
      setMessage(result.duplicate ? `相同文件已存在，已跳过重复导入（${statusLabel(result.job?.status)}）。`
        : result.retried ? "已重新加入导入队列" : "已进入导入队列");
      reloadTasks();
      if (offset && !result.duplicate) setOffset(0); else state.reload();
    } catch (reason) {
      setMessage(errorText(reason), "error");
    } finally { setPending(""); }
  }

  async function retryImport(job: ImportJob) {
    if (pending) return;
    setPending(job.id);
    setMessage("正在重新入队…", "warning");
    try {
      await api(`/api/v1/imports/${job.id}/retry`, { method: "POST" });
      setMessage("失败任务已重新入队");
      reloadTasks();
      state.reload();
    } catch (reason) {
      setMessage(errorText(reason), "error");
    } finally { setPending(""); }
  }

  async function cleanupImports(includeUnexpired = false) {
    if (pending) return;
    if (includeUnexpired && !await dialogs.confirm("确认立即删除 Processed 和 Failed 中的全部 ZIP？导入的数据不会删除。", "删除全部 ZIP", true)) return;
    setPending("cleanup");
    setMessage("正在清理导入文件…", "warning");
    try {
      const result = await api<{ processed?: { files: number }; failed?: { files: number } }>("/api/v1/imports/cleanup", {
        method: "POST",
        ...jsonBody({ scope: "all", includeUnexpired }),
      });
      setMessage(`已清理 ${Number(result.processed?.files ?? 0) + Number(result.failed?.files ?? 0)} 个 ZIP`);
    } catch (reason) {
      setMessage(errorText(reason), "error");
    } finally { setPending(""); }
  }

  return (
    <>
      <PageHeader title="历史导入" subtitle="支持 ChatGPT、Gemini Takeout 与 Chat Memo 多平台 ZIP" />
      <section className="panel">
        <form className="upload-box" onSubmit={upload}>
          <input type="file" name="file" disabled={pending === "upload"} aria-label="导入 ZIP 归档" accept=".zip,application/zip" required />
          <button disabled={Boolean(pending)}>{pending === "upload" ? "上传中…" : "上传归档"}</button>
          <Notice value={message} />
        </form>
        <p className="muted">也可以把 ZIP 放入 Synology Drive 对应的 imports/inbox 目录，Worker 每五分钟自动发现。</p>
      </section>
      <section className="panel">
        <div className="section-title-row">
          <h2>导入记录</h2>
          <div className="button-group import-toolbar">
            {activeJobs.length > 0 && (
              <span className="live-indicator">
                <span className="live-dot" />
                {activeJobs.length} 个导入任务待完成，进度将自动更新
              </span>
            )}
            <button className="secondary small" disabled={state.loading || state.refreshing} onClick={state.reload}>{state.refreshing ? "刷新中…" : "刷新"}</button>
            {canCleanup && <>
              <button className="ghost small" disabled={Boolean(pending)} onClick={() => void cleanupImports(false)}>清理过期文件</button>
              <button className="danger small" disabled={Boolean(pending)} onClick={() => void cleanupImports(true)}>立即清理全部 ZIP</button>
            </>}
          </div>
        </div>
        <ErrorBanner message={state.error && (state.data ? `刷新失败，暂时显示上次的导入记录。${state.error}` : state.error)} />
        {state.loading ? (
          <Loading />
        ) : jobs.length ? (
          <div className="run-list">
            {jobs.map((job) => {
              const percent = importJobPercent(job);
              const stats = job.stats ?? {};
              const active = isActiveStatus(job.status);
              return (
                <div className={`run-row import-run-row ${active ? "active" : ""}`} key={job.id}>
                  <div>
                    <strong>{job.filename}</strong>
                    <span>
                      {statusLabel(job.status)}
                      {stats.stage ? ` · ${stageLabel(stats.stage)}` : ""}
                      {active ? " · 正在运行" : ""}
                    </span>
                  </div>
                  <div className="run-progress">
                    <div className="import-progress-head">
                      <small>{importJobText(job)}</small>
                      {percent !== undefined && <strong>{percent}%</strong>}
                    </div>
                    {(percent !== undefined || active) && <progress aria-label="导入进度" max={100} value={percent} />}
                    <small>{importJobMetaText(job)}</small>
                  </div>
                  <div className="button-group">
                    <span className={`pill ${statusClass(job.status)}`}>
                      {active && <span className="live-dot inline" />}
                      {statusLabel(job.status)}
                    </span>
                    {(job.status === "failed" || job.status === "partial") && (
                      <button className="secondary small" disabled={Boolean(pending)} onClick={() => void retryImport(job)}>{pending === job.id ? "重新排队中…" : "重试"}</button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          !state.error && <p className="muted">还没有导入记录</p>
        )}
        <Pagination
          loading={state.loading}
          pagination={state.data?.pagination}
          onOffsetChange={setOffset}
        />
      </section>
    </>
  );
}
