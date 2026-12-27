// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invalidateLoads } from "./load-cache.js";
import { Conversations } from "./pages/conversations.js";
import { ConversationDetail } from "./pages/conversation-detail.js";
import { revealMessage } from "./use-message-highlight.js";
import { measuredProgress } from "./shared-ui.js";
import { CodeBlock } from "./transcript-markdown.js";

let root: Root;
const row = { id: "example", provider: "chatgpt", externalSessionId: "session", title: "示例", updatedAt: "2026-01-01T12:00:00Z" };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invalidateLoads();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  vi.stubGlobal("fetch", async (url: string) => {
    const { pathname, searchParams } = new URL(url, "http://localhost");
    if (pathname.endsWith("/provider-counts")) return Response.json([{ provider: "chatgpt", count: 900 }]);
    if (pathname.endsWith("/conversations")) return Response.json({
      items: [row], pagination: { limit: 20, total: 21, offset: Number(searchParams.get("offset")), hasMore: false },
    });
    if (pathname.endsWith("/example")) return Response.json({ conversation: row, messages: [], tags: [], revisions: [] });
    return Response.json([]);
  });
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("returns from a detail to the filtered page and focused row, independent of the archive total", async () => {
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/conversations?q=示例&limit=20&offset=20"]}>
      <Routes>
        <Route path="/conversations" element={<Conversations />} />
        <Route path="/conversations/:id" element={<ConversationDetail />} />
      </Routes>
    </MemoryRouter>,
  ));
  await act(async () => document.querySelector<HTMLAnchorElement>(".conversation-main-link")!.click());
  await act(async () => document.querySelector<HTMLAnchorElement>(".back-link")!.click());
  expect(document.activeElement?.id).toBe("conversation-row-example");
  expect(document.querySelector<HTMLInputElement>("#conversation-search")?.value).toBe("示例");
  expect(document.querySelector(".pager-jump input")).toMatchObject({ max: "2", placeholder: "2" });
});

it("keeps the transcript through a failed page turn and focuses the requested page after retry", async () => {
  let finish!: (response: Response) => void;
  let fail = true;
  vi.stubGlobal("fetch", async (url: string) => {
    const { pathname, searchParams } = new URL(url, "http://localhost");
    if (!pathname.endsWith("/example")) return Response.json([]);
    const offset = Number(searchParams.get("messageOffset"));
    if (offset && fail) return new Promise<Response>(resolve => { finish = resolve; });
    return Response.json({ conversation: row, tags: [], revisions: [],
      messages: [{ id: String(offset), ordinal: offset, role: "user", segments: [{ type: "text", content: offset ? "后续正文" : "原页正文" }] }],
      messagePagination: { total: 51, limit: 50, offset, hasMore: !offset } });
  });
  await act(async () => root.render(<MemoryRouter initialEntries={["/conversations/example"]}>
    <Routes><Route path="/conversations/:id" element={<ConversationDetail />} /></Routes>
  </MemoryRouter>));
  const button = (text: string) => [...document.querySelectorAll("button")].filter(node => node.textContent?.trim() === text).at(-1)!;
  await act(async () => button("下一页").click());
  expect(document.querySelector('.transcript[aria-busy="true"]')?.textContent).toContain("原页正文");
  await act(async () => finish(Response.json({ error: "服务暂不可用" }, { status: 503 })));
  expect(document.body.textContent).toContain("翻页失败");
  expect(document.body.textContent).toContain("原页正文");
  fail = false;
  await act(async () => button("重新加载会话").click());
  expect(document.activeElement).toBe(document.querySelector(".transcript"));
  expect(document.activeElement?.textContent).toContain("后续正文");
});

it("preserves the entire keyboard-scrollable code block when limiting highlight nodes", async () => {
  const code = "const x = 42;\n".repeat(1800) + "// 末尾";
  await act(async () => root.render(<CodeBlock language="javascript" code={code} />));
  const pre = document.querySelector("pre")!;
  expect(pre.tabIndex).toBe(0);
  expect(pre.textContent).toBe(code);
  expect(pre.querySelectorAll("span").length).toBeLessThanOrEqual(1500);
});

