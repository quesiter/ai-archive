import { afterEach, expect, it, vi } from "vitest";
import { syncSitePermissions } from "../lib/site-permissions";

afterEach(() => vi.unstubAllGlobals());

it("registers only granted sites and stops their open documents when access is revoked", async () => {
  const granted = new Set<string>();
  let registered = [{ id: "stale", matches: ["https://claude.ai/*"], js: ["content-scripts/content.js"] }];
  const set = vi.fn();
  const registerContentScripts = vi.fn(async scripts => { registered = scripts; });
  const updateContentScripts = vi.fn(async scripts => { registered = scripts; });
  const unregisterContentScripts = vi.fn(async () => { registered = []; });
  vi.stubGlobal("browser",{
    permissions:{ contains:async ({origins}: {origins:string[]}) => granted.has(origins[0]!) },
    scripting:{getRegisteredContentScripts:async () => registered,registerContentScripts,updateContentScripts,unregisterContentScripts},
    storage:{local:{set}},
  });
  await syncSitePermissions();
  expect(unregisterContentScripts).toHaveBeenCalledWith({ ids: ["stale"] });
  expect(registerContentScripts).not.toHaveBeenCalled();
  granted.add("https://claude.ai/*");
  await Promise.all([syncSitePermissions(),syncSitePermissions()]);
  expect(registerContentScripts).toHaveBeenCalledTimes(1);
  expect(registered[0]?.id).toBe("chatarchive-conversations");
  expect(registered[0]?.matches).toEqual(["https://claude.ai/*"]);
  granted.add("https://copilot.microsoft.com/*");
  await syncSitePermissions();
  expect(updateContentScripts).toHaveBeenCalledTimes(1);
  granted.clear(); await syncSitePermissions();
  expect(registered).toEqual([]);
  expect(set).toHaveBeenLastCalledWith({grantedCaptureOrigins:[]});
});
