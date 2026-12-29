import { describe, expect, it } from "vitest";
import {
  decryptPayloadJson,
  encryptPayloadJson,
  hmacSha256Hex,
} from "../src/services/crypto.js";
import { buildHmacCanonicalString } from "../src/services/access-tokens.js";
import { extractCodeRefsFromMessages } from "../src/services/code-refs.js";

describe("V2.7 evolution server primitives", () => {
  it("encrypts and decrypts MCP payload JSON with HKDF + AES-256-GCM", () => {
    const secret = "super-secret-signing-key-123456";
    const payload = { ok: true, items: [{ id: "1", title: "测试会话" }] };
    const envelope = encryptPayloadJson(secret, payload);
    expect(envelope.v).toBe(1);
    expect(decryptPayloadJson(secret, envelope)).toEqual(payload);
    expect(() => decryptPayloadJson("wrong-secret", envelope)).toThrow();
  });

  it("produces deterministic HMAC-SHA256 canonical strings", () => {
    const canonical = buildHmacCanonicalString({
      method: "get",
      url: "/api/v1/search/messages?q=auth",
      timestamp: "1796600000000",
      nonce: "nonce-12345678",
      bodyText: "",
    });
    const sig1 = hmacSha256Hex("secret-abc", canonical);
    const sig2 = hmacSha256Hex("secret-abc", canonical);
    expect(sig1).toBe(sig2);
    expect(sig1).toHaveLength(64);
  });

  it("extracts and normalizes coding agent file paths from tool calls and messages", () => {
    const refs = extractCodeRefsFromMessages("/workspace/ChatArchive", [
      {
        externalMessageId: "m1",
        role: "assistant",
        segments: [
          {
            type: "tool_call",
            toolName: "edit_file",
            content: JSON.stringify({ TargetFile: "/workspace/ChatArchive/apps/server/src/http.ts" }),
          },
          {
            type: "text",
            content: "已更新 apps/server/src/routes/projects.ts 中的接口定义。",
          },
        ],
      },
    ]);

    expect(refs.some((r) => r.filePath === "apps/server/src/http.ts" && r.action === "edit")).toBe(true);
    expect(refs.some((r) => r.filePath === "apps/server/src/routes/projects.ts")).toBe(true);
  });
});