it("distinguishes indeterminate, partial and completed work", () => {
  expect(measuredProgress("running", 1, 0)).toBeUndefined();
  expect(measuredProgress("failed", 3, 10)).toBe(30);
  expect(measuredProgress("completed", null, null)).toBe(100);
});

it("routes Codex drive and relative links only to this message's saved files and leaves missing links inert", async () => {
  const files = ["旧报告.md", "报告.html", "图.png", "测算.xlsx"].map((filename, i) => ({
    id: "file-" + i, filename, digest: "a".repeat(64), size: 12, messageKey: "codex:answer",
    previewType: i === 2 ? "image/png" : null,
  }));
  const content = [
    "[旧版](outputs/旧报告.md)", "[网页](C:/Users/test/outputs/报告.html)", "![图](outputs/图.png)",
    "[漏采](outputs/未上传.md)", "[坏链接](javascript:alert(1))", "[来源](https://example.org/info.md)",
    ':codex-file-citation{path="F:/outputs/测算.xlsx" artifact_kind="workbook" purpose="output"}',
  ].join("\n\n");
  vi.stubGlobal("fetch", async (url: string) => url.endsWith("/attachments") ? Response.json(files) : Response.json({
    conversation: { ...row, provider: "codex" }, tags: [], revisions: [],
    messages: ["answer", "other"].map((id, ordinal) => ({ id, role: "assistant", ordinal, segments: [{ type: "text", content }] })),
    messagePagination: { total: 2, limit: 50, offset: 0, hasMore: false },
  }));
  await act(async () => root.render(<MemoryRouter initialEntries={["/conversations/example"]}>
    <Routes><Route path="/conversations/:id" element={<ConversationDetail />} /></Routes>
  </MemoryRouter>));
  await act(async () => { await import("react-markdown"); });
  const body = document.querySelector("#message-0")!;
  expect([...body.querySelectorAll(".archive-markdown a[download]")].map(a => a.getAttribute("href")))
    .toEqual(["/api/v1/attachments/file-0", "/api/v1/attachments/file-1", "/api/v1/attachments/file-3"]);
  expect(body.querySelector("img")?.getAttribute("src")).toBe("/api/v1/attachments/file-2?preview=1");
  expect(body.querySelector('a[href="https://example.org/info.md"]')).toBeTruthy();
  expect(body.textContent).toContain("原件未归档");
  expect(document.querySelector("#message-1 a[download]")).toBeNull();
  expect(document.querySelector('a[href*="outputs/"], a[href^="javascript:"], a[href^="C:"]')).toBeNull();
});

it("reveals the matching nested process without opening unrelated details", () => {
  const target = document.createElement("details");
  target.innerHTML = "<summary>过程</summary><details>其他</details><details><p>命中内容</p></details>";
  document.body.appendChild(target);
  revealMessage(target, "命中");
  expect(target.open).toBe(true);
  expect([...target.querySelectorAll("details")].map(d => d.open)).toEqual([false, true]);
});

it("opens only the matching process group from a search link and can collapse it again", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("fetch", async (url: string) => {
    if (!new URL(url, "http://localhost").pathname.endsWith("/example")) return Response.json([]);
    return Response.json({ conversation: row, tags: [], revisions: [],
      messages: [17, 18, 19, 20, 21].map(ordinal => ({
        id: String(ordinal), ordinal, role: ordinal === 19 ? "user" : ordinal % 2 ? "assistant" : "tool",
        segments: [{ type: ordinal === 19 ? "text" : "tool_status", content: "步骤" + ordinal }],
      })),
    });
  });
  await act(async () => root.render(<MemoryRouter initialEntries={["/conversations/example?q=步骤21#message-21"]}>
    <Routes><Route path="/conversations/:id" element={<ConversationDetail />} /></Routes>
  </MemoryRouter>));
  const groups = [...document.querySelectorAll<HTMLDetailsElement>(".process-chain")];
  expect(groups.map(group => group.open)).toEqual([false, true]);
  expect(groups[1]?.querySelectorAll("summary")).toHaveLength(1);
  await act(async () => groups[1]!.querySelector("summary")!.click());
  expect(groups[1]?.open).toBe(false);
});
