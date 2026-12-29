import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { windowsSyncSignedMetadata } from "@chatarchive/contracts";
import { describe, expect, it } from "vitest";
import { verifyWindowsSyncUpdate } from "../src/windows-sync-update.js";

const signingKeys = generateKeyPairSync("ed25519");
const publicKey = signingKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
const bundle = Buffer.from("console.log('candidate')");
const sha256 = createHash("sha256").update(bundle).digest("hex");
const version = "V3.0.0";
const signature = sign(null, Buffer.from(windowsSyncSignedMetadata(version, sha256)), signingKeys.privateKey).toString("base64");
const update = { version, sha256, signature, bundle: bundle.toString("base64") };

describe("signed Windows sync update", () => {
  it("accepts a trusted newer release across a major version boundary", () => {
    expect(verifyWindowsSyncUpdate(update, "V2.9.9", publicKey)).toEqual({ version, sha256, bundle });
  });

  it("rejects equal and older versions", () => {
    for (const current of ["V3.0.0", "V3.0.1"]) {
      expect(() => verifyWindowsSyncUpdate(update, current, publicKey)).toThrow("version is not newer");
    }
  });

  it("rejects changed metadata, tampered bytes, and an untrusted key", () => {
    expect(() => verifyWindowsSyncUpdate({ ...update, version: "V3.0.1" }, "V2.9.9", publicKey)).toThrow("signature");
    expect(() => verifyWindowsSyncUpdate({ ...update, bundle: "dGFtcGVyZWQ=" }, "V2.9.9", publicKey)).toThrow("checksum");
    const otherKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(() => verifyWindowsSyncUpdate(update, "V2.9.9", otherKey)).toThrow("signature");
  });
});
