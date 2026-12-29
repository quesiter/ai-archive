import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { describe, expect, it, vi } from "vitest";
vi.mock("../src/services/auth.js", () => ({
  WEB_SESSION_MAX_AGE: 90 * 86400,
  authenticateWebSession: async (_token: string, renew: (expiry: Date) => void) => {
    renew(new Date(Date.now() + 90 * 86400000));
    return { id: "admin", username: "admin" };
  },
  authenticateDevice: vi.fn(),
}));
import { requireWebUser, setWebSessionCookie } from "../src/http.js";
describe("persistent authentication cookie", () => {
  it("persists initial and renewed sessions with HttpOnly, Lax and a 90-day Max-Age", async () => {
    const app = Fastify();
    await app.register(cookie);
    app.get("/login", async (_request, reply) => {
      setWebSessionCookie(reply, "test-token", new Date(Date.now() + 90 * 86400000));
      return { ok: true };
    });
    app.get("/me", async (request, reply) => requireWebUser(request, reply));
    try {
      for (const url of ["/login", "/me"]) {
        const response = await app.inject({ url, headers: { cookie: "chatarchive_session=test-token" } });
        expect(response.statusCode).toBe(200);
        expect(response.headers["set-cookie"]).toContain("chatarchive_session=test-token");
        expect(response.headers["set-cookie"]).toContain("Max-Age=7776000");
        expect(response.headers["set-cookie"]).toContain("HttpOnly");
        expect(response.headers["set-cookie"]).toContain("SameSite=Lax");
        expect(response.headers["set-cookie"]).toContain("Expires=");
      }
    } finally { await app.close(); }
  });
});


describe("read-only archive tokens", () => {
  it("limits tokens to archive reads even when a browser session is also present", async () => {
    const app = Fastify();
    await app.register(cookie);
    const {db} = await import("../src/db.js");
    const lookup = vi.fn().mockResolvedValue([{ userId: "owner", username: "reader", tokenId: "reader-key" }]);
    const select = vi.spyOn(db, "select").mockReturnValue({
      from: () => ({ innerJoin: () => ({ where: () => ({ limit: lookup }) }) }),
    } as never);
    const update = vi.spyOn(db, "update").mockReturnValue({
      set: () => ({ where: async () => [] }),
    } as never);
    for (const url of ["/api/v1/conversations","/api/v1/tasks","/api/v1/access-tokens"]) {
      app.get(url, async (request,reply) => requireWebUser(request,reply));
    }
    app.post("/api/v1/search/rebuild", async (request,reply) => requireWebUser(request,reply));
    const headers = { authorization:"Bearer chatarchive_ro_sample", cookie:"chatarchive_session=valid" };
    try {
      expect((await app.inject({url:"/api/v1/conversations",headers})).json()).toEqual({id:"owner",username:"reader",displayName:null,role:"member"});
      for (const url of ["/api/v1/tasks","/api/v1/access-tokens"]) {
        expect((await app.inject({url,headers})).statusCode).toBe(403);
      }
      expect((await app.inject({url:"/api/v1/search/rebuild",method:"POST",headers})).statusCode).toBe(403);
      expect(lookup).toHaveBeenCalledOnce();
      lookup.mockResolvedValue([{ username: "reader", tokenId: "reader-key" }]);
      expect((await app.inject({url:"/api/v1/conversations",headers})).statusCode).toBe(401);
      lookup.mockResolvedValue([]);
      expect((await app.inject({url:"/api/v1/conversations",headers})).statusCode).toBe(401);
    } finally {
      select.mockRestore();
      update.mockRestore();
      await app.close();
    }
  });
});
