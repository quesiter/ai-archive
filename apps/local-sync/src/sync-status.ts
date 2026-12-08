import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const statusPagePath = (config: string) => join(dirname(config), "sync-status.html");

export async function writeSyncStatus(config: string, info: {
  trackedFiles: number; skippedFiles: number; lastSync?: string | undefined; lastError?: string | undefined;
}) {
  const path = statusPagePath(config);
  const date = (value: string) => {
    const instant = new Date(value);
    return Number.isFinite(instant.getTime()) ? instant.toLocaleString("zh-CN", { hour12: false }) : "尚无记录";
  };
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="30"><title>本地同步状态 · 知言归藏</title>
<style>:root{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif}main{max-width:36rem;margin:12vh auto;padding:1rem}h1{font-size:1.8rem}dl{display:grid;grid-template-columns:auto 1fr;gap:.8rem 1.5rem}dd{margin:0}dt{font-weight:600}</style></head>
<body><main><h1>本地同步状态</h1><dl><dt>最近检查</dt><dd>${date(new Date().toISOString())}</dd><dt>最近同步成功</dt><dd>${info.lastSync ? date(info.lastSync) : "尚无记录"}</dd>
<dt>跟踪文件</dt><dd>${info.trackedFiles}</dd><dt>跳过文件</dt><dd>${info.skippedFiles}</dd><dt>最近一次检查结果</dt><dd>${info.lastError ? "同步遇到问题，请在归档网页的设备页查看错误。" : "正常"}</dd></dl></main></body></html>`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, html, { mode: 0o600 });
  await rename(temp, path);
}
