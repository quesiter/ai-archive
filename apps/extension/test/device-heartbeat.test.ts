import { setImmediate as yieldIO } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adapterDefinitions } from "../lib/adapters/definitions";
vi.mock("../lib/outbox", () => ({ outboxCount: async () => 7 }));
import { startDeviceHeartbeat } from "../lib/device-heartbeat";

let auth: Record<string, unknown>;
let alarm: (value: { name: string }) => void;
let changed: (value: Record<string, unknown>, area: string) => void;
let fetchMock: ReturnType<typeof vi.fn>;
let create: ReturnType<typeof vi.fn>;
beforeEach(() => {
  auth = { deviceToken: "test-device-token", serverUrl: "https://chatarchive.example.com" };
  fetchMock=vi.fn(async () => new Response("{}", { status: 200 })); create=vi.fn();
  vi.stubGlobal("fetch",fetchMock);
  vi.stubGlobal("__CHATARCHIVE_SERVER_ORIGIN__", "https://chatarchive.example.com");
  vi.stubGlobal("browser", {
    runtime: {
      getManifest: () => ({ version: "2.4.88", optional_host_permissions: ["https://chatarchive.example.com/*"] }),
      getPlatformInfo: async () => ({ os: "win" }),
    },
    permissions: { contains: vi.fn(async () => true) },
    storage: { local: { get: async () => auth }, onChanged: { addListener: (fn: typeof changed) => { changed=fn; } } },
    alarms: { get: vi.fn(async () => undefined), create, onAlarm: { addListener: (fn: typeof alarm) => { alarm=fn; } } },
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("reports the actual manifest version without inferring it from a site adapter", async () => {
  startDeviceHeartbeat();await yieldIO();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url,options]=fetchMock.mock.calls[0]!;
  expect(url).toBe("https://chatarchive.example.com/api/v1/devices/heartbeat");
  const body = JSON.parse(options.body);
  expect(body).toMatchObject({ clientVersion: "V2.4.88", os: "Chrome/win", trackedFiles: 0, skippedFiles: 0, outboxCount: 7 });
  expect(body.adapters).toEqual(adapterDefinitions.map(({ provider, version }) => ({
    provider, adapterVersion: version, lastCheckedAt: null, selectorZeroHits: 0, lastFailureCode: null,
  })));
  expect(options.headers.Authorization).toBe("Bearer test-device-token");
  expect(create).toHaveBeenCalledWith("device-version-heartbeat", { periodInMinutes: 5 });
});

it("does not send a token before pairing or across a configured-server change", async () => {
  auth={deviceToken:"test-device-token",serverUrl:"https://old.example"};
  startDeviceHeartbeat();await yieldIO();expect(fetchMock).not.toHaveBeenCalled();
  auth={};changed({deviceToken:{}},"local");await yieldIO();expect(fetchMock).not.toHaveBeenCalled();
  auth={deviceToken:"new-token",serverUrl:"https://chatarchive.example.com"};
  changed({deviceToken:{}},"local");await yieldIO();expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("never infers an upload server from optional host permissions", async () => {
  vi.stubGlobal("__CHATARCHIVE_SERVER_ORIGIN__", undefined);
  startDeviceHeartbeat();
  await yieldIO();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("preserves an existing wake-up alarm and coalesces concurrent reports", async () => {
  (browser.alarms.get as ReturnType<typeof vi.fn>).mockResolvedValue({ name: "device-version-heartbeat" });
  let finish!: (value: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish=resolve; }));
  startDeviceHeartbeat();await yieldIO();
  alarm({name:"device-version-heartbeat"});changed({deviceToken:{}},"local");await yieldIO();
  expect(create).not.toHaveBeenCalled();expect(fetchMock).toHaveBeenCalledTimes(1);
  finish(new Response("{}"));await yieldIO();
  alarm({name:"device-version-heartbeat"});await yieldIO();expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("retries optional telemetry after a network failure and ignores unrelated events", async () => {
  fetchMock.mockRejectedValueOnce(new TypeError("offline"));
  startDeviceHeartbeat();await yieldIO();
  alarm({name:"another-alarm"});changed({batchStatus:{}},"local");changed({deviceToken:{}},"sync");await yieldIO();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  alarm({name:"device-version-heartbeat"});await yieldIO();expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("does not duplicate heartbeat ownership in split incognito", async () => {
  vi.stubGlobal("browser",{extension:{inIncognitoContext:true}});
  startDeviceHeartbeat();await yieldIO();expect(fetchMock).not.toHaveBeenCalled();
});
