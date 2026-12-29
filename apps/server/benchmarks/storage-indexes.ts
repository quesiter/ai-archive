// pnpm --filter @chatarchive/server exec tsx benchmarks/storage-indexes.ts
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const migration = await readFile(new URL("../migrations/0042_compact_lookup_indexes.sql", import.meta.url), "utf8");
const pg = new PGlite();
try {
  await pg.exec(`
    create table conversation_revisions as select md5(i::text)::uuid conversation_id,
      repeat(md5(i::text),2) revision_identity_hash from generate_series(1,100000) i;
    create unique index conversation_revision_identity_uidx on conversation_revisions(conversation_id,revision_identity_hash);
    create index conversation_revision_conversation_idx on conversation_revisions(conversation_id);
    create table conversation_search_chunks as select md5(i::text)::uuid message_id,0 chunk_index from generate_series(1,100000) i;
    create unique index conversation_search_chunks_message_chunk_uidx on conversation_search_chunks(message_id,chunk_index);
    create index conversation_search_chunks_message_idx on conversation_search_chunks(message_id);
    analyze;
  `);
  const bytes = async () => Number((await pg.query<{size:string}>(`select
    pg_indexes_size('conversation_revisions')+pg_indexes_size('conversation_search_chunks') as size`)).rows[0]!.size);
  const checks = [
    "select * from conversation_revisions where conversation_id=md5('12345')::uuid",
    "select * from conversation_search_chunks where message_id=md5('54321')::uuid",
  ];
  const before = await bytes();
  const results = await Promise.all(checks.map(async query => (await pg.query(query)).rows));
  await pg.exec(migration);
  const after = await bytes();
  assert.ok(after < before);
  for (const [index, query] of checks.entries()) {
    assert.equal(results[index]?.length, 1);
    assert.deepEqual((await pg.query(query)).rows, results[index]);
    const plan = JSON.stringify((await pg.query("explain " + query)).rows);
    assert.match(plan, /Index (Only )?Scan/);
  }
  console.log({ before, after, savedBytes: before - after });
  await pg.exec("drop index conversation_revision_identity_uidx");
  await assert.rejects(pg.exec(migration), /composite indexes missing or invalid/);
} finally {
  await pg.close();
}
