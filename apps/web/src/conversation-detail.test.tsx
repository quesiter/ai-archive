import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { ConversationDetailResponse } from "./api-types.js";
import { ConversationDetail } from "./pages/conversation-detail.js";

const fixture = vi.hoisted(() => ({ files: [] as unknown[], detail: null as ConversationDetailResponse | null }));
vi.mock("./shared-ui.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./shared-ui.js")>();
  return { ...actual, useLoad: (_loader: unknown, dependencies: unknown[] = []) => ({
    data: dependencies.length === 2 ? fixture.detail : dependencies.length === 0 ? [] :
      dependencies.length === 1 && String(dependencies[0]).endsWith("/attachments") ? fixture.files : null,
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
  it("shows one expandable row for consecutive AI and tool steps, retaining the original anchors and attachments", () => {
    fixture.detail = detail();
    fixture.detail.conversation.provider = "chatgpt";
    fixture.detail.messages = [
      { id: "ai1", ordinal: 17, role: "assistant", segments: [{ type: "reasoning", content: "确认范围" }] },
      { id: "tool1", ordinal: 18, storedOrdinal: 42, role: "tool", externalMessageId: "tool-file",
        segments: [{ type: "tool_status", content: "读取资料" }] },
      { id: "ai2", ordinal: 19, role: "assistant", segments: [
        { type: "reasoning", content: "比较结果" }, { type: "tool_status", content: "核对完成" },
      ] },
      { id: "reply", ordinal: 20, role: "assistant", segments: [
        { type: "text", content: "这是正文" }, { type: "reasoning", content: "单独折叠" },
      ] },
    ];
    fixture.files = [{ id: "saved-file", filename: "资料.txt", digest: "0".repeat(64), size: 16, messageKey: "tool-file" }];
    const html = render();
    fixture.files = [];
    const chain = html.match(/<details class="tool-details tool-chain process-chain">[\s\S]*?<\/details>/g);
    expect(chain).toHaveLength(1);
    expect(chain![0]).toContain("过程信息 · 3 条 · 4 段");
    expect(chain![0]).toContain("消息 #17–#19");
    expect(chain![0]).toMatch(/message-17.*确认范围.*message-42.*读取资料.*下载 资料.txt.*message-19.*比较结果.*核对完成/s);
    expect(chain![0]).not.toContain("inline-process");
    expect(chain![0]).not.toContain("这是正文");
    expect(html).toMatch(/message-20.*#20 · .*这是正文.*inline-process.*单独折叠/s);
  });

  it("does not merge through a user turn, ordinary text or an unloaded ordinal", () => {
    fixture.detail = detail();
    fixture.detail.conversation.provider = "openclaw";
    fixture.detail.messages = [1, 2, 3, 4, 5, 6, 8, 9, 10, 11].map(ordinal => ({
      id: String(ordinal), ordinal, role: ordinal === 3 ? "user" : "assistant",
      segments: [{ type: ordinal === 3 || ordinal === 10 ? "text" : "tool_status", content: "内容" + ordinal }],
    }));
    const html = render();
    expect(html.match(/class="tool-details tool-chain process-chain"/g)).toHaveLength(3);
    for (const range of ["#1–#2", "#4–#6", "#8–#9"]) expect(html).toContain("消息 " + range);
    expect(html.match(/class="tool-details inline-process"/g)).toHaveLength(1);
  });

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

it("distinguishes a generated file reference, a session copy and a linked server attachment", () => {
  fixture.detail = detail();
  const message = fixture.detail.messages[0]!;
  message.externalMessageId = "source-id";
  message.segments[0]!.content = ':chatgpt-content-reference{index="2"}[生成文件](sandbox:/workspace/scratch/a.png)';
  expect(render()).toContain("尚未关联原件");
  const file = { id: "file-id", filename: "俯视图.png", digest: "0".repeat(64), size: 128, previewType: "image/png" };
  fixture.files = [{ ...file, messageKey: null }];
  expect(render()).toContain("会话附件（1）");
  expect(render()).not.toContain("/api/v1/attachments/file-id");
  fixture.files = [{ ...file, messageKey: "source-id" }];
  const html = render();
  expect(html).toContain("/api/v1/attachments/file-id?preview=1");
  expect(html).toContain("下载 俯视图.png");
  expect(html).not.toContain("chatgpt-content-reference");
  expect(html).not.toContain("尚未关联原件");
  fixture.files = [];
});
