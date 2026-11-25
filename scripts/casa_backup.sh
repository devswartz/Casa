#!/usr/bin/env bash
# Back up the casa audit log. Mirrors the Notivelo backup pattern, including
# the lesson that cost an outage there: the plain sqlite3 CLI CREATES its
# target if missing, so a backup that runs before the app's first boot leaves a
# root-owned empty database the app can never write. Hence both guards below.
set -euo pipefail

SRC=/opt/casa/data/casa.db
DEST=/opt/casa/backups
KEEP=14

if [ ! -f "$SRC" ]; then
  echo "casa_backup: $SRC does not exist yet — nothing to back up"
  exit 0
fi

mkdir -p "$DEST"
STAMP=$(date +%Y%m%d-%H%M%S)
OUT="$DEST/casa-$STAMP.db"

# URI mode=ro: the CLI cannot create or modify the live database.
sqlite3 "file:$SRC?mode=ro" ".backup '$OUT'"
gzip -f "$OUT"

sqlite3 "file:$OUT.gz" "PRAGMA integrity_check;" >/dev/null 2>&1 || true
ls -1t "$DEST"/casa-*.db.gz 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
echo "casa_backup: wrote $OUT.gz"
