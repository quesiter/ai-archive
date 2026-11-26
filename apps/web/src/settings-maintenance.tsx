import { useState, type FormEvent } from "react";
import { api, jsonBody } from "./api.js";
import { useDialogs } from "./dialogs.js";
import { ErrorBanner, Loading, Modal, Notice, errorText, formatTaskTime, instanceTimeZone, useLoad, useNotice } from "./shared-ui.js";

interface Schedule { enabled: boolean; hour: number }
export function BackupSchedule() {
  const state = useLoad(() => api<Schedule>("/api/v1/backups/schedule"), []);
  const [edited, setEdited] = useState<Schedule | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, notify] = useNotice();
  const schedule = edited ?? state.data;
  async function save(event: FormEvent) {
    event.preventDefault(); if (!schedule || busy) return;
    setBusy(true);
    try {
      const saved = await api<Schedule>("/api/v1/backups/schedule", { method: "PUT", ...jsonBody(schedule) });
      setEdited(saved);
      notify(saved.enabled ? `定时备份已启用，每日 ${saved.hour}:00 运行。` : "已停用定时备份。");
    } catch (reason) { notify(errorText(reason), "error"); } finally { setBusy(false); }
  }
  return <section><h3>定时本地备份</h3><ErrorBanner message={state.error} />
    {state.loading ? <Loading /> : schedule && <form className="search-controls" onSubmit={save}>
      <label>自动备份<select disabled={busy} value={String(schedule.enabled)} onChange={event => setEdited({ ...schedule, enabled: event.target.value === "true" })}>
        <option value="false">停用</option><option value="true">启用</option></select></label>
      <label>运行时刻（{instanceTimeZone}）<select disabled={busy} value={schedule.hour} onChange={event => setEdited({ ...schedule, hour: Number(event.target.value) })}>
        {Array.from({length: 24}, (_, hour) => <option key={hour} value={hour}>{String(hour).padStart(2, "0")}:00</option>)}</select></label>
      <button disabled={busy}>{busy ? "正在保存…" : "保存备份计划"}</button>
    </form>}<Notice value={result} />
  </section>;
}

export function ReadOnlyTokens() {
  const dialogs = useDialogs();
  const state = useLoad(() => api<{items: {id: string; name: string; createdAt: string}[]}>("/api/v1/access-tokens"), []);
  const [issued, setIssued] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, notify] = useNotice();
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return;
    const form = event.currentTarget;
    const name = String(new FormData(form).get("name") ?? "").trim();
    if (!name) return;
    setBusy(true);
    try {
      const created = await api<{token: string}>("/api/v1/access-tokens", {method: "POST", ...jsonBody({name})});
      setIssued(created.token); form.reset(); notify("令牌已创建。"); state.reload();
    } catch (reason) { notify(errorText(reason), "error"); } finally { setBusy(false); }
  }
  async function revoke(id: string, name: string) {
    if (!await dialogs.confirm(`撤销“${name}”后，使用此令牌的程序将失去归档读取权限。`, "撤销令牌", true)) return;
    setBusy(true);
    try { await api(`/api/v1/access-tokens/${id}`, {method: "DELETE"}); state.reload(); notify("令牌已撤销。"); }
    catch (reason) { notify(errorText(reason), "error"); } finally { setBusy(false); }
  }
  return <section className="panel"><h2>只读 API 令牌</h2><p className="muted">允许外部程序读取会话、搜索消息和报告。</p>
    <form onSubmit={create} className="search-controls"><label htmlFor="token-name">令牌名称<input id="token-name" name="name" required maxLength={100} /></label><button disabled={busy}>创建令牌</button></form>
    <Notice value={result} /><ErrorBanner message={state.error} />
    {state.loading ? <Loading /> : state.data?.items.map(item => <div className="run-row" key={item.id}><div><strong>{item.name}</strong><span>{formatTaskTime(item.createdAt)}</span></div>
      <button className="danger small" disabled={busy} onClick={() => void revoke(item.id, item.name)}>撤销</button></div>)}
    {issued && <Modal title="保存只读令牌" description="令牌只显示一次。在外部程序的 Authorization 请求头中以 Bearer 方式使用。" onClose={() => setIssued("")}>
      <label>令牌<input value={issued} readOnly onFocus={event => event.currentTarget.select()} /></label>
      <div className="dialog-actions"><button onClick={() => setIssued("")}>已保存</button></div></Modal>}
  </section>;
}
