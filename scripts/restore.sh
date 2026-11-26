#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 /path/to/archive.dump" >&2
  exit 2
fi

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
COMPOSE_FILE=${COMPOSE_FILE:-"$ROOT_DIR/deploy/docker-compose.yml"}
ENV_FILE=${ENV_FILE:-"$ROOT_DIR/deploy/.env"}
BACKUP_FILE=$1

[ -f "$BACKUP_FILE" ] || { echo "Backup not found: $BACKUP_FILE" >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "Compose environment not found: $ENV_FILE" >&2; exit 1; }

compose() {
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}
toc=$(compose exec -T postgres pg_restore --list < "$BACKUP_FILE")
printf '%s\n' "$toc" | grep -q ' TABLE DATA public messages ' || { echo "Missing archive message data in dump" >&2; exit 1; }
rebuild=0
if printf '%s\n' "$toc" | grep -q ' TABLE public conversation_search_chunks ' &&
   ! printf '%s\n' "$toc" | grep -q ' TABLE DATA public conversation_search_chunks '; then
  compose run --rm --no-deps -T app sh -ec 'test -r dist/rebuild-search.js' </dev/null
  rebuild=1
fi

echo "This replaces all data in ${POSTGRES_DB:-archive}. Type RESTORE to continue:"
read confirmation
[ "$confirmation" = "RESTORE" ] || exit 1

compose stop app worker
compose exec -T postgres \
  dropdb -U "${POSTGRES_USER:-archive}" --if-exists "${POSTGRES_DB:-archive}"
compose exec -T postgres \
  createdb -U "${POSTGRES_USER:-archive}" "${POSTGRES_DB:-archive}"
compose exec -T postgres \
  pg_restore -U "${POSTGRES_USER:-archive}" -d "${POSTGRES_DB:-archive}" \
  --exit-on-error --no-owner --no-privileges < "$BACKUP_FILE"
if [ "$rebuild" = 1 ]; then
  compose run --rm --no-deps -T app sh -ec 'node dist/migrate.js && node dist/rebuild-search.js'
fi
compose start app worker
echo "Restore complete."
