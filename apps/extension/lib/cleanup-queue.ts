const routes = [
  ["chatgpt", ["chatgpt.com", "chat.openai.com"], /^\/(?:g\/[\w-]+\/)?c\/([\w-]+)$/],
  ["gemini", ["gemini.google.com"], /^\/(?:u\/\d+\/)?app\/([\w-]+)$/],
  ["yuanbao", ["yuanbao.tencent.com"], /^\/chat\/([\w-]+\/[\w-]+)$/],
  ["grok", ["grok.com"], /^\/(?:chat|c)\/([\w-]+)$/],
] as const;

export function queueTarget(href: string, title = "") {
  let url: URL;
  try { url = new URL(href); } catch { return; }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return;
  const path = url.pathname.replace(/\/$/, "");
  for (const [provider, hosts, pattern] of routes) {
    if (!hosts.some(host => host === url.hostname)) continue;
    const sessionId = pattern.exec(path)?.[1];
    if (sessionId) return { provider, sessionId, url: url.origin + path,
      key: provider + ":" + sessionId, title: title.trim().slice(0, 120) || sessionId };
  }
  return undefined;
}
export type Target = NonNullable<ReturnType<typeof queueTarget>>;
export type Outcome = { status: "archived" | "removed" | "retained" | "unknown"; detail: string; pauseMs?: number };

export type QueueProgress = { remaining: string[]; inFlight?: string; count: number; next: number };

export function afterAttempt(count: number, remaining: string[], pauseMs = 0, now = Date.now(), chatgpt = false): QueueProgress {
  const shouldRest = count >= (chatgpt ? 5 : 10);
  const rest = shouldRest ? 300_000 : chatgpt ? 90_000 : 30_000 + Math.floor(Math.random() * 30_001);
  const cooldown = chatgpt && pauseMs ? Math.max(900_000, pauseMs) : pauseMs;
  return { remaining, count: shouldRest ? 0 : count, next: now + Math.max(rest, cooldown) };
}

export function pauseQueue(detail: string, retryAfterMs = 0): Outcome {
  return { status: "retained", detail, pauseMs: Math.max(300_000, retryAfterMs) };
}

export function loadedTargets() {
  const targets = new Map<string, Target>();
  for (const link of document.querySelectorAll<HTMLAnchorElement>(
    ":is(nav,aside,[role=navigation],[class*=sidebar],[class*=history],mat-sidenav) a[href]")) {
    if (link.origin !== location.origin || link.closest("article,[data-message-id],[data-message-author-role]")) continue;
    const item = queueTarget(link.href, link.innerText || link.title || link.textContent || "");
    if (item && !targets.has(item.key)) targets.set(item.key, item);
  }
  const current = queueTarget(location.href, document.title);
  if (current && !targets.has(current.key)) targets.set(current.key, current);
  return [...targets.values()];
}
