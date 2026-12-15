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

it("reveals the matching nested process without opening unrelated details", () => {
  const target = document.createElement("details");
  target.innerHTML = "<summary>过程</summary><details>其他</details><details><p>命中内容</p></details>";
  document.body.appendChild(target);
  revealMessage(target, "命中");
  expect(target.open).toBe(true);
  expect([...target.querySelectorAll("details")].map(d => d.open)).toEqual([false, true]);
});
