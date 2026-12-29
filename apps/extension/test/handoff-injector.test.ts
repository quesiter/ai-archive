// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { injectTextIntoChatInput } from "../lib/context-injector";
import { buildContextCapsule } from "../lib/handoff";

describe("extension handoff & context injector", () => {
  it("builds bounded context capsule from messages", () => {
    const capsule = buildContextCapsule({
      title: "鉴权方案讨论",
      provider: "chatgpt",
      messages: [
        { role: "user", segments: [{ type: "text", content: "我们用 HMAC 还是 Bearer？" }] },
        { role: "assistant", segments: [{ type: "text", content: "建议 HMAC-SHA256 + AES-256-GCM。" }] },
      ],
    });
    expect(capsule.provider).toBe("chatgpt");
    expect(capsule.messageCount).toBe(2);
    expect(capsule.formattedPrompt).toContain("鉴权方案讨论");
    expect(capsule.formattedPrompt).toContain("HMAC-SHA256");
  });

  it("injects text into textarea chat input and dispatches input events", async () => {
    document.body.innerHTML = `<textarea id="prompt-textarea"></textarea>`;
    const textarea = document.getElementById("prompt-textarea") as HTMLTextAreaElement;
    let inputFired = false;
    textarea.addEventListener("input", () => {
      inputFired = true;
    });

    const result = await injectTextIntoChatInput("Hello ChatArchive", {
      doc: document,
      provider: "chatgpt",
      copyFallback: false,
    });
    expect(result).toEqual({ ok: true, method: "injected" });
    expect(textarea.value).toBe("Hello ChatArchive");
    expect(inputFired).toBe(true);
  });
});
