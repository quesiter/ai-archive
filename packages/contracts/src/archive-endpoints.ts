export const ARCHIVE_DIRECT_ORIGIN = "https://chatarchive.gyee.tech:18447";
const retiredCloudPath = "https://cuizhaoyang.com/_archive-relay";
const retiredOrigins = new Set([
  "https://ai-archive.cuizhaoyang.cn",
  "https://chatarchiverelay.gyee.tech",
  "https://chatarchiverelay.cuizhaoyang.com",
  retiredCloudPath,
]);
const hostedOrigins = [
  ARCHIVE_DIRECT_ORIGIN,
  "https://chatarchiverelay.gyeetech.cn",
] as const;

export function archiveServerOrigin(url: URL): string {
  const endpoint = url.origin + url.pathname.replace(/\/$/, "");
  return endpoint === retiredCloudPath ? ARCHIVE_DIRECT_ORIGIN : url.origin;
}

export function archiveOrigins(configuredUrl: string): readonly string[] {
  const url = configuredUrl.replace(/\/$/, "");
  return retiredOrigins.has(url) || hostedOrigins.some(origin => origin === url) ? hostedOrigins : [url];
}

const temporaryStatuses = new Set([502, 503, 504]);
const preferredRoutes = new Map<string, { origin: string; preferUntil: number }>();

async function isHealthy(origin: string): Promise<boolean> {
  try {
    const response = await fetch(origin + "/healthz", {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(4_000),
    });
    if (response.ok) return (await response.json() as { ok?: boolean }).ok === true;
    await response.body?.cancel();
  } catch {
    // An unavailable entry should not block another route to the same archive.
  }
  return false;
}

export async function fetchArchive(
  origins: readonly string[], path: string, init: RequestInit,
  { replay = false, timeoutMs }: { replay?: boolean; timeoutMs?: number } = {},
): Promise<Response> {
  const request = (origin: string) => fetch(origin + path, {
    ...init, redirect: "error", ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  if (origins.length === 0) throw new Error("No archive entry is authorized");
  if (origins.length === 1) return request(origins[0]!);

  const routeKey = origins.join(",");
  const preferred = preferredRoutes.get(routeKey);
  const recentlyHealthy = preferred && preferred.preferUntil > Date.now() ? preferred.origin : undefined;
  const ordered = recentlyHealthy
    ? [recentlyHealthy, ...origins.filter(origin => origin !== recentlyHealthy)]
    : origins;
  let failure: unknown = new Error("No archive entry is reachable");
  for (const origin of ordered) {
    if (origin !== recentlyHealthy && !await isHealthy(origin)) continue;
    try {
      const response = await request(origin);
      if (!temporaryStatuses.has(response.status) || response.headers.has("Retry-After")) {
        if (origin !== recentlyHealthy) {
          preferredRoutes.set(routeKey, { origin, preferUntil: Date.now() + 30_000 });
        }
        return response;
      }
      preferredRoutes.delete(routeKey);
      if (!replay || origin === ordered.at(-1)) return response;
      await response.body?.cancel().catch(() => {});
      failure = new Error(`Archive entry unavailable (HTTP ${response.status})`);
    } catch (error) {
      preferredRoutes.delete(routeKey);
      if (!replay) throw error;
      failure = error;
    }
  }
  throw failure;
}
