import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { providerLabels } from "@chatarchive/contracts/presentation";
import { adapterDefinitions } from "../../lib/adapters/definitions";
import { isSourceCleanupBuild, sourceCleanupName } from "../../lib/edition";
import type { ExtensionSettings, ExtensionMessage } from "../../lib/messages";
import type { OutboxSummary } from "../../lib/outbox";
import "./style.css";
import { CleanupQueue } from "./CleanupQueue";

function queueError(item: OutboxSummary): string {
  if (item.authRevoked) return "设备授权已失效，请重新配对";
  if (item.lastStatusCode === 429) return "服务器请求过多，稍后自动重试";
  if (item.lastStatusCode === 409) return "会话基线或补采任务已变更";
  return item.attempts ? "上传暂未成功" : "等待上传";
}

const settingsKeys = ["deviceName", "pausedHosts", "showFloatingIndicator", "nativeReadDiagnostic", "lastStatus", "lastManualCapture", "batchStatus", "deviceId"];
function Options() {
  const [settings, setSettings] = useState<ExtensionSettings>({});
  const [granted, setGranted] = useState<string[]>([]);
  const [items, setItems] = useState<OutboxSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [removing, setRemoving] = useState<OutboxSummary | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const sequence = useRef(0);
  async function reload() {
    const current = ++sequence.current;
    const [value, permissions, queue] = await Promise.all([
      browser.storage.local.get(settingsKeys),
      browser.permissions.getAll(),
      browser.runtime.sendMessage({ type: "getOutbox" } satisfies ExtensionMessage),
    ]);
    if (current !== sequence.current) return;
    setSettings(value);
    setGranted(permissions.origins ?? []);
    setItems(queue);
  }
  useEffect(() => {
    const refresh = () => { void reload().catch((reason) => setNotice(String(reason))); };
    refresh();
    const storageChange = (changes: Record<string, unknown>) => {
      if (settingsKeys.some(key => key in changes)) refresh();
    };
    browser.storage.onChanged.addListener(storageChange);
    browser.permissions.onAdded.addListener(refresh);
    browser.permissions.onRemoved.addListener(refresh);
    return () => {
      browser.storage.onChanged.removeListener(storageChange);
      browser.permissions.onAdded.removeListener(refresh);
      browser.permissions.onRemoved.removeListener(refresh);
    };
  }, []);
  useEffect(() => { if (removing) dialog.current?.showModal(); }, [removing]);
  async function action(run: () => Promise<string>) {
    setBusy(true);
    try { setNotice(await run()); await reload(); }
    catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  const retry = (message: ExtensionMessage) => action(async () => {
    const result = await browser.runtime.sendMessage(message);
    return `已上传 ${result.sent} 条，待上传 ${result.remaining} 条。`;
  });
  async function downloadDiagnostics() {
    const report = await browser.storage.local.get(adapterDefinitions.map(({ provider }) => `adapterHealth:${provider}`));
    const diagnostics = {
      version: browser.runtime.getManifest().version, generatedAt: new Date().toISOString(), adapters: report,
      nativeRead: settings.nativeReadDiagnostic, pending: items.length,
      queue: items.map(({ provider, attempts, lastStatusCode, createdAt }) => ({ provider, attempts, lastStatusCode, createdAt })),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(diagnostics, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url; link.download = "chatarchive-extension-diagnostics.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
    return "诊断文件已导出。";
  }
  return <main>
    <header><img src="/icon/48.png" width="40" height="40" alt="" /><div><h1>{isSourceCleanupBuild ? sourceCleanupName : "扩展设置"}</h1><span>{settings.deviceName ?? "设备待配对"}</span></div></header>
    <section><h2>站点权限</h2>
      {adapterDefinitions.map(({ provider, hosts }) => {
        const origins = hosts.map(host => `https://${host}/*`);
        const count = origins.filter(origin => granted.includes(origin)).length;
        const paused = hosts.every(host => settings.pausedHosts?.[host]);
        return <div className="row" key={provider}><div><strong>{providerLabels[provider]}</strong><small>{count === origins.length ? "已授权" : count ? "部分授权" : "未授权"}{paused ? " · 已暂停" : ""}</small></div>
          <div className="actions"><button disabled={busy} onClick={() => void action(async () => {
            const accepted = count === origins.length ? await browser.permissions.remove({ origins }) : await browser.permissions.request({ origins });
            if (accepted) await browser.runtime.sendMessage({ type: "syncSitePermissions" } satisfies ExtensionMessage);
            return accepted ? "权限已更新，刷新已打开的站点即可生效。" : "站点权限保持原设置。";
          })}>{count === origins.length ? "撤销授权" : "授权"}</button>
          <button disabled={busy || !count} onClick={() => void action(async () => {
            const value = await browser.storage.local.get("pausedHosts") as ExtensionSettings;
            const pausedHosts = { ...value.pausedHosts };
            for (const host of hosts) pausedHosts[host] = !paused;
            await browser.storage.local.set({ pausedHosts });
            return paused ? "已恢复本站采集。" : "已暂停本站采集。";
          })}>{paused ? "恢复采集" : "暂停采集"}</button></div></div>;
      })}
      {!isSourceCleanupBuild && <label><input type="checkbox" checked={settings.showFloatingIndicator !== false} onChange={event => {
        const showFloatingIndicator = event.currentTarget.checked;
        void action(async () => { await browser.storage.local.set({ showFloatingIndicator }); return "浮窗设置已保存。"; });
      }}/> 在站点显示采集浮窗</label>}
    </section>
    <section><div className="section-title"><h2>待上传 · {items.length}</h2><button disabled={busy || !items.length || !settings.deviceId} onClick={() => void retry({ type: "retryAllOutbox" })}>全部重试</button></div>
      {items.map(item => <div className="row" key={item.id}><div><strong>{providerLabels[item.provider]} · {item.title}</strong><small>{queueError(item)} · 已尝试 {item.attempts} 次</small></div><div className="actions"><button disabled={busy || !settings.deviceId} onClick={() => void retry({ type: "retryOutboxItem", id: item.id })}>重试</button><button disabled={busy} onClick={() => setRemoving(item)}>移除</button></div></div>)}
      {!items.length && <p>所有已采集的内容均已离开待上传队列。</p>}
    </section>
    <section><div className="section-title"><h2>诊断</h2><button disabled={busy} onClick={() => void action(downloadDiagnostics)}>导出诊断</button></div>
      <p>{settings.lastManualCapture?.message ?? "尚无手动采集记录。"}</p>
      {settings.batchStatus && <p>{settings.batchStatus.message}</p>}
    </section>
    <p role="status">{notice}</p>
    <dialog ref={dialog} onClose={() => setRemoving(null)} aria-labelledby="remove-title">
      <h2 id="remove-title">移除待上传记录？</h2><p>「{removing?.title}」的这次采集将从本机队列删除。</p><div className="actions">
        <button autoFocus onClick={() => dialog.current?.close()}>保留</button>
        <button onClick={() => { if (!removing) return; const id = removing.id; dialog.current?.close(); void action(async () => {
          await browser.runtime.sendMessage({ type: "removeOutboxItem", id } satisfies ExtensionMessage); return "已移除记录。";
        }); }}>移除</button></div>
    </dialog>
  </main>;
}

createRoot(document.getElementById("root")!).render(location.hash === "#queue" && !isSourceCleanupBuild ? <CleanupQueue /> : <Options />);
