"use strict";
const $ = id => document.getElementById(id);
const host = window.chrome.webview;
const send = (action, payload = {}) => host.postMessage(JSON.stringify({action, ...payload}));
const form = document.querySelector("form");
const pages = ["home", "recent", "pair", "settings"];
const notes = {
  done: "已迁移旧版配置和同步进度。原文件已保留。",
  unsupported: "本机配置不可用。请核对服务地址和设备配对信息。",
  "other-server": "桌面客户端只能连接默认服务。请用独立同步代理继续连接原服务。",
  "invalid-profile": "请核对旧版 openclaw-sync.json 中的设备配对信息和采集设置。请勿分享配置文件。",
  "invalid-state": "请检查旧版进度文件和增量记录的读取权限及格式。请勿删除进度文件。",
  "existing-state": "请先核对新版目录里的同步进度。为避免覆盖，客户端已保留两边的文件。",
  "ambiguous-state": "请核对旧版代理实际使用的配置和进度。客户端已保留所有文件，未合并不同来源的进度。",
  "task-definition": "请在任务计划程序中核对 AI Archive Local Sync 的运行账户、启动脚本和配置路径。",
  "task-conflict": "请检查是否有其他独立同步代理正在运行。确认并退出重复的代理后，从托盘退出并重启客户端。",
  "task-check": "请检查 Windows 任务计划程序和当前账户的访问权限，再从托盘退出并重启客户端。",
  conflict: "请检查配置目录是否有链接或文件正在被其他程序修改，再从托盘退出并重启客户端。",
  failed: "自动迁移未完成，原文件已保留。请检查旧版配置和文件权限。",
  restore: "自动迁移未完成，旧任务未能恢复。请在任务计划程序中检查旧任务。",
};
let state, dismissed, submitting = false;
const dateFormat = new Intl.DateTimeFormat("zh-CN", {year:"numeric", month:"2-digit", day:"2-digit",
  hour:"2-digit",minute:"2-digit", second:"2-digit", hourCycle:"h23"});
