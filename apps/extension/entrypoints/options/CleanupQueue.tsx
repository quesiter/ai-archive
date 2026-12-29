import { useEffect, useRef, useState } from "react";
import { providerLabels } from "@chatarchive/contracts/presentation";
import { afterAttempt, pauseQueue, type QueueProgress, queueTarget, type Target, type Outcome } from "../../lib/cleanup-queue";

const labels = { archived: "已归档", removed: "已退出原对话", unknown: "待核对", retained: "保留" };
const progressKey = "chatarchive:cleanupProgress";
async function loadProgress(): Promise<QueueProgress> {
  return (await browser.storage.local.get(progressKey))[progressKey] as QueueProgress ??
    { count: 0, remaining: [], next: 0 };
}
const saveProgress = (progress: QueueProgress) => browser.storage.local.set({ [progressKey]: progress });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function execute(id: number, url: string, remove: boolean, signal: AbortSignal) {
  return new Promise<Outcome>((resolve) => {
    const port = browser.tabs.connect(id, { name: "chatarchive-cleanup", frameId: 0 });
    const interrupted = () => finish({ status: "unknown", detail: "操作中断，请检查原站和归档记录" });
    const timeout = setTimeout(interrupted, 240000);
    function finish(result: Outcome) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", interrupted);
      resolve(result);
      port.disconnect();
    }
    signal.addEventListener("abort", interrupted, { once: true });
    port.onDisconnect.addListener(interrupted);
    port.onMessage.addListener(finish);
    port.postMessage({ url, remove });
  });
}

async function processTarget(item: Target, remove: boolean, control: AbortController): Promise<Outcome> {
  const url = item.url + "#chatarchive-queue=" + crypto.randomUUID();
  const tab = await browser.tabs.create({ url, active: true });
  const id = tab.id!;
  const switched = (info: { windowId: number; tabId: number }) => {
    if (info.windowId === tab.windowId && info.tabId !== id) control.abort();
  };
  browser.tabs.onActivated.addListener(switched);
  let result: Outcome | undefined;
  try {
    const deadline = Date.now() + 30000;
    let count = 0;
    while (!control.signal.aborted && Date.now() < deadline) {
      await wait(600);
      const state = await browser.tabs.sendMessage(id, { type: "getContentState" }, { frameId: 0 }).catch(() => null);
      if (control.signal.aborted) break;
      if (state?.queuePause) return state.queuePause;
      if (state?.issue?.outcome === "skipped") return { status: "retained", detail: state.issue.message };
      if (!state || state.scanning || state.pageUrl !== url || state.sessionId !== item.sessionId ||
          state.provider !== item.provider || !state.messageCount) { count = 0; continue; }
      if (count !== state.messageCount) { count = state.messageCount; continue; }
      result = await execute(id, url, remove, control.signal);
      return result;
    }
    return control.signal.aborted ? { status: "retained", detail: "已暂停，未开始采集" }
      : pauseQueue("页面 30 秒内未就绪，队列已暂停，请检查限制提示、登录和站点权限");
  } finally {
    browser.tabs.onActivated.removeListener(switched);
    const current = await browser.tabs.get(id).catch(() => null);
    if (!current?.active) control.abort();
    if (current && !control.signal.aborted && result?.status !== "unknown" &&
        (current.url === url || (result?.status === "removed" && current.url === new URL(url).origin + "/"))) {
      await browser.tabs.remove(id).catch(() => {});
    }
  }
}

