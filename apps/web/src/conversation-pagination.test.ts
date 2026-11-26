import { conversationArchiveHref } from "./conversation-archive.js";
import { searchPattern } from "./search-text.js";
import { describe, expect, it } from "vitest";
import { conversationMessageQuery, conversationPageSearch, messageTargetOrdinal, conversationTargetInEvidence } from "./conversation-pagination.js";

describe("bounded conversation windows", () => {
  it("requests only the matched message window for a search link", () => {
    expect(Object.fromEntries(new URLSearchParams(conversationMessageQuery("", "#message-1537"))))
      .toEqual({ messageView: "transcript", messageLimit: "50", messageOffset: "0", messageOrdinal: "1537" });
  });

  it("keeps a browsed window in the URL and leaves unrelated parameters intact", () => {
    const search = conversationPageSearch("?revisionId=old&q=needle", 100);
    expect(new URLSearchParams(search).get("revisionId")).toBeNull();
    expect(new URLSearchParams(search).get("q")).toBe("needle");
    expect(Object.fromEntries(new URLSearchParams(conversationMessageQuery(search, ""))))
      .toEqual({ messageView: "transcript", messageLimit: "50", messageOffset: "100" });
  });

  it.each(["-1", "1.5", "NaN", "Infinity", "9007199254740992"])("rejects an invalid window offset %s", offset => {
    expect(new URLSearchParams(conversationMessageQuery(`?messageOffset=${offset}`, "")).get("messageOffset")).toBe("0");
  });

  it("accepts ordinal zero and ignores non-message or unsafe anchors", () => {
    expect(messageTargetOrdinal("#message-0")).toBe(0);
    expect(messageTargetOrdinal("#subagents")).toBeUndefined();
    expect(messageTargetOrdinal("#message-9007199254740992")).toBeUndefined();
    expect(new URLSearchParams(conversationMessageQuery("", "#subagents")).has("messageOrdinal")).toBe(false);
  });
});


describe("search targets in historical observations", () => {
  const messages = [{ ordinal: 0, storedOrdinal: 1537, segments: [{ content: "Current answer" }] }];

  it("preserves the literal search text alongside the stored ordinal link", () => {
    expect(conversationArchiveHref("conversation", { messageOrdinal: 1537, reason: "正文命中" }, "a%b + 中文"))
      .toBe("/conversations/conversation?q=a%25b+%2B+%E4%B8%AD%E6%96%87#message-1537");
    expect(conversationArchiveHref("conversation", { reason: "标题命中" }, "title"))
      .toBe("/conversations/conversation");
  });

  it("loads evidence when the matching chunk belongs to a variant of the current message", () => {
    expect(conversationTargetInEvidence(messages, 1537, "historical answer")).toBe(true);
    expect(conversationTargetInEvidence(messages, 1537, "CURRENT answer")).toBe(false);
    expect(conversationTargetInEvidence(messages, 1537, "")).toBe(false);
    expect(conversationTargetInEvidence(messages, 1500, "")).toBe(true);
    expect(conversationTargetInEvidence(messages, undefined, "query")).toBe(false);
  });
});


describe("message search deep links", () => {
  it("opens the exact evidence observation when multiple variants share a stored ordinal", () => {
    expect(conversationArchiveHref("c", { source: "evidence", messageOrdinal: 8, evidenceOffset: 59 }, "词"))
      .toBe("/conversations/c?evidence=59&q=%E8%AF%8D#evidence-59");
  });

  it("addresses reviewed presentation order including position zero and clears that target when paging", () => {
    expect(conversationArchiveHref("c", { messageOrdinal: 8, presentationOrdinal: 0 })).toBe("/conversations/c?presentation=0#presented-0");
    expect(new URLSearchParams(conversationMessageQuery("?presentation=0", "#presented-0")).get("presentationOrdinal")).toBe("0");
    expect(conversationPageSearch("?presentation=0", 50)).toBe("?messageOffset=50");
  });

  it("highlights literal punctuation, disjoint words and server-supplied Chinese terms", () => {
    const expression = searchPattern("a+b 编程", ["程序"]);
    expect([...("A+B 和程序都与编程相关").matchAll(expression!)].map(match => match[0])).toEqual(["A+B", "程序", "编程"]);
    expect(searchPattern(" ")).toBeNull();
  });
});
