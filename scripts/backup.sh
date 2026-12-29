#!/bin/sh
set -eu
umask 077

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
COMPOSE_FILE=${COMPOSE_FILE:-"$ROOT_DIR/deploy/docker-compose.yml"}
ENV_FILE=${ENV_FILE:-"$ROOT_DIR/deploy/.env"}
BACKUP_ROOT=${BACKUP_ROOT:-"/volume1/backup/chatarchive"}
DAY=$(date +%u)
MONTH_DAY=$(date +%d)
mode=${BACKUP_MODE:-full}
case "$mode" in
  scheduled) if [ "$DAY" = 7 ] || [ "$MONTH_DAY" = 01 ]; then mode=full; else mode=facts; fi ;;
  full|facts) ;;
  *) echo "Unknown BACKUP_MODE: $mode" >&2; exit 2 ;;
esac

docker_cli() {
  if docker info >/dev/null 2>&1; then
    docker "$@"
    return
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n docker info >/dev/null 2>&1; then
    sudo -n docker "$@"
    return
  fi
  echo "Docker daemon is not accessible with the current account." >&2
  return 127
}

[ -f "$ENV_FILE" ] || { echo "Compose environment not found: $ENV_FILE" >&2; exit 1; }
if [ -z "${BACKUP_NAS_OUTBOX+x}" ]; then
  BACKUP_NAS_OUTBOX=$(sed -n 's/^BACKUP_NAS_OUTBOX=//p' "$ENV_FILE" | tail -n 1 | sed 's/^"//; s/"$//')
fi
destination_root=$BACKUP_ROOT
period=daily
if [ -n "$BACKUP_NAS_OUTBOX" ]; then
  destination_root=$BACKUP_NAS_OUTBOX
  [ -d "$destination_root" ] || { echo "NAS outbox unavailable: $destination_root" >&2; exit 1; }
  period=${BACKUP_CLASS:-daily}
  case "$period:$mode" in daily:*|pre-upgrade:full) ;; *) echo "Invalid backup class or mode" >&2; exit 2 ;; esac
fi
mkdir -p "$destination_root/$period"
if command -v flock >/dev/null 2>&1; then
  exec 9>"$destination_root/.backup.lock"
  flock -x 9
fi
STAMP=$(date +%Y-%m-%d_%H%M%S)

name="chatarchive_$STAMP.dump"
set --
if [ "$mode" = facts ]; then
  name="chatarchive_${STAMP}-facts.dump"
  set -- --exclude-table-data=public.conversation_search_chunks \
    --exclude-table-data=public.conversation_search_documents \
    --exclude-table-data=public.conversation_search_terms \
    --exclude-table-data=public.conversation_search_term_buckets \
    --exclude-table-data='archive_semantic.*'
fi
LATEST="$destination_root/$period/$name"
[ ! -e "$LATEST" ] || { echo "Backup already exists: $LATEST" >&2; exit 1; }
partial=$(mktemp "$destination_root/$period/.chatarchive-XXXXXX")
archive_partial=
trap 'rm -f "$partial"; if [ -n "$archive_partial" ]; then rm -f "$archive_partial"; fi' EXIT
pg() { docker_cli compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" exec -T postgres "$@"; }
database=$(pg printenv POSTGRES_DB </dev/null)
backup_login=$(awk '/^[[:space:]]*(export[[:space:]]+)?CHATARCHIVE_BACKUP_USER([[:space:]]|=|$)/ {sub(/\r$/, ""); print}' "$ENV_FILE")
case "$backup_login" in
  CHATARCHIVE_BACKUP_USER=chatarchive_backup) user=chatarchive_backup ;;
  '') user=$(pg printenv POSTGRES_USER </dev/null) ;;
  *) echo "Invalid CHATARCHIVE_BACKUP_USER" >&2; exit 1 ;;
esac
[ -n "$database" ] && [ -n "$user" ] || { echo "Database configuration unavailable" >&2; exit 1; }
pg pg_dump -U "$user" -d "$database" --role=pg_read_all_data --no-password \
  --format=custom --no-owner --no-privileges --exclude-table-data=public.attachment_upload_parts "$@" > "$partial"

# Do not publish or prune previous dumps unless PostgreSQL can read the new archive.
toc=$(pg pg_restore --list < "$partial")
for table in users conversations conversation_revisions messages message_segments; do
  printf '%s\n' "$toc" | grep -q " TABLE DATA public $table " || { echo "Missing $table data" >&2; exit 1; }
done
# Decode the entire stream as SQL without executing it. A readable header alone
# cannot detect a dump interrupted during the final table.
pg pg_restore --exit-on-error --file=/dev/null < "$partial"

archive_full() {
  mkdir -p "$1"
  if [ -e "$1/$name" ]; then cmp -s "$partial" "$1/$name"; return; fi
  if ! ln "$partial" "$1/$name" 2>/dev/null; then
    archive_partial=$(mktemp "$1/.chatarchive-XXXXXX")
    cp "$partial" "$archive_partial"
    cmp -s "$partial" "$archive_partial" || return 1
    mv "$archive_partial" "$1/$name"
    archive_partial=
  fi
}

prune_count() {
  find "$1" -type f -name 'chatarchive_*.dump' | sort -r | awk -v keep="$2" 'NR > keep' |
    while IFS= read -r old_backup; do rm -f "$old_backup"; done
}

if [ "$period" = daily ] && [ "$mode" = full ] && [ "$DAY" = 7 ]; then
  archive_full "$destination_root/weekly"
  if [ -z "$BACKUP_NAS_OUTBOX" ]; then prune_count "$destination_root/weekly" 4; fi
fi
if [ "$period" = daily ] && [ "$mode" = full ] && [ "$MONTH_DAY" = 01 ]; then
  archive_full "$destination_root/monthly"
  if [ -z "$BACKUP_NAS_OUTBOX" ]; then prune_count "$destination_root/monthly" 12; fi
fi
mv "$partial" "$LATEST"
if [ -z "$BACKUP_NAS_OUTBOX" ]; then prune_count "$destination_root/daily" 7; fi
echo "Backup complete: $LATEST"
