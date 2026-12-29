import { captureOrigins } from "./adapters/definitions";

const scriptId = "chatarchive-conversations";
const scriptFile = "content-scripts/content.js";
let pending = Promise.resolve();

async function synchronize() {
  const matches = (await Promise.all(captureOrigins.map(async origin =>
    await browser.permissions.contains({ origins: [origin] }) ? origin : null)))
    .filter((origin): origin is string => origin !== null).sort();
  const scripts = await browser.scripting.getRegisteredContentScripts();
  const registered = scripts.find(script => script.id === scriptId);
  // Dynamic registrations can persist across updates. Never inject the same script twice.
  const staleIds = scripts
    .filter(script => script.id !== scriptId && script.js?.includes(scriptFile))
    .map(script => script.id);
  if (staleIds.length) await browser.scripting.unregisterContentScripts({ ids: staleIds });
  // An open document can outlive registration. Notify its script so it aborts
  // the scan and detaches observers as soon as site access is removed.
  await browser.storage.local.set({ grantedCaptureOrigins: matches });
  if (!matches.length) {
    if (registered) await browser.scripting.unregisterContentScripts({ ids: [scriptId] });
    return;
  }
  if (registered?.matches?.slice().sort().join() === matches.join()) return;
  const script = { id: scriptId, matches, js: [scriptFile], runAt: "document_idle" as const };
  if (registered) await browser.scripting.updateContentScripts([script]);
  else await browser.scripting.registerContentScripts([script]);
}

export function syncSitePermissions() {
  pending = pending.catch(() => {}).then(synchronize);
  return pending;
}

export function startSitePermissions() {
  const refresh = () => { void syncSitePermissions().catch(error => console.warn("无法更新站点权限",error)); };
  browser.permissions.onAdded.addListener(refresh);
  browser.permissions.onRemoved.addListener(refresh);
  refresh();
}
