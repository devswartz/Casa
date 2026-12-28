#!/usr/bin/env bash
# Back up the casa audit log. Mirrors the Notivelo backup pattern, including
# the lesson that cost an outage there: the plain sqlite3 CLI CREATES its
# target if missing, so a backup that runs before the app's first boot leaves a
# root-owned empty database the app can never write. Hence both guards below.
set -euo pipefail

SRC=/opt/casa/data/casa.db
DEST=/opt/casa/backups
KEEP=14      # config and maint families
KEEP_DB=7    # casa-*.db.gz: each is hundreds of MB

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
ls -1t "$DEST"/casa-*.db.gz 2>/dev/null | tail -n +$((KEEP_DB + 1)) | xargs -r rm -f
echo "casa_backup: wrote $OUT.gz"

# The maintenance layer's own event log (src/maint-store.ts): a separate file
# on purpose, so it is backed up on its own, with the same read-only guard.
MSRC=/opt/casa/data/maint.db
if [ -f "$MSRC" ]; then
  MOUT="$DEST/maint-$STAMP.db"
  sqlite3 "file:$MSRC?mode=ro" ".backup '$MOUT'"
  gzip -f "$MOUT"
  ls -1t "$DEST"/maint-*.db.gz 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
  echo "casa_backup: wrote $MOUT.gz"
fi

# ------------------------------------------------------- the house itself ---
# Until 2026-11-28 the database was the only thing here worth backing up,
# because everything else lived in git. That stopped being true the day the
# repo went public: config/*.yaml — the policy, the user map, the Home list,
# the Lab panel map, the roster the People map reads — all left the repo and
# now exist ONLY on this box. So did docs/design, including the People design
# note. One container, one directory, no copy anywhere.
#
# The secrets go in too. They are also in the vault, but a backup that
# restores the app except for the one file it needs to talk to Home Assistant
# is not a backup. Mode 0600 because of it.
CFG="$DEST/casa-config-$STAMP.tgz"
tar czf "$CFG" -C /opt/casa \
  config \
  secrets \
  docs/design \
  .env .env.demo .env.idp 2>/dev/null || true
chmod 600 "$CFG"

# Prove it is readable and non-empty rather than trusting tar's exit code —
# an unreadable archive discovered at restore time is the whole failure mode.
if ! tar tzf "$CFG" >/dev/null 2>&1; then
  echo "casa_backup: FAILED — $CFG is not a readable archive" >&2
  exit 1
fi
n=$(tar tzf "$CFG" | wc -l)
[ "$n" -ge 10 ] || { echo "casa_backup: FAILED — only $n entries in $CFG" >&2; exit 1; }

ls -1t "$DEST"/casa-config-*.tgz 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
echo "casa_backup: wrote $CFG ($n entries)"
