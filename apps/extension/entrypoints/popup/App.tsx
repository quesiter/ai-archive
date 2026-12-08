import { providerLabels } from "@ai-archive/contracts/presentation";
import { captureOrigins } from "../../lib/adapters/definitions";
import { FormEvent, useEffect, useState } from "react";
import type {
  CaptureUiState,
  ExtensionMessage,
  ExtensionSettings,
} from "../../lib/messages";
import { activeTabState, PAGE_RECONNECT_MESSAGE, type CurrentTabState } from "../../lib/current-tab";
import {
  packagedServerOrigin,
  packagedServerOrigins,
  serverPermissionPattern,
} from "../../lib/packaged-origin";

function siteLabel(provider: string | undefined) {
  return providerLabels[provider as keyof typeof providerLabels] ?? "";
}

function errorLabel(error: unknown) {
  const value = error instanceof Error ? error.message : String(error);
  if (/pairing code|pairing kind|device kind/i.test(value)) return "请使用设备页中新生成的浏览器扩展配对码。";
  if (/fetch|network|timeout|timed out/i.test(value)) return "暂时无法连接归档服务，请检查网络后重试。";
  if (/permission|denied/i.test(value)) return "请在扩展设置中检查站点权限。";
  return /[\u3400-\u9fff]/.test(value) ? value : "操作未完成，请在扩展设置中查看诊断后重试。";
}

