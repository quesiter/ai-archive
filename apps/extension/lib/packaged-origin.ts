import { archiveOrigins, fetchArchive } from "@chatarchive/contracts";

declare const __CHATARCHIVE_SERVER_ORIGIN__: string | undefined;

// Chrome permissions omit the port. Resolve upload targets from the compiled origin.
export function packagedServerOrigin(): string {
  if (typeof __CHATARCHIVE_SERVER_ORIGIN__ !== "string") return "";
  try {
    return new URL(__CHATARCHIVE_SERVER_ORIGIN__).origin;
  } catch {
    return "";
  }
}

export function serverPermissionPattern(origin: string): string {
  const url = new URL(origin);
  const host = url.hostname.includes(":")
    ? `[${url.hostname.replace(/^\[|\]$/g, "")}]`
    : url.hostname;
  return `${url.protocol}//${host}/*`;
}

export function packagedServerOrigins(): readonly string[] {
  const configured = packagedServerOrigin();
  return configured ? archiveOrigins(configured) : [];
}

export function isPackagedServer(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    return packagedServerOrigins().includes(new URL(value).origin);
  } catch {
    return false;
  }
}

export async function archiveRequest(path: string, init: RequestInit, timeoutMs: number, replay = false) {
  const origins = packagedServerOrigins();
  const authorized = await Promise.all(origins.map(origin =>
    browser.permissions.contains({ origins: [serverPermissionPattern(origin)] })));
  return fetchArchive(origins.filter((_, index) => authorized[index]), path, init, { replay, timeoutMs });
}
