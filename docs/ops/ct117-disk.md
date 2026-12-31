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

As of 2026-12-28 (current setup in 7): `/etc/cron.d/casa-backup`, `25 4 * * *`, runs
**`/usr/local/bin/casa_backup.sh`** on CT117, logging to `/var/log/casa_backup.log`. It writes to
`/opt/casa/backups` and rotates by mtime: `casa-*.db.gz` keeps `KEEP_DB=7`; `casa-config-*.tgz` and `maint-*.db.gz`
keep 14 each. The DB copies are then pulled off CT117 by a host job (section 7), which trims CT117 to the newest 2.

Findings (as of 12-04; the script finding was resolved on 12-28):

1. **Resolved (12-28): the installed script matches the repo.** On 12-04 `/usr/local/bin/casa_backup.sh` lacked the
   `maint.db` backup block, so no `maint-*` file had ever been written. `deploy.sh` still does not reinstall it:
   after any change to `scripts/casa_backup.sh`, install it on the box by hand.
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

Rotation is done as in 3 (`KEEP_DB=7` for `casa-*.db.gz` since 12-28).

## 4. claude_events and claude_usage (read-only)

Sizes in `casa.db` (dbstat): `claude_events` 131 MB, `claude_usage` 32 MB plus indexes ~15 MB. Location tables are
<1 MB.

**claude_events**: 76,302 rows, 2026-12-01 16:42 to now (the feature is 3 days old). Growth ≈ **30-42 MB/day of
body text** (19-29k rows/day). By kind: `result` 48 MB, `tool` 25 MB, `commands` 28 MB, `text` 2 MB, rest ~3 MB. If
nothing changes: ~1 GB/month in the live DB plus 14 gzipped copies of it. Readers (`src/claude.ts`): the chat
transcript view (`seq > N` paging and "load earlier"), `maxSeq`, the last event of a given kind, `hasEvent(eid)`
dedupe, and a one-off `attention_at` migration seed. Delete path exists only for explicitly deleted sessions
(`src/claude-archive.ts:114`); nothing purged by age until the rule below. The runner holds the real transcripts (casa's copy is
for display), per the archive docs.

**claude_usage**: 144,341 rows, 2026-06-12 to now (back-filled from transcripts by the scanner; 3.5-8.7k rows/day,
~ 38 MB total, ~0.3 KB/row, so ~2-3 MB/day at the current rate). Readers (`src/usage.ts`): `rowsSince(since)` for
the Usage view windows and the 7-day cap replay (`:566`, `:781`), and `rowsSince(0, sessionId)` per session
(`:746`, `:768`). The scanner **re-reads transcripts and uses `msg_id` upsert**, so deleting old rows is only safe
if the scanner does not re-ingest them: `claude-archive.ts` states it "would be re-read anyway". Pruning must
therefore either bound the scanner's lookback or keep tombstone/rollup rows. That makes usage the riskier one;
and it is the smaller one (~1 GB/yr extrapolated). **Recommendation: leave claude_usage alone for now.**

Also related: `claude_turns` 2,529 rows (tiny, keep).

### The retention rule (Devon approved 2026-12-28; `src/claude-retention.ts`)

A. `claude_events`: casa deletes messages older than **30 days** from **finished** chats.

**Setting**: `CASA_CLAUDE_EVENT_KEEP_DAYS` in casa's `.env`, default 30, `0` = keep forever. A negative value deletes
nothing and logs an error; a value that is not a number warns and uses 30.

**Finished** means all of these, asked again in the same transaction as every batch of deletes:

1. No process is open: status is not starting, running, waiting or idle.
2. The chat is over, not merely closed: it is archived, or it was handed off or rotated to a successor, or it is a
   worker whose state is done, failed, stopped or merged. A chat or a project's manager still in the list is not
   finished, however long it has been quiet. Nor is a worker that is lost, blocked, working, asking or waiting.
3. Nothing waits on it: no open question or approval, no held message, no worker it waits for, no pending
   auto-resume, no hand off in progress.
4. Every session under it (its workers, and theirs) is finished too.

A finished worker of a manager that is still standing does count as finished. Workers hold most of the volume, so the
table would never level off otherwise.

**Kept in a finished chat, whatever its age**: the newest event of every kind (so the newest of all, which carries the
highest sequence number: numbers are never used twice), every compaction note, and the last message sent. The
session row with its report, `claude_turns`, `claude_usage`, rate limits, hand offs and the transcripts on the
runners are not touched. Attached files have their own rule, below.

**No way back in**: `claude_event_purges` holds one row per purged chat with the newest runner time among its deleted
events. A runner frame for that chat no newer than that is acked and not stored.

**In the chat**: where the deleted messages were, a line says "Older messages were deleted after 30 days." "Earlier"
ends there.

**Running**: first 10 minutes after casa starts, then every 24 hours. Batches of 200 rows, each its own transaction,
25 ms apart. The log has one line per run with the count (`claude: deleted N message event(s) ...`), or
`deleting old chat history FAILED` with the reason; a failure ends that run only. Freed pages are reused; the file
does not shrink, and no `VACUUM` is needed.

**Read-only dry run, 2026-12-28** (1,226,573 events, 2.42 GB; 5,475 sessions, 5,375 finished; events begin 12-01).
Counted on the data of that day:

| Run on | Rows | MB | Sessions |
|---|---|---|---|
| 2026-12-28 | 0 | 0 | 0 |
| 2027-01-01 | 10,125 | 17 | 84 |
| 2027-01-07 | 122,033 | 208 | 955 |

