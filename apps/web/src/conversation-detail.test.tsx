import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { ConversationDetailResponse } from "./api-types.js";
import { ConversationDetail } from "./pages/conversation-detail.js";

const fixture = vi.hoisted(() => ({ detail: null as ConversationDetailResponse | null }));
vi.mock("./shared-ui.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./shared-ui.js")>();
  return { ...actual, useLoad: (_loader: unknown, dependencies: unknown[] = []) => ({
    data: dependencies.length === 2 ? fixture.detail : dependencies.length === 0 ? [] : null,
    error: "", loading: false, reload: vi.fn(),
  }) };
});

function detail(): ConversationDetailResponse {
  return {
    conversation: { id: "conversation", provider: "codex", externalSessionId: "source", title: "Long archive", updatedAt: "2026-11-01T00:00:00Z" },
    projectAssignment: null, tags: [],
    selectedRevision: {
      id: "revision", messageCount: 2500, completeness: "complete", capturedAt: "2026-11-01T00:00:00Z", captureMode: "full", adapterVersion: "test",
    },
    messages: Array.from({ length: 50 }, (_, index) => ({ id: String(index), ordinal: 100 + index, role: "assistant", segments: [{ type: "text", content: `Window message ${index}` }] })),
    messagePagination: { total: 2500, offset: 100, limit: 50, hasMore: true },
  };
}

function render() {
  return renderToStaticMarkup(<MemoryRouter initialEntries={["/conversations/conversation?messageOffset=100"]}>
    <Routes><Route path="/conversations/:id" element={<ConversationDetail />} /></Routes>
  </MemoryRouter>);
}

describe("paged archive presentation", () => {
  it("shows the full archive count while rendering only the loaded page", () => {
    fixture.detail = detail();
    const html = render();
    expect((html.match(/<article id="message-/g) ?? []).length).toBe(50);
    expect(html).toContain("累计消息</span><strong>2500 条");
    expect(html).toContain("第 101-150 条，共 2500 条");
    expect(html).toContain('id="message-149"');
    expect(html).not.toContain('id="message-150"');
    expect(html).toContain("展开后分批读取");
  });

  it("keeps tool messages addressable when their process body is folded", () => {
    fixture.detail = detail();
    fixture.detail.messages[0]!.role = "tool";
    const html = render();
    expect(html).toContain('<details id="message-100" class="tool-details hidden-process"');
  });

  it("counts only bodies in the pager and keeps a long process range collapsed without rendering its individual messages", () => {
    fixture.detail = detail();
    fixture.detail.messages = fixture.detail.messages.slice(0, 2);
    fixture.detail.messagePagination = { total: 52, offset: 50, limit: 50, hasMore: false };
    fixture.detail.processRanges = [{ first: 102, last: 41000 }];
    const html = render();
    expect(html).toContain("正文分段（共 2500 条原始消息） 第 51-52 条，共 52 条");
    expect(html).toContain("消息 #102–#41000");
    expect(html).not.toContain('id="message-103"');
    expect(html.match(/<article id="message-/g)).toHaveLength(2);
    fixture.detail.messagePagination = { total: 0, offset: 0, limit: 50, hasMore: false };
    fixture.detail.messages = [];
    expect(render()).toContain("共 0 条正文分段（共 2500 条原始消息）");
  });

  it("folds each adjacent Codex run once while retaining individual stored anchors and the page total", () => {
    fixture.detail = detail();
    for (const i of [0, 1, 2, 4, 5]) fixture.detail.messages[i]!.role = i === 1 ? "system" : "tool";
    fixture.detail.messages[1]!.storedOrdinal = 99;
    const html = render();
    expect(html.match(/class="tool-details tool-chain"/g)).toHaveLength(2);
    expect(html).toContain("Codex 工具链 · 3 条");
    expect(html).toContain("消息 #100–#102");
    expect(html).toContain('id="message-99"');
    expect(html).toContain("消息 #104–#105");
    expect(html).toContain("第 101-150 条，共 2500 条");
    fixture.detail.conversation.provider = "openclaw";
    expect(render()).not.toContain('class="tool-details tool-chain"');
  });
});
