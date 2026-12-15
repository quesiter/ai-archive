import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeTabState, PAGE_RECONNECT_MESSAGE } from "../lib/current-tab";

const query = vi.fn();
const contains = vi.fn();
const sendMessage = vi.fn();

beforeEach(() => {
  query.mockReset().mockResolvedValue([{ id: 12, url: "https://chatgpt.com/c/test" }]);
  sendMessage.mockReset();
  contains.mockReset().mockResolvedValue(true);
  vi.stubGlobal("browser", { tabs: { query, sendMessage }, permissions: { contains } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("current page connection", () => {
  it("bounds a stalled response and can reconnect on the next check", async () => {
    vi.useFakeTimers();
    sendMessage.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce({ supported: true, sessionId: "new" });
    const pending = activeTabState();
    await vi.advanceTimersByTimeAsync(4000);
    expect(await pending).toMatchObject({ connectionError: PAGE_RECONNECT_MESSAGE });
    expect(await activeTabState()).toMatchObject({ sessionId: "new" });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("discards a response from a different conversation", async () => {
    sendMessage.mockResolvedValue({ supported: true, sessionId: "old", pageUrl: "https://chatgpt.com/c/old" });
    const result = await activeTabState();
    expect(result.connectionError).toBe(PAGE_RECONNECT_MESSAGE);
    expect(result.sessionId).toBeUndefined();
    expect(sendMessage).toHaveBeenCalledWith(12, { type: "getContentState" }, { frameId: 0 });
  });
  it("keeps a supported site recognizable when its content script has disconnected", async () => {
    sendMessage.mockRejectedValue(new Error("Receiving end does not exist"));
    expect(await activeTabState()).toMatchObject({ tabId: 12, supported: true, connectionError: PAGE_RECONNECT_MESSAGE });
  });
  it("requires a real response rather than treating an empty reply as a connected page", async () => {
    sendMessage.mockResolvedValue(undefined);
    expect(await activeTabState()).toMatchObject({ supported: true, connectionError: PAGE_RECONNECT_MESSAGE });
  });
  it("preserves the session returned by a connected page", async () => {
    sendMessage.mockResolvedValue({ supported: true, provider: "chatgpt", sessionId: "test" });
    expect(await activeTabState()).toEqual({ tabId: 12, hostname: "chatgpt.com", supported: true, siteAuthorized: true, provider: "chatgpt", sessionId: "test" });
  });
  it("shows missing authorization before attempting to contact a content script", async () => {
    contains.mockResolvedValue(false);
    expect(await activeTabState()).toMatchObject({ supported: true, siteAuthorized: false });
    expect(sendMessage).not.toHaveBeenCalled();
  });
  it("does not suggest reconnecting unsupported sites", async () => {
    query.mockResolvedValue([{ id: 12, url: "https://example.com/" }]);
    sendMessage.mockRejectedValue(new Error("Receiving end does not exist"));
    expect(await activeTabState()).toEqual({ tabId: 12, hostname: "example.com", supported: false });
  });
});
