import { open } from "node:fs/promises";
import { resolve } from "node:path";
import {
  newerWindowsSyncVersion,
  CODEX_REVIEW_LIMIT, SignedReview,
  WINDOWS_SYNC_UPDATE_FILE,
  WINDOWS_SYNC_UPDATE_LIMIT,
  WindowsSyncUpdate,
} from "@chatarchive/contracts";
import { config } from "../config.js";

// Only an operator-signed, device-specific plan may be served. No client-supplied path.
export async function readCodexReview(deviceId: string, directory = config.WINDOWS_SYNC_UPDATE_DIR) {
  if (!directory || !/^[a-f0-9-]{36}$/i.test(deviceId)) return null;
  const file = await open(resolve(directory, "codex-review-" + deviceId + ".json"), "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > CODEX_REVIEW_LIMIT) return null;
    const bytes = Buffer.alloc(info.size + 1);
    if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== info.size) return null;
    const payload = bytes.subarray(0, info.size);
    const envelope = SignedReview.parse(JSON.parse(payload.toString("utf8")));
    const plan = JSON.parse(envelope.body);
    return plan.deviceId === deviceId && plan.expires > Date.now() ? payload : null;
  } finally { await file.close(); }
}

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
