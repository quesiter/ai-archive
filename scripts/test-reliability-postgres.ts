import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { writeFile, unlink } from "node:fs/promises";
import { createWriteStream, readFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { resolve } from "node:path";
import type { CaptureSnapshotV1 } from "@chatarchive/contracts";
import { sqlClient as sql, closeDatabase } from "../apps/server/src/db.js";
import { ingestCapture } from "../apps/server/src/services/capture.js";
import { createBackupArchive, createBackupArchiveStream, restoreBackupArchive, verifyBackupArchive } from "../apps/server/src/services/backup.js";
import { createRestoreUpload, getRestoreJob, maintenanceRestoreJob, processRestoreJob, failStaleRestoreJobs } from "../apps/server/src/services/restore.js";
import { checkArchiveIntegrity } from "../apps/server/src/services/archive-integrity.js";
import { stopBoss } from "../apps/server/src/services/queue.js";

assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/chatarchive_reliability_test_\d+$/,
  "Reliability tests require a disposable chatarchive_reliability_test_<digits> database");
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.DATABASE_URL!).hostname),
  "Reliability tests require a local isolated PostgreSQL instance");
let checks = 0;
async function check(name: string, operation: () => Promise<void>) {
  await operation();
  checks++;
  console.log(`PASS ${name}`);
}
const device = randomUUID();
const session = randomUUID();
const snapshot: CaptureSnapshotV1 = {
  schemaVersion: 1, provider: "codex", sessionId: session, title: "Synthetic reliability fixture",
  adapterVersion: "reliability-test", captureMode: "import", triggerReason: "local_file_rewritten",
  capturedAt: new Date().toISOString(), branchFingerprint: "reliability",
  completeness: { status: "complete", topReached: true, bottomReached: true, stable: true },
  messages: [
    { ordinal: 0, externalMessageId: "user-1", role: "user", segments: [{ type: "text", content: "验证项目归档与灾备恢复" }] },
    { ordinal: 1, externalMessageId: "assistant-1", role: "assistant", segments: [{ type: "text", content: "Synthetic answer for PostgreSQL reliability checks" }] },
  ],
};

