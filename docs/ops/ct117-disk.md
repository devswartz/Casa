# CT117 disk hygiene (2026-12-04)

Read-only survey plus one safe cleanup. Nothing was deployed, restarted or deleted except Docker build cache.

## 1. Before / after

| | Used | Free |
|---|---|---|
| Before | 11 G (74%) | 3.9 G |
| After `docker builder prune -f` | 4.7 G (32%) | 11 G |

`docker builder prune -f` reclaimed **6.605 GB** (1930 cache records, 0 active). `docker image prune -f` removed
nothing (no dangling images; 268 MB "reclaimable" is images not used by a running container, left alone). No
volumes (there are none), containers or images touched; casa-api untouched. The next deploy builds with a cold cache
(slower once; ~0.5 GB is already re-cached by the prune's own metadata). Without a cap the cache will refill:
see 5.

Remaining consumers of `/opt/casa` (913 MB): `data/` 740 MB (`casa.db` 206 MB, `claude-files` 209 MB, `thumbs`
116 MB, `tiles` 26 MB, three `.bak-*` 197 MB), `backups/` 90 MB, `.git` 43 MB. `/var/lib/docker` 302 MB.

## 2. Manual DB copies (not rotated by anything). Devon decides

All root-owned, in `/opt/casa/data/`:

| File | Date | Size | Recommendation |
|---|---|---|---|
| `casa.db.bak-2026-12-01-acctfix` | 12-01 20:36 | 44 MB | Safe to remove: 3 days old, superseded by daily backups |
| `casa.db.bak-2026-12-02-audiobooks` | 12-02 12:46 | 68 MB | Safe to remove once the audiobooks change is verified |
| `casa.db.bak-2026-12-02-damgr` | 12-02 16:35 | 76 MB | Same; keep at most this newest one for a few more days |

Total ~188 MB, uncompressed. They are the only DB copies that are not gzipped and not rotated. Suggest keeping
none, or only `-damgr`, and gzipping it. Convention going forward: put pre-change copies in `backups/` as
`pre-<topic>-<date>.db.gz`, or let the rotation own them.

## 3. Backups and retention

`/etc/cron.d/casa-backup`: `25 4 * * *` runs **`/usr/local/bin/casa_backup.sh`**, which logs to
`/var/log/casa_backup.log`. Rotation is `KEEP=14` per family (`casa-*.db.gz`, `casa-config-*.tgz`, and
`maint-*.db.gz`), by mtime via `ls -1t | tail -n +15 | xargs rm`. So it is bounded: 14 daily files each.
Currently 12 `casa-*.db.gz` (the 11-29 triple came from manual runs) and 8 config tgz. No failures in the log.

Findings:

1. **The installed script is stale.** `/usr/local/bin/casa_backup.sh` (2.3 KB, installed 11-29 04:17) differs from
   `scripts/casa_backup.sh` in the repo: the installed copy lacks the whole `maint.db` backup block. `deploy.sh`
   does not reinstall it (no mention of the backup). So **maint.db has never been backed up** (0 `maint-*` files),
   although the repo says it is. Fix (Devon's / manager's step, on the box):
   `install -m 755 /opt/casa/scripts/casa_backup.sh /usr/local/bin/casa_backup.sh`, or make the cron line run
   `/opt/casa/scripts/casa_backup.sh` directly so the repo copy is the source of truth (preferred: no second copy
   to drift). maint.db is 4 KB, so cost is nil.
2. **Size growth, not count growth, is the risk.** Daily gz sizes: 12-01 0.14 MB, 12-02 16 MB, 12-03 30 MB,
   12-04 **45 MB**, tracking `claude_events`. 14 files at today's 45 MB is ~640 MB; if the DB keeps growing ~+15
   MB gz/day the worst case at day 14 is ~250 MB per file, ~2 GB in total. With the 11 GB now free that is
   tolerable for weeks, but the retention in 4 stops it at the source.
3. Backups live on the same disk as the DB. No off-box copy exists (out of scope; noted).
4. Minor: `sqlite3 ... PRAGMA integrity_check` result is discarded (`|| true`), so a corrupt backup is silent.
   Suggested patch (also keeps count bounded; not applied):

```diff
-sqlite3 "file:$OUT.gz" "PRAGMA integrity_check;" >/dev/null 2>&1 || true
+# integrity-check the plain file BEFORE gzipping (sqlite cannot open a .gz)
+[ "$(sqlite3 "file:$OUT?mode=ro" 'PRAGMA integrity_check;')" = ok ] \
+  || { echo "casa_backup: FAILED integrity_check on $OUT" >&2; exit 1; }
 gzip -f "$OUT"
```
(In the current script the check runs on the `.gz`, which sqlite cannot read as a database, so it never checks
anything; the move above must go before the `gzip` line.)

Rotation itself needs no change. Optional: `KEEP=7` for `casa-*.db.gz` halves the footprint; keep 14 for config.

## 4. claude_events and claude_usage (read-only)

Sizes in `casa.db` (dbstat): `claude_events` 131 MB, `claude_usage` 32 MB plus indexes ~15 MB. Location tables are
<1 MB.

**claude_events**: 76,302 rows, 2026-12-01 16:42 to now (the feature is 3 days old). Growth ≈ **30-42 MB/day of
body text** (19-29k rows/day). By kind: `result` 48 MB, `tool` 25 MB, `commands` 28 MB, `text` 2 MB, rest ~3 MB. If
nothing changes: ~1 GB/month in the live DB plus 14 gzipped copies of it. Readers (`src/claude.ts`): the chat
transcript view (`seq > N` paging and "load earlier"), `maxSeq`, the last event of a given kind, `hasEvent(eid)`
dedupe, and a one-off `attention_at` migration seed. Delete path exists only for explicitly deleted sessions
(`src/claude-archive.ts:114`); **nothing purges by age.** The runner holds the real transcripts (casa's copy is
for display), per the archive docs.

**claude_usage**: 144,341 rows, 2026-06-12 to now (back-filled from transcripts by the scanner; 3.5-8.7k rows/day,
~ 38 MB total, ~0.3 KB/row, so ~2-3 MB/day at the current rate). Readers (`src/usage.ts`): `rowsSince(since)` for
the Usage view windows and the 7-day cap replay (`:566`, `:781`), and `rowsSince(0, sessionId)` per session
(`:746`, `:768`). The scanner **re-reads transcripts and uses `msg_id` upsert**, so deleting old rows is only safe
if the scanner does not re-ingest them: `claude-archive.ts` states it "would be re-read anyway". Pruning must
therefore either bound the scanner's lookback or keep tombstone/rollup rows. That makes usage the riskier one;
and it is the smaller one (~1 GB/yr extrapolated). **Recommendation: leave claude_usage alone for now.**

Also related: `claude_turns` 2,529 rows (tiny, keep).

### Proposed retention (not applied)

A. `claude_events`: purge events older than **60 days** for sessions that are not live, keeping every session's most
recent `turn`/`fault` (so `attention_at` and "last event of kind" lookups still work), and trim only `body` of
bulky kinds first if wanted (cheaper, keeps seq order).

```ts
// src/claude.ts, ClaudeStore: add
pruneEvents(olderThanMs = 60 * 86_400_000, now = Date.now()): number {
  const cut = now - olderThanMs;
  const r = this.db.prepare(`
    DELETE FROM claude_events
     WHERE ts < ?
       AND session_id IN (SELECT id FROM claude_sessions WHERE status NOT IN ('starting','running','waiting','idle'))
       AND seq < (SELECT MAX(seq) FROM claude_events e2 WHERE e2.session_id = claude_events.session_id)`).run(cut);
  return r.changes;
}
```
Wire it into the existing daily/startup housekeeping (or a `setInterval` of 24 h in the same place `queueTimer`
is set, `src/claude.ts:915`), log the count, and follow with `PRAGMA wal_checkpoint(TRUNCATE)`. SQLite does not
shrink the file on DELETE: the freed pages are reused, so the file stops growing; to actually shrink once, run
`VACUUM` during a quiet moment (it needs ~DB-size free space, fine now). A config knob
`claude.eventRetentionDays` (default 60, 0 = keep forever) keeps it Devon-adjustable. Check the chat view's seq
paging copes with a gap at the start (it pages `seq > N`/`seq < N`, so it should; add a test with a purged head).

B. `claude_usage`: no change now. If it is ever needed: add `claude_usage_daily(day, runner, account, model, input,
output, cache_read, cache_write, n)` rollups, roll up rows older than 90 days, delete detail, and make the scanner
skip `ts < cutoff`. The cap replay uses 7 days only, so only the Usage-view totals and per-session cost need
the rollup. Effort ≈ 1-1.5 days with tests; not worth it at 2-3 MB/day.

Effort for A: ~2-3 hours incl. tests (store method, timer, config, test for live-session protection and
last-event retention) and one deploy. Expected effect: DB plateaus near 60 days × ~35 MB ≈ 2 GB of events, which
is itself large. If Devon wants smaller: 30 days (~1 GB), or trim bodies of `tool`/`result`/`commands` to 2 KB
after 14 days (these are ~97% of the volume). Pick a number; the backups then plateau too.

## 5. Docker build cache will refill

1930 records / 7.1 GB accumulated across the recent deploys (about two weeks). Cheap guard so this does not return
to 74%: add to `scripts/deploy.sh` after a successful deploy `docker builder prune -f --filter until=72h`
(keeps the recent layers that make the next deploy fast, drops the rest), or a weekly cron on CT117.
Applied in `deploy.sh`, without the age filter.

## 6. Action list

| # | Action | Who | Risk |
|---|---|---|---|
| 1 | Done: builder prune, 6.6 GB | worker | none |
| 2 | Remove the 3 `.bak-*` (or keep newest, gzipped) | Devon | low |
| 3 | Backup cron should run the repo script (maint.db is unbacked-up) | manager/Devon on box | low |
| 4 | Event retention (A), 60 days | manager, ~3 h | medium: deletes history shown in the chat view |
| 5 | Done: `scripts/deploy.sh` runs `docker builder prune -f` (no age filter) after a healthy deploy and warns below 6 GB free | worker | none |
| 6 | Integrity-check fix in the backup script | manager | low |

## 7. 2026-12-28: disk 44 G, 7 daily database backups (Devon approved)

- Rootfs grown online from 24 G to 44 G (`pct resize 117 rootfs +20G`), no restart.
- `casa-*.db.gz` now keeps 7 (`KEEP_DB=7`); config and maint families stay at 14. Cron still runs
  `/usr/local/bin/casa_backup.sh`, which `deploy.sh` does not reinstall: after changing the repo script, install it
  there by hand. This supersedes the "stale script" finding in section 3 (the two copies matched on 12-28).
- Commit 4326d25 (12-22) had already set all three families to 7; config and maint are back to 14.
