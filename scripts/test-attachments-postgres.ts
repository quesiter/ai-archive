import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { buildApp } from "../apps/server/src/app.js";
import { closeDatabase, sqlClient as sql } from "../apps/server/src/db.js";
import { claimPairingCode, createPairingCode, createUserAccount } from "../apps/server/src/services/auth.js";
import { ingestCapture } from "../apps/server/src/services/capture.js";
import { runAnalysis } from "../apps/server/src/services/analysis.js";
import { persistAutoTags } from "../apps/server/src/services/tags.js";
import { stopBoss } from "../apps/server/src/services/queue.js";
import { config } from "../apps/server/src/config.js";
import { MAX_ATTACHMENT_BYTES, MAX_INLINE_ATTACHMENT_BYTES, ATTACHMENT_PART_BYTES } from "@chatarchive/contracts";

async function test() {
  const target = new URL(config.DATABASE_URL);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname));
  assert.match(target.pathname, /^\/chatarchive_attachment_test_[0-9]+$/);
  const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
  async function account() {
    const { user } = await createUserAccount({ username: randomUUID(), role: "member", password: randomUUID() });
    const token = randomUUID();
    await sql`insert into web_sessions(token_hash,user_id,expires_at) values(${hash(token)},${user.id},now()+interval '15 minutes')`;
    const device = async (kind: "local_sync" | "chrome_extension") => {
      const { code } = await createPairingCode({ name: "Test", userId: user.id, kind });
      return claimPairingCode({ code, kind });
    };
    return { id: user.id, cookie: "chatarchive_session=" + token, sync: await device("local_sync"), chrome: await device("chrome_extension") };
  }
  const owner = await account(), other = await account();
  const sessionId = randomUUID(), messageKey = randomUUID();
  const { conversationId, revisionId } = await ingestCapture({
    schemaVersion: 1, provider: "chatgpt", sessionId, title: "Attachment test", canonicalUrl: "https://chatgpt.com/c/" + sessionId,
    adapterVersion: "test", captureMode: "full", triggerReason: "manual_retry", branchFingerprint: "main-branch",
    capturedAt: new Date().toISOString(), completeness: { status: "complete", topReached: true, bottomReached: true, stable: true },
    messages: [{ ordinal: 0, externalMessageId: messageKey, role: "assistant", segments: [{ type: "text", content: "File" }] }],
  }, owner.chrome.deviceId, randomUUID(), undefined, owner.id);
  const app = await buildApp();
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const bytes = Buffer.from("89504e470d0a1a0a0000", "hex");
    const info = { sessionId, filename: "示意图.png", digest: hash(bytes), size: bytes.length, data: bytes.toString("base64") };
    const sync = { ...info, conversationId };
    const chrome = { ...info, revisionId, messageKey };
    const send = (token: string, input: unknown) => fetch(base + "/api/v1/captures/attachments", {
      method: "POST", headers: { authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(input),
    });
    const ok = async (response: Response) => {
      if (!response.ok) throw new Error(response.status + " " + (await response.text()).slice(0, 300));
      return await response.json() as any;
    };
    assert.equal((await send(other.sync.token, sync)).status, 404);
    assert.equal((await send(owner.sync.token, { ...sync, sessionId: randomUUID() })).status, 404);
    assert.equal((await send(owner.chrome.token, { ...chrome, messageKey: randomUUID() })).status, 404);
    assert.equal((await send(owner.sync.token, { ...sync, digest: "0".repeat(64) })).status, 422);
    assert.equal((await send(owner.sync.token, { ...sync, size: MAX_ATTACHMENT_BYTES + 1 })).status, 400);
    const [first, again] = await Promise.all([1, 2].map(async () => ok(await send(owner.sync.token, sync))));
    assert.equal(first.id, again.id);
    assert.equal(first.messageKey, null);
    const linked = await ok(await send(owner.chrome.token, chrome));
    assert.equal(linked.id, first.id);
    assert.equal(linked.messageKey, messageKey);
    assert.equal((await ok(await send(owner.sync.token, sync))).id, linked.id);
    const list = base + "/api/v1/conversations/" + conversationId + "/attachments";
    const download = base + "/api/v1/attachments/" + linked.id;
    const headers = { cookie: owner.cookie, origin: config.appOrigin };
    assert.equal((await fetch(download, { headers: { cookie: other.cookie } })).status, 404);
    assert.equal((await fetch(download)).status, 401);
    assert.deepEqual(await ok(await fetch(list, { headers: { cookie: other.cookie } })), []);
    assert.deepEqual(Buffer.from(await (await fetch(download, { headers })).arrayBuffer()), bytes);
    assert.equal((await fetch(download + "?preview=1", { headers })).headers.get("content-type"), "image/png");
    async function manual(data: Buffer, cookie = owner.cookie) {
      const body = new FormData();
      body.append("metadata", JSON.stringify({ filename: "file.svg", size: data.length, digest: hash(data) }));
      body.append("file", new Blob([new Uint8Array(data)]), "file.svg");
      return fetch(list, { method: "POST", body, headers: { ...headers, cookie } });
    }
    assert.equal((await manual(bytes, other.cookie)).status, 404);
    const svg = await ok(await manual(Buffer.from("<svg></svg>")));
    assert.equal((await fetch(base + "/api/v1/attachments/" + svg.id + "?preview=1", { headers })).status, 415);
    const large = await ok(await manual(Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES, 12)));
    assert.equal(large.size, MAX_INLINE_ATTACHMENT_BYTES);
    const rows = await ok(await fetch(list, { headers }));
    assert.equal(rows.length, 3);
    assert.equal(rows[0].previewType, "image/png");
    assert.equal(rows[1].previewType, null);
    const shared = { ...sync, data: undefined, reuse: true, filename: "another.png" };
    const alias = await ok(await send(owner.sync.token, shared));
    assert.notEqual(alias.id, first.id);
    assert.equal((await send(owner.sync.token, { ...shared, filename: "a.MP4" })).status, 415);
    // Even a pre-filter legacy object cannot be relinked as source code.
    const stream = Buffer.alloc(4 * 188);
    for (const offset of [0, 188, 376, 564]) stream[offset] = 0x47;
    const ts = { ...shared, filename: "stream.ts", size: stream.length, digest: hash(stream) };
    assert.equal((await send(owner.sync.token, { ...ts, reuse: undefined, data: stream.toString("base64") })).status, 415);
    await sql`insert into attachment_blobs(digest,byte_size) values(${ts.digest},${stream.length})`;
    await sql`insert into attachment_parts(digest,part,payload,part_hash) values(${ts.digest},0,${stream},${ts.digest})`;
    await sql`insert into conversation_attachments(conversation_id,message_key,filename,digest)
      values(${conversationId},${messageKey},'old.ts',${ts.digest})`;
    assert.equal((await send(owner.sync.token, ts)).status, 415);
    await sql`delete from conversation_attachments where digest=${ts.digest}`;
    const video = Buffer.from("\0\0\0\x18ftypisom");
    assert.equal((await send(owner.sync.token, { ...sync, filename: "fake.txt", digest: hash(video),
      data: video.toString("base64"), size: video.length })).status, 415);
    assert.equal((await send(owner.sync.token, { ...shared, digest: hash("missing") })).status, 204);
    const [content] = await sql`select link_count, count(*) over() as n from attachment_blobs
      join attachment_parts using(digest) where digest=${info.digest}`;
    assert.equal(content!.link_count, 2);
    assert.equal(Number(content!.n), 1);
    const [second] = await sql`insert into conversations(provider,external_session_id,user_id)
      values('chatgpt',${randomUUID()},${other.id}) returning id,external_session_id`;
    const foreign = { ...shared, sessionId: second!.external_session_id, conversationId: second!.id };
    assert.equal((await send(other.sync.token, foreign)).status, 204);
    const savedOther = await ok(await send(other.sync.token, { ...foreign, reuse: undefined, data: info.data }));
    assert.equal((await fetch(base + "/api/v1/attachments/" + savedOther.id, { headers })).status, 404);
    assert.equal((await sql`select link_count from attachment_blobs where digest=${info.digest}`)[0]!.link_count, 3);
    await sql`delete from conversations where id=${second!.id}`;
    assert.equal((await sql`select link_count from attachment_blobs where digest=${info.digest}`)[0]!.link_count, 2);
    assert.deepEqual(Buffer.from(await (await fetch(download, { headers })).arrayBuffer()), bytes);
    await sql`update conversations set deleted_at=now() where id=${conversationId}`;
    assert.equal((await fetch(download, { headers })).status, 404);
    assert.equal((await send(owner.sync.token, sync)).status, 404);
    const localSession = randomUUID(), timestamp = new Date().toISOString();
    const capture = await ingestCapture({
      schemaVersion: 1, provider: "codex", sessionId: localSession, title: "Codex",
      adapterVersion: "test", captureMode: "import", triggerReason: "local_file_rewritten", branchFingerprint: "test-branch",
      capturedAt: timestamp, completeness: { status: "complete", topReached: true, bottomReached: true, stable: true },
      messages: [{ ordinal: 0, role: "user", segments: [{ type: "text", content: "create report" }] },
        { ordinal: 1, role: "assistant", createdAt: timestamp, segments: [{ type: "text", content: "[报告](outputs/report.html)" }] }],
    }, owner.sync.deviceId, randomUUID(), undefined, owner.id);
    const [message] = await sql`SELECT id, fingerprint FROM messages WHERE revision_id=${capture.revisionId} AND ordinal=1`;
    const [project] = await sql`insert into projects(user_id,name,normalized_name)
      values(${owner.id},'Synthetic project','synthetic project') returning id`;
    await sql`insert into conversation_projects(conversation_id,project_id)
      values(${capture.conversationId},${project!.id})`;
    const dashboard = async (cookie: string, suffix = "") =>
      ok(await fetch(base + "/api/v1/dashboard" + suffix, { headers: { ...headers, cookie } }));
    const own = await dashboard(owner.cookie);
    const unrelated = await dashboard(other.cookie);
    assert.equal(own.counts.conversations, 1);
    assert.equal(own.textStats.latestMessageCount, 2);
    assert.ok(own.categoryStats.some((p: { projectId: string }) => p.projectId === project!.id));
    assert.ok(own.captureProviders24h.length > 0);
    assert.equal(unrelated.counts.conversations, 0);
    assert.equal(unrelated.textStats.latestMessageCount, 0);
    assert.equal(unrelated.categoryTotals.categorizedConversationCount, 0);
    assert.deepEqual(unrelated.categoryStats, []);
    assert.deepEqual(unrelated.captureProviders24h, []);
    assert.equal((await dashboard(other.cookie, "/text-stats")).latestMessageCount, 0);
    assert.deepEqual((await dashboard(other.cookie, "/organization")).categoryStats, []);
    console.log("PASS dashboard ownership for main counts, categories, token statistics and capture activity");
    const html = Buffer.from("<script>alert(1)</script>");
    const local = { provider: "codex", sessionId: localSession, revisionId: capture.revisionId,
      source: { role: "assistant", createdAt: timestamp, fingerprint: message!.fingerprint }, filename: "report.html",
      size: html.length, data: html.toString("base64"), digest: hash(html) };
    assert.equal((await send(other.sync.token, local)).status, 404);
    assert.equal((await send(owner.chrome.token, local)).status, 400);
    assert.equal((await send(owner.sync.token, { ...local, revisionId })).status, 404);
    assert.equal((await send(owner.sync.token, { ...local, conversationId })).status, 404);
    assert.equal((await send(owner.sync.token, { ...local, filename: "sample.mkv" })).status, 400);
    assert.equal((await send(owner.sync.token, { ...local, source: { role: "assistant", fingerprint: "1".repeat(64) } })).status, 404);
    const archived = await ok(await send(owner.sync.token, local));
    const modifiedAt = new Date(Date.parse(timestamp) + 60_000).toISOString();
    assert.equal((await ok(await send(owner.sync.token, { ...local, modifiedAt }))).id, archived.id);
    assert.equal(archived.messageKey, "codex:" + message!.id);
    assert.equal(archived.conversationId, capture.conversationId);
    assert.equal((await ok(await send(owner.sync.token, { ...local, conversationId: capture.conversationId,
      source: { role: "assistant", fingerprint: message!.fingerprint } }))).id, archived.id);
    const url = base + "/api/v1/attachments/" + archived.id;
    const report = await fetch(url, { headers });
    assert.match(report.headers.get("content-disposition")!, /^attachment;/);
    assert.deepEqual(Buffer.from(await report.arrayBuffer()), html);
    assert.equal((await fetch(url + "?preview=1", { headers })).status, 415);
    const manualBody = new FormData();
    manualBody.append("metadata", JSON.stringify({ messageKey: archived.messageKey, filename: "report.md", digest: hash(html), size: html.length }));
    manualBody.append("file", new Blob([new Uint8Array(html)]), "report.md");
    const localList = base + "/api/v1/conversations/" + capture.conversationId + "/attachments";
    assert.equal((await ok(await fetch(localList, { method: "POST", body: manualBody, headers }))).messageKey, archived.messageKey);
    const files = await ok(await fetch(localList, { headers }));
    assert.equal(files.length, 2);
    assert.equal(files[0].changedSinceMessage, true);
    assert.equal(Date.parse(files[0].modifiedAt), Date.parse(modifiedAt));
    assert.equal(files[1].changedSinceMessage, null);
    assert.equal((await sql`select link_count from attachment_blobs where digest=${local.digest}`)[0]!.link_count, 2);
    const chunk = Buffer.alloc(ATTACHMENT_PART_BYTES, 91);
    const digest = createHash("sha256");
    for (let i=0; i<8; i++) digest.update(chunk);
    const end = Buffer.from("end");
    const big = { ...local, digest: digest.update(end).digest("hex"), filename: "install.exe",
      size: MAX_INLINE_ATTACHMENT_BYTES + end.length };
    assert.equal((await send(owner.sync.token, { ...big, part: 1, data: chunk.toString("base64") })).status, 409);
    for (let part=0; part<8; part++) {
      const response = await send(owner.sync.token, { ...big, part, data: chunk.toString("base64") });
      assert.equal(response.status, 202);
      assert.equal((await ok(response)).part, part);
    }
    assert.equal((await sql`select 1 from attachment_blobs where digest=${big.digest}`).length, 0);
    const stored = await ok(await send(owner.sync.token, { ...big, part: 8, data: end.toString("base64") }));
    assert.equal(stored.size, big.size);
    const result = await fetch(base + "/api/v1/attachments/" + stored.id, { headers });
    assert.equal(hash(Buffer.from(await result.arrayBuffer())), big.digest);
    assert.equal((await sql`select 1 from attachment_upload_parts where digest=${big.digest}`).length, 0);
    await sql`delete from conversations where id=${capture.conversationId}`;
    assert.equal((await sql`select 1 from attachment_blobs where digest in (${big.digest},${local.digest})`).length, 0);
    assert.equal((await sql`select 1 from attachment_parts where digest in (${big.digest},${local.digest})`).length, 0);
    console.log("PASS Codex history association, ownership, manual linking, deduplication and download-only HTML");
    console.log("PASS content sharing, cross-account isolation, video exclusion, chunk assembly, streaming and last-link deletion");
    const [tag] = await persistAutoTags(conversationId, [{ name: "File review", confidence: 0.95 }], owner.id);
    assert.equal(tag?.userId, owner.id);
    // No conversations exist in this period. No external model or mail is needed.
    for (const account of [owner, other]) {
      const [run] = await sql`insert into analysis_runs(user_id,kind,window_start,window_end,status,stats)
        values(${account.id},'weekly','2020-01-06','2020-01-13','queued','{"sendEmail":false,"generationId":"test"}') returning id`;
      const result = await runAnalysis("weekly",new Date(),{ runId: run!.id });
      assert.ok("reportId" in result);
      const [report] = await sql`select user_id from reports where id=${result.reportId}`;
      assert.equal(report?.user_id, account.id);
    }
    console.log("PASS automatically created tag and same-period reports for two accounts");
  } finally { await app.close(); }
}
test().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(async () => { await stopBoss(); await closeDatabase(); });
