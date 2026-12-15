// @vitest-environment jsdom
import { expect, it } from "vitest";
import { afterAttempt, pauseQueue, queueTarget } from "../lib/cleanup-queue";

it.each([
  ["chatgpt.com/g/example/c/abc", "chatgpt:abc"],
  ["gemini.google.com/u/0/app/abc", "gemini:abc"],
  ["yuanbao.tencent.com/chat/bot/abc", "yuanbao:bot/abc"],
  ["grok.com/chat/abc", "grok:abc"],
  ["grok.com/c/abc", "grok:abc"],
])("binds only the exact conversation on %s", (path, key) => {
  expect(queueTarget("https://" + path + "/?q=ignore#fragment")).toMatchObject({ key, url: "https://" + path });
});

it.each(["http://chatgpt.com/c/abc", "https://chatgpt.com.evil.org/c/abc",
  "https://grok.com:9000/c/abc", "https://chatgpt.com/share/abc", "https://chatgpt.com/c/abc/more",
  "https://gemini.google.com/app/", "https://grok.com/c/a%2Fb", "https://me@grok.com/c/abc",
  "https://yuanbao.tencent.com/chat/bot", "javascript:alert()"])("rejects %s", url => {
  expect(queueTarget(url)).toBeUndefined();
});

it("spaces attempts and stops for longer site cooldowns", () => {
  const next = afterAttempt(1, ["a"], 0, 0).next;
  expect(next).toBeGreaterThanOrEqual(30000);
  expect(next).toBeLessThanOrEqual(60000);
  expect(afterAttempt(10, ["b"], 0, 0)).toEqual({ next: 300000, count: 0, remaining: ["b"] });
  expect(pauseQueue("limit", 30000).pauseMs).toBe(300000);
  expect(afterAttempt(10, ["b"], pauseQueue("limit", 7200000).pauseMs, 0).next).toBe(7200000);
});

it("paces ChatGPT separately and respects longer retry instructions", () => {
  expect(afterAttempt(1, [], 0, 0, true).next).toBe(90000);
  expect(afterAttempt(5, [], 0, 0, true)).toMatchObject({ next: 300000, count: 0 });
  expect(afterAttempt(1, [], 300000, 0, true).next).toBe(900000);
  expect(afterAttempt(1, [], 1800000, 0, true).next).toBe(1800000);
});
