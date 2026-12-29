import PgBoss from "pg-boss";
import postgres from "postgres";
import { config } from "../config.js";
import { sqlClient } from "../db.js";
import { queueNames } from "./queue.js";

export function validateRuntimeUrl(admin: string, runtime: string): void {
  const source = URL.parse(admin);
  const target = URL.parse(runtime);
  if (!source || !target || !["postgres:", "postgresql:"].includes(target.protocol) ||
      source.host !== target.host || source.pathname !== target.pathname ||
      target.username !== "chatarchive_runtime" || decodeURIComponent(source.username) === target.username ||
      !target.password || decodeURIComponent(source.password) === decodeURIComponent(target.password) ||
      target.search || target.hash) {
    throw new Error("CHATARCHIVE_RUNTIME_DATABASE_URL requires chatarchive_runtime, a separate password and the migration database");
  }
}

// pg-boss creates a partition per queue. Create them as the migration owner before
// granting DML, without starting scheduled jobs or supervising the restored data.
async function ensureQueues() {
  const boss = new PgBoss({
    connectionString: config.DATABASE_URL, schema: "pgboss", schedule: false, supervise: false,
  });
  try {
    await boss.start();
    for (const name of [...Object.values(queueNames), "__pgboss__send-it"]) await boss.createQueue(name);
  } finally {
    await boss.stop();
  }
}

export async function prepareRuntimeGrants(runtime: string) {
  const client = postgres(runtime, { max: 1, connect_timeout: 10 });
  try {
    const [role] = await client`
      select rolname from pg_roles where rolname=current_user and rolname='chatarchive_runtime'
        and not (rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls)
        and not exists (select 1 from pg_auth_members m where m.member=pg_roles.oid)
        and not has_database_privilege(current_database(), 'CREATE')
        and not exists (select 1 from pg_namespace n where n.nspname in ('public','pgboss','archive_semantic')
          and has_schema_privilege(n.oid,'CREATE'))
        and not exists (select 1 from pg_class c where c.relowner=pg_roles.oid and c.relkind in ('r','p'))
    `;
    if (!role) throw new Error("chatarchive_runtime must be a dedicated non-owner login without elevated privileges");
    await ensureQueues();
    await sqlClient.begin(async transaction => {
      for (const schema of ["public", "pgboss", "archive_semantic"]) {
        const [available] = await transaction`select 1 from pg_namespace where nspname=${schema}`;
        if (!available) continue;
        await transaction`grant usage on schema ${transaction(schema)} to chatarchive_runtime`;
        await transaction`grant select, insert, update, delete on all tables in schema ${transaction(schema)} to chatarchive_runtime`;
        await transaction`grant usage, select on all sequences in schema ${transaction(schema)} to chatarchive_runtime`;
      }
    });
    await client`select id from conversations limit 0`;
  } finally {
    await client.end();
  }
}
