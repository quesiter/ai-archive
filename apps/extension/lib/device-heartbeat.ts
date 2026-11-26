import type { AdapterHeartbeat, Provider } from "@ai-archive/contracts";
import { adapterDefinitions } from "./adapters/definitions";
import { outboxCount } from "./outbox";
import { packagedServerOrigin } from "./packaged-origin";

const HEARTBEAT_ALARM = "device-version-heartbeat";

const healthKey = (provider: Provider) => `adapterHealth:${provider}`;
let writes: Promise<void> = Promise.resolve();

export function recordAdapterCheck(provider: Provider, result: "matched" | "zero" | string): Promise<void> {
  const adapter = adapterDefinitions.find((entry) => entry.provider === provider);
  if (!adapter) return Promise.resolve();
  const key = healthKey(provider);
  writes = writes.catch(() => {}).then(async () => {
    const previous = (await browser.storage.local.get(key))[key] as AdapterHeartbeat | undefined;
    const selectorZeroHits = previous?.adapterVersion === adapter.version ? previous.selectorZeroHits : 0;
    const next: AdapterHeartbeat = {
      provider: adapter.provider, adapterVersion: adapter.version,
      selectorZeroHits: result === "zero" ? Math.min(1_000_000, selectorZeroHits + 1) : result === "matched" ? 0 : selectorZeroHits,
      lastFailureCode: result === "matched" ? previous?.lastFailureCode ?? null : result === "zero" ? "SELECTOR_ZERO" : result,
      lastCheckedAt: new Date().toISOString(),
    };
    await browser.storage.local.set({ [key]: next });
  });
  return writes;
}

async function adapterTelemetry() {
  const [stored, pending] = await Promise.all([
    browser.storage.local.get(adapterDefinitions.map(({ provider }) => healthKey(provider))),
    outboxCount(),
  ]);
  const adapters = adapterDefinitions.map(({ provider, version: adapterVersion }): AdapterHeartbeat => {
    const item = stored[healthKey(provider)] as AdapterHeartbeat | undefined;
    return item?.adapterVersion === adapterVersion ? item :
      { provider, adapterVersion, selectorZeroHits: 0, lastFailureCode: null, lastCheckedAt: null };
  });
  return { adapters, outboxCount: pending };
}

/** A manifest build version is independent of each site's adapter version. */
export function startDeviceHeartbeat(): void {
  if (browser.extension?.inIncognitoContext) return;
  let inFlight: Promise<void> | undefined;
  const send = (): Promise<void> => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const auth = await browser.storage.local.get(["deviceToken", "serverUrl"]);
      if (typeof auth.deviceToken !== "string" || !auth.deviceToken || typeof auth.serverUrl !== "string") return;
      const origin = new URL(packagedServerOrigin()).origin;
      // A stale credential from another configured server must never be sent
      // before the regular background migration clears or replaces it.
      if (new URL(auth.serverUrl).origin !== origin) return;
      const version = browser.runtime.getManifest().version;
      const platform = await browser.runtime.getPlatformInfo();
      if (!version) return;
      const telemetry = await adapterTelemetry().catch(() => ({}));
      await fetch(`${origin}/api/v1/devices/heartbeat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${auth.deviceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ clientVersion: `V${version}`, os: `Chrome/${platform.os}`, trackedFiles: 0, skippedFiles: 0, ...telemetry }),
        signal: AbortSignal.timeout(15_000),
      });
    })().catch(() => {
      // Optional health telemetry must not interrupt captures or queue reports.
      // The persisted alarm will retry after a temporary connection failure.
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  };
  browser.alarms.onAlarm.addListener(alarm => { if (alarm.name === HEARTBEAT_ALARM) void send(); });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.deviceToken || changes.serverUrl)) void send();
  });
  void browser.alarms.get(HEARTBEAT_ALARM).then(alarm => {
    if (!alarm) return browser.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 5 });
  }).catch(() => {});
  void send();
}
