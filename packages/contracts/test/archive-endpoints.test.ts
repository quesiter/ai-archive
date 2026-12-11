import { afterEach, describe, expect, it, vi } from "vitest";
import { archiveOrigins, archiveServerOrigin, fetchArchive } from "../src/archive-endpoints.js";

const direct = "https://chatarchive.gyee.tech:18447";
const relay = "https://chatarchiverelay.gyeetech.cn";
const retiredRelay = "https://chatarchiverelay.gyee.tech";
const cloudPath = "https://cuizhaoyang.com/_archive-relay";
const legacy = "https://ai-archive.cuizhaoyang.cn";
const healthy = () => Response.json({ ok: true });

afterEach(() => vi.unstubAllGlobals());

describe("archive entry failover", () => {
  it("prioritizes home access for the existing deployment and isolates custom servers", () => {
    for (const configured of [legacy, retiredRelay, "https://chatarchiverelay.cuizhaoyang.com", direct, relay, cloudPath, cloudPath + "/"]) {
      expect(archiveOrigins(configured)).toEqual([direct, relay]);
    }
    expect(archiveOrigins("https://archive.invalid")).toEqual(["https://archive.invalid"]);
    expect(archiveOrigins("https://cuizhaoyang.com")).toEqual(["https://cuizhaoyang.com"]);
    expect(archiveServerOrigin(new URL(cloudPath + "/"))).toBe(direct);
    expect(archiveServerOrigin(new URL(cloudPath + "-custom"))).toBe("https://cuizhaoyang.com");
    expect(archiveServerOrigin(new URL("https://custom.invalid/_archive-relay"))).toBe("https://custom.invalid");
  });

  it("reuses the same capture request after a transient gateway failure", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(healthy())
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(healthy())
      .mockResolvedValueOnce(Response.json({ accepted: true }));
    vi.stubGlobal("fetch", fetch);
    const init = { method: "POST", headers: { "Idempotency-Key": "capture-id" }, body: "{}" };
    const response = await fetchArchive([direct, relay], "/api/v1/captures", init, { replay: true });

    expect(response.ok).toBe(true);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      direct + "/healthz", direct + "/api/v1/captures", relay + "/healthz", relay + "/api/v1/captures",
    ]);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ ...init, redirect: "error" });
    expect(fetch.mock.calls[3]?.[1]).toMatchObject({ ...init, redirect: "error" });
  });

  it("keeps authentication errors on the attempted entry", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(healthy())
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetch);

    const response = await fetchArchive([direct, legacy], "/api/v1/captures", { method: "POST" }, { replay: true });
    expect(response.status).toBe(401);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("stops after both current entries fail, even with the old cloud path configured", async () => {
    vi.resetModules();
    const { fetchArchive } = await import("../src/archive-endpoints.js");
    const fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError("home unavailable"))
      .mockRejectedValueOnce(new TypeError("relay unavailable"));
    vi.stubGlobal("fetch", fetch);

    await expect(fetchArchive(archiveOrigins(cloudPath), "/api/v1/captures", {
      method: "POST", body: "{}",
    }, { replay: true })).rejects.toThrow("No archive entry is reachable");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      direct + "/healthz", relay + "/healthz",
    ]);
  });

  it("selects an available entry without replaying a pairing request", async () => {
    const fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError("direct unavailable"))
      .mockResolvedValueOnce(healthy())
      .mockRejectedValueOnce(new TypeError("pairing response lost"));
    vi.stubGlobal("fetch", fetch);

    await expect(fetchArchive([direct, relay, legacy], "/api/v1/devices/claim", { method: "POST" }))
      .rejects.toThrow("pairing response lost");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      direct + "/healthz", relay + "/healthz", relay + "/api/v1/devices/claim",
    ]);
  });
});