async function main() {
try {
  await check("all migrations apply to a fresh PostgreSQL database", async () => {
    const [result] = await sql`select count(*)::int as count from drizzle.__drizzle_migrations`;
    const journal = JSON.parse(readFileSync(resolve(process.cwd(), "migrations/meta/_journal.json"), "utf8"));
    assert.equal(result!.count, journal.entries.length);
  });
  await sql`insert into devices(id,name,kind,token_hash) values(${device},'Synthetic reliability device','local_sync',${randomUUID()})`;
  const receipt = await ingestCapture(snapshot, device, "reliability-initial");
  const attachment = Buffer.from([0, 255, 128, 9, 10, 92, 34, 65]);
  const [blob] = await sql`insert into attachment_blobs(digest,byte_size)
    values(encode(sha256(${attachment}::bytea), 'hex'),${attachment.length}) returning digest`;
  await sql`insert into attachment_parts(digest,part,payload,part_hash)
    values(${blob!.digest},0,${attachment},${blob!.digest})`;
  await sql`insert into conversation_attachments(conversation_id, message_key, filename, digest)
    values (${receipt.conversationId}, 'user-1', 'fixture.bin', ${blob!.digest}),
    (${receipt.conversationId}, 'user-1', 'alias.bin', ${blob!.digest})`;
  const baseline = await sql`select id,content_integrity_hash from conversation_revisions order by id`;
  const archive = await createBackupArchive();
  await check("deduplicated backups and legacy inline attachments restore to one content object", async () => {
    const payload = JSON.parse(gunzipSync(archive.buffer).toString());
    assert.equal(payload.tables.attachmentParts.length,1);
    assert.equal(payload.tables.conversationAttachments.length,2);
    for (const row of payload.tables.conversationAttachments) row.payload = payload.tables.attachmentParts[0].payload;
    delete payload.tables.attachmentParts;
    await restoreBackupArchive(archive.filename, gzipSync(JSON.stringify(payload)));
    assert.equal((await sql`select link_count from attachment_blobs`)[0]?.link_count,2);
    assert.equal((await sql`select * from attachment_parts`).length,1);
  });
  await check("legacy and damaged backups cannot silently replace attachments", async () => {
    const payload = JSON.parse(gunzipSync(archive.buffer).toString());
    const [row] = payload.tables.conversationAttachments;
    row.digest = "0".repeat(64);
    await assert.rejects(restoreBackupArchive(archive.filename, gzipSync(JSON.stringify(payload))), /附件/);
    delete payload.tables.conversationAttachments;
    await assert.rejects(restoreBackupArchive(archive.filename, gzipSync(JSON.stringify(payload))), /附件/);
    assert.deepEqual((await sql`select payload from attachment_parts`)[0]?.payload, attachment);
  });
  await check("consistent backup verifies and has no critical archive errors", async () => {
    assert.equal((await verifyBackupArchive(archive.filename, archive.buffer)).ok, true);
    const integrity = await checkArchiveIntegrity();
    assert.equal(integrity.ok, true, JSON.stringify(integrity.errors));
  });
  const interruptedTask = randomUUID();
  await sql`insert into background_tasks(id,kind,status) values(${interruptedTask}, 'search_rebuild', 'running')`;
  const streamArchive = await createBackupArchiveStream();
  const job = await createRestoreUpload(streamArchive.filename);
  await pipeline(streamArchive.stream, createWriteStream(job.stagedPath));
  await check("streamed NDJSON restores facts, rebuilds search and releases interrupted jobs", async () => {
    assert.match(streamArchive.filename, /\.ndjson\.gz$/);
    assert.equal(Object.hasOwn(streamArchive.counts, "archiveAccessTokens"), false);
    await processRestoreJob(job.id);
    const finished = await getRestoreJob(job.id);
    assert.equal(finished?.status, "completed", finished?.error ?? "restore did not complete");
    assert.ok(finished?.factsCommittedAt);
    assert.equal(finished?.stagedDeletedAt instanceof Date, true);
    assert.equal(await maintenanceRestoreJob(), null);
    const [interrupted] = await sql`select status, error from background_tasks where id=${interruptedTask}`;
    assert.equal(interrupted?.status, "failed");
    assert.match(interrupted?.error ?? "", /重新运行/);
    assert.deepEqual(await sql`select id,content_integrity_hash from conversation_revisions order by id`, baseline);
    const [found] = await sql`select count(*)::int as count from conversation_search_chunks where content ilike '%PostgreSQL%'`;
    assert.ok(found!.count > 0);
    assert.deepEqual((await sql`select payload from attachment_parts`)[0]?.payload, attachment);
  });
  await check("pre-commit interruption preserves original facts", async () => {
    await assert.rejects(restoreBackupArchive(archive.filename, archive.buffer, {
      onPhase: async (phase) => { if (phase === "restoring") throw new Error("Synthetic pre-commit interruption"); },
    }), /Synthetic pre-commit interruption/);
    assert.deepEqual(await sql`select id,content_integrity_hash from conversation_revisions order by id`, baseline);
  });
  await check("invalid staged backup fails without opening partial facts or maintenance", async () => {
    const invalid = await createRestoreUpload("invalid.json.gz");
    await writeFile(invalid.stagedPath, Buffer.from("not a valid backup"));
    await assert.rejects(processRestoreJob(invalid.id));
    assert.equal((await getRestoreJob(invalid.id))?.status, "failed");
    assert.equal(await maintenanceRestoreJob(), null);
    assert.deepEqual(await sql`select id,content_integrity_hash from conversation_revisions order by id`, baseline);
  });
  await check("post-commit interruption persists checkpoint and recovery survives missing staging file", async () => {
    const recovery = await createRestoreUpload(archive.filename);
    await writeFile(recovery.stagedPath, archive.buffer);
    await assert.rejects(restoreBackupArchive(archive.filename, archive.buffer, {
      restoreJobId: recovery.id,
      onPhase: async (phase) => { if (phase === "rebuilding_search") throw new Error("Synthetic post-commit interruption"); },
    }), /Synthetic post-commit interruption/);
    const checkpoint = await getRestoreJob(recovery.id);
    assert.ok(checkpoint?.factsCommittedAt);
    assert.equal(checkpoint?.status, "rebuilding_search");
    assert.ok(await maintenanceRestoreJob());
    await sql`update restore_jobs set updated_at=now()-interval '13 hours' where id=${recovery.id}`;
    await failStaleRestoreJobs();
    assert.equal((await getRestoreJob(recovery.id))?.status, "recovery_required");
    await unlink(recovery.stagedPath);
    await processRestoreJob(recovery.id);
    assert.equal((await getRestoreJob(recovery.id))?.status, "completed");
    assert.equal(await maintenanceRestoreJob(), null);
    assert.deepEqual(await sql`select id,content_integrity_hash from conversation_revisions order by id`, baseline);
  });
  await check("archive and immutable capture receipt remain consistent after recovery", async () => {
    const integrity = await checkArchiveIntegrity();
    assert.equal(integrity.ok, true, JSON.stringify(integrity.errors));
    const [run] = await sql`select receipt from capture_runs where idempotency_key='reliability-initial' and device_id=${device}`;
    assert.equal(run?.receipt.conversationId, receipt.conversationId);
    assert.deepEqual((await sql`select payload from attachment_parts`)[0]?.payload, attachment);
  });
  await check("a simultaneous capture and reassignment keep exactly one current project rollup", async () => {
    const id = randomUUID(), otherId = randomUUID(), first = randomUUID(), second = randomUUID();
    await sql`insert into conversations (id,provider,external_session_id) values (${id},'codex',${id}),(${otherId},'codex',${otherId})`;
    await sql`insert into projects (id,name,normalized_name) values
      (${first},${first},${first}),(${second},${second},${second})`;
    await sql`insert into conversation_projects(conversation_id,project_id) values (${id},${first}),(${otherId},${first})`;
    const editor = await sql.reserve();
    try {
      const session = await editor`select pg_backend_pid() as pid`;
      const pid = session[0]!.pid;
      let change: Promise<unknown> | undefined;
      try {
        await sql.begin(async capture => {
          await capture`update conversations set updated_at=updated_at+interval '1 second' where id=${id}`;
          await editor`set lock_timeout='5s'`;
          await editor`update conversation_projects set project_id=${second} where conversation_id=${otherId}`;
          // Start the other transaction before committing the refresh. Check
          // that it actually waited on us instead of relying on a fixed delay.
          change = editor`update conversation_projects set project_id=${second},locked_by_user=true
            where conversation_id=${id}`.execute();
          for (let i = 0; i < 100; i++) {
            const [row] = await capture`select pg_backend_pid()=any(pg_blocking_pids(${pid})) as blocked`;
            if (row?.blocked) return;
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          assert.fail("concurrent reassignment never waited for the capture");
        });
      } finally {
        await change;
      }
      const rows = await sql`select r.project_id, r.conversation_id, cp.locked_by_user
        from project_conversation_rollups r join conversation_projects cp on cp.conversation_id=r.source_conversation_id
        where r.source_conversation_id=${id}`;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.project_id, second);
      assert.equal(rows[0]?.conversation_id, id);
      assert.equal(rows[0]?.locked_by_user, true);
    } finally {
      await editor`reset lock_timeout`;
      editor.release();
      await sql`delete from conversations where id in (${id},${otherId})`;
      await sql`delete from projects where id in (${first},${second})`;
    }
  });
  console.log(`PASS ${checks} PostgreSQL reliability scenarios (synthetic data; injected checkpoint interruptions)`);
} finally {
  await stopBoss();
  await closeDatabase();
}
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
