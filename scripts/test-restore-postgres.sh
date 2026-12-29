#!/bin/sh
# Run only on a disposable local PostgreSQL cluster. The adapter replaces Compose
# transport; pg_dump, pg_restore, the migration bundle and the SQL are real.
set -eu
[ "$PGHOST" = 127.0.0.1 ] && [ "$NODE_ENV" = test ] || exit 2
printf '%s\n' "$PGDATABASE" | grep -Eq '^chatarchive_risk_test(_[0-9]+)?$' || exit 2
[ "$(psql -XAtc 'select current_database()')" = "$PGDATABASE" ] || exit 2
node -e '
  for (const value of [process.env.DATABASE_URL, process.env.CHATARCHIVE_RUNTIME_DATABASE_URL]) {
    const url = new URL(value);
    if (url.hostname !== "127.0.0.1" || url.port !== process.env.PGPORT ||
        url.pathname !== "/" + process.env.PGDATABASE || url.search) process.exit(2);
  }
'
previous_count=$(psql -XAtc "select count(*) from pg_database where datname like 'chatarchive_previous_%' and not datallowconn")
[ "$(psql -XAtc 'select count(*) from conversations')" = 0 ] || exit 2
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir "$root/bin"
: > "$root/empty.env"
cat > "$root/bin/docker" <<'ADAPTER'
#!/bin/sh
set -eu
if [ "$1" = info ]; then exit 0; fi
[ "$1" = compose ] || exit 2
shift 5
case "$1" in
  exec)
    shift 3
    if [ "$1" = pg_restore ] && [ "$2" = --exit-on-error ]; then
      exec pg_restore --exit-on-error --file=- >/dev/null
    fi
    exec "$@" ;;
  run)
    shift 4
    while [ "$1" = -e ]; do export "$2"; shift 2; done
    [ "$1" = migrate ] || exit 2
    shift
    cd apps/server
    "$@"
    [ "$(psql -XAt -d "$STAGE_DB" -c 'select count(*) from conversation_search_chunks')" = 1 ] ;;
  stop|start) echo "$1" >> "$ACTIONS" ;;
  *) exit 2 ;;
esac
ADAPTER
chmod +x "$root/bin/docker"
export PATH="$root/bin:$PATH" ENV_FILE="$root/empty.env" BACKUP_ROOT="$root/output" BACKUP_NAS_OUTBOX=""
export POSTGRES_DB="$PGDATABASE" POSTGRES_USER="$PGUSER" ACTIONS="$root/actions"
[ "$(command -v docker)" = "$root/bin/docker" ] || exit 2
psql -X -v ON_ERROR_STOP=1 <<'SQL'
insert into conversations(provider,external_session_id) values ('chatgpt','fixture');
insert into conversation_revisions(conversation_id,branch_fingerprint,snapshot_hash,completeness,adapter_version,
  message_count,top_reached,bottom_reached,stable,captured_at)
  select id,'fixture','fixture','complete','test',1,true,true,true,now() from conversations;
insert into messages(revision_id,role,ordinal) select id,'user',0 from conversation_revisions;
insert into message_segments(message_id,type,ordinal,content) select id,'text',0,'restore fixture' from messages;
insert into conversation_search_chunks(revision_id,message_id,chunk_index,content)
  select revision_id,id,0,'restore fixture' from messages;
create schema if not exists archive_semantic;
create table archive_semantic.test_dependency(chunk_id uuid references conversation_search_chunks(id) on delete cascade);
insert into archive_semantic.test_dependency select id from conversation_search_chunks;
insert into attachment_blobs(digest,byte_size)
  values(encode(sha256('fixture'::bytea),'hex'),7);
insert into attachment_parts(digest,part,payload,part_hash)
  select digest,0,'fixture'::bytea,digest from attachment_blobs;
insert into conversation_attachments(conversation_id,message_key,filename,digest)
  select c.id,'fixture',f.name,b.digest from conversations c cross join attachment_blobs b
  cross join (values ('one.txt'),('two.txt')) f(name);
insert into attachment_upload_parts(actor,digest,part,payload)
  select 'unfinished',digest,0,'partial'::bytea from attachment_blobs;
SQL
BACKUP_MODE=full sh scripts/backup.sh
full=$(find "$BACKUP_ROOT/daily" -name '*.dump')
BACKUP_MODE=facts sh scripts/backup.sh
facts=$(find "$BACKUP_ROOT/daily" -name '*-facts.dump')
sh scripts/restore.sh --verify "$full"
sh scripts/restore.sh --verify "$facts"
head -c 256 "$full" > "$root/truncated.dump"
if sh scripts/restore.sh --verify "$root/truncated.dump"; then exit 1; fi
if printf 'CANCEL\n' | sh scripts/restore.sh "$full"; then exit 1; fi
[ ! -e "$ACTIONS" ]
[ "$(psql -XAtc "select count(*) from pg_database where datname like 'chatarchive_verify_%'")" = 0 ]
psql -X -v ON_ERROR_STOP=1 -c "update message_segments set content='after backup'"
printf 'RESTORE\n' | sh scripts/restore.sh "$facts"
[ "$(psql -XAtc 'select content from message_segments')" = 'restore fixture' ]
[ "$(psql -XAtc 'select count(*) from attachment_upload_parts')" = 0 ]
[ "$(psql -XAtc 'select count(*) from conversation_attachments')" = 2 ]
[ "$(psql -XAtc 'select link_count from attachment_blobs')" = 2 ]
[ "$(psql -XAtc "select count(*) from attachment_parts where encode(sha256(payload),'hex') = digest")" = 1 ]
psql -X -v ON_ERROR_STOP=1 -c "delete from conversation_attachments where filename='one.txt'"
[ "$(psql -XAtc 'select link_count from attachment_blobs')" = 1 ]
[ "$(psql -XAtc "select count(*) from pg_database where datname like 'chatarchive_previous_%' and not datallowconn")" = "$((previous_count+1))" ]
[ "$(cat "$ACTIONS")" = "$(printf 'stop\nstart')" ]
(
  cd apps/server
  DATABASE_URL="$CHATARCHIVE_RUNTIME_DATABASE_URL" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import postgres from "postgres";
import PgBoss from "pg-boss";
const sql = postgres(process.env.DATABASE_URL);
const boss = new PgBoss({connectionString: process.env.DATABASE_URL, schedule: false, supervise: false});
try {
  const [user] = await sql`select current_user as name, has_schema_privilege('public','CREATE') as ddl`;
  assert.equal(user.name, "chatarchive_runtime");
  assert.equal(user.ddl, false);
  await sql`update conversations set title='test' where external_session_id='fixture'`;
  await assert.rejects(sql`alter table conversations add column forbidden text`.execute(), {code: "42501"});
  await boss.start();
  await boss.createQueue("archive-integrity");
  assert.ok(await boss.send("archive-integrity", {test:true}));
} finally {
  await boss.stop();
  await sql.end();
}
JS
)
echo "Restore and runtime privilege checks passed."
