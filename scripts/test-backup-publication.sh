#!/bin/sh
# Isolate the backup script from Docker and any configured NAS paths.
set -eu
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/bin" "$root/output/daily"
: > "$root/empty.env"
cat > "$root/bin/docker" <<'MOCK'
#!/bin/sh
case " $* " in
  *" info "*) exit 0 ;;
  *" printenv POSTGRES_DB "*) echo example_db ;;
  *" printenv POSTGRES_USER "*) echo example_user ;;
  *" pg_dump -U example_user -d example_db "*) printf 'test-archive' ;;
  *" pg_restore --list "*)
    [ "$(cat)" = 'test-archive' ] || exit 1
    for table in users conversations conversation_revisions messages message_segments; do
      echo " TABLE DATA public $table example_user"
    done ;;
  *" pg_restore --exit-on-error --file=/dev/null "*) [ "$(cat)" = 'test-archive' ] && [ "$ALLOW_RESTORE" = yes ] ;;
  *) exit 2 ;;
esac
MOCK
chmod +x "$root/bin/docker"
export PATH="$root/bin:$PATH" ENV_FILE="$root/empty.env" BACKUP_ROOT="$root/output"
export BACKUP_NAS_OUTBOX="" BACKUP_MODE=full
for n in 1 2 3 4 5 6 7; do
  printf 'previous' > "$root/output/daily/archive_000$n.dump"
done
if ALLOW_RESTORE=no sh scripts/backup.sh; then
  echo "Backup published despite failed archive validation" >&2
  exit 1
fi
[ "$(find "$root/output/daily" -type f | wc -l)" -eq 7 ]
[ "$(cat "$root/output/daily/archive_0001.dump")" = previous ]
ALLOW_RESTORE=yes sh scripts/backup.sh
[ "$(find "$root/output/daily" -type f | wc -l)" -eq 7 ]
[ ! -e "$root/output/daily/archive_0001.dump" ]
[ "$(cat "$root"/output/daily/archive_2*.dump)" = test-archive ]
