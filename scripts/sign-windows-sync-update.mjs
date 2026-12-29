import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, randomUUID, sign } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import {
  WINDOWS_SYNC_UPDATE_LIMIT,
  WindowsSyncUpdate,
  WindowsSyncVersion,
  windowsSyncSignedMetadata,
} from "../packages/contracts/dist/index.js";

const [bundlePath, output] = process.argv.slice(2);
const keyPath = process.env.CHATARCHIVE_WINDOWS_UPDATE_PRIVATE_KEY;
if (!bundlePath || !output || !keyPath) {
  throw new Error("Usage: set CHATARCHIVE_WINDOWS_UPDATE_PRIVATE_KEY to the Ed25519 private-key path, then run node scripts/sign-windows-sync-update.mjs <bundle.cjs> <output.json>");
}
const bundle = await readFile(bundlePath);
const version = WindowsSyncVersion.parse(execFileSync(process.execPath, [bundlePath, "version"], { encoding: "utf8", timeout: 10_000 }).trim());
const key = createPrivateKey(await readFile(keyPath));
if (key.asymmetricKeyType !== "ed25519") throw new Error("Windows sync updates require an Ed25519 private key");
const sha256 = createHash("sha256").update(bundle).digest("hex");
const signature = sign(null, Buffer.from(windowsSyncSignedMetadata(version, sha256)), key).toString("base64");
const payload = JSON.stringify(WindowsSyncUpdate.parse({ version, sha256, signature, bundle: bundle.toString("base64") }));
if (Buffer.byteLength(payload) > WINDOWS_SYNC_UPDATE_LIMIT) throw new Error("Windows sync update exceeds size limit");
const temporary = `${output}.${randomUUID()}.tmp`;
try {
  await writeFile(temporary, payload, { flag: "wx" });
  await rename(temporary, output);
} finally {
  await rm(temporary, { force: true });
}
console.log(`Signed Windows sync update ${version}: ${output}`);
