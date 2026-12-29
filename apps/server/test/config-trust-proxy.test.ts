import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "test");
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("production configuration", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_MASTER_KEY", Buffer.alloc(32, 1).toString("base64"));
    vi.stubEnv("APP_ORIGIN", "https://chatarchive.example.com");
    vi.stubEnv("DATABASE_URL", "postgres://app:test-only@postgres/chatarchive");
    vi.stubEnv("TRUST_PROXY", "127.0.0.1");
  });
  it.each(["true", "0.0.0.0/0", "127.0.0.1, ::/0"])("rejects unrestricted proxies %s", async value => {
    vi.stubEnv("TRUST_PROXY", value);
    await expect(import("../src/config.js")).rejects.toThrow(/TRUST_PROXY/);
  });
  it.each(["http://chatarchive.example.com", "ftp://localhost"])("rejects invalid origin %s", async value => {
    vi.stubEnv("APP_ORIGIN", value);
    await expect(import("../src/config.js")).rejects.toThrow(/APP_ORIGIN/);
  });
  it("rejects the sample database password without printing the connection string", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://app:replace-with-a-long-random-password@postgres/chatarchive");
    await expect(import("../src/config.js")).rejects.toThrow(/DATABASE_URL/);
    await expect(import("../src/config.js")).rejects.not.toThrow(/replace-with-a-long-random-password/);
  });
  it("rejects the default ChatArchive development database in production", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://chatarchive:chatarchive@localhost:5432/chatarchive");
    await expect(import("../src/config.js")).rejects.toThrow(/DATABASE_URL/);
  });
  it("accepts a specific proxy and keeps cookies secure", async () => {
    const { config } = await import("../src/config.js");
    expect(config.trustProxy).toBe("127.0.0.1");
    expect(config.cookieSecure).toBe(true);
  });
});

describe("trusted reverse proxy configuration", () => {
  it.each(["false", "true", "127.0.0.1", "10.0.0.0/8", "loopback, linklocal"])(
    "preserves explicit trusted proxy setting %s", async (value) => {
      vi.stubEnv("TRUST_PROXY", value);
      const { config } = await import("../src/config.js");
      expect(config.trustProxy).toBe(value === "true" ? true : value === "false" ? false : value);
    },
  );

  it.each(["0", "1", "2", "001"])("rejects unsafe hop-only setting %s with migration guidance", async (value) => {
    vi.stubEnv("TRUST_PROXY", value);
    await expect(import("../src/config.js")).rejects.toThrow(/explicit trusted proxy IP addresses\/CIDRs/);
  });
});
