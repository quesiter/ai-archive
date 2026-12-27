import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  archiveOrigins,
  fetchArchive,
  newerWindowsSyncVersion,
  WINDOWS_SYNC_UPDATE_LIMIT,
  WINDOWS_SYNC_UPDATE_PATH,
  WindowsSyncUpdate,
  windowsSyncSignedMetadata,
} from "@ai-archive/contracts";

export const WINDOWS_SYNC_RESTART_CODE = 42;

export function verifyWindowsSyncUpdate(payload: unknown, current: string, publicKey: string) {
  const update = WindowsSyncUpdate.parse(payload);
  if (!newerWindowsSyncVersion(update.version, current)) throw new Error("Update version is not newer");
  const key = createPublicKey(publicKey);
  if (key.asymmetricKeyType !== "ed25519" || !verify(null,
    Buffer.from(windowsSyncSignedMetadata(update.version, update.sha256)), key, Buffer.from(update.signature, "base64"))) {
    throw new Error("Invalid Windows sync update signature");
  }
  const bundle = Buffer.from(update.bundle, "base64");
  if (createHash("sha256").update(bundle).digest("hex") !== update.sha256) throw new Error("Invalid Windows sync update checksum");
  return { bundle, sha256: update.sha256, version: update.version };
}

export async function readUpdateResponse(response: Response, limit = WINDOWS_SYNC_UPDATE_LIMIT): Promise<unknown> {
  if (!response.body) throw new Error("Missing Windows sync update body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("Windows sync update exceeds size limit");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8")) as unknown;
}

export function supervisedWindowsUpdate(agent: string | undefined) {
  if (process.platform !== "win32" || process.env.AI_ARCHIVE_WINDOWS_UPDATE_SUPERVISOR !== "1" ||
      !agent || basename(agent) !== "openclaw-sync.cjs") return null;
  let nextCheck = 0;
  let readyReported = false;
  return {
    async reportReady() {
      if (readyReported) return;
      if (process.env.AI_ARCHIVE_WINDOWS_UPDATE_TRIAL === "1") await writeFile(`${agent}.ready`, "ready\n");
      readyReported = true;
    },
    async check(config: { serverUrl: string; deviceToken: string }, current: string): Promise<boolean> {
      if (Date.now() < nextCheck) return false;
      nextCheck = Date.now() + 15 * 60_000;
      const publicKey = await readFile(join(dirname(agent), "windows-sync-update-public.pem"), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!publicKey) return false;
      const origins = archiveOrigins(config.serverUrl).filter(origin => origin.startsWith("https://"));
      if (!origins.length) return false;
      const response = await fetchArchive(origins, `${WINDOWS_SYNC_UPDATE_PATH}?current=${encodeURIComponent(current)}`, {
        headers: { Authorization: `Bearer ${config.deviceToken}` },
      }, { replay: true, timeoutMs: 30_000 });
      if (response.status === 204 || response.status === 404) return false;
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Windows sync update check returned HTTP ${response.status}`);
      }
      const update = verifyWindowsSyncUpdate(await readUpdateResponse(response), current, publicKey);
      const failedHash = await readFile(`${agent}.failed`, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      if (update.sha256 === failedHash.trim().toLowerCase()) return false;
      const staged = `${agent}.${randomUUID()}.tmp`;
      try {
        await writeFile(staged, update.bundle, { flag: "wx" });
        await rename(staged, `${agent}.next`);
      } finally {
        await rm(staged, { force: true });
      }
      console.log(`Windows sync update ${update.version} verified and staged`);
      return true;
    },
  };
}
