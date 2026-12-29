// pnpm --filter @chatarchive/server exec tsx benchmarks/archive-list.ts
// Synthetic, in-memory PostgreSQL only. Exercise the real page query without loading a user's archive.
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { PgDialect } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { conversationSearchPageQuery } from "../src/services/conversation-list-query.js";

const pg = new PGlite({ extensions: { pg_trgm } });
const dialect = new PgDialect();
const owner = "00000000-0000-4000-8000-000000000001";
try {
  await pg.exec(`
    create extension pg_trgm;
    create table conversations as select md5(i::text)::uuid id, '${owner}'::uuid user_id,
      case when i%2=0 then 'codex' else 'chatgpt' end provider,
      'session-'||i external_session_id, null::text parent_external_session_id,
      'Archive '||i||repeat(' conversation', 4) title, 'https://example.org/'||i canonical_url,
      '2026-01-01'::timestamptz + i*interval '1 second' updated_at, null::timestamptz deleted_at,
      true is_main from generate_series(1,100000) i;
    alter table conversations add primary key(id);
    create index on conversations(updated_at desc,id desc) where deleted_at is null;
    create index on conversations(user_id,updated_at desc);
    create unique index on conversations(user_id,provider,external_session_id);
    create index on conversations using gin(title gin_trgm_ops);
    create index on conversations using gin(external_session_id gin_trgm_ops) where deleted_at is null;
    create table projects as select md5('project')::uuid id,'Demo' name;
    alter table projects add primary key(id);
    create table conversation_projects as select id conversation_id,md5('project')::uuid project_id,
      true locked_by_user,1::real confidence,null::text suggested_name from conversations;
    alter table conversation_projects add primary key(conversation_id);
    create table conversation_revisions as select id, id conversation_id from conversations;
    alter table conversation_revisions add primary key(id);
    create table conversation_search_chunks as select id revision_id,
      case when provider='codex' then 'sample needle' else 'sample' end content from conversations;
    alter table conversation_search_chunks add column search_vector tsvector generated always as (to_tsvector('simple',content)) stored;
    create index on conversation_search_chunks using gin(search_vector);
    create index on conversation_search_chunks using gin(content gin_trgm_ops);
    analyze;
  `);
  const base = sql`conversations.user_id=${owner} and conversations.deleted_at is null and conversations.is_main`;
  // Reproduce the old unranked route's two separate statements, including the project joins.
  const oldCount = dialect.sqlToQuery(sql`select count(*)::int total from conversations where ${base}`);
  const oldPage = dialect.sqlToQuery(sql`select conversations.id, provider, external_session_id, title,
    canonical_url, updated_at, a.project_id, p.name, a.locked_by_user, a.confidence, a.suggested_name
    from conversations left join conversation_projects a on a.conversation_id=conversations.id
    left join projects p on p.id=a.project_id where ${base}
    order by updated_at desc, conversations.id desc limit 100 offset 90000`);
  const previous = [];
  for (let i = 0; i < 4; i++) {
    const start = performance.now();
    const counts = await pg.query<{total:number}>(oldCount.sql, oldCount.params);
    const rows = await pg.query<{external_session_id:string}>(oldPage.sql, oldPage.params);
    if (i > 0) previous.push(Math.round(performance.now() - start));
    assert.equal(counts.rows[0]?.total, 100000);
    assert.equal(rows.rows[0]?.external_session_id, "session-10000");
  }
  console.log("legacy list offset 90000", previous, "median ms", [...previous].sort((a,b) => a-b)[1]);
  const cases = [
    { name: "provider count", query: sql`select count(*)::int total from conversations where ${base} and provider='codex'`, total: 50000 },
    { name: "cursor", query: conversationSearchPageQuery([base], 100, 0, "", true,
      { time: "2026-01-01T02:46:40Z", id: owner, score: 0 }), total: null },
    { name: "offset 90000", query: conversationSearchPageQuery([base], 100, 90000), total: 100000 },
    { name: "full text offset 40000", query: conversationSearchPageQuery([base], 100, 40000, "needle"), total: 50000 },
  ];
  for (const test of cases) {
    const statement = dialect.sqlToQuery(test.query);
    const ms = [];
    for (let i = 0; i < 4; i++) {
      const start = performance.now();
      const result = await pg.query<{total: number | null; rows?: {externalSessionId:string}[]}>(statement.sql, statement.params);
      if (i > 0) ms.push(Math.round(performance.now() - start));
      const page = result.rows[0]!;
      assert.equal(page.total, test.total);
      if (test.name === "offset 90000") assert.equal(page.rows?.[0]?.externalSessionId, "session-10000");
      if (test.name === "full text offset 40000") assert.equal(page.rows?.[0]?.externalSessionId, "session-20000");
      if (test.name === "cursor") assert.equal(page.rows?.length, 101);
    }
    console.log(test.name, ms, "median ms", [...ms].sort((a,b) => a-b)[1]);
  }
} finally {
  await pg.close();
}
