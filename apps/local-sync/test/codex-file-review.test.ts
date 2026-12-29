import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { reviewSignatureInput } from "@chatarchive/contracts";
import { expect, it, vi } from "vitest";
import { clipboardRoot, mentionedFiles } from "../src/codex-attachments.js";
import { localThreadDirectories, processReview, verifyReview } from "../src/codex-file-review.js";

it("limits the desktop attachment header to explicit, matching filenames", () => {
  const file = "codex-clipboard-" + randomUUID() + ".png";
  const path = join(tmpdir(), file);
  expect(clipboardRoot(path)).toBe(tmpdir());
  expect(clipboardRoot(join(tmpdir(), "private.png"))).toBeUndefined();
  const refs = mentionedFiles("# Files mentioned by the user:\n\n## " + file + ": " + path +
    "\n## a.md: C:/other.md\n# My request:\n## b.md: C:/b.md");
  expect(refs.map(r => r.filename)).toEqual([file]);
});

it("checks the signature, device, expiry and local thread directory after the transcript is gone", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-review-"));
  try {
    const deviceId = randomUUID(), sessionId = randomUUID();
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    db.exec("CREATE TABLE threads(id TEXT, cwd TEXT)");
    db.prepare("INSERT INTO threads VALUES (?,?)").run(sessionId, root);
    db.close();
    await writeFile(join(root, "报告.md"), "# retained");
    const key = generateKeyPairSync("ed25519");
    const pem = key.publicKey.export({ type: "spki", format: "pem" }).toString();
    const ref = { sessionId, conversationId: randomUUID(), revisionId: randomUUID(), path: "报告.md",
      source: { role: "assistant", createdAt: new Date().toISOString(), fingerprint: "a".repeat(64) } };
    const body = JSON.stringify({ deviceId, expires: Date.now() + 3600_000,
      files: [ref, { ...ref, sessionId: randomUUID() }, { ...ref, path: "../outside.md" }, { ...ref, path: "missing.html" }] });
    const data = { body, signature: sign(null, Buffer.from(reviewSignatureInput(body)), key.privateKey).toString("base64") };
    expect(() => verifyReview(data, randomUUID(), pem)).toThrow();
    expect(() => verifyReview(data, deviceId, pem, Date.now() + 7200_000)).toThrow();
    expect(() => verifyReview({ ...data, body: body.replace("报告", "改写") }, deviceId, pem)).toThrow();
    const plan = verifyReview(data, deviceId, pem);
    const roots = await localThreadDirectories([root]);
    const fetch = vi.fn(async (_url: string, init: RequestInit) => Response.json({
      ...JSON.parse(String(init.body)), id: randomUUID(), messageKey: "codex:" + randomUUID(),
    }));
    vi.stubGlobal("fetch", fetch);
    const device = { deviceId, deviceToken: "test", codexRoots: [root], serverUrl: "https://chatarchive.example" };
    const cursor = { hash: plan.hash, processed: 0, total: 4, verified: 0, skipped: 0 };
    await processReview(plan, roots, device, cursor, 5000, 0);
    await processReview(plan, roots, device, cursor, 5000, 0);
    expect(cursor).toMatchObject({ processed: 4, verified: 1, skipped: 3 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toMatchObject({
      filename: "报告.md", modifiedAt: expect.any(String), data: Buffer.from("# retained").toString("base64"),
    });
  } finally { vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); }
});
