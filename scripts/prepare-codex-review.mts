// Offline operator tool. Source rows are read-only exports from the archive,
// prefiltered by account, original device, provider, role and message time.
import { createPrivateKey, sign } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { CODEX_REVIEW_LIMIT, ReviewPlan, SignedReview, codexFileLink, reviewSignatureInput } from "@chatarchive/contracts";
import { artifactPath, linkedFiles, mentionedFiles, sixMonthsAgo } from "../apps/local-sync/src/codex-attachments.js";

const [input, directory, ...devices] = process.argv.slice(2);
if (!input || !directory || !devices.length || !devices.every(id => /^[a-f0-9-]{36}$/.test(id)))
  throw new Error("Expected reviewed JSONL file, output directory, and explicit device IDs");
const since = sixMonthsAgo(new Date());
const tasks = new Map<string, Map<string, unknown>>(devices.map(id => [id, new Map()]));
for await (const line of createInterface({ input: createReadStream(input), crlfDelay: Infinity })) {
  const { device, sessionId, revisionId, conversationId, message, role, created, fingerprint, text } = JSON.parse(line);
  const files = tasks.get(device);
  if (!files || !["assistant", "user"].includes(role) || !created ||
      Date.parse(created) < since || Date.parse(created) > Date.now() || typeof text !== "string") continue;
  const refs = role === "assistant" ? [...linkedFiles(text)] : mentionedFiles(text);
  if (role === "assistant") {
    // Also accept a complete output path in an inline code span. Ignore commands and fenced examples.
    const prose = text.replace(/^(?:\x60{3}|~{3})[^\n]*\n[\s\S]*?^(?:\x60{3}|~{3})[^\n]*$/gm, "");
    for (const match of prose.matchAll(/\x60([^\x60\n]{1,1024})\x60/g)) {
      const file = codexFileLink(match[1]!);
      if (file && artifactPath(file.path) && /^(?:[a-z]:\/|(?:\.\/)?outputs?\/)/i.test(file.path)) refs.push(file);
    }
  }
  for (const { path } of refs) {
    if (!artifactPath(path, true) || path.split("/").includes("..") || path.startsWith("//")) continue;
    files.set(message + "\n" + path, { sessionId, revisionId, conversationId, path,
      source: { role, createdAt: new Date(created).toISOString(), fingerprint } });
  }
}
const expires = Date.now() + 48 * 3600_000;
const keyFile = process.env.CHATARCHIVE_WINDOWS_UPDATE_PRIVATE_KEY;
for (const [deviceId, files] of tasks) {
  if (!files.size) continue;
  const plan = ReviewPlan.parse({ deviceId, expires, files: [...files.values()] });
  const body = JSON.stringify(plan);
  console.log(deviceId.slice(0, 8), files.size, "references from", new Set(plan.files.map(f => f.sessionId)).size, "sessions");
  if (!keyFile) continue;
  const key = createPrivateKey(await readFile(keyFile));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected Ed25519 release key");
  const signature = sign(null, Buffer.from(reviewSignatureInput(body)), key).toString("base64");
  const envelope = JSON.stringify(SignedReview.parse({ body, signature }));
  if (Buffer.byteLength(envelope) > CODEX_REVIEW_LIMIT) throw new Error("Review exceeds size limit");
  await writeFile(join(directory, "codex-review-" + deviceId + ".json"), envelope, { flag: "wx", mode: 0o600 });
}
