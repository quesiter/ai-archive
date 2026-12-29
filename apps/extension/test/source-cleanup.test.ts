// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CaptureSnapshotV1 } from "@chatarchive/contracts";
import type { AdapterRuntime } from "../lib/adapters/types";
import type { CaptureReceipt } from "../lib/capture-result";
import { sourceDeletionBlocker, deleteArchivedSource, observeMedia, unmatchedMedia } from "../lib/source-cleanup";

const snapshot = {
  completeness: { status: "complete" },
  messages: [{ role: "user", segments: [{ type: "text", content: "A question" }] }],
} as CaptureSnapshotV1;
const receipt: CaptureReceipt = {
  completeness: "complete", archiveCompleteness: "complete", messageCount: 1, archiveMessageCount: 1, revisionId: "revision",
};

function hasUnarchivedSourceMedia(adapter: AdapterRuntime, verified?: Map<string, number>) {
  return Boolean(unmatchedMedia(observeMedia(adapter), snapshot, verified));
}

describe("source cleanup archive checks", () => {
  it("does not treat a generated document link as a verified upload", () => {
    const generated = { ...snapshot, provider: "chatgpt", messages: [{ ordinal: 0, role: "assistant",
      segments: [{ type: "text", content: "[document](sandbox:/workspace/example.md)" }] }] } as CaptureSnapshotV1;
    expect(sourceDeletionBlocker(generated, receipt, false, true)).toContain("生成文件");
  });
  it("matches mixed query and product previews only with same-answer product evidence", () => {
    const row = document.createElement("article");
    row.dataset.messageId = "reply";
    row.innerHTML = [1, 2, 3].map(i => '<img src="https://images.openai.com/static-rsc-3/' + i + '">').join("");
    const adapter = { findMessageElements: () => [row] } as unknown as AdapterRuntime;
    const product = (ref: string) => '<AsyncImage ref="' + ref + '" fit="contain"/><Entity ref="' + ref +
      '" value="Example"/><Link url={' + ref + '.product_page.uri}>details</Link>';
    const segment = { type: "text", content: "" };
    const archived = { ...snapshot, provider: "chatgpt", sourceKind: "chatgpt_current_branch",
      messages: [{ externalMessageId: "reply", ordinal: 1, role: "assistant", segments: [segment] }],
    } as CaptureSnapshotV1;
    const mixed = '<AsyncImage query="first"/>' + product("turn12product0") + product("turn12product4");
    for (const invalid of [mixed.replace("product4.product_page", "product5.product_page"),
      mixed.replace('value="Example"', 'value=""'), mixed.replaceAll("product4", "product0")]) {
      segment.content = invalid;
      expect(unmatchedMedia(observeMedia(adapter), archived)).toContain("搜索配图");
    }
    segment.content = mixed;
    expect(unmatchedMedia(observeMedia(adapter), archived)).toBeUndefined();
    row.insertAdjacentHTML("beforeend", '<img alt="uploaded image" src="https://images.openai.com/static-rsc-3/upload">');
    expect(unmatchedMedia(observeMedia(adapter), archived)).toContain("附件");
  });

  it("binds a sibling picture to its single assistant turn", () => {
    const row = document.createElement("article");
    row.innerHTML = '<div data-message-author-role="assistant" data-message-id="a"></div><picture><img srcset="" src="data:image/png;base64,YQ=="></picture>';
    const collect = vi.fn(() => true);
    const adapter = { findMessageElements: () => [row] } as unknown as AdapterRuntime;
    expect(observeMedia(adapter, collect)).toEqual([]);
    expect(collect).toHaveBeenCalledWith("a", "data:image/png;base64,YQ==");
    row.querySelector("picture")!.insertAdjacentHTML("afterbegin", '<source srcset="/full.png">');
    expect(observeMedia(adapter, collect)[0]?.kind).toContain("原图未确认");
  });

  it("separates inline answer images from uploads and lazy previews", () => {
    const row = document.createElement("article");
    row.dataset.messageId = "a";
    row.dataset.messageAuthorRole = "assistant";
    row.innerHTML = '<img src="data:image/png;base64,YQ=="><img alt="uploaded image" src="data:image/png;base64,Yg=="><img data-src="/full" src="data:image/png;base64,Yw==">';
    const adapter = { findMessageElements: () => [row] } as unknown as AdapterRuntime;
    const collect = vi.fn(() => true);
    expect(observeMedia(adapter, collect)[0]?.count).toBe(2);
    expect(collect).toHaveBeenCalledExactlyOnceWith("a", "data:image/png;base64,YQ==");
    row.dataset.messageAuthorRole = "user";
    expect(observeMedia(adapter, collect)[0]?.count).toBe(3);
  });

  it("recognizes individual search images only within the number of archived queries", () => {
    const row = document.createElement("article");
    row.dataset.messageId = "a1";
    const adapter = { findMessageElements: () => [row] } as unknown as AdapterRuntime;
    const archived = { ...snapshot, provider: "chatgpt", sourceKind: "chatgpt_current_branch",
      messages: [{ externalMessageId: "a1", ordinal: 1, role: "assistant",
        segments: [{ type: "text", content: '<box><AsyncImage query="one" width="100%"/><AsyncImage query="two"/></box>' }] }],
    } as CaptureSnapshotV1;
    row.innerHTML = '<img src="https://images.openai.com/static-rsc-3/one"><img src="https://images.openai.com/static-rsc-3/two">';
    expect(unmatchedMedia(observeMedia(adapter), archived)).toBeUndefined();
    row.insertAdjacentHTML("beforeend", '<img src="https://images.openai.com/static-rsc-3/three">');
    expect(unmatchedMedia(observeMedia(adapter), archived)).toContain("搜索配图");
  });

  it.each([
    '<div data-testid="businesses-map-widget"><canvas></canvas></div>',
    '<div class="mapboxgl-map"><canvas class="mapboxgl-canvas"></canvas></div>',
    '<div data-testid="businesses-map-widget"><canvas></canvas><img alt="地点" src="https://example.com/place"><img src="data:image/png;base64,AA=="></div>',
    '<div class="maplibregl-map"><canvas class="maplibregl-canvas"></canvas><div class="maplibregl-marker"><img src="blob:marker"></div></div>',
  ])("requires both an identified map canvas and archived points on the same answer %s", markup => {
    const row = document.createElement("article");
    row.dataset.messageId = "a3";
    row.innerHTML = markup;
    const adapter = { findMessageElements: () => [row] } as unknown as AdapterRuntime;
    const archived = { ...snapshot, provider: "chatgpt", sourceKind: "chatgpt_current_branch",
      messages: [{ externalMessageId: "a3", ordinal: 3, role: "assistant",
        segments: [{ type: "text", content: '<MapWidgetV2 title="行程" points={[{"ref":"turn123business1"}]}/>' }] }],
    } as CaptureSnapshotV1;
    expect(unmatchedMedia(observeMedia(adapter), archived)).toBeUndefined();
    expect(unmatchedMedia(observeMedia(adapter), { ...archived, messages: [] })).toContain("地图画布");
    row.firstElementChild!.insertAdjacentHTML("beforeend", '<img alt="上传的图片" src="blob:upload">');
    expect(unmatchedMedia(observeMedia(adapter), archived)).toContain("图片（附件）");
    row.innerHTML = markup + '<img alt="其他图片" src="https://example.org/photo">';
    expect(unmatchedMedia(observeMedia(adapter), archived)).toContain("图片（网页资源）");
    row.innerHTML = markup + markup;
    expect(unmatchedMedia(observeMedia(adapter), archived)).toContain("地图画布");
    row.innerHTML = markup;
    row.insertAdjacentHTML("beforeend", "<canvas></canvas>");
    expect(unmatchedMedia(observeMedia(adapter), archived)).toContain("第 4 条消息的画布");
    row.innerHTML = markup + '<img alt="上传图片" src="blob:unknown">';
    expect(unmatchedMedia(observeMedia(adapter), archived)).toContain("图片");
  });

  it("matches search previews only to their native assistant message, even when a questionnaire is present", () => {
    const row = document.createElement("article");
    row.dataset.messageId = "a1";
    row.innerHTML = '<img src="https://images.openai.com/static-rsc-3/search" alt="Search result"><form><input type="radio"></form>';
    const adapter = { findMessageElements: () => [row] } as unknown as AdapterRuntime;
    const archived = { ...snapshot, provider: "chatgpt", sourceKind: "chatgpt_current_branch",
      messages: [{ externalMessageId: "a1", ordinal: 1, role: "assistant",
        segments: [{ type: "text", content: '<AsyncImageGroup query={["example"]} layout="carousel"/><radio-group/>' }] }],
    } as CaptureSnapshotV1;
    const observed = observeMedia(adapter);
    expect(unmatchedMedia(observed, archived)).toBeUndefined();
    expect(unmatchedMedia(observed, { ...archived, messages: [] })).toContain("搜索配图");
    expect(unmatchedMedia(observed, { ...archived, messages: [{ ...archived.messages[0]!, role: "user" }] })).toContain("搜索配图");
    row.insertAdjacentHTML("beforeend", '<img alt="上传的图片" src="blob:unknown">');
    expect(unmatchedMedia(observeMedia(adapter), archived)).toContain("第 2 条消息的图片");
    row.innerHTML = "<iframe></iframe>";
    expect(unmatchedMedia(observeMedia(adapter), archived, new Map([["a1", 1]]))).toContain("嵌入页面");
  });
  it("requires a complete current snapshot and its own complete persisted receipt", () => {
    expect(sourceDeletionBlocker(snapshot, receipt)).toBeUndefined();
    expect(sourceDeletionBlocker(snapshot)).toBeTruthy();
    expect(sourceDeletionBlocker(snapshot, { ...receipt, completeness: "partial", archiveMessageCount: 8 }))
      .toContain("本次采集 1 条，服务器累计归档 8 条");
    expect(sourceDeletionBlocker(snapshot, { ...receipt, archiveMessageCount: 8 })).toContain("数量不一致");
    expect(sourceDeletionBlocker(snapshot, { ...receipt, completeness: "partial" })).toBeTruthy();
    expect(sourceDeletionBlocker(snapshot, { ...receipt, archiveCompleteness: "partial" })).toBeTruthy();
    expect(sourceDeletionBlocker(snapshot, { ...receipt, archiveMessageCount: 0 })).toBeTruthy();
    expect(sourceDeletionBlocker(snapshot, { ...receipt, messageCount: 2 })).toBeTruthy();
    expect(sourceDeletionBlocker({ ...snapshot, completeness: { ...snapshot.completeness, status: "partial" } }, receipt)).toBeTruthy();
    const withAttachment = { ...snapshot, messages: [{ ...snapshot.messages[0]!, segments: [{ type: "text" as const, content: "[图片附件：原图未归档，请在原会话查看]" }] }] };
    expect(sourceDeletionBlocker(withAttachment, receipt)).toContain("原图未归档");
    expect(sourceDeletionBlocker(snapshot, receipt, true)).toContain("无法确认原件");
    expect(sourceDeletionBlocker(snapshot, { ...receipt, revisionId: "" })).toContain("版本号");
    expect(sourceDeletionBlocker(snapshot, { ...receipt, messageCount: 2 })).toContain("消息数");
    expect(sourceDeletionBlocker(snapshot)).toContain("回执");
  });

  it("detects media in message DOM even when the transcript has no attachment placeholder", () => {
    const message = document.createElement("article");
    message.innerHTML = '<img alt="所上传图片的预览图" src="/generated.jpeg">';
    const adapter = { findMessageElements: () => [message] } as unknown as AdapterRuntime;
    expect(hasUnarchivedSourceMedia(adapter)).toBe(true);
    message.replaceChildren();
    expect(hasUnarchivedSourceMedia(adapter)).toBe(false);
  });

  it("uses the capture adapter's ID and excludes citation icons without ignoring extra attachments", () => {
    const message = document.createElement("article");
    message.innerHTML = '<img src="/original.webp" alt="上传图片"><a href="/ref"><img src="https://www.google.com/s2/favicons?domain=example.com"></a>';
    const adapter = { findMessageElements: () => [message], getExternalMessageId: () => "u1" } as unknown as AdapterRuntime;
    const covered = new Map([["u1", 1]]);
    expect(hasUnarchivedSourceMedia(adapter)).toBe(true);
    expect(hasUnarchivedSourceMedia(adapter, covered)).toBe(false);
    expect(hasUnarchivedSourceMedia(adapter, new Map([["u2", 1]]))).toBe(true);
    message.insertAdjacentHTML("beforeend", '<img src="/other.webp" alt="上传图片">');
    expect(hasUnarchivedSourceMedia(adapter, covered)).toBe(true);
  });
});

