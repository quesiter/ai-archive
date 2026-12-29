import { useDialogs } from "../dialogs.js";
import { instanceTimeZone } from "../shared-ui.js";
import type { Device, DeviceComponent, AdapterHealth } from "../api-types.js";
import { FormEvent, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Download, Monitor } from "lucide-react";
import { latestAdaptersByProvider } from "../adapter-health";
import { providerLabels } from "@chatarchive/contracts/presentation";
import type { Provider } from "@chatarchive/contracts";
import { api, jsonBody } from "../api.js";
import { useLoad, Loading, ErrorBanner, PageHeader, formatTaskTime, adapterVersionLabel } from "../shared-ui.js";

interface ReadOnlyAccessToken {
  id: string;
  name: string;
  keyId: string | null;
  encryptionEnabled: boolean;
  allowedProjectIds: string[] | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

interface CreatedReadOnlyAccessToken extends ReadOnlyAccessToken {
  token: string;
  signingSecret: string;
}

export function Devices() {
  const dialogs = useDialogs();
  const state = useLoad(() => api<Device[]>("/api/v1/devices"), []);
  const componentsState = useLoad(() => api<DeviceComponent[]>("/api/v1/device-components"), []);
  const adaptersState = useLoad(() => api<AdapterHealth[]>("/api/v1/reliability/adapters"), []);
  const accessTokensState = useLoad(() => api<{ items: ReadOnlyAccessToken[] }>("/api/v1/access-tokens").then((r) => r.items), []);
  const [code, setCode] = useState<{ code: string; expiresAt: string; kind: string } | null>(null);
  const [createdAccessToken, setCreatedAccessToken] = useState<CreatedReadOnlyAccessToken | null>(null);
  const [creatingAccessToken, setCreatingAccessToken] = useState(false);
  const accessTokenSubmissionPending = useRef(false);
  const [accessTokenError, setAccessTokenError] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [error, setError] = useState("");
  const [editingId, setEditingId] = useState("");
  const [editingName, setEditingName] = useState("");

  async function createCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError("");
    try {
      const kind = String(form.get("kind"));
      const response = await api<{ code: string; expiresAt: string }>("/api/v1/pairing-codes", { method: "POST", ...jsonBody({ name: form.get("name"), kind }) });
      setCode({ ...response, kind });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function saveDeviceName(id: string) {
    const name = editingName.trim();
    if (!name) return;
    setError("");
    try {
      await api(`/api/v1/devices/${id}`, { method: "PATCH", ...jsonBody({ name }) });
      setEditingId("");
      state.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function removeDevice(device: Device) {
    if (device.revokedAt || !await dialogs.confirm(`“${device.name}”解除配对后，需使用新的配对码才能继续同步。`, "解除配对", true)) return;
    setError("");
    try {
      await api(`/api/v1/devices/${device.id}`, { method: "DELETE" });
      state.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function createAccessToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (accessTokenSubmissionPending.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    accessTokenSubmissionPending.current = true;
    setAccessTokenError("");
    setCreatingAccessToken(true);
    try {
      const expiresRaw = String(data.get("expiresInDays") ?? "").trim();
      const response = await api<CreatedReadOnlyAccessToken>("/api/v1/access-tokens", {
        method: "POST",
        ...jsonBody({
          name: String(data.get("name") ?? "").trim(),
          encryptionEnabled: data.get("encryptionEnabled") === "on",
          expiresInDays: expiresRaw ? Number(expiresRaw) : null,
        }),
      });
      setCreatedAccessToken(response);
      setCopyStatus("");
      form.reset();
      accessTokensState.reload();
    } catch (reason) {
      setAccessTokenError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      accessTokenSubmissionPending.current = false;
      setCreatingAccessToken(false);
    }
  }

  async function copyConnectCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setCopyStatus("已复制接入命令");
    } catch {
      setCopyStatus("复制失败，请手动选中并复制命令。");
    }
  }

  async function revokeAccessToken(tokenItem: ReadOnlyAccessToken) {
    if (tokenItem.revokedAt || !await dialogs.confirm(`吊销只读密钥“${tokenItem.name}”后，使用该密钥的 MCP 桥接与扩展召回将立即失效。`, "吊销只读密钥", true)) return;
    setError("");
    try {
      await api(`/api/v1/access-tokens/${tokenItem.id}`, { method: "DELETE" });
      accessTokensState.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  const activeDevices = (state.data ?? []).filter(device => !device.revokedAt);
  const revokedDevices = (state.data ?? []).filter(device => Boolean(device.revokedAt));
  const renderDevice = (device: Device) => (
    <div className="device-row" key={device.id}>
      <div>
        {editingId === device.id ? (
          <form className="device-name-edit" onSubmit={(event) => {
            event.preventDefault();
            void saveDeviceName(device.id);
          }}>
            <label htmlFor={`device-name-${device.id}`}>设备名称
              <input
                id={`device-name-${device.id}`}
                name="name"
                value={editingName}
                onChange={(event) => setEditingName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
                    if (event.key === "Enter") event.preventDefault();
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setEditingId("");
                  }
                }}
                autoFocus
                required
              />
            </label>
            <button className="small" type="submit">保存</button>
            <button className="secondary small" type="button" onClick={() => setEditingId("")}>取消</button>
          </form>
        ) : <strong>{device.name}</strong>}
        <span>{device.kind === "chrome_extension" ? "浏览器扩展" : "本地同步代理"} · {device.os || "系统未知"} · {device.clientVersion || "版本未知"}</span>
        <small>{device.kind === "chrome_extension" ? `待上传 ${device.outboxCount ?? "未知"}` : `跟踪 ${device.trackedFiles ?? 0} · 跳过 ${device.skippedFiles ?? 0}`}</small>
      </div>
      <div>
        <span>{device.lastSeenAt ? `心跳 ${formatTaskTime(device.lastSeenAt)}` : "尚未上线"}</span>
        {device.lastSuccessfulSyncAt && <span>最近同步 {formatTaskTime(device.lastSuccessfulSyncAt)}</span>}
        {device.lastErrorCode && <span className="pill failed">{device.lastErrorCode}</span>}
        {device.revokedAt && <span className="pill failed">已撤销</span>}
        <div className="button-group">
          <button className="secondary small" onClick={() => {
            setEditingId(device.id);
            setEditingName(String(device.name ?? ""));
          }}>重命名</button>
          <button className="danger small" disabled={Boolean(device.revokedAt)} onClick={() => void removeDevice(device)}>
            {device.revokedAt ? "已解除配对" : "解除配对"}
          </button>
        </div>
      </div>
    </div>
  );

  return <>
    <PageHeader title="设备" subtitle="下载采集组件、生成配对码并管理已配对设备"/>
    <ErrorBanner message={error || componentsState.error}/>
    <section className="panel component-download-panel">
      <div className="section-title-row">
        <div>
          <h2>客户端下载</h2>
          <p className="panel-subtitle">Windows 桌面版可直接安装。使用独立代理或浏览器扩展时，请先解压，再在下方生成配对码。</p>
        </div>
        <button className="secondary small" onClick={() => componentsState.reload()}>刷新</button>
      </div>
      {componentsState.loading ? <Loading label="检查服务器发布包…"/> : <div className="component-download-grid">
        {componentsState.data?.map((component) => <article className={`component-download-card ${component.available ? "" : "unavailable"}`} key={component.id} data-component={component.id}>
          <header>
            <div className="component-icon" aria-hidden="true">{component.id === "desktop" ? <Monitor size={22}/> : component.id === "windows" ? "WIN" : component.id === "macos" ? "MAC" : "CHR"}</div>
            <div><strong>{component.name}</strong><span>{component.platform}</span></div>
          </header>
          <div className="component-info">
            <p>{component.description}</p>
            {component.sha256 && <details className="component-digest"><summary>查看 SHA-256 校验值</summary><code>{component.sha256}</code></details>}
          </div>
          <footer>
            <div>
              <span>{component.version || "服务器未提供安装包"}</span>
              {component.sizeBytes ? <small>{(Number(component.sizeBytes) / 1024 / 1024).toFixed(1)} MiB · {component.archiveType?.toUpperCase()}</small> : <small>请检查发布包目录配置</small>}
            </div>
            {component.available && component.downloadUrl
              ? <a className="button-link small" href={component.downloadUrl} download aria-label={`下载${component.name}`}>{component.id === "desktop" ? <><Download size={16} aria-hidden="true"/>下载安装包</> : "下载"}</a>
              : <button className="secondary small" disabled>暂不可用</button>}
          </footer>
        </article>)}
      </div>}
    </section>
    <section className="two-column">
      <article className="panel"><h2>生成配对码</h2><form className="stack compact" onSubmit={createCode}><label>设备名称<input name="name" required placeholder="公司 Chrome"/></label><label>类型<select name="kind"><option value="chrome_extension">Chrome 扩展</option><option value="local_sync">本地同步代理（OpenClaw / Codex / Claude Code / Grok Build / Antigravity）</option></select></label><button>生成</button></form>{code&&<div className="pair-code" role="status"><span>{code.kind === "chrome_extension" ? "浏览器扩展配对码 · 填入 Chrome 扩展" : "本地同步代理配对码 · 填入电脑上的同步程序"}</span><strong>{code.code}</strong><span>有效至 {new Date(code.expiresAt).toLocaleTimeString("zh-CN", { timeZone: instanceTimeZone })}</span></div>}</article>
      <article className="panel"><h2>已配对设备</h2>{state.loading ? <Loading /> : <>
        {activeDevices.map(renderDevice)}
        {!activeDevices.length && <p className="muted">暂无有效的已配对设备</p>}
        {revokedDevices.length > 0 && <details className="revoked-devices">
          <summary>已失效设备（{revokedDevices.length}）</summary>
          {revokedDevices.map(renderDevice)}
        </details>}
      </>}</article>
    </section>
    <section className="panel">
      <div className="section-title-row"><div><h2>采集适配器健康度</h2><p className="panel-subtitle">每个平台仅展示最新适配器版本的最近 24 小时成功、部分和失败比例；连续失败或部分率过高会标记为退化。</p></div><button className="secondary small" onClick={() => adaptersState.reload()}>刷新</button></div>
      {adaptersState.loading ? <Loading label="正在汇总采集健康度…" /> : adaptersState.error ? <ErrorBanner message={adaptersState.error} /> : adaptersState.data?.length ? <div className="run-list">{latestAdaptersByProvider(adaptersState.data).map((adapter) => <div className="run-row" key={`${adapter.provider}-${adapter.adapterVersion}`}><div><strong>{providerLabels[adapter.provider as Provider] ?? adapter.provider} · {adapterVersionLabel(adapter.adapterVersion)}</strong><span>最后采集 {formatTaskTime(adapter.lastCaptureAt) || "暂无"} · 平均 {Number(adapter.averageMessageCount24h ?? 0).toFixed(1)} 条消息</span>{adapter.lastHeartbeatAt && <span>最近心跳 {formatTaskTime(adapter.lastHeartbeatAt)} · 待上传 {adapter.outboxCount ?? 0}</span>}{Number(adapter.selectorZeroHits) > 0 && <span>连续 {adapter.selectorZeroHits} 次未找到消息{Number(adapter.selectorZeroHits) >= 3 && "，站点适配器疑似失效"}</span>}{adapter.lastFailureCode && <small>最近失败 · {adapter.lastFailureCode}</small>}{adapter.status !== "healthy" && <div className="adapter-quick-links"><Link to={`/logs?scope=capture&provider=${adapter.provider}`}>查看采集日志</Link><Link to="/recapture">前往批量补采</Link></div>}</div><div className="run-progress"><div className="progress-bar"><span style={{width:`${Math.round(Number(adapter.rates24h?.success ?? 0)*100)}%`}} /></div><small>24h：成功 {Math.round(Number(adapter.rates24h?.success ?? 0)*100)}% · 部分 {Math.round(Number(adapter.rates24h?.partial ?? 0)*100)}% · 失败 {Math.round(Number(adapter.rates24h?.failed ?? 0)*100)}% · 连续失败 {adapter.consecutiveFailures ?? 0}</small></div><span className={`pill ${adapter.status === "healthy" ? "complete" : adapter.status === "degraded" ? "failed" : "partial"}`}>{adapter.status === "healthy" ? "健康" : adapter.status === "degraded" ? "退化" : "长时间无采集"}</span></div>)}</div> : <p className="muted">最近 30 天还没有采集运行记录。</p>}
    </section>
    <section className="two-column">
      <article className="panel access-key-panel">
        <header>
          <h2 id="access-key-title">生成只读访问密钥</h2>
          <p className="panel-subtitle">供本地 MCP 助手或 Chrome 扩展召回使用。只能读取经云端脱敏的归档内容。</p>
        </header>
        <form className="stack access-key-form" aria-labelledby="access-key-title" aria-busy={creatingAccessToken} onSubmit={createAccessToken}>
          <div className="access-key-fields">
            <div>
              <label htmlFor="access-key-name">密钥名称（必填）</label>
              <input id="access-key-name" name="name" required maxLength={128} placeholder="例如：主力开发机"/>
            </div>
            <div>
              <label htmlFor="access-key-expiry">有效期（天）</label>
              <input id="access-key-expiry" name="expiresInDays" type="number" min={1} max={3650} placeholder="例如：365" aria-describedby="access-key-expiry-hint"/>
              <small id="access-key-expiry-hint">可填 1–3650 天，留空则长期有效。</small>
            </div>
          </div>
          <label className="access-key-encryption" htmlFor="access-key-encryption">
            <input id="access-key-encryption" name="encryptionEnabled" type="checkbox" aria-labelledby="access-key-encryption-label" aria-describedby="access-key-encryption-hint" defaultChecked />
            <span id="access-key-encryption-label">加密 MCP 响应</span>
            <small id="access-key-encryption-hint">使用 AES-256-GCM 为响应内容加密。</small>
          </label>
          <ErrorBanner message={accessTokenError} />
          <button className="access-key-submit" type="submit" disabled={creatingAccessToken}>
            {creatingAccessToken ? "正在生成…" : "生成只读密钥"}
          </button>
        </form>
        {createdAccessToken && (() => {
          const bridgeArgs = `--server ${window.location.origin} --key-id ${createdAccessToken.keyId} --secret ${createdAccessToken.signingSecret}${createdAccessToken.encryptionEnabled ? "" : " --no-encrypt"}`;
          const connectCmd = `chatarchive-sync connect ${bridgeArgs}`;
          return <div className="access-key-result">
            <div role="status">
              <h3>只读密钥已生成</h3>
              <p>凭证仅展示一次，请现在保存。</p>
            </div>
            <div>
              <h4>一键接入本地 AI</h4>
              <p>在终端运行命令，安装知言归藏技能，并为已安装的 Claude Code、Codex、Cursor 或 Antigravity 配置 MCP。</p>
              <pre><code>{connectCmd}</code></pre>
              <div className="access-key-copy">
                <button className="secondary small" type="button" onClick={() => void copyConnectCommand(connectCmd)}>复制接入命令</button>
                <small role="status">{copyStatus}</small>
              </div>
            </div>
            <div>
              <h4>Chrome 扩展召回令牌</h4>
              <pre><code>{createdAccessToken.token}</code></pre>
            </div>
            <details>
              <summary>查看手动配置</summary>
              <dl>
                <dt>密钥 ID</dt><dd><code>{createdAccessToken.keyId}</code></dd>
                <dt>签名密钥</dt><dd><code>{createdAccessToken.signingSecret}</code></dd>
                <dt>初始化凭证</dt><dd><pre><code>{`chatarchive-sync mcp-init ${bridgeArgs}`}</code></pre></dd>
                <dt>mcp.json 配置</dt><dd><pre><code>{JSON.stringify({ mcpServers: { "chatarchive": { command: "chatarchive-sync", args: ["mcp"] } } }, null, 2)}</code></pre></dd>
              </dl>
            </details>
          </div>;
        })()}
      </article>
      <article className="panel">
        <h2>已签发的只读密钥</h2>
        {accessTokensState.loading ? <Loading /> : accessTokensState.data?.length ? accessTokensState.data.map((item) => (
          <div className="device-row" key={item.id}>
            <div>
              <strong>{item.name}</strong>
              <span>密钥 ID {item.keyId || "-"} · {item.encryptionEnabled ? "AES-256-GCM 加密" : "TLS 传输加密"}</span>
              <small>{item.lastUsedAt ? `最近调用 ${formatTaskTime(item.lastUsedAt)}` : "尚未使用"}{item.expiresAt ? ` · 过期 ${formatTaskTime(item.expiresAt)}` : ""}</small>
            </div>
            <div>
              {item.revokedAt ? <span className="pill failed">已吊销</span> : <span className="pill complete">有效</span>}
              <button className="danger small" disabled={Boolean(item.revokedAt)} onClick={() => void revokeAccessToken(item)}>
                {item.revokedAt ? "已吊销" : "吊销"}
              </button>
            </div>
          </div>
        )) : <p className="muted">暂无只读访问密钥</p>}
      </article>
    </section>
  </>;
}
