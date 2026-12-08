import { useDialogs } from "../dialogs.js";
import { instanceTimeZone } from "../shared-ui.js";
import type { Device, DeviceComponent, AdapterHealth } from "../api-types.js";
import { FormEvent, useState } from "react";
import { Link } from "react-router-dom";
import { latestAdaptersByProvider } from "../adapter-health";
import { providerLabels } from "@ai-archive/contracts/presentation";
import type { Provider } from "@ai-archive/contracts";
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
    const form = new FormData(event.currentTarget);
    setError("");
    try {
      const expiresRaw = String(form.get("expiresInDays") ?? "").trim();
      const response = await api<CreatedReadOnlyAccessToken>("/api/v1/access-tokens", {
        method: "POST",
        ...jsonBody({
          name: String(form.get("name") ?? "").trim(),
          encryptionEnabled: form.get("encryptionEnabled") === "on",
          expiresInDays: expiresRaw ? Number(expiresRaw) : null,
        }),
      });
      setCreatedAccessToken(response);
      event.currentTarget.reset();
      accessTokensState.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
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
          <h2>下载上传组件</h2>
          <p className="panel-subtitle">下载后先解压，再在本页生成对应类型的配对码完成连接。</p>
        </div>
        <button className="secondary small" onClick={() => componentsState.reload()}>刷新</button>
      </div>
      {componentsState.loading ? <Loading label="检查服务器发布包…"/> : <div className="component-download-grid">
        {componentsState.data?.map((component) => <article className={`component-download-card ${component.available ? "" : "unavailable"}`} key={component.id}>
          <header>
            <div className="component-icon">{component.id === "windows" ? "WIN" : component.id === "macos" ? "MAC" : "CHR"}</div>
            <div><strong>{component.name}</strong><span>{component.platform}</span></div>
          </header>
          <p>{component.description}</p>
          <footer>
            <div>
              <span>{component.version || "服务器未提供安装包"}</span>
              {component.sizeBytes ? <small>{(Number(component.sizeBytes) / 1024 / 1024).toFixed(1)} MB · {component.archiveType}</small> : <small>请检查发布包目录配置</small>}
            </div>
            {component.available && component.downloadUrl
              ? <a className="button-link small" href={component.downloadUrl}>下载</a>
              : <button className="secondary small" disabled>暂不可用</button>}
          </footer>
        </article>)}
      </div>}
    </section>
    <section className="two-column">
      <article className="panel"><h2>生成配对码</h2><form className="stack compact" onSubmit={createCode}><label>设备名称<input name="name" required placeholder="公司 Chrome"/></label><label>类型<select name="kind"><option value="chrome_extension">Chrome 扩展</option><option value="openclaw_sync">本地同步代理（OpenClaw / Codex / Claude Code / Grok Build / Antigravity）</option></select></label><button>生成</button></form>{code&&<div className="pair-code" role="status"><span>{code.kind === "chrome_extension" ? "浏览器扩展配对码 · 填入 Chrome 扩展" : "本地同步代理配对码 · 填入电脑上的同步程序"}</span><strong>{code.code}</strong><span>有效至 {new Date(code.expiresAt).toLocaleTimeString("zh-CN", { timeZone: instanceTimeZone })}</span></div>}</article>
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
      <article className="panel">
        <h2>生成只读访问密钥（MCP / 扩展召回）</h2>
        <p className="panel-subtitle">用于本地 stdio MCP 桥接（HMAC-SHA256 签名 + 可选 AES-256-GCM 响应加密）或 Chrome 扩展浮窗召回。密钥仅读取归档并强制执行云端脱敏，无法写入或修改数据。</p>
        <form className="stack compact" onSubmit={createAccessToken}>
          <label>密钥名称<input name="name" required placeholder="主力开发机 MCP"/></label>
          <label>有效期（天，留空为长期有效）<input name="expiresInDays" type="number" min={1} max={3650} placeholder="365"/></label>
          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input name="encryptionEnabled" type="checkbox" defaultChecked />
            <span>启用 AES-256-GCM 应用层响应加密</span>
          </label>
          <button type="submit">生成只读密钥</button>
        </form>
        {createdAccessToken && (() => {
          const connectCmd = `ai-archive-sync connect --server ${window.location.origin} --key-id ${createdAccessToken.keyId} --secret ${createdAccessToken.signingSecret}${createdAccessToken.encryptionEnabled ? "" : " --no-encrypt"}`;
          return <div className="pair-code" role="status" style={{ textAlign: "left" }}>
            <strong>仅本次展示，请立即保存：</strong>
            <div style={{ marginTop: 8 }}>
              <small>一键接入本地 AI（自动安装 zhiyan-archive Skill 并配置 Claude Code / Codex / Cursor / Antigravity）：</small>
              <pre style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{connectCmd}</pre>
              <button
                className="small"
                type="button"
                onClick={() => void navigator.clipboard?.writeText(connectCmd)}
              >复制一键接入命令</button>
            </div>
            <div style={{ marginTop: 8 }}><small>静态只读令牌（供 Chrome 扩展浮窗召回）：</small><code>{createdAccessToken.token}</code></div>
            <details style={{ marginTop: 8 }}>
              <summary style={{ cursor: "pointer", fontSize: 12 }}>手动配置详情（Key ID / Secret / mcp.json）</summary>
              <div style={{ marginTop: 6 }}>
                <div><small>Key ID：</small><code>{createdAccessToken.keyId}</code></div>
                <div><small>Signing Secret：</small><code>{createdAccessToken.signingSecret}</code></div>
                <div style={{ marginTop: 6 }}>
                  <small>仅初始化凭证：</small>
                  <pre style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{`ai-archive-sync mcp-init --server ${window.location.origin} --key-id ${createdAccessToken.keyId} --secret ${createdAccessToken.signingSecret}${createdAccessToken.encryptionEnabled ? "" : " --no-encrypt"}`}</pre>
                </div>
                <div>
                  <small>mcp.json 配置：</small>
                  <pre style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{JSON.stringify({ mcpServers: { "zhiyan-archive": { command: "ai-archive-sync", args: ["mcp"] } } }, null, 2)}</pre>
                </div>
              </div>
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
              <span>Key ID: {item.keyId || "-"} · {item.encryptionEnabled ? "AES-256-GCM 加密" : "标准 TLS"}</span>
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