describe("source cleanup site controls", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
    if (!globalThis.PointerEvent) vi.stubGlobal("PointerEvent", MouseEvent);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("refuses a shared list container even if it contains a single menu button", async () => {
    history.replaceState(null, "", "/c/target");
    document.body.innerHTML = '<aside><a href="/c/target">Same</a><a href="/c/other">Same</a><button aria-haspopup="menu">...</button></aside>';
    const open = vi.fn();
    document.querySelector("button")!.addEventListener("pointerdown", open);
    const adapter = { definition: { provider: "grok" } } as AdapterRuntime;
    expect(await deleteArchivedSource(adapter, location.href, () => true)).toContain("保留原对话");
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    '<li><a href="/c/target">Same</a><button aria-label="聊天操作"></button></li>'.repeat(2),
    '<li><a href="/c/target">Same</a><button aria-label="聊天操作"></button><button aria-label="聊天操作"></button></li>',
    '<li><a href="/c/target#content">Skip</a><button aria-haspopup="menu"></button></li>',
  ])("rejects ambiguous ChatGPT rows, actions and fragment-only links", async (markup) => {
    history.replaceState(null, "", "/c/target");
    document.body.innerHTML = `<nav>${markup}</nav>`;
    const open = vi.fn();
    document.querySelectorAll("button").forEach((button) => button.addEventListener("pointerdown", open));
    const adapter = { definition: { provider: "chatgpt" } } as AdapterRuntime;
    expect(await deleteArchivedSource(adapter, location.href, () => true)).toContain("保留原对话");
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["bulk", "navigated"])("does not submit a %s dialog", async (scenario) => {
    history.replaceState(null, "", "/app/target");
    document.body.innerHTML = '<button aria-label="打开对话操作菜单。">...</button>';
    const submit = vi.fn();
    document.querySelector("button")!.onclick = () => {
      const menu = document.createElement("div");
      menu.setAttribute("role", "menu");
      menu.innerHTML = '<button role="menuitem">删除</button>';
      document.body.append(menu);
      menu.onclick = () => {
        menu.remove();
        if (scenario === "navigated") history.replaceState(null, "", "/app/other");
        const dialog = document.createElement("dialog");
        dialog.open = true;
        dialog.innerHTML = '<h2>确认删除</h2><p>' + (scenario === "bulk" ? "删除全部聊天" : "删除对话") +
          '</p><button>取消</button><button id="submit">删除</button>';
        dialog.querySelector("#submit")!.addEventListener("click", submit);
        document.body.append(dialog);
      };
    };
    const adapter = { definition: { provider: "gemini" } } as AdapterRuntime;
    expect(await deleteArchivedSource(adapter, location.href, () => true)).toContain("请检查原站");
    expect(document.querySelector("#submit")).not.toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    ["grok", "/c/target", '<div><a href="/c/target">Target</a><button aria-label="More options" id="actions"></button></div>'],
    ["grok", "/c/target", '<a href="#content">Skip</a><li><a href="/c/target">Target</a><button aria-haspopup="menu" id="actions"></button></li>'],
    ["chatgpt", "/c/target", '<div role="listitem"><a href="/c/target">Target</a><button aria-haspopup="menu" id="actions"></button></div>'],
    ["chatgpt", "/c/target", '<a href="#content">跳转到内容</a><nav><li><div><a href="/c/target">Target</a><button aria-label="置顶聊天"></button><button aria-label="聊天操作" id="actions"></button></div></li><li><a href="/c/other">Target</a><button aria-label="聊天操作"></button></li></nav>'],
    ["gemini", "/app/target", '<button aria-label="打开对话操作菜单。" id="actions"></button>'],
    ["yuanbao", "/chat/account/target", '<div class="history-active" aria-label="Target"><span>Target</span><button aria-label="更多" id="actions"></button></div>'],
  ] as const)("selects only the current %s conversation and verifies the site route after submission", async (provider, path, markup) => {
    history.replaceState(null, "", path);
    document.title = "Target";
    document.body.innerHTML = `<aside><button aria-haspopup="menu" id="unrelated">Unrelated</button>${markup}</aside>`;
    const trigger = document.querySelector("#actions")!;
    const remove = vi.fn(() => {
      document.querySelector("aside")!.remove();
      history.replaceState(null, "", "/");
    });
    const unrelated = vi.fn();
    document.querySelector("#unrelated")!.addEventListener("click", unrelated);
    trigger.addEventListener(provider === "chatgpt" ? "pointerdown" : "click", () => {
      const menu = document.createElement("div");
      menu.setAttribute("role", "menu");
      menu.innerHTML = '<button role="menuitem">删除</button>';
      document.body.append(menu);
      menu.querySelector("button")!.addEventListener("click", () => {
        menu.remove();
        const dialog = document.createElement("div");
        dialog.setAttribute("role", "alertdialog");
        dialog.innerHTML = provider === "chatgpt"
          ? '<div aria-modal="true" aria-label="删除聊天？"><button>取消</button><button id="confirm">删除此聊天</button></div>'
          : '<h2>删除对话</h2><button>取消</button><button id="confirm">删除</button>';
        document.body.append(dialog);
        dialog.querySelector("#confirm")!.addEventListener("click", remove);
      });
    });

    const adapter = {
      definition: { provider }, getSessionId: () => location.pathname === path ? "target" : null,
    } as unknown as AdapterRuntime;
    expect(await deleteArchivedSource(adapter, location.href, () => false)).toContain("保留原对话");
    expect(remove).not.toHaveBeenCalled();
    expect(await deleteArchivedSource(adapter, location.href, () => true)).toBe("已完整归档，原站已退出该对话。");
    expect(remove).toHaveBeenCalledTimes(1);
    expect(unrelated).not.toHaveBeenCalled();
  });
});