function stamp(value, full = false) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return "—";
  if (full) return dateFormat.format(date);
  const today = date.toDateString() === new Date().toDateString();
  return (today ? "今天 " : dateFormat.format(date).slice(5,11)) + dateFormat.format(date).slice(-8);
}
function reveal(on) {
  $("code").type = on ? "text" : "password";
  $("reveal").setAttribute("aria-pressed", String(on));
  $("reveal").querySelector("use").setAttribute("href", on ? "#off" : "#eye");
}
function clearCode() { $("code").value = ""; reveal(false); }
function show(page, focus = true) {
  if (!pages.includes(page)) return;
  if (page !== "pair") clearCode();
  for (const key of pages) $(key).hidden = key !== page;
  for (const tab of document.querySelectorAll("nav button")) {
    if (tab.dataset.page === page) {
      tab.setAttribute("aria-current", "page");
      $("heading").textContent = tab.textContent.trim();
    } else tab.removeAttribute("aria-current");
  }
  document.querySelector("main").scrollTop = 0;
  if (focus) (page === "pair" && !$("code").disabled ? $("code") : $("heading")).focus();
}
let recentKey;
function renderRecent(rows, needs, busy) {
  const list = $("recent-list");
  const empty = $("recent-empty");
  const count = $("recent-count");
  // Heartbeats change more often than the history. Preserve text selection
  // and the reading position while the same rows remain on screen.
  const key = JSON.stringify([rows, needs, busy, new Date().toDateString()]);
  if (recentKey === key) return;
  recentKey = key;
  list.hidden = count.hidden = !rows.length;
  empty.hidden = !!rows.length;
  count.textContent = String(rows.length);
  if (!rows.length) {
    list.replaceChildren();
    empty.querySelector("strong").textContent = busy ? "正在准备同步" : needs ? "本机尚未配对" : "暂无同步记录";
    empty.querySelector("p").textContent = needs && !busy
      ? "配对后，可在这里查看本机同步的会话。"
      : "本机成功同步的会话会显示在这里。";
    empty.querySelector("button").hidden = !needs || busy;
    return;
  }
  const template = $("recent-row");
  list.replaceChildren(...rows.map(item => {
    const entry = template.content.firstElementChild.cloneNode(true);
    entry.querySelector("bdi").textContent = item.title;
    entry.querySelector(".source").textContent = item.source;
    const time = entry.querySelector("time");
    time.dateTime = item.syncedAt;
    time.title = stamp(item.syncedAt, true);
    time.textContent = stamp(item.syncedAt, new Date(item.syncedAt).getFullYear() !== new Date().getFullYear());
    return entry;
  }));
}
function render(next) {
  const first = !state;
  const finished = !first && state.attempt !== next.attempt;
  state = next;
  if (finished || state.pairing) submitting = false;
  const busy = state.migration === "checking" || state.pairing;
  const issue = Object.hasOwn(notes, state.migration) && state.migration !== "done";
  const stats = state.stats;
  const needs = state.needsPairing;
  const failed = state.status.startsWith("配对失败");
  const working = !needs && !state.paused;
  const error = state.status.includes("稍后自动重试") || stats?.error || stats?.connected === false;
  const running = working && !error && stats?.connected;
  const row = (tone,icon,title,description) => {
    $("state").textContent = title;
    $("state-icon").setAttribute("href","#"+icon);
    $("state").parentElement.dataset.tone = tone;
    $("summary").textContent = description;
  };
  if (busy) row("busy","sync",state.pairing ? "正在配对" : "正在迁移", state.pairing ? "正在验证设备授权…" : "正在核对旧版配置和同步进度…");
  else if (issue) row("warn","info","迁移未完成",state.status);
  else if (needs) row("muted","link",state.status.includes("授权") ? "需要重新配对" : "等待配对", "连接归档服务器，开始同步本机会话。");
  else if (state.paused) row("muted","pause","同步已暂停","恢复后将继续检查本机会话。");
  else if (failed) row("warn","info","重新配对失败","保留原设备授权，稍后恢复同步。");
  else if (error) row("warn","info","同步遇到问题",state.status);
  else if (running) row("ok","check","同步正常","最近检查　"+stamp(stats.checked,true));
  else row("busy","sync","正在同步",state.status || "正在检查本机会话…");

  const action = $("main-action");
  action.disabled = busy;
  action.querySelector("span").textContent = busy ? "请稍候" : issue ? "查看日志" : needs ? "配对本机" : state.paused ? "继续同步" : "暂停同步";
  $("action-icon").setAttribute("href",issue ? "#doc" : needs ? "#link" : state.paused ? "#play" : "#pause");
  action.onclick = () => issue ? send("logs") : needs ? show("pair") : send("pause");
  $("version").textContent = $("build").textContent = "v" + state.version;
  $("tracked").textContent = stats?.tracked?.toLocaleString("zh-CN") ?? "—";
  $("skipped").textContent = stats?.skipped?.toLocaleString("zh-CN") ?? "—";
  $("last").textContent = stamp(stats?.last);
  $("last").title = stamp(stats?.last,true);
  const recent = needs || busy || issue ? [] : stats?.recentConversations ?? [];
  renderRecent(recent.filter(({syncedAt}) => {
    const date = new Date(syncedAt);
    return Number.isFinite(date.getTime()) && date.toISOString() === syncedAt;
  }), needs, busy);
  const route = stats?.connected && stats.route === "relay" ? "中转" : stats?.connected && stats.route === "direct" ? "直连" : "";
  $("route").textContent = route ? (working ? route : "上次" + route) : "自动选择";
  $("route").title = route ? "最近一次心跳使用的线路" : "根据网络状况自动选路";
  $("sources").replaceChildren();
  const sources = stats?.sources?.length ? stats.sources : state.sources;
  for (const name of sources) {
    const tag = document.createElement("span");
    tag.className = "source";
    tag.textContent = name;
    $("sources").append(tag);
  }
  if (!sources.length) $("sources").textContent = "配对后自动检测";
  $("notice").hidden = !notes[state.migration] || dismissed === state.migration;
  $("notice").classList.toggle("warn",issue);
  $("notice").querySelector("span").textContent = notes[state.migration] || "";
  $("startup").setAttribute("aria-checked",String(state.autostart));
  $("auth-info").textContent = needs ? "尚未授权本机同步。" : "已授权本机同步。重新配对会更新设备凭据。";
  $("migration-info").textContent = notes[state.migration] || "Windows 桌面客户端";
  $("pair-title").textContent = needs ? "授权本机同步" : "更新设备授权";
  $("bound").textContent = needs ? "" : "本机已配对";
  $("settings-pair").textContent = needs ? "配对本机" : "重新配对";
  $("submit").textContent = state.pairing ? "正在配对…" : $("settings-pair").textContent;
  for (const control of form.elements) control.disabled = busy || submitting;
  if (first && needs && !issue && !busy) show("pair",false);
  if (finished) {
    if (next.pairError) {
      const field = $("code");
      errorText(field,next.pairError);
      if (!$("pair").hidden) field.focus();
    } else if (!needs) show("home");
  }
}
function errorText(input, text) {
  input.setCustomValidity(text);
  if (text) input.setAttribute("aria-invalid","true");
  else input.removeAttribute("aria-invalid");
  $(input.id+"-error").textContent = text;
  return !text;
}
function validateCode() {
  const valid = /^[A-Za-z0-9]{6,32}$/.test($("code").value.trim());
  return errorText($("code"), valid ? "" : "请输入设备页生成的 6 至 32 位字母或数字。");
}
$("code").addEventListener("blur", () => { if ($("code").value && !submitting) validateCode(); });
$("code").addEventListener("input", () => { if ($("code").hasAttribute("aria-invalid")) errorText($("code"),""); });
form.addEventListener("submit", e => {
  e.preventDefault();
  if (!state || submitting || state.pairing) return;
  if (!validateCode()) { $("code").focus(); return; }
  submitting = true;
  for (const control of form.elements) control.disabled = true;
  $("submit").textContent = "正在配对…";
  send("pair",{code:$("code").value.trim()});
  clearCode();
});
$("reveal").onclick = () => reveal($("code").type === "password");
$("get-code").onclick = () => send("web");
$("dismiss").onclick = () => { dismissed = state.migration; $("notice").hidden = true; };
for (const button of document.querySelectorAll("[data-page]")) button.onclick = () => show(button.dataset.page);
for (const button of document.querySelectorAll("[data-action]")) button.onclick = () => send(button.dataset.action);
document.addEventListener("keydown",e => { if (e.key === "Escape" && !e.isComposing) { clearCode(); send("hide"); } });
host.addEventListener("message",e => e.data.page ? show(e.data.page) : render(e.data));
send("ready");
