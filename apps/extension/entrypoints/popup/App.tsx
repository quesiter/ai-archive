import { providerLabels } from "@chatarchive/contracts/presentation";
import { captureOrigins } from "../../lib/adapters/definitions";
import { FormEvent, useEffect, useRef, useState } from "react";
import { CleanupAction } from "../../lib/CleanupAction";
import { extensionName, isSourceCleanupBuild, sourceCleanupName, supportsSourceCleanup } from "../../lib/edition";
import {
  READ_ONLY_TOKEN_PREFIX,
  type CaptureUiState,
  type ExtensionMessage,
  type ExtensionSettings,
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

const settingsKeys: (keyof ExtensionSettings)[] = ["deviceToken", "deviceName", "authRevoked", "pausedHosts", "lastStatus", "readOnlyToken"];

export default function App() {
  const [settings, setSettings] = useState<ExtensionSettings>({});
  const [tab, setTab] = useState<CurrentTabState>({});
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [needsArchivePermissions, setNeedsArchivePermissions] = useState(false);
  const [tokenDraft, setTokenDraft] = useState<string>();
  const [savingToken, setSavingToken] = useState(false);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState("");
  const sequence = useRef(0);

  async function reload(): Promise<void> {
    const request = ++sequence.current;
    try {
      const origins = packagedServerOrigins();
      const [stored, current, queued, authorized] = await Promise.all([
        browser.storage.local.get(settingsKeys) as Promise<ExtensionSettings>,
        activeTabState(),
        browser.runtime.sendMessage({ type: "getOutboxCount" } satisfies ExtensionMessage) as Promise<number>,
        !origins.length || browser.permissions.contains({ origins: origins.map(serverPermissionPattern) }),
      ]);
      if (request !== sequence.current) return;
      setSettings(stored);
      setTab(current);
      setPending(queued);
      setNeedsArchivePermissions(Boolean(stored.deviceToken && !authorized));
      setReady(true);
      setLoadError("");
    } catch {
      if (request === sequence.current) setLoadError("未能刷新扩展状态。");
    }
  }

  useEffect(() => {
    void reload();
    const listener = (changes: Record<string, unknown>, area: string) => {
      if (area === "local" && settingsKeys.some(key => key in changes)) void reload();
    };
    browser.storage.onChanged.addListener(listener);
    return () => {
      sequence.current++;
      browser.storage.onChanged.removeListener(listener);
    };
  }, []);

  // A terminal status can reach storage just before the page releases its scan lock.
  useEffect(() => {
    if (!tab.scanning || loadError) return;
    const timer = window.setTimeout(() => void reload(), 1000);
    return () => window.clearTimeout(timer);
  }, [tab, loadError]);

  async function saveReadOnlyToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingToken || tokenDraft === undefined) return;
    const readOnlyToken = tokenDraft.trim();
    if (readOnlyToken && !readOnlyToken.startsWith(READ_ONLY_TOKEN_PREFIX)) {
      setMessage(`请输入以 ${READ_ONLY_TOKEN_PREFIX} 开头的只读召回密钥。`);
      return;
    }
    setSavingToken(true);
    try {
      if (readOnlyToken) await browser.storage.local.set({ readOnlyToken });
      else await browser.storage.local.remove("readOnlyToken");
      setTokenDraft(readOnlyToken);
      setMessage(readOnlyToken ? "已保存只读召回密钥。" : "已清除只读召回密钥。");
      await reload();
    } catch {
      setMessage("密钥未保存，请重试。");
    } finally {
      setSavingToken(false);
    }
  }

  async function pair(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const serverUrl = packagedServerOrigin();
    const code = String(form.get("code") ?? "").trim();
    if (code.length < 6) {
      setMessage("请输入完整的浏览器扩展配对码。");
      return;
    }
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
      setMessage(granted ? "已授权访问归档服务，无需重新配对。" : "归档服务权限未更改。");
      await reload();
    } catch (error) {
      setMessage(errorLabel(error));
    }
  }

  async function manualCapture(): Promise<void> {
    if (tab.tabId === undefined || !tab.pageUrl || !tab.sessionId) return;
    setBusy(true);
    setMessage("正在请求采集…");
    try {
      const response = await browser.tabs.sendMessage(tab.tabId, {
        type: "manualCapture",
        pageUrl: tab.pageUrl,
        sessionId: tab.sessionId,
      } satisfies ExtensionMessage, { frameId: 0 }) as { ok?: boolean; error?: string } | undefined;
      if (response?.error) {
        setMessage(response.error);
        await reload();
        return;
      }
      if (!response?.ok) throw new Error(PAGE_RECONNECT_MESSAGE);
      setMessage("已请求采集。操作页面会停止自动滚动，已加载消息仍会保存。");
      await reload();
    } catch {
      setMessage(PAGE_RECONNECT_MESSAGE);
    } finally {
      setBusy(false);
    }
  }

  async function manualCaptureAndDelete(): Promise<void> {
    if (tab.tabId === undefined || !tab.sessionId || !tab.pageUrl) return;
    setBusy(true);
    setMessage("正在采集，请停留在当前对话。");
    try {
      const response = await browser.tabs.sendMessage(tab.tabId, {
        type: "manualCaptureAndDelete",
        sessionId: tab.sessionId,
        pageUrl: tab.pageUrl,
      } satisfies ExtensionMessage, { frameId: 0 }) as { ok?: boolean; error?: string } | undefined;
      if (!response?.ok) throw new Error(response?.error ?? PAGE_RECONNECT_MESSAGE);
      setMessage("");
    } catch (error) {
      setMessage(errorLabel(error));
    } finally {
      setBusy(false);
      await reload();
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
  const tokenInput = tokenDraft ?? settings.readOnlyToken ?? "";
  const captureDisabled = busy || tab.scanning || !tab.sessionId || !tab.pageUrl || paused || !!loadError;
  const otherConversation = status.sessionId && (status.sessionId !== tab.sessionId || status.provider !== tab.provider);

  return (
    <main>
      <header><img className="logo" src="/icon/128.png" width="39" height="39" alt="" /><div><h1>{isSourceCleanupBuild ? sourceCleanupName : extensionName}</h1><small>V{browser.runtime.getManifest().version}</small></div></header>
      {loadError && <p className="message" role="alert">{loadError}<button type="button" className="link" onClick={() => void reload()}>重新读取</button></p>}
      <div role="status">{message && <p className="message">{message}</p>}</div>
      {!ready ? (!loadError && <p>正在读取扩展状态…</p>) : !settings.deviceToken ? (
        <form className="pairing" onSubmit={(event) => void pair(event)}>
          <h2>连接归档服务</h2>
          {settings.authRevoked && <p className="auth-revoked">设备授权已失效，请重新配对。待上传数据不会被删除。</p>}
          <div className="server-field"><span>归档服务</span><code>{serverOrigin || "未配置服务器地址"}</code><small>地址已随扩展包固定，无需手动输入</small></div>
          <label htmlFor="pairing-code">浏览器扩展配对码<input id="pairing-code" name="code" minLength={6} maxLength={32} autoComplete="one-time-code" autoCapitalize="none" aria-describedby="pair-help" spellCheck={false} disabled={busy} required /></label>
          <p className="muted" id="pair-help">在归档网页的设备页选择「Chrome 扩展」生成配对码。</p><button type="submit" disabled={busy || !serverOrigin}>{busy ? "配对中…" : "配对"}</button>
        </form>
      ) : (
        <>
          {needsArchivePermissions && <button type="button" onClick={() => void authorizeArchiveEntries()}>{packagedServerOrigins().length > 1 ? "授权直连与备用入口" : "授权访问归档服务"}</button>}
          <section className={`status ${status.cleanupBlocked ? "partial" : status.status}`} role={isSourceCleanupBuild ? "status" : undefined}>
            <div className="status-dot" />
            <div><strong>{otherConversation ? "其他对话 · " : ""}{status.cleanupBlocked ? "已保留原对话" : ({idle:"待机",checking:"检查变化",waiting:"等待生成",skipped:"内容未变化",scanning:"正在采集",queued:"等待上传",syncing:"正在同步",complete:"完整归档",partial:"部分归档",failed:"同步失败"} as Record<string,string>)[status.status]}</strong><p>{status.message}</p><small>{status.provider && `${siteLabel(status.provider)} · `}{status.captureMode === "append" ? "增量 · " : status.captureMode === "full" ? "快照 · " : ""}{new Date(status.updatedAt).toLocaleString()}</small></div>
          </section>
          {status.status === "partial" && (!status.incompleteReason || !status.message?.includes(status.incompleteReason)) &&
            <p className="message">{status.incompleteReason || "此次采集未记录具体原因，请重新完整采集以获取诊断。"}</p>}
          <section className="current">
            <h2>当前页面</h2>
            {tab.connectionError ? <>
              <p>{tab.connectionError}</p>
              <div className="actions">{tab.siteAuthorized
                ? <button type="button" onClick={() => void refreshPage()}>刷新当前页面</button>
                : <button type="button" disabled={busy} onClick={() => void authorizeCurrentSite()}>授权本站并刷新</button>}</div>
            </> : tab.supported ? <>
              <p><strong>{siteLabel(tab.provider)} · 已授权{paused ? " · 已暂停" : ""}</strong>
                <span className="conversation-title">{tab.title || "标题将在采集时从首个问题生成"}</span>
                {tab.sessionId ? <code>{tab.sessionId}</code> : <span>请先打开一条已有的对话，等待会话加载完成。</span>}</p>
              {paused && <p className="muted">请在扩展设置中恢复本站采集。</p>}
              {!isSourceCleanupBuild && <div className="actions"><button type="button" disabled={captureDisabled} onClick={() => void manualCapture()}>{tab.scanning ? "正在采集…" : "完整采集到服务器（保留原对话）"}</button></div>}
              {supportsSourceCleanup(tab.provider ?? "") && tab.sessionId && tab.provider && tab.tabId !== undefined && <>
                <p className="muted">{tab.provider === "chatgpt" ? "只核验当前分支和附件（单件最多 512 MiB，视频除外）。删除会同时移除原站历史分支，未归档内容可能丢失。" : "当前站点仅归档消息，检测到附件时保留原对话。"}仅在完整核验后执行删除。</p>
                <div className="actions"><CleanupAction disabled={captureDisabled || !tab.pageUrl}
                    targets={tab.pageUrl ? [{ title: tab.title || tab.sessionId, url: tab.pageUrl }] : []}
                    onConfirm={() => void manualCaptureAndDelete()}>完整采集并永久删除原对话</CleanupAction></div>
              </>}
            </> : <p className="muted">当前页面不在支持列表中</p>}
          </section>
          <footer><span>待上传 {pending} 条</span><button className="link" disabled={retrying || !pending} onClick={() => void retryUpload()}>{retrying ? "正在重试…" : "重试上传"}</button></footer>
          {!isSourceCleanupBuild && <details>
            <summary id="token-label">浮窗归档召回密钥（可选）</summary>
            <form className="token-form" onSubmit={event => void saveReadOnlyToken(event)}>
              <input
                type="password"
                placeholder={`${READ_ONLY_TOKEN_PREFIX}...`}
                aria-labelledby="token-label"
                value={tokenInput}
                disabled={savingToken}
                onChange={(e) => setTokenDraft(e.target.value)}
              />
              <button type="submit" disabled={savingToken || tokenInput.trim() === (settings.readOnlyToken ?? "")}>
                {savingToken ? "保存中…" : !tokenInput.trim() && settings.readOnlyToken ? "清除密钥" : "保存"}
              </button>
            </form>
          </details>}
        </>
      )}
      {!isSourceCleanupBuild && <button type="button" className="link" onClick={() =>
        void browser.tabs.create({ url: browser.runtime.getURL("/options.html") + "#queue" })}>批量补采与清理</button>}
      <footer>{!isSourceCleanupBuild && <a href={`${serverOrigin}/recapture`} target="_blank" rel="noreferrer">管理批量补采</a>}<button className="link" type="button" onClick={() => void browser.runtime.openOptionsPage()}>站点权限与扩展设置</button></footer>
    </main>
  );
}
