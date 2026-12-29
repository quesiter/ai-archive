import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { APP_VERSION } from "../src/version.js";
import { redactReadOnlyResponseForCloud } from "../src/services/access-tokens.js";

vi.mock("../src/services/operation-log.js", () => ({ writeOperationLog: async () => {} }));
vi.mock("../src/services/access-tokens.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/services/access-tokens.js")>(),
  redactReadOnlyResponseForCloud: vi.fn(async () => ({ text: "[masked]" })),
}));

describe("read-only response protection", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  beforeAll(async () => {
    app = await buildApp();
    app.get<{ Params: { mode: string } }>("/protected/:mode", async request => {
      const { mode } = request.params;
      request.readOnlyAccess = {
        user: { id: "test", role: "admin", username: "test", displayName: null },
        tokenId: "test", tokenName: "reader", keyId: null, allowedProjectIds: null,
        signingSecret: mode === "encrypted" ? "sample-key" : null,
        encryptionEnabled: mode === "encrypted" || mode === "missing-key",
      };
      return mode === "text" ? "private content" : { text: "private content" };
    });
  });
  afterAll(async () => { await app.close(); });

  it.each(["text", "missing-key", "redaction-error"])("withholds the payload on %s", async mode => {
    if (mode === "redaction-error") vi.mocked(redactReadOnlyResponseForCloud).mockRejectedValueOnce(new Error("private content"));
    const response = await app.inject({ url: "/protected/" + mode });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("private content");
    expect(response.headers["x-chatarchive-enc"]).toBeUndefined();
  });

  it("only emits protected content on success", async () => {
    expect((await app.inject({ url: "/protected/masked" })).json()).toEqual({ text: "[masked]" });
    const encrypted = await app.inject({ url: "/protected/encrypted" });
    expect(encrypted.statusCode).toBe(200);
    expect(encrypted.headers["x-chatarchive-version"]).toBe(APP_VERSION);
    expect(encrypted.headers["x-chatarchive-enc"]).toBe("aes-256-gcm-v1");
    expect(encrypted.body).not.toContain("[masked]");
  });
});
