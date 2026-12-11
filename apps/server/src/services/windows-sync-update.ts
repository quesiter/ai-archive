import { open } from "node:fs/promises";
import { resolve } from "node:path";
import {
  newerWindowsSyncVersion,
  WINDOWS_SYNC_UPDATE_FILE,
  WINDOWS_SYNC_UPDATE_LIMIT,
  WindowsSyncUpdate,
} from "@ai-archive/contracts";
import { config } from "../config.js";

export async function readWindowsSyncUpdate(
  current: string,
  releaseDirectory = config.WINDOWS_SYNC_UPDATE_DIR ?? config.COMPONENT_RELEASE_DIR,
) {
  const file = await open(resolve(releaseDirectory, WINDOWS_SYNC_UPDATE_FILE), "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > WINDOWS_SYNC_UPDATE_LIMIT) return null;
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size) return null;
    const payload = bytes.subarray(0, bytesRead);
    const parsed = WindowsSyncUpdate.safeParse(JSON.parse(payload.toString("utf8")));
    if (!parsed.success || !newerWindowsSyncVersion(parsed.data.version, current)) return null;
    return payload;
  } finally {
    await file.close();
  }
}
