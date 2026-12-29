import { createHash, createPublicKey, verify } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  archiveOrigins, AttachmentNameSchema, CODEX_REVIEW_LIMIT, CODEX_REVIEW_PATH, fetchArchive,
  reviewSignatureInput, ReviewPlan, SignedReview, type ReviewSummary,
} from "@chatarchive/contracts";
import { AttachmentHttpError, bodyDigest, uploadAttachment } from "./attachments.js";
import { referencedFile, sixMonthsAgo } from "./codex-attachments.js";
import { readUpdateResponse } from "./windows-sync-update.js";
import { AuthenticationRevoked } from "./sync-auth.js";
import { retryDelayMs } from "./sync-runtime.js";

type Device = { serverUrl: string; deviceId: string; deviceToken: string; codexRoots: string[] };
type Review = ReturnType<typeof verifyReview>;
export type ReviewCursor = ReviewSummary & { hash: string; retries?: number };

export function verifyReview(input: unknown, deviceId: string, pem: string, now = Date.now()) {
  const envelope = SignedReview.parse(input);
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, Buffer.from(reviewSignatureInput(envelope.body)),
    key, Buffer.from(envelope.signature, "base64"))) throw new Error("Invalid file review signature");
  const plan = ReviewPlan.parse(JSON.parse(envelope.body));
  if (plan.deviceId !== deviceId || plan.expires <= now || plan.expires > now + 7 * 86400_000)
    throw new Error("File review is expired or intended for a different device");
  return { ...plan, hash: createHash("sha256").update(envelope.body).digest("hex") };
}

// Never take the working directory from the server. Codex often retains the
// local thread index after a transcript has been moved or cleaned up.
export async function localThreadDirectories(roots: string[]) {
  const paths = new Map<string, string>();
  const conflicts = new Set<string>();
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite) return paths;
  for (const root of roots) {
    try {
      if (!isAbsolute(root) || /^[/\\]{2}/.test(root) || relative(root, await realpath(root))) continue;
      const files = (await readdir(root)).filter(f => /^state_\d+\.sqlite$/.test(f))
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
      if (!files[0]) continue;
      const path = join(root, files[0]);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
      const db = new sqlite.DatabaseSync(path, { readOnly: true });
      try {
        db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
        for (const { id, cwd } of db.prepare("SELECT id,cwd FROM threads").iterate()) {
          if (typeof id !== "string" || typeof cwd !== "string") continue;
          const base = cwd.replace(/^\\\\\?\\(?=[a-z]:\\)/i, "");
          if (!isAbsolute(base) || /^[/\\]{2}/.test(base)) continue;
          if (paths.has(id) && relative(paths.get(id)!, base)) conflicts.add(id);
          paths.set(id, resolve(base));
        }
      } finally { db.close(); }
    } catch { /* Older Codex versions may lack this optional local index. */ }
  }
  for (const id of conflicts) paths.delete(id);
  return paths;
}

export async function processReview(plan: Review, roots: Map<string, string>, device: Device,
  cursor: ReviewCursor, duration: number, delayMs: number) {
  const deadline = Date.now() + duration;
  const since = sixMonthsAgo(new Date());
  let next = 0;
  for (; cursor.processed < plan.files.length && Date.now() < Math.min(deadline, plan.expires); cursor.processed++) {
    const entry = plan.files[cursor.processed]!;
    const { path, source, sessionId, conversationId, revisionId } = entry;
    const cwd = roots.get(sessionId);
    const name = basename(path.replaceAll("\\", "/"));
    if (!cwd || Date.parse(source.createdAt) < since || !AttachmentNameSchema.safeParse(name).success) {
      cursor.skipped++; continue;
    }
    const file = await referencedFile(cwd, path, name, source.role, sessionId).catch(() => null);
    if (!file) { cursor.skipped++; continue; }
    if (next > Date.now()) await delay(next - Date.now());
    if (Date.now() >= plan.expires) break;
    next = Date.now() + Math.max(500, delayMs);
    const { filename, bytes, modifiedAt } = file;
    try {
      await uploadAttachment(device, { sessionId, conversationId, revisionId, source, filename, modifiedAt,
        digest: bodyDigest(bytes) }, bytes);
      cursor.verified++;
      delete cursor.retries;
    } catch (error) {
      if (error instanceof AuthenticationRevoked) throw error;
      if (error instanceof AttachmentHttpError && error.status === 429)
        return Date.now() + Math.max(60_000, retryDelayMs(1, error.retryAfter));
      if (!(error instanceof AttachmentHttpError) || error.status >= 500 || error.status === 408) {
        cursor.retries = (cursor.retries ?? 0) + 1;
        if (cursor.retries < 3) return Date.now() + 60_000;
      }
      delete cursor.retries;
      cursor.skipped++;
    }
  }
  return 0;
}

export function createCodexReview(device: Device, agent: string, delayMs: number) {
  let nextCheck = 0;
  let active: { plan: Review; roots: Map<string, string> } | undefined;
  return async (previous?: ReviewCursor, budget = 20_000) => {
    if (Date.now() < nextCheck) return;
    if (!active || active.plan.expires <= Date.now()) {
      active = undefined;
      nextCheck = Date.now() + 15 * 60_000;
      const origins = archiveOrigins(device.serverUrl).filter(o => o.startsWith("https://"));
      if (!origins.length) return;
      const key = await readFile(join(dirname(agent), "windows-sync-update-public.pem"), "utf8").catch(() => null);
      if (!key) return;
      const response = await fetchArchive(origins, CODEX_REVIEW_PATH, {
        headers: { Authorization: "Bearer " + device.deviceToken },
      }, { replay: true, timeoutMs: 30_000 });
      if (response.status === 401) throw new AuthenticationRevoked();
      if (!response.ok || response.status === 204) { await response.body?.cancel(); return; }
      const plan = verifyReview(await readUpdateResponse(response, CODEX_REVIEW_LIMIT), device.deviceId, key);
      if (previous?.hash === plan.hash && previous.processed >= plan.files.length) return;
      const roots = await localThreadDirectories(device.codexRoots);
      if (!roots.size) throw new Error("Codex thread index unavailable");
      active = { plan, roots };
    }
    const { plan, roots } = active;
    const cursor = previous?.hash === plan.hash ? { ...previous } :
      { hash: plan.hash, processed: 0, verified: 0, skipped: 0, total: plan.files.length };
    nextCheck = await processReview(plan, roots, device, cursor, budget, delayMs);
    if (cursor.processed === cursor.total) {
      active = undefined;
      nextCheck = Date.now() + 15 * 60_000;
    }
    return cursor;
  };
}
