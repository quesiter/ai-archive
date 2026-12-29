import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const statusPagePath = (config: string) => join(dirname(config), "sync-status.html");

export async function writeSyncStatus(config: string, info: {
  connected?: boolean; trackedFiles: number; skippedFiles: number; lastSync?: string | undefined; lastError?: string | undefined;
}) {
  const path = statusPagePath(config);
  const date = (value: string) => {
    const instant = new Date(value);
    return Number.isFinite(instant.getTime()) ? instant.toLocaleString("zh-CN", { hour12: false }) : "尚无记录";
  };
  const warning = Boolean(info.lastError) || info.connected === false;
  const result = info.connected === false ? "服务器连接失败，请检查网络和服务器状态。"
    : info.lastError ? "同步遇到问题，请在管理控制台的设备页查看错误。" : "本次检查正常";
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<meta http-equiv="refresh" content="30"><title>本地同步状态 · 知言归藏 ChatArchive</title>
<style>
:root{color-scheme:light dark;font:15px/1.6 "Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;
  color:#182332;background:#f5f7fb;--blue:#0052d9;--paper:white;--muted:#606d82;--line:#e7eaf0}
main{max-width:38rem;margin:clamp(2rem,10vh,8rem) auto;padding:0 1rem}
strong{color:var(--blue);font-size:1.15rem}h1{font-size:1.65rem;margin:.8rem 0}
section{border:1px solid var(--line);border-radius:14px;overflow:hidden;background:var(--paper)}
p{margin:0;padding:1rem 1.5rem;color:#006c45;background:#e3f9e9;font-weight:600}
p.warn{color:#954500;background:#fff1e9}dl{margin:0 1.5rem}
dl div{display:flex;justify-content:space-between;flex-wrap:wrap;gap:.5rem;padding:1.15rem 0}
dl div+div{border-top:1px solid var(--line)}dt,footer{color:var(--muted)}dd{margin:0;font-weight:500;font-variant-numeric:tabular-nums}
footer{margin-top:1rem;font-size:.875rem}
@media(prefers-color-scheme:dark){:root{background:#111823;color:#e5edff;--blue:#81b6ff;--paper:#1d2837;--muted:#aebed6;--line:#344258}
p{background:#143b34;color:#99ead0}p.warn{background:#442a19;color:#ffd3b6}}
</style></head><body><main>
<strong>知言归藏 ChatArchive</strong><h1>本地同步状态</h1>
<section><p class="${warning ? "warn" : ""}">${result}</p><dl>
<div><dt>最近检查</dt><dd>${date(new Date().toISOString())}</dd></div>
<div><dt>最近同步成功</dt><dd>${info.lastSync ? date(info.lastSync) : "尚无记录"}</dd></div>
<div><dt>跟踪文件</dt><dd>${info.trackedFiles}</dd></div>
<div><dt>跳过文件</dt><dd>${info.skippedFiles}</dd></div>
</dl></section><footer>此报告保存在本机，每 30 秒刷新一次。检查时间以同步进程的最新记录为准。</footer>
</main></body></html>`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, html, { mode: 0o600 });
  await rename(temp, path);
}
