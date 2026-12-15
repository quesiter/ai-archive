import { describe, expect, it } from "vitest";
import { bearerToken, isAllowedWebMutation } from "../src/http.js";
import { buildApp } from "../src/app.js";

describe("HTTP request security", () => {
  it("allows both packaged extensions to pair and rejects unrelated extensions", async () => {
    const app = await buildApp();
    try {
      for (const id of ["daolmhnfgimkgnnadojnmhkkjdolplfi", "dingehbjbnhdplhkmhpidpkdaffmklkj", "a".repeat(32)]) {
        const origin = `chrome-extension://${id}`;
        const response = await app.inject({
          method: "OPTIONS", url: "/api/v1/devices/claim",
          headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
        });
        if (id === "a".repeat(32)) {
          expect(response.statusCode).toBe(403);
          expect(response.headers["access-control-allow-origin"]).toBeUndefined();
        } else {
          expect(response.statusCode).toBe(204);
          expect(response.headers["access-control-allow-origin"]).toBe(origin);
        }
      }
    } finally {
      await app.close();
    }
  });

  it("requires an exact same-origin signal for cookie-authenticated writes", () => {
    expect(isAllowedWebMutation({ method: "POST" })).toBe(false);
    expect(isAllowedWebMutation({ method: "POST", origin: "null", referer: "http://localhost:5173/" })).toBe(false);
    expect(
      isAllowedWebMutation({
        method: "POST",
        origin: "https://attacker.example",
        secFetchSite: "cross-site",
      }),
    ).toBe(false);
    expect(
      isAllowedWebMutation({ method: "POST", origin: "http://localhost:5173" }),
    ).toBe(true);
    expect(
      isAllowedWebMutation({
        method: "DELETE",
        referer: "http://localhost:5173/conversations/123",
      }),
    ).toBe(true);
    expect(isAllowedWebMutation({ method: "GET" })).toBe(true);
  });

  it("parses Bearer tokens case-insensitively without accepting extra values", () => {
    const request = (authorization: string) =>
      ({ headers: { authorization } }) as Parameters<typeof bearerToken>[0];
    expect(bearerToken(request("bearer abc-123"))).toBe("abc-123");
    expect(bearerToken(request("Bearer first,second"))).toBeUndefined();
    expect(bearerToken(request("Basic abc-123"))).toBeUndefined();
  });

  it("adds browser hardening headers and prevents API caching", async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({ method: "GET", url: "/api/v1/not-found" });
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["permissions-policy"]).toContain("camera=()");
      expect(response.headers["cross-origin-opener-policy"]).toBe("same-origin");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["content-security-policy"]).toContain("base-uri 'none'");
    } finally {
      await app.close();
    }
  });
});