export default function App() {
  const [settings, setSettings] = useState<ExtensionSettings>({});
  const [tab, setTab] = useState<CurrentTabState>({});
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [needsArchivePermissions, setNeedsArchivePermissions] = useState(false);
  const [roTokenInput, setRoTokenInput] = useState("");

  async function reload(): Promise<void> {
    const [stored, current, queued] = await Promise.all([
      browser.storage.local.get(["deviceToken", "deviceName", "authRevoked", "pausedHosts", "lastStatus", "readOnlyToken"]) as Promise<ExtensionSettings>,
      activeTabState(),
      browser.runtime.sendMessage({ type: "getOutboxCount" } satisfies ExtensionMessage) as Promise<number>,
    ]);
    setSettings(stored);
    setRoTokenInput(stored.readOnlyToken ?? "");
    setTab(current);
    setPending(queued);
    const origins = packagedServerOrigins();
    setNeedsArchivePermissions(Boolean(stored.deviceToken && origins.length > 1 &&
      !await browser.permissions.contains({ origins: origins.map(serverPermissionPattern) })));
  }

  useEffect(() => {
    void reload();
    const listener = () => void reload();
    browser.storage.onChanged.addListener(listener);
    return () => browser.storage.onChanged.removeListener(listener);
  }, []);

  async function pair(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const serverUrl = packagedServerOrigin();
    const code = String(form.get("code") ?? "");
    setBusy(true);
    setMessage("");
    try {
      if (!serverUrl) throw new Error("此扩展包没有配置归档服务器地址，请重新构建扩展");
      const granted = await browser.permissions.request({
        origins: [...packagedServerOrigins().map(serverPermissionPattern), ...captureOrigins.filter(origin => origin === `https://${tab.hostname}/*`)],
      });
      if (!granted) throw new Error("需要授权访问归档服务器");
      await browser.runtime.sendMessage({
        type: "pairDevice",
        code,
        kind: "chrome_extension",
      } satisfies ExtensionMessage);
      await browser.runtime.sendMessage({ type: "syncSitePermissions" } satisfies ExtensionMessage);
      setMessage("配对成功。可在扩展设置中授权其他站点。");
      await reload();
    } catch (error) {
      setMessage(errorLabel(error));
    } finally {
      setBusy(false);
    }
  }

  async function authorizeArchiveEntries() {
    try {
      const granted = await browser.permissions.request({ origins: packagedServerOrigins().map(serverPermissionPattern) });
      setMessage(granted ? "已授权直连与备用入口，无需重新配对。" : "仍可使用已授权的入口。");
      await reload();
    } catch (error) {
      setMessage(errorLabel(error));
    }
  }

  async function manualCapture(): Promise<void> {
    if (!tab.tabId) return;
    setBusy(true);
    setMessage("正在请求采集…");
    try {
      const response = await browser.tabs.sendMessage(tab.tabId, {
        type: "manualCapture",
      } satisfies ExtensionMessage) as { ok?: boolean } | undefined;
      if (!response?.ok) throw new Error(PAGE_RECONNECT_MESSAGE);
      setMessage("采集请求已接收；操作页面会停止自动滚动，已加载消息仍会保存。");
    } catch {
      setMessage(PAGE_RECONNECT_MESSAGE);
    } finally {
      setBusy(false);
    }
  }

  async function refreshPage(): Promise<void> {
    if (tab.tabId === undefined) return;
    try {
      await browser.tabs.reload(tab.tabId);
      window.close();
    } catch (error) {
      setMessage(errorLabel(error));
    }
  }

  async function authorizeCurrentSite(): Promise<void> {
    const origin = `https://${tab.hostname}/*`;
    if (!captureOrigins.includes(origin)) return;
    setBusy(true);
    try {
      if (await browser.permissions.request({ origins: [origin] })) {
        await browser.runtime.sendMessage({ type: "syncSitePermissions" } satisfies ExtensionMessage);
        await refreshPage();
      }
      else setMessage("尚未授予本站权限，可再次点击授权后采集。");
    } catch (error) {
      setMessage(errorLabel(error));
    } finally { setBusy(false); }
  }

  async function retryUpload(): Promise<void> {
    setRetrying(true);
    try {
      const result = await browser.runtime.sendMessage({ type: "flushOutbox" } satisfies ExtensionMessage);
      setMessage(`已上传 ${result.sent} 条，待上传 ${result.remaining} 条。`);
      await reload();
    } catch (error) {
      setMessage(errorLabel(error));
    } finally {
      setRetrying(false);
    }
  }

  const status: CaptureUiState = settings.lastStatus ?? {
    status: "idle",
    message: "尚无采集记录",
    updatedAt: new Date().toISOString(),
  };
  const paused = Boolean(tab.hostname && settings.pausedHosts?.[tab.hostname]);
  const serverOrigin = packagedServerOrigin();

  return (
    <main>
      <header><img className="logo" src="/icon/128.png" alt="" /><div><strong>知言归藏</strong><small>V{browser.runtime.getManifest().version}</small></div></header>
      {!settings.deviceToken ? (
        <form onSubmit={(event) => void pair(event)}>
          <h2>连接归档服务</h2>
          {settings.authRevoked && <p className="auth-revoked">设备授权已失效，请重新配对。待上传数据不会被删除。</p>}
          <div className="server-field"><span>归档服务</span><code>{serverOrigin || "未配置服务器地址"}</code><small>地址已随扩展包固定，无需手动输入</small></div>
          <label>浏览器扩展配对码<input name="code" minLength={6} maxLength={32} required /></label>
          <p className="muted">在归档网页的设备页选择「Chrome 扩展」生成配对码。</p><button disabled={busy || !serverOrigin}>配对</button>
        </form>
      ) : (
        <>
          {needsArchivePermissions && <button type="button" onClick={() => void authorizeArchiveEntries()}>授权直连与备用入口</button>}
          <section className={`status ${status.status}`}>
            <div className="status-dot" />
            <div><strong>{({idle:"待机",checking:"检查变化",waiting:"等待生成",skipped:"内容未变化",scanning:"正在采集",queued:"等待上传",syncing:"正在同步",complete:"完整归档",partial:"部分归档",failed:"同步失败"} as Record<string,string>)[status.status]}</strong><p>{status.message}</p><small>{status.provider && `${siteLabel(status.provider)} · `}{status.captureMode === "append" ? "增量 · " : status.captureMode === "full" ? "快照 · " : ""}{new Date(status.updatedAt).toLocaleString()}</small></div>
          </section>
          {status.status === "partial" && <p className="message">未完整原因：{status.incompleteReason || "此次采集未记录具体原因，请重新完整采集以获取诊断。"}</p>}
          <section className="current"><h2>当前页面</h2>{tab.connectionError ? <><p>{tab.connectionError}</p><div className="actions">{tab.siteAuthorized ? <button onClick={() => void refreshPage()}>刷新当前页面</button> : <button disabled={busy} onClick={() => void authorizeCurrentSite()}>授权本站并刷新</button>}</div></> : tab.supported ? <><p><strong>{siteLabel(tab.provider)} · 已授权{paused ? " · 已暂停" : ""}</strong><span className="conversation-title">{tab.title || "标题将在采集时从首个问题生成"}</span>{tab.sessionId ? <code>{tab.sessionId}</code> : <span>请先打开一条已有的对话，等待会话加载完成。</span>}</p><div className="actions"><button disabled={busy || !tab.sessionId || paused} onClick={() => void manualCapture()}>完整采集（会滚动）</button></div></> : <p className="muted">当前页面不在支持列表中</p>}</section>
          <footer><span>待上传 {pending} 条</span><button className="link" disabled={retrying || !pending} onClick={() => void retryUpload()}>{retrying ? "正在重试…" : "重试上传"}</button></footer>
          <details style={{ marginTop: 8, fontSize: 12 }}>
            <summary style={{ cursor: "pointer", color: "#147461" }}>浮窗归档召回密钥（可选）</summary>
            <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
              <input
                type="password"
                placeholder="archive_ro_..."
                value={roTokenInput}
                onChange={(e) => setRoTokenInput(e.target.value)}
                style={{ flex: 1, minWidth: 0 }}
              />
              <button
                type="button"
                onClick={() => void browser.storage.local.set({ readOnlyToken: roTokenInput.trim() || undefined }).then(() => setMessage("已保存只读召回密钥"))}
              >保存</button>
            </div>
          </details>
        </>
      )}
      <footer><a href={`${serverOrigin}/recapture`} target="_blank" rel="noreferrer">管理批量补采</a><button className="link" onClick={() => void browser.runtime.openOptionsPage()}>站点权限与扩展设置</button></footer>
      <div role="status">{message && <p className="message">{message}</p>}</div>
    </main>
  );
}
