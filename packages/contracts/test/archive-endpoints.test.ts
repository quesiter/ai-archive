import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  archiveOrigins,
  CHATARCHIVE_DIRECT_ORIGIN as direct,
  CHATARCHIVE_RELAY_ORIGIN as relay,
} from "../src/archive-endpoints.js";

const healthy = () => Response.json({ ok: true });

let fetchArchive: typeof import("../src/archive-endpoints.js").fetchArchive;
beforeEach(async () => {
  // Each test starts without a preferred route cached by a previous request.
  vi.resetModules();
  ({ fetchArchive } = await import("../src/archive-endpoints.js"));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("archive entry failover", () => {
  it("prioritizes home access for the existing deployment and isolates custom servers", () => {
    expect([direct, relay]).toEqual(["https://chatarchive.gyee.tech:18447", "https://chatarchiverelay.gyeetech.cn"]);
    for (const configured of [direct, relay, direct + "/", relay + "/"]) {
      expect(archiveOrigins(configured)).toEqual([direct, relay]);
    }
    expect(archiveOrigins("https://custom.invalid/")).toEqual(["https://custom.invalid"]);
    expect(archiveOrigins(direct + "/custom")).toEqual([direct + "/custom"]);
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

  it("returns to direct access 30 seconds after failover even when the relay stays busy", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError("direct unavailable"))
      .mockImplementation(async () => healthy());
    vi.stubGlobal("fetch", fetch);
    const path = "/api/v1/devices/heartbeat";
    const heartbeat = () => fetchArchive(archiveOrigins(direct), path, { method: "POST" });

    await heartbeat();
    clock.mockReturnValue(start + 29_999);
    await heartbeat();
    clock.mockReturnValue(start + 30_000);
    await heartbeat();

    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      direct + "/healthz", relay + "/healthz", relay + path,
      relay + path,
      direct + "/healthz", direct + path,
    ]);
  });

  it.each([401, 403])("keeps HTTP %i on the attempted entry", async status => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(healthy())
      .mockResolvedValueOnce(new Response(null, { status }));
    vi.stubGlobal("fetch", fetch);

    const response = await fetchArchive([direct, relay], "/api/v1/captures", { method: "POST" }, { replay: true });
    expect(response.status).toBe(status);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("passes Retry-After to the caller instead of replaying a temporary error", async () => {
    const busy = new Response("temporarily busy", { status: 503, headers: { "Retry-After": "60" } });
    const fetch = vi.fn().mockResolvedValueOnce(healthy()).mockResolvedValueOnce(busy);
    vi.stubGlobal("fetch", fetch);
    const path = "/api/v1/captures";
    const response = await fetchArchive(archiveOrigins(direct), path, { method: "POST" }, { replay: true });

    expect(response).toBe(busy);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(await response.text()).toBe("temporarily busy");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([direct + "/healthz", direct + path]);
  });

  it("stops after both ChatArchive entries fail", async () => {
    const fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError("home unavailable"))
      .mockRejectedValueOnce(new TypeError("relay unavailable"));
    vi.stubGlobal("fetch", fetch);

    await expect(fetchArchive(archiveOrigins(direct), "/api/v1/captures", {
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

    await expect(fetchArchive([direct, relay, "https://third.invalid"], "/api/v1/devices/claim", { method: "POST" }))
      .rejects.toThrow("pairing response lost");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      direct + "/healthz", relay + "/healthz", relay + "/api/v1/devices/claim",
    ]);
  });

  it("never sends a second claim when the direct gateway times out after a pairing POST", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(healthy())
      .mockResolvedValueOnce(new Response(null, { status: 504 }));
    vi.stubGlobal("fetch", fetch);
    const path = "/api/v1/devices/claim";
    const response = await fetchArchive(archiveOrigins(direct), path, { method: "POST" });

    expect(response.status).toBe(504);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([direct + "/healthz", direct + path]);
  });
});
