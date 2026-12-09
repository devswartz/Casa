# Notivelo exporter → Postgres (and how casa's Notivelo card reads it)

Status 2026-12-09: **applied on CT115.** Role `notivelo_ro` and
`/etc/notivelo-exporter/pg.env` (libpq `PG*` variables, root 0600) were made by
the Unified Platform manager; the patched exporter is installed with a systemd
drop-in `/etc/systemd/system/notivelo-exporter.service.d/pg.conf`
(`EnvironmentFile=/etc/notivelo-exporter/pg.env`). Backups of the previous script
and unit: `*.bak-<timestamp>` next to them. Rollback: restore the `.bak` script,
remove the drop-in, `daemon-reload`, restart.

## What happened

Prod moved from SQLite to Postgres at ~09:40 CST (pg-prod CT119
`192.168.12.188:5432`, database `productivity`, schema `notivelo`, TLS
verify-full). Notivelo publishes no metrics itself: the series come from
`/usr/local/bin/notivelo_exporter.py` on **CT115** (systemd
`notivelo-exporter`, port 9101, scraped by Prometheus on CT116). That exporter
opens `/opt/noteapp/prod/data/noteapp.db` read-only. After the cutover that
file is a **frozen rollback copy**, so:

- 09:3x-10:20 CST: the sqlite collector went `collector_up=0` with
  `last_seen: unable to open database file` (WAL file without `-shm`, under
  `ProtectSystem=strict`). `q1()` swallows errors, so every prod aggregate
  silently became **0** (users_total 7→0, tasks open 262→0) and the per-user
  series disappeared.
- After 10:20 CST (`-wal`/`-shm` recreated) the collector is back to `up=1`
  but reads the frozen file: users 7, tasks etc. are the 09:40 values and
  per-user timestamps do not advance. **Up, with stale data** — nothing in the
  series says so. `notivelo_db_file_bytes{file="noteapp.db"}` is likewise the
  frozen file.