**Where it levels off**: about 30 days of new events. That is ~2.6 GB at December's average (88 MB/day) and ~4.5 GB
at the pace of 12-21 to 12-27 (~150 MB/day). On top, the kept rows add ~4 MB/day that never expires (~1.5 GB a year);
more than half of it is the slash-command list, one per session.

### Files attached to chats (Devon approved 2026-12-31; `src/claude-file-retention.ts`)

`data/claude-files` (12,076 files, 3.23 GB on 2026-12-31) holds the files shown in chats and the photos Devon sent.
casa deletes a file once **every chat that uses it has been finished for 30 days**.

**Setting**: `CASA_CLAUDE_FILE_KEEP_DAYS`, default 30, `0` = keep forever; a negative value deletes nothing and logs an
error. Separate from the message setting.

**Finished** is the definition above, asked again in the transaction that marks each file. **When** it finished is the
latest of these, over the chat and every session under it:

- `claude_sessions.over_at`: when it was archived or handed off, or when a worker became done, failed, stopped or
  merged. Database triggers keep it, whatever code makes the change. Reopening clears it. Archiving a worker that had
  already finished does not move it.
- `last_activity`: the last event of any kind.

Chats that were over before `over_at` existed: a worker or a handed-off chat uses its last activity. For a chat that was
only archived nothing recorded when, so its 30 days start at the first start of casa with this code.

**Who uses a file**: the chat in its row, and any chat with an event that shows it (an id in
printed text, such as a folder listing, does not count). An unknown chat, state or time
means keep. A finished worker loses its files while its manager stands, as with messages. A hand off alone does not
hold the old chat's files; a successor that shows one does.

**Never touched**: the Library (it stores its own copy under `data/library`, and nothing there points into
`claude-files`), files with no row (counted in the log), links, and files with a second hard link.

**In the chat**: the text stays and "File removed after 30 days" stands where the file was. The row stays with
`removed_at`, so a runner's replay cannot bring the file back.

**Running**: first 20 minutes after a start, then every 24 hours, at most 2,000 files a run. One log line with files,
MB, what was kept and why, and the files with no record; or `deleting old chat files FAILED` with the reason, which ends
that run only.

**Dry run** (read-only; writes and deletes nothing):

```
docker exec casa-api node dist/claude-files-dry-run.js [--at 2027-01-15] [--list]
```

Counted on a copy of the 2026-12-31 data, as if this code had started that day:

| Run on | Files | MB | Chats |
|---|---|---|---|
| 2026-12-31 | 0 | 0 | 0 |
| 2027-01-01 | 42 | 4 | 8 |
| 2027-01-07 | 1,785 | 381 | 221 |
| 2027-01-15 | 4,153 | 810 | 493 |
| 2027-01-30 | 11,601 | 3,021 | 924 |

(Each row is the total due by then, not per run.) December added about 3.2 GB, so the folder should level off near
that size.

B. `claude_usage`: no change now. If it is ever needed: add `claude_usage_daily(day, runner, account, model, input,
output, cache_read, cache_write, n)` rollups, roll up rows older than 90 days, delete detail, and make the scanner
skip `ts < cutoff`. The cap replay uses 7 days only, so only the Usage-view totals and per-session cost need
the rollup. Effort ≈ 1-1.5 days with tests; not worth it at 2-3 MB/day.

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
| 3 | Backup cron should run the repo script (maint.db is backed up since; the copy is still installed by hand, see 7) | manager/Devon on box | low |
| 4 | Built 2026-12-28: event retention (A), 30 days, finished chats only | worker | medium: deletes history shown in the chat view |
| 5 | Done: `scripts/deploy.sh` runs `docker builder prune -f` (no age filter) after a healthy deploy and warns below 6 GB free | worker | none |
| 6 | Integrity-check fix in the backup script | manager | low |

## 7. Backups as of 2026-12-28 (disk 44 G)

- Rootfs grown online from 24 G to 44 G (`pct resize 117 rootfs +20G`), no restart.
- **CT117** (`casa_backup.sh`, daily 04:25): writes `casa-*.db.gz`, `casa-config-*.tgz`, `maint-*.db.gz` to
  `/opt/casa/backups`. Keeps 7 `casa-*.db.gz`; config and maint keep 14. `casa-config-*.tgz` and `maint-*.db.gz`
  stay on CT117.
- **Host** (192.168.12.50, Proxmox job, daily 01:40 host time, root-only): pulls the `casa-*.db.gz` copies to
  `/mnt/disks/5tb/casa-db-backups` and keeps 7 there. A CT117 copy is deleted only after `gzip -t` and a sha256
  match on the DAS. CT117 keeps the newest 2.
- **Failure:** if a pull fails, or the newest backup is over 36 h old, the host deletes nothing more and pushes
  `casa-db-pull.failed`. CT117 then fills back up to 7. A real push has not been tested end to end.
- **Restore an older copy:** from the host, `pct push 117 <file> /root/<file> --perms 0600`. Not yet exercised;
  see `docs/backups.md` section 6 in the homelab repo.
- **Kitchen rollback DB** (before the Kitchen undo, 12-22): `/mnt/disks/5tb/casa-db-rollback/casa-db-before-kitchen-undo-20261222T010834Z.db`
  on the host, sha256 `5a4b1389becc858531609916cc47fd0fdf893b410768885f59a9a666d4f574b7`. Open read-only only:
  `mode=ro&immutable=1`. Keep until Devon confirms the Kitchen changes.
- Both folders (`casa-db-backups`, `casa-db-rollback`) are on one DAS disk and are **not** in the off-site restic
  backup.
- Commit 4326d25 (12-22) had set all three families to 7; config and maint are back to 14.
