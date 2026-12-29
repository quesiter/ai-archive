#!/bin/sh
set -eu
umask 077

verify=0
if [ "${1:-}" = --verify ]; then verify=1; shift; fi
if [ "$#" -ne 1 ]; then
  echo "Usage: $0 [--verify] /path/to/trusted-chatarchive.dump" >&2
  exit 2
fi
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
COMPOSE_FILE=${COMPOSE_FILE:-"$ROOT_DIR/deploy/docker-compose.yml"}
ENV_FILE=${ENV_FILE:-"$ROOT_DIR/deploy/.env"}
BACKUP_FILE=$1
[ -s "$BACKUP_FILE" ] && [ -f "$BACKUP_FILE" ] || { echo "Missing or empty backup" >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "Compose environment not found: $ENV_FILE" >&2; exit 1; }

compose() { docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"; }
pg() { compose exec -T postgres "$@"; }

# Use the active container's identifiers even when the caller hasn't sourced .env.
user=$(pg printenv POSTGRES_USER </dev/null)
live=$(pg printenv POSTGRES_DB </dev/null)
case "$live" in ''|template0|template1|postgres|*[!a-zA-Z0-9_-]*) echo "Invalid application database name" >&2; exit 1 ;; esac
[ -n "$user" ] || exit 1
if [ -f "$BACKUP_FILE.sha256" ]; then
  expected=$(awk 'NR==1 {print $1}' < "$BACKUP_FILE.sha256")
  actual=$(sha256sum < "$BACKUP_FILE")
  [ "$expected" = "${actual%% *}" ] || { echo "Backup checksum mismatch" >&2; exit 1; }
fi
toc=$(pg pg_restore --list < "$BACKUP_FILE")
for table in users conversations conversation_revisions messages message_segments; do
  printf '%s\n' "$toc" | grep -q " TABLE DATA public $table " || { echo "Missing $table data" >&2; exit 1; }
done
rebuild=0
if ! printf '%s\n' "$toc" | grep -q ' TABLE DATA public conversation_search_chunks '; then
  rebuild=1
fi

# Only restore dumps from a trusted source. A temporary database is not a security sandbox.
suffix=$(date +%Y%m%d%H%M%S)_$$
stage=chatarchive_verify_$suffix
previous=chatarchive_previous_$suffix
owned=0
stopped=0
cleanup() {
  if [ "$stopped" = 1 ]; then
    compose start app worker || echo "Check database and restart app and worker manually" >&2
  fi
  if [ "$owned" = 1 ]; then
    pg dropdb -U "$user" --if-exists "$stage" </dev/null || echo "Inspect temporary database $stage" >&2
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

echo "Restoring into temporary database $stage"
pg createdb -U "$user" -T template0 "$stage" </dev/null
owned=1
pg pg_restore -U "$user" -d "$stage" --exit-on-error --no-owner --no-privileges < "$BACKUP_FILE"
# Keep credentials inside the application container. Never migrate the live database here.
compose run --rm --no-deps -T -e "STAGE_DB=$stage" -e "REBUILD=$rebuild" migrate node -e '
  const { execFileSync } = require("node:child_process");
  const url = new URL(process.env.DATABASE_URL);
  if (!/^chatarchive_verify_[0-9]+_[0-9]+$/.test(process.env.STAGE_DB)) process.exit(2);
  url.pathname = "/" + process.env.STAGE_DB;
  process.env.DATABASE_URL = url.href;
  if (process.env.CHATARCHIVE_RUNTIME_DATABASE_URL) {
    const runtime = new URL(process.env.CHATARCHIVE_RUNTIME_DATABASE_URL);
    runtime.pathname = url.pathname;
    process.env.CHATARCHIVE_RUNTIME_DATABASE_URL = runtime.href;
  }
  const run = name => execFileSync(process.execPath, ["dist/" + name + ".js"], { stdio: "inherit" });
  run("migrate");
  if (process.env.REBUILD === "1") run("rebuild-search");
' </dev/null
pg psql -X -U "$user" -d "$stage" -v ON_ERROR_STOP=1 <<'SQL'
SELECT count(*) AS conversations FROM public.conversations;
SELECT count(*) AS messages FROM public.messages;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.message_segments s LEFT JOIN public.messages m ON m.id=s.message_id WHERE m.id IS NULL)
    OR EXISTS (SELECT 1 FROM public.messages m LEFT JOIN public.conversation_revisions r ON r.id=m.revision_id WHERE r.id IS NULL)
    OR EXISTS (SELECT 1 FROM public.conversation_revisions r LEFT JOIN public.conversations c ON c.id=r.conversation_id WHERE c.id IS NULL)
  THEN RAISE EXCEPTION 'Broken archive references'; END IF;
END $$;
SQL
if [ "$verify" = 1 ]; then echo "Restore rehearsal passed."; exit 0; fi

echo "Switch $live to this restored copy? Writes after the backup will remain in $previous. Type RESTORE to continue:"
read -r confirmation
[ "$confirmation" = RESTORE ] || exit 1
stopped=1
compose stop app worker
# One transaction: an active connection or naming conflict rolls back the whole switch.
pg psql -X -U "$user" -d template1 -v ON_ERROR_STOP=1 -v live="$live" -v stage="$stage" -v previous="$previous" <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '10s';
ALTER DATABASE :"live" RENAME TO :"previous";
ALTER DATABASE :"previous" ALLOW_CONNECTIONS false;
ALTER DATABASE :"stage" RENAME TO :"live";
COMMIT;
SQL
owned=0
echo "Original database retained offline as $previous. Check the restored service before retiring it."
compose start app worker
stopped=0
echo "Restore complete."
