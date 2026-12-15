import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode } from "react";
import { api } from "./api.js";
import type { BackgroundTask } from "./api-types.js";
import { ErrorBanner, Loading, Modal, formatTaskCounts, formatTaskError, formatTaskTime, statusLabel, taskPercent, useLoad } from "./shared-ui.js";
import { setVisibleInterval } from "./visible-poll.js";

interface Task extends BackgroundTask { kind: string }
const tasks = createContext<readonly Task[]>([]);
const taskListReload = createContext<() => void>(() => {});
const names: Record<string, string> = {
  classification_rebuild: "项目与标签整理", storage_redaction: "历史脱敏", archive_integrity: "归档完整性检查",
  search_rebuild: "检索重建", recapture: "网页补采", restore: "备份恢复", import: "文件导入",
  weekly: "周报", monthly: "月报",
};

export function useTaskListReload() {
  return useContext(taskListReload);
}

export function useTaskRefresh(kind: string | undefined, reload: () => void, taskId?: string | null) {
  const items = useContext(tasks);
  const signature = items.filter(task => (!kind || task.kind === kind) && (taskId === undefined || task.id === taskId))
    .map(task => [task.kind, task.id, task.status, task.processedCount, task.totalCount, task.updatedAt].join("/")).join("|");
  const previous = useRef(signature);
  useEffect(() => {
    if (signature === previous.current) return;
    previous.current = signature;
    reload();
  }, [signature, reload]);
}

export function TaskProvider({ open, close, children }: { open: boolean; close: () => void; children: ReactNode }) {
  const state = useLoad(() => api<{items: Task[]}>("/api/v1/tasks", { priority: "low" }), []);
  const items = state.data?.items ?? [];
  const hasActiveTask = items.some(task => ["queued", "running", "processing", "restoring", "validating", "rebuilding_search", "verifying"].includes(task.status));
  const pollIntervalMs = open || hasActiveTask ? 5_000 : state.error ? 15_000 : 45_000;
  const { reload } = state;
  const reloadWhenVisible = useCallback(() => {
    if (document.visibilityState === "visible") reload();
  }, [reload]);
  useEffect(() => {
    const timer = setVisibleInterval(reload, pollIntervalMs);
    return () => window.clearInterval(timer);
  }, [reload, pollIntervalMs]);
  useEffect(() => {
    if (open) reloadWhenVisible();
    document.addEventListener("visibilitychange", reloadWhenVisible);
    window.addEventListener("online", reloadWhenVisible);
    return () => {
      document.removeEventListener("visibilitychange", reloadWhenVisible);
      window.removeEventListener("online", reloadWhenVisible);
    };
  }, [open, reloadWhenVisible]);
  return <tasks.Provider value={items}>
    <taskListReload.Provider value={reloadWhenVisible}>{children}</taskListReload.Provider>
    {open && <Modal title="后台任务" onClose={close}>
      <ErrorBanner message={state.error && (state.data ? `刷新失败，暂时显示上次的任务记录。${state.error}` : state.error)} />
      {state.loading ? <Loading /> : items.length ? <ul className="task-tray-list">{items.map(task => {
        const err = formatTaskError(task.error);
        const counts = formatTaskCounts(task.processedCount, task.totalCount);
        const hasAnomaly = task.status === "completed" && String(task.message ?? "").includes("异常");
        return (
          <li key={task.kind + task.id}>
            <div>
              <strong>{names[task.kind] ?? task.kind}</strong>
              <span className={hasAnomaly ? "pill partial" : undefined}>{hasAnomaly ? "已完成 · 有异常" : statusLabel(task.status)}</span>
            </div>
            {task.message && <p>{task.message}</p>}
            {err.summary && err.summary !== task.message && <p className="failed-text">{err.summary}</p>}
            {err.detail && (
              <details className="task-diag-details">
                <summary>查看诊断详情</summary>
                <pre>{err.detail}</pre>
              </details>
            )}
            {Number(task.totalCount) > 0 && <div><progress max={100} value={taskPercent(task)} aria-label="任务进度" /><small>{counts.processed} / {counts.total}</small></div>}
            <time>{formatTaskTime(task.updatedAt ?? task.createdAt)}</time>
          </li>
        );
      })}</ul> : !state.error && <p className="empty-state">暂无后台任务。发起整理、补采或恢复后可在这里查看进度。</p>}
      <button className="secondary" onClick={state.reload} disabled={state.loading || state.refreshing}>{state.refreshing ? "刷新中…" : state.error ? "重试刷新" : "刷新任务"}</button>
    </Modal>}
  </tasks.Provider>;
}