- `notivelo_health_ok`, `build_info`, requests, sockets, process, containers,
  uploads are unaffected (they come from the app's own API / Docker / files).

## What casa does now (src/apps.ts)

- The database collector is `postgres`, `pg` or `sqlite` (a working one wins;
  Postgres beats SQLite). Absent → error naming what was looked for. Down →
  error with the exporter's own reason from `notivelo_collector_error_info`.
- **Frozen detection** (`UsersBlock.staleNote`, card turns amber with "User data
  may be out of date — the exporter looks frozen", People section and Faults
  show why):
  1. someone is connected to the app
     (`max(notivelo_sockets{env="prod",stat=~"users|connections"})` > 0) but the
     newest per-user timestamp (created / last edit / last seen) is older than
     40 min (an open app refreshes its session every ~15 min), or
  2. the newest per-user timestamp is older than 12 h regardless.
  Rule 1 is what catches the frozen SQLite copy within an hour of the cutover;
  rule 2 is the backstop (it can also fire on a genuinely idle night — the text
  says "if people have used it since").
- Once the patched exporter publishes `collector="postgres"` the card reads it
  with no further casa change. `notivelo_db_file_bytes` (capacity "database
  size" chart) will disappear for prod; `notivelo_db_size_bytes{env}` is the
  replacement (casa does not chart it yet).

## What the Notivelo/homelab side must do

1. **Credential step (Devon).** On pg-prod, as a superuser, create the role
   (run once, set the password out of band; never paste it into a file in git):

   ```sql
   CREATE ROLE notivelo_ro LOGIN PASSWORD '<set-by-devon>' NOINHERIT
     CONNECTION LIMIT 3;
   ALTER ROLE notivelo_ro SET default_transaction_read_only = on;
   ALTER ROLE notivelo_ro SET statement_timeout = '10s';
   ALTER ROLE notivelo_ro SET search_path = notivelo;
   GRANT CONNECT ON DATABASE productivity TO notivelo_ro;
   GRANT USAGE ON SCHEMA notivelo TO notivelo_ro;
   GRANT SELECT ON
     notivelo.users, notivelo.refresh_tokens, notivelo.pages, notivelo.notebooks,
     notivelo.sections, notivelo.page_versions, notivelo.tasks, notivelo.comments,
     notivelo.tags, notivelo.workspaces, notivelo.teams, notivelo.templates,
     notivelo.files, notivelo.device_tokens, notivelo.activity
   TO notivelo_ro;
   -- (information_schema.tables lists only tables the role can see: the
   -- exporter's "does this table exist" check needs no extra grant.)
   ```
   Tables the old collector read: exactly the list above. No sequence or write
   grants. `pg_database_size()` needs no grant. pg_hba must allow
   `hostssl productivity notivelo_ro 192.168.12.115/32 scram-sha-256`
   (CT115's address; adjust to its real source IP).
2. **TLS verify-full**: `PGSSLMODE=verify-full` and
   `PGSSLROOTCERT=/etc/notivelo/pg-prod-ca.crt` (0444, readable under
   `ProtectSystem=strict`); `PGHOST` must match the certificate name.
3. **CT115 exporter**: the patch connects with an **empty conninfo**, so libpq
   reads `PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD/PGSSLMODE/PGSSLROOTCERT`
   from the environment (loaded from `pg.env` by the drop-in).
   `NOTIVELO_PG_DSN` is still honoured as an optional override. Install
   `python3-psycopg` (Debian 13: psycopg 3.2.6), copy
   `docs/ops/notivelo-exporter/notivelo_exporter.py` over
   `/usr/local/bin/notivelo_exporter.py`, `systemctl daemon-reload && systemctl
   restart notivelo-exporter`. Dry run first on another port:
   `systemd-run --wait --pipe -p EnvironmentFile=/etc/notivelo-exporter/pg.env
   -p EnvironmentFile=/etc/notivelo-exporter.env -p Environment=EXPORTER_PORT=9102 ...`.
4. Verify: `notivelo_collector_up{env="prod",collector="postgres"} 1`,
   `notivelo_db_backend_info{env="prod",backend="postgres"}`, and that
   `notivelo_user_last_seen_seconds` advances. Casa's card turns green by
   itself. Staging stays SQLite and keeps the `sqlite` collector label.
5. **Backups.** The exporter's `backup_*` series read `/mnt/noteapp-backups/prod`
   (SQLite-era archives; `noteapp_backup.sh` cron 04:20 runs `sqlite3 .backup` of
   `noteapp.db`, which is now the frozen rollback copy: it keeps reporting fresh
   backups that contain no Postgres data. Open item for Notivelo: a `pg_dump`
   backup). If Postgres backups live elsewhere, point
   `ENVS["prod"]["backups"]` at them, otherwise casa will (correctly) report
   "Last production backup was N days ago".

## The patch

`docs/ops/notivelo-exporter/notivelo_exporter.py` is the CT115 script as of
2026-12-09 plus the change; `notivelo_exporter.orig.py` is the untouched copy and
`notivelo_exporter.pg.patch` the diff. What it changes:

| SQLite | Postgres |
|---|---|
| `sqlite3.connect(file:…?mode=ro)` + `PRAGMA query_only` | `psycopg.connect(NOTIVELO_PG_DSN, autocommit)`, session `search_path=notivelo`, `default_transaction_read_only=on`, `statement_timeout=10s` |
| `CAST(strftime('%s', MAX(created_at)) AS INTEGER)` | `CAST(EXTRACT(EPOCH FROM MAX(created_at)::timestamptz) AS BIGINT)` |
| `substr(mime,1,instr(mime\|\|'/','/')-1)` | `split_part(mime,'/',1)` |
| `length(ydoc)` (bytes) | `octet_length(ydoc)` |
| `sqlite_master` table check | `information_schema.tables` (schema `notivelo`) |
| `PRAGMA page_count/freelist/page_size` | dropped; `notivelo_db_size_bytes` via `pg_database_size()` |
| `notivelo_db_file_bytes` of `noteapp.db*` | not published for Postgres envs (frozen file) |

ISO-string comparisons (`created_at > '2026-…T…'`) are unchanged because the
timestamp columns keep the SQLite text values. If any of them is a real
`timestamptz` on the Postgres side, those comparisons still work (Postgres
casts the literal) but `substr(created_at,1,10)` in the signups query would
need `to_char(created_at,'YYYY-MM-DD')`.

**Tested** against the real database on 2026-12-09 (dry run on :9102, then live):
`collector_up{collector="postgres"}=1`, no query errors, per-user timestamps
advance. `notivelo_users_total{env="prod"}` is **7**, not the raw row count 9:
the `users` table holds 9 rows, of which the `deleted-user` placeholder and the
exporter's own service account are excluded by design.

Casa fix: `src/apps.ts` (`dbCollector`, `staleNote`, `CONNECTED_STALE_AFTER`),
`web/assets/apps-view.js`, tests in `test/apps.test.mjs`.