export function CleanupQueue() {
  const [items, setItems] = useState<Target[]>([]);
  const [selected, select] = useState<string[]>([]);
  const [results, report] = useState<Record<string, Outcome>>({});
  const [current, setCurrent] = useState("");
  const [notice, notify] = useState("");
  const [links, setLinks] = useState("");
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  function add(rows: Target[]) {
    setItems(old => {
      const known = new Map(old.map(row => [row.key, row]));
      for (const row of rows) if (!known.has(row.key)) known.set(row.key, row);
      return [...known.values()];
    });
  }
  async function discover() {
    const tabs = await browser.tabs.query({ currentWindow: true });
    const lists = await Promise.all(tabs.filter(t => t.id && t.url && /^https:\/\/(chatgpt\.com|chat\.openai\.com|yuanbao\.tencent\.com|gemini\.google\.com|grok\.com)\//.test(t.url))
      .map(t => browser.tabs.sendMessage(t.id!, { type: "listCleanupTargets" }, { frameId: 0 }).catch(() => [])));
    const rows = lists.flat().flatMap(row => row?.url ? queueTarget(row.url, row.title) ?? [] : []);
    add(rows);
    notify(rows.length ? "已读取当前窗口中已加载的对话。" : "没有找到对话。请打开已授权的站点并刷新网页，也可以粘贴链接。");
  }
  const [ready, setReady] = useState(false);
  const [next, setNext] = useState(0);
  const [now, setNow] = useState(Date.now);
  const secondsLeft = Math.max(0, Math.ceil((next - now) / 1000));
  useEffect(() => {
    if (!next || busy) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= next) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [next, busy]);
  useEffect(() => {
    document.title = "批量补采与清理 · 知言归藏 ChatArchive";
    void (async () => {
      await discover();
      const progress = await loadProgress();
      setNext(progress.next);
      const pending = progress.remaining.flatMap(url => queueTarget(url) ?? []);
      const unfinished = progress.inFlight && queueTarget(progress.inFlight);
      if (unfinished) {
        report({ [unfinished.key]: { status: "unknown", detail: "上次操作中断，请先核对原站和归档记录" } });
        pending.push(unfinished);
      }
      if (pending.length) {
        setItems(old => [...new Map([...old, ...pending].map(row => [row.key, row])).values()]);
        select(pending.filter(t => t !== unfinished).map(t => t.key));
        notify("已恢复上次进度。请核对勾选项并选择操作，任务不会自动启动。");
      }
      setReady(true);
    })().catch(() => notify("无法读取进度，请重新打开页面。"));
  }, []);
  const available = items.filter(i => !["removed", "unknown"].includes(results[i.key]?.status ?? ""));
  const chosen = available.filter(i => selected.includes(i.key));
  async function run(remove: boolean) {
    if (!chosen.length || controller.current) return;
    if (remove && !window.confirm(`确认补采并永久删除所选的 ${chosen.length} 个原站会话？未归档的历史分支可能丢失，删除后无法撤回。`)) return;
    const control = controller.current = new AbortController();
    setBusy(true);
    try {
      await navigator.locks.request("chatarchive-cleanup", { ifAvailable: true }, async lock => {
        if (!lock) { notify("另一个批量任务正在运行。"); return; }
        let progress = await loadProgress();
        const urls = chosen.map(item => item.url);
        progress = { count: progress.count, next: progress.next, remaining: urls };
        await saveProgress(progress);
        for (const [index, item] of chosen.entries()) {
          while (Date.now() < progress.next && !control.signal.aborted) {
            const seconds = Math.ceil((progress.next - Date.now()) / 1000);
            notify("冷却中，" + seconds + " 秒后处理第 " + (index + 1) + " / " + chosen.length + " 条");
            await wait(1000);
          }
          if (document.hidden) control.abort();
          if (control.signal.aborted) break;
          notify("正在处理 " + (index + 1) + " / " + chosen.length);
          setCurrent(item.key);
          const remaining = urls.slice(index + 1);
          // Write before navigation so a closed queue never retries an ambiguous deletion.
          const chatgpt = item.provider === "chatgpt";
          const checkpoint = afterAttempt(progress.count + 1, remaining, 0, Date.now(), chatgpt);
          await saveProgress({ ...checkpoint, inFlight: item.url });
          if (control.signal.aborted) { await saveProgress(progress); break; }
          const outcome = await processTarget(item, remove, control);
          setCurrent("");
          progress = afterAttempt(progress.count + 1, outcome.pauseMs ? urls.slice(index) : remaining, outcome.pauseMs, Date.now(), chatgpt);
          setNext(progress.next);
          await saveProgress(progress);
          report(old => ({ ...old, [item.key]: outcome }));
          if (outcome.pauseMs) {
            notify(outcome.detail + "。请在限制解除后手动继续。");
            return;
          }
          select(old => old.filter(k => k !== item.key));
          if (outcome.status === "unknown") control.abort();
        }
        notify(control.signal.aborted ? "任务已暂停。请核对当前结果，剩余项仍已勾选。" : "本批处理完成。");
      });
    } catch { notify("任务中断，请核对当前对话后再启动。"); }
    finally { controller.current = null; setBusy(false); setCurrent(""); }
  }
  return <main className="cleanup">
    <h1>批量补采与清理</h1>
    <p>从当前窗口的 ChatGPT、元宝、Gemini 和 Grok 读取已加载的侧栏链接和当前对话。打开侧栏并滚动后可再次读取。</p>
    <p>ChatGPT 每条间隔 90 秒，每 5 条休息 5 分钟。其他站点间隔 30～60 秒，每 10 条休息 5 分钟。仅保存任务链接和进度，重新打开本页可继续。</p>
    <div className="actions">
      <button disabled={busy || !ready} onClick={discover}>重新读取并追加</button>
      <button disabled={busy || !available.length} onClick={() => select(available.map(i => i.key))}>全选可处理项</button>
      <button disabled={busy} onClick={() => select([])}>清空选择</button>
      <button disabled={busy} onClick={() => select(available.filter(i => results[i.key]?.status === "retained").map(i => i.key))}>选中保留项</button>
    </div>
    <details><summary>手动添加对话链接</summary>
      <label>每行一个对话网址<textarea disabled={busy} value={links} onChange={e => setLinks(e.target.value)} rows={4}/></label>
      <button disabled={busy} onClick={() => {
        const lines = links.trim().split(/\s+/);
        add(lines.flatMap(line => queueTarget(line) ?? []));
        const bad = lines.filter(line => !queueTarget(line));
        setLinks(bad.join("\n"));
        notify(bad.length ? "未识别的链接已留在输入框中。" : "已添加并去重。");
      }}>添加链接</button>
    </details>
    <section>
      <strong>已选 {chosen.length} / {items.length}</strong>
      <p>逐条直传服务器。ChatGPT 仅核验当前分支及附件。通过后永久删除整段原对话，未归档的历史分支可能丢失。切换标签可暂停，已提交的删除无法撤回。</p>
      <div className="actions">{busy ? <button onClick={() => controller.current?.abort()}>暂停任务</button> : <>
        <button className="save" disabled={!ready || secondsLeft > 0 || !chosen.length} onClick={() => void run(false)}>批量补采（保留原对话）</button>
        <button className="remove" disabled={!ready || secondsLeft > 0 || !chosen.length} onClick={() => void run(true)}>补采并永久删除所选 {chosen.length} 条</button>
      </>}</div>
      <div role="status">{notice}</div>
      {!busy && secondsLeft > 0 && <div role="timer">冷却剩余 {Math.floor(secondsLeft / 60)} 分 {secondsLeft % 60} 秒，到时可手动启动。</div>}
    </section>
    {items.map(item => {
      const result = results[item.key];
      return <label className="row" key={item.key}>
        <input type="checkbox" disabled={busy || !available.includes(item)} checked={selected.includes(item.key)}
          onChange={e => select(e.target.checked ? [...selected, item.key] : selected.filter(k => k !== item.key))}/>
        <span>{providerLabels[item.provider]} · {item.title}<small>{item.url}</small>
        {current === item.key ? <strong>处理中…</strong> : result && <strong>{labels[result.status]} · {result.detail}</strong>}</span>
      </label>;
    })}
  </main>;
}
