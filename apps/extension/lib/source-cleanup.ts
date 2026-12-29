import type { CaptureSnapshotV1 } from "@chatarchive/contracts";
import type { AdapterRuntime } from "./adapters/types";
import type { CaptureReceipt } from "./capture-result";

const dialogs = "dialog[open], [role='dialog'], [role='alertdialog'], [aria-modal='true'], .t-dialog, .ant-modal";
const menus = "[role='menu'], [role='listbox'], .t-popup, .t-dropdown__menu, [class*='popover'] ul";
const deleteLabel = /^(删除|删除(?:此|该)?(?:对话|聊天|会话)|Delete(?: (?:this )?(?:chat|conversation))?)$/i;
const confirmLabel = /^(确认删除|确定删除|Confirm deletion|删除|删除(?:此|该|这段)?(?:对话|聊天|会话)|Delete|Delete (?:this )?(?:chat|conversation))$/i;
const dialogLabel = /删除(?:此|该|这[个条段]?)?(?:对话|聊天|会话)|确认删除|delete (this )?(chat|conversation)|are you sure you want to delete/i;
const bulkLabel = /删除\s*(?:所有|全部|多条|全部历史|所选|选中|\d+\s*条)|delete (?:all|selected|multiple|\d+\s)|clear (?:all|history)/i;
const cancelLabel = /^(取消|Cancel)$/i;

function citationIcon(element: Element): boolean {
  if (!(element instanceof HTMLImageElement) || !element.closest("a[href], [data-testid*='citation'], [data-state]")) return false;
  if (element.closest("[data-testid*='attachment'], [data-message-content-part-type*='asset'], a[download]")) return false;
  const url = URL.parse(element.currentSrc || element.src || location.href, location.href);
  if (!url) return false;
  return (url.hostname === "www.google.com" && /^\/s2\/favicons?\/?$/.test(url.pathname)) ||
    (url.pathname.includes("/favicon") && /(^|\.)(openai\.com|chatgpt\.com|gstatic\.com)$/.test(url.hostname)) ||
    (Boolean(element.closest("[data-testid*='citation']")) && !element.alt &&
      element.naturalWidth > 0 && element.naturalHeight > 0 && Math.max(element.naturalWidth, element.naturalHeight) <= 32);
}

interface MediaObservation {
  key: string | undefined;
  position: number;
  kind: string;
  count: number;
  preview?: "search" | "map";
  embedded: boolean;
}

function attachmentControl(node: Element): boolean {
  return Boolean(node.closest("a[download], [data-testid*='attachment'], [data-test-id*='attachment'], [data-testid*='file-preview'], [data-message-content-part-type*='asset'], [class*='upload-file'], [class*='attachment-card'], [aria-label*='上传的图片'], [aria-label*='下载完整尺寸的图片'], [aria-label*='uploaded image' i]")) ||
    (node instanceof HTMLImageElement && /上传|生成的图片|生成图像|uploaded|generated image/i.test(node.alt));
}

