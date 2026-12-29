import { z } from "zod";

export const WINDOWS_SYNC_UPDATE_FILE = "windows-sync-update.json";
export const WINDOWS_SYNC_UPDATE_PATH = "/api/v1/devices/windows-sync-update";
export const WINDOWS_SYNC_UPDATE_LIMIT = 10 * 1024 * 1024;
export const WindowsSyncVersion = z.string().regex(/^V(?:0|[1-9]\d{0,5})\.[0-9]\.[0-9]$/);
export const WindowsSyncUpdate = z.object({
  version: WindowsSyncVersion,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
  bundle: z.string().min(1).max(WINDOWS_SYNC_UPDATE_LIMIT - 512).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});

export function windowsSyncSignedMetadata(version: string, sha256: string): string {
  return `chatarchive-windows-sync-v1\n${version}\n${sha256}\n`;
}

export function newerWindowsSyncVersion(candidate: string, current: string): boolean {
  if (!WindowsSyncVersion.safeParse(candidate).success || !WindowsSyncVersion.safeParse(current).success) return false;
  const versionNumber = (value: string) => Number(value.slice(1).replaceAll(".", ""));
  return versionNumber(candidate) > versionNumber(current);
}