function mapWidget(node: Element): Element | null {
  if (!node.matches("canvas,img") || attachmentControl(node)) return null;
  const root = node.closest("[data-testid='businesses-map-widget'], [data-w-component='map'][data-d-component='map']") ??
    node.closest(".mapboxgl-map, .maplibregl-map");
  if (!root) return null;
  if (node instanceof HTMLImageElement) {
    const url = URL.parse(node.currentSrc || node.src);
    if (url && (url.hostname.endsWith(".oaiusercontent.com") || /\/(?:backend-api|files|attachments)\//.test(url.pathname))) return null;
    if (!root.querySelector("canvas") && !node.closest(".mapboxgl-marker,.maplibregl-marker")) return null;
  }
  return root;
}

function searchPreview(node: Element): boolean {
  if (!(node instanceof HTMLImageElement) || attachmentControl(node)) return false;
  const url = URL.parse(node.currentSrc || node.src);
  if (!url || url.protocol !== "https:") return false;
  return (url.hostname === "images.openai.com" && /^\/static-rsc-\d+\//.test(url.pathname)) ||
    (Boolean(node.closest("[data-testid='image-group'], [data-w-component='image_group'], [data-d-component='image_group'], [data-testid='image-carousel'], [data-w-component='image-group'], [data-d-component='image-group']")) &&
      !/(^|\.)(chatgpt\.com|oaiusercontent\.com|openai\.com)$/.test(url.hostname));
}

// Keep only classification and message identity, never signed URLs or image bytes.
export function observeMedia(adapter: AdapterRuntime,
  collectInline?: (key: string, src: string) => boolean): MediaObservation[] {
  const media = [
    "video", "audio", "canvas", "iframe", "a[download]", "img[src^='blob:']", "img[src^='data:']", "img:not([alt])",
    "img[alt]:not([alt=''])", "[data-message-content-part-type*='asset']", "[data-testid*='attachment']",
    "[data-testid*='file-preview']", "[data-test-id*='attachment']", "[class*='upload-file']", "[class*='attachment-card']",
    "[aria-label*='上传的图片']", "[aria-label*='下载完整尺寸的图片']", "[aria-label*='uploaded image' i]",
  ].join(", ");
  const observations: MediaObservation[] = [];
  adapter.findMessageElements().forEach((message, index) => {
    const candidates = [message, ...message.querySelectorAll(media)].filter(node => node.matches(media) && !citationIcon(node));
    if (!candidates.length) return;
    const keys = new Set([adapter.getExternalMessageId?.(message), message.dataset.messageId,
      ...Array.from(message.querySelectorAll<HTMLElement>("[data-message-id]"), node => node.dataset.messageId)]
      .filter((key): key is string => Boolean(key)));
    const key = keys.size === 1 ? [...keys][0] : undefined;
    const base = { key, position: index + 1 };
    // Some cards live next to the role-marked body in the same turn.
    // InlineImages.save also requires the native assistant ID to match.
    const roles = new Set([message, ...message.querySelectorAll("[data-message-author-role]")]
      .map(element => element.getAttribute("data-message-author-role")).filter(Boolean));
    const assistantTurn = roles.size === 1 && roles.has("assistant");
    // A single map can render several tiles, marker images and canvases.
    // Count the widget once, without covering adjacent images or attachments.
    const maps = new Set<Element>();
    let previews = 0;
    const remaining: Element[] = [];
    for (const node of candidates) {
      const root = mapWidget(node);
      if (root && message.contains(root)) maps.add(root);
      else if (searchPreview(node)) previews++;
      else if (collectInline && key && node instanceof HTMLImageElement &&
          (assistantTurn || node.closest('[data-message-author-role="assistant"]')) && !attachmentControl(node) &&
          !node.closest("a[download], [data-testid*='generated-image']") &&
          !node.closest("picture")?.querySelector("source[srcset]") &&
          !node.getAttribute("srcset")?.trim() && !node.getAttribute("data-src")?.trim() &&
          (node.currentSrc || node.src).startsWith("data:image/") &&
          (!node.getAttribute("src") || node.src.startsWith("data:image/")) &&
          collectInline(key, node.currentSrc || node.src)) continue;
      else remaining.push(node);
    }
    if (maps.size) observations.push({ ...base, kind: "地图画布", count: maps.size, preview: "map", embedded: true });
    if (previews) observations.push({ ...base, kind: "搜索配图", count: previews, preview: "search", embedded: false });
    if (!remaining.length) return;
    const embedded = remaining.find(node => node.matches("video,audio,canvas,iframe"));
    const images = remaining.filter((node): node is HTMLImageElement => node instanceof HTMLImageElement);
    const sources = new Set(images.map(img => img.currentSrc || img.src || img));
    const first = images[0];
    const src = first?.currentSrc || first?.src || "";
    const category = first && attachmentControl(first) ? "附件" : src.startsWith("blob:") ? "临时资源" :
      src.startsWith("data:") ? (first?.hasAttribute("srcset") || first?.hasAttribute("data-src") ||
        first?.closest("picture") ? "内嵌预览，原图未确认" : "内嵌资源") : src.startsWith("https:") ? "网页资源" : "来源未知";
    const kind = embedded ? ({ VIDEO: "视频", AUDIO: "音频", CANVAS: "画布", IFRAME: "嵌入页面" }[embedded.tagName] ?? "媒体")
      : images.length ? "图片（" + category + "）" : "文件控件";
    observations.push({ ...base, kind, embedded: Boolean(embedded),
      count: Math.max(1, sources.size, remaining.filter(node => node.matches("a[download]")).length) });
  });
  return observations;
}

// Product cards use a reference instead of a search query. Only count a
// reference backed by both a named product and its detail link in this reply.
function archivedPreviewCount(text: string): number {
  const products = new Set(Array.from(text.matchAll(/<Entity\s+ref="(turn\d+product\d+)"\s+value="[^"]+"/g), m => m[1]));
  const links = new Set(Array.from(text.matchAll(/<Link\s+url=\{(turn\d+product\d+)\.product_page\.uri\}/g), m => m[1]));
  let count = 0;
  for (const [tag] of text.matchAll(/<AsyncImage\s+[^>]*>/g)) {
    if (/\squery=["'][^"']+["']/.test(tag)) { count++; continue; }
    const ref = /\sref="(turn\d+product\d+)"/.exec(tag)?.[1];
    if (ref && links.has(ref) && products.delete(ref)) count++;
  }
  return count;
}

export function unmatchedMedia(observations: ReturnType<typeof observeMedia>, snapshot: CaptureSnapshotV1,
  verified?: ReadonlyMap<string, number>): string | undefined {
  const messages = new Map(snapshot.messages.map(m => [m.externalMessageId, m]));
  for (const item of observations) {
    const message = item.key ? messages.get(item.key) : undefined;
    if (item.preview && snapshot.provider === "chatgpt" && snapshot.sourceKind === "chatgpt_current_branch" &&
        message?.role === "assistant") {
      const text = message.segments.filter(s => s.type === "text").map(s => s.content).join("\n");
      if (item.preview === "map" && (text.match(/<MapWidgetV2\s+[^>]*\bpoints=\{\[\s*\{\s*"ref":\s*"turn\d+business\d+"/g)?.length ?? 0) >= item.count) continue;
      if (item.preview === "search" && (/<AsyncImageGroup\s+[^>]*\bquery=\{\[\s*["'][^"']+["']/.test(text) ||
          archivedPreviewCount(text) >= item.count)) continue;
    }
    if (!item.embedded && !item.preview && item.key && (verified?.get(item.key) ?? 0) >= item.count) continue;
    const position = message ? `第 ${message.ordinal + 1} 条消息` : `页面第 ${item.position} 条消息`;
    return `${position}的${item.kind}未匹配到已归档原件`;
  }
  return undefined;
}

// Historical edits are retained but do not participate in a current-branch digest.
export async function verifyBranch(snapshot: CaptureSnapshotV1, receipt: CaptureReceipt): Promise<boolean> {
  const proof = receipt.branchProof;
  if (!proof || proof.version !== 2 || !receipt.revisionId || receipt.archiveCompleteness !== "complete" ||
      snapshot.provider !== "chatgpt" || snapshot.sourceKind !== "chatgpt_current_branch" ||
      snapshot.captureMode !== "full" || snapshot.triggerReason !== "manual_retry" ||
      snapshot.completeness.status !== "complete" || !snapshot.completeness.topReached ||
      !snapshot.completeness.bottomReached || !snapshot.completeness.stable ||
      proof.sessionId !== snapshot.sessionId || proof.capturedAt !== snapshot.capturedAt ||
      !Number.isSafeInteger(proof.inactiveCount) || proof.inactiveCount <= 0 ||
      receipt.messageCount !== snapshot.messages.length ||
      receipt.archiveMessageCount !== snapshot.messages.length + proof.inactiveCount) return false;
  const ids = new Set(snapshot.messages.map(m => m.externalMessageId));
  if (ids.has(undefined) || ids.size !== snapshot.messages.length) return false;
  const tuple = (m: CaptureSnapshotV1["messages"][number]) => [m.externalMessageId, m.role,
    m.segments.map(s => [s.type, s.content.replace(/\r+\n/g, "\n"), s.href ?? null, s.language ?? null])];
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot.messages.map(tuple)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("") === proof.digest;
}

export function sourceDeletionBlocker(snapshot: CaptureSnapshotV1, receipt?: CaptureReceipt, media = false,
  verified = false, branchVerified = false): string | undefined {
  if (!receipt) return "尚未收到服务器归档回执";
  if (!branchVerified && typeof receipt.archiveMessageCount === "number" && receipt.archiveMessageCount !== snapshot.messages.length) {
    if (receipt.branchProof) return "当前分支回执与本次消息不匹配，请重新采集";
    if (snapshot.provider === "chatgpt" && snapshot.completeness.status !== "complete")
      return "本次未完整读取当前分支，无法区分未加载消息和历史分支";
    return `本次采集 ${snapshot.messages.length} 条，服务器累计归档 ${receipt.archiveMessageCount} 条，数量不一致`;
  }
  const contains = (pattern: RegExp) => snapshot.messages.some(({ segments }) =>
    segments.some(({ content }) => pattern.test(content)));
  if (!verified && contains(/原图未归档/)) return "原图未归档，无法获取或校验全部原件";
  if (!verified && contains(/原文件未归档/)) return "原文件未归档，无法获取或校验全部原件";
  if (snapshot.provider === "chatgpt" && snapshot.messages.some(message => message.role === "assistant" &&
      message.segments.some(segment => segment.type !== "code" && /sandbox:\//i.test(segment.content))))
    return "回答含生成文件，请在会话附件中核对原件，暂不自动删除";
  if (snapshot.messages.some(m => m.segments.some(s =>
    s.content.includes("请在原会话查看") && s.content !== "[图片附件：原图未归档，请在原会话查看]")))
    return "部分内容无法解析，请在原对话中核对";
  if (media && !verified) return "检测到图片或附件，无法确认原件已保存";
  if (!snapshot.messages.length || snapshot.completeness.status !== "complete") return "本次未采集到完整消息";
  if (!receipt.revisionId) return "回执缺少归档版本号";
  if (!branchVerified && receipt.completeness !== "complete") {
    return "服务器未确认本次采集完整";
  }
  if (receipt.messageCount !== snapshot.messages.length) return "回执消息数与本次采集不一致";
  if (receipt.archiveCompleteness !== "complete") return "服务器未确认累计归档完整";
  if (!((receipt.archiveMessageCount ?? 0) >= snapshot.messages.length)) return "累计归档消息数不足或缺失";
  return undefined;
}

function label(element: HTMLElement): string {
  return (element.getAttribute("aria-label") || element.textContent || "").replace(/\s+/g, " ").trim();
}

function visible(element: HTMLElement): boolean {
  return element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
}

function unique<T extends HTMLElement>(elements: Iterable<T>, predicate: (element: T) => boolean): T | undefined {
  const matches = [...elements].filter((element) => visible(element) && predicate(element));
  return matches.length === 1 ? matches[0] : undefined;
}

function sourceLink(link: HTMLAnchorElement, sourceUrl: URL, chatgpt: boolean): boolean {
  if (link.origin !== sourceUrl.origin || link.pathname !== sourceUrl.pathname ||
      link.closest("article, [data-message-id], [data-message-author-role]")) return false;
  // ChatGPT's "Skip to content" anchor resolves to the current conversation path.
  if (link.hash || link.getAttribute("href")?.startsWith("#")) return false;
  return !chatgpt || Boolean(link.closest("aside, nav, [role='navigation'], [role='complementary'], #sidebar"));
}

function sourceMenu(adapter: AdapterRuntime, sourceUrl: URL): HTMLElement | undefined {
  if (adapter.definition.provider === "gemini") {
    return unique(document.querySelectorAll<HTMLElement>("button[aria-label]"), (button) =>
      /^(打开对话操作菜单[。.]?|Open conversation actions menu\.?)$/i.test(label(button)));
  }

  // An exact conversation link (or an explicit active Yuanbao row with the
  // current document title) binds the menu to the source, even with duplicate titles.
  const chatgpt = adapter.definition.provider === "chatgpt";
  const matchingLink = unique(document.querySelectorAll<HTMLAnchorElement>("a[href]"), (link) =>
    sourceLink(link, sourceUrl, chatgpt));
  const row = matchingLink?.closest<HTMLElement>("li, [role='listitem'], [data-testid*='history-item']") ??
    matchingLink?.parentElement;
  if (row && matchingLink) {
    if ([...row.querySelectorAll("a[href]")].some((link) => link !== matchingLink)) return undefined;
    const controls = row.querySelectorAll<HTMLElement>("button, [role='button']");
    if (chatgpt) {
      const actions = [...controls].filter((button) => visible(button) &&
        /^(聊天操作|对话操作|Chat actions|Conversation actions|Chat options|Conversation options)$/i.test(label(button)));
      if (actions.length) return actions.length === 1 ? actions[0] : undefined;
    }
    return unique(controls, (control) => control.matches("[aria-haspopup='menu'], [data-testid$='-options']") ||
      /^(更多|更多操作|更多选项|More|More options|Conversation options|Chat options)$/i.test(label(control)));
  }
  if (adapter.definition.provider !== "yuanbao") return undefined;

  const title = document.title.trim();
  const active = unique(document.querySelectorAll<HTMLElement>(
    "[aria-current='page'], [aria-selected='true'], [class*='session'][class*='active'], [class*='history'][class*='active']",
  ), (entry) => title.length > 0 && label(entry) === title);
  return active && unique(active.querySelectorAll<HTMLElement>(
    "button, [role='button'], [class*='more']",
  ), (button) => /^(更多|更多操作|更多选项|⋯|…|\.\.\.)$/.test(label(button)) ||
    button.matches("[class*='more']"));
}

async function waitFor<T>(read: () => T | undefined, signal: AbortSignal): Promise<T | undefined> {
  while (!signal.aborted) {
    const result = read();
    if (result !== undefined) return result;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
}

export async function deleteArchivedSource(adapter: AdapterRuntime, sourceHref: string, canProceed: () => boolean, onDelete?: (stage: "submitted" | "removed") => void): Promise<string> {
  const unchanged = () => location.href === sourceHref && canProceed();
  if (!unchanged()) return "已归档。页面已变化，保留原对话。";
  const trigger = sourceMenu(adapter, new URL(sourceHref));
  if ([...document.querySelectorAll<HTMLElement>(`${menus}, ${dialogs}`)].some(visible))
    return "已归档。请关闭网页上已打开的菜单或弹窗后重试，保留原对话。";
  if (!trigger) return adapter.definition.provider === "chatgpt"
    ? "已归档。无法唯一定位聊天操作，请展开侧边栏并确认当前聊天在列表中，保留原对话。"
    : "已归档。无法唯一定位原对话的操作菜单，保留原对话。";

  const findAction = () => {
    if (!unchanged()) return undefined;
    const menu = unique(document.querySelectorAll<HTMLElement>(menus), (element) =>
      !element.closest("article, [data-message-id]") && !element.querySelector(menus));
    if (!menu) return undefined;
    const controls = menu.querySelectorAll<HTMLElement>("[role='menuitem'], [role='option'], .t-dropdown__item, li, button");
    return unique(controls, (item) => deleteLabel.test(label(item)) && !item.matches(":disabled, [aria-disabled='true']") &&
      !item.querySelector("button, [role='menuitem'], [role='option']"));
  };
  // Radix opens on pointerdown. A click-only trigger needs a separate click.
  if (adapter.definition.provider === "chatgpt" || adapter.definition.provider === "grok") {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
    await waitFor(findAction, AbortSignal.timeout(350));
  }
  if (unchanged() && trigger.isConnected && trigger.getAttribute("aria-expanded") !== "true" &&
      ![...document.querySelectorAll<HTMLElement>(menus)].some(visible)) trigger.click();
  const action = await waitFor(findAction, AbortSignal.timeout(3000));
  if (!action || !unchanged()) return "已归档。没有找到当前对话的删除选项，保留原对话。";
  action.click();

  let reason = "未出现删除确认框";
  const confirm = await waitFor(() => {
    if (!unchanged()) { reason = "页面内容或会话已变化"; return undefined; }
    const candidates = [...document.querySelectorAll<HTMLElement>(dialogs)].filter(element =>
      visible(element) && !element.closest("article, [data-message-id], [data-message-author-role]"));
    const inner = candidates.filter(element => !candidates.some(other => other !== element && element.contains(other)));
    if (!inner.length) return undefined;
    if (inner.length !== 1 || candidates.some(d => bulkLabel.test(d.textContent ?? "") || bulkLabel.test(label(d)))) {
      reason = "存在多个弹窗或批量操作提示";
      return undefined;
    }
    const dialog = inner[0]!;
    const controls = dialog.querySelectorAll<HTMLElement>("button:not(:disabled):not([aria-disabled='true']), [role='button']:not([disabled]):not([aria-disabled='true'])");
    if (!dialogLabel.test(dialog.textContent ?? "") && !dialogLabel.test(label(dialog))) {
      reason = "弹窗未明确指向单条对话";
      return undefined;
    }
    if (!unique(controls, button => cancelLabel.test(label(button)))) {
      reason = "无法唯一识别取消按钮";
      return undefined;
    }
    reason = "无法唯一识别删除按钮";
    return unique(controls, button => confirmLabel.test(label(button)));
  }, AbortSignal.timeout(adapter.definition.provider === "chatgpt" ? 5000 : 2500));
  if (!confirm || !unchanged()) return "已归档。" + reason + "，未提交删除，请检查原站。";
  onDelete?.("submitted");
  confirm.click();

  const source = new URL(sourceHref);
  const removed = await waitFor(() => location.href !== sourceHref && !adapter.getSessionId() &&
    ![...document.querySelectorAll<HTMLAnchorElement>("a[href]")].some((link) =>
      sourceLink(link, source, adapter.definition.provider === "chatgpt") && visible(link)) ? true : undefined,
    AbortSignal.timeout(5000));
  if (removed) onDelete?.("removed");
  return removed ? "已完整归档，原站已退出该对话。" : "已提交删除，原站未返回可验证的结果，请检查对话列表。";
}
