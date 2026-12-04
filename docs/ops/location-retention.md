# Location retention: measurement and recommendation

Measured read-only on CT117 on 2026-12-04. Nothing was changed, vacuumed or
purged. Question: Devon would accept ~6 months of location history if storage
is a problem. Does that affect Casa Wrapped (needs a full year)? Is storage a
problem?

## Recommendation

**Keep raw points forever. Leave `CASA_LOCATION_KEEP_DAYS` unset (= 0, today's
live value).** Location data is a rounding error next to everything else on the
box, and a 6-month purge would silently break the year-in-review. Only
`collector_events` (the debug trail) is worth bounding, and that needs a small
code change (below), not the env var.

If storage ever does become a problem, the design in "If raw points ever have
to go" is the fallback. It is about 3 to 4 days of work, so don't build it
speculatively.

## The numbers

Live `casa.db` is 206.5 MB, 0 free pages. Location data is **well under 1 MB**
of it.

| Table | Rows | Bytes (table + indexes) | Per row |
|---|---|---|---|
| `location_points` | 2,351 | 209 KB + 189 KB idx = ~398 KB | ~170 B |
| `collector_events` | 830 | 147 KB + 98 KB idx = ~245 KB | ~295 B |
| `place_visits` | 232 | 37 KB | ~160 B |
| `person_contact` | 2 | 8 KB | page minimum |
| `location_pauses` | 0 | 8 KB | page minimum |
| `places` | 5 | tiny | |

Everything location-related together: **~0.7 MB, about 0.3% of casa.db.**

What actually makes `casa.db` big (dbstat):

| Table | MB |
|---|---|
| `claude_events` (+ indexes) | ~139 |
| `claude_usage` (+ indexes) | ~38 |
| `claude_usage_sess` | 8 |
| `claude_sessions` | 3.4 |
| `audit` (+ indexes) | ~3 |
| all location tables | ~0.7 |

Per person (location_points): devon 1,634 rows, vida 408, miley 309 (a pet or
tracker feed, `ha:device_tracker.tracker_myxphexp`). Place visits: devon 112,
vida 119, miley 1. Sources: casa:ios 1,212, three HA device trackers 1,139.

**Date range:** first point 2026-11-18 20:13 UTC (devon and vida), last
2026-12-04. That is only 17 days of data, and the rate is still ramping as
the iOS collector rolls out.

**Growth (rows per day, all people):**
11-23: 26 · 11-24: 35 · 11-25: 62 · 11-26: 31 · 11-27: 34 · 11-28: 83 ·
11-29: 99 · 11-30: 325 · 12-01: 285 · 12-02: 488 · 12-03: 310 · 12-04: 270
(partial day). `collector_events`: 227, 278, 182, 143/day over the last four.

Current steady state is **~300 points/day (peak 488)** and **~200
collector events/day**.

Other files on CT117:

- WAL: casa.db-wal 5.1 MB, maint.db-wal 0.25 MB, messages.db-wal 0.05 MB.
  `maint.db` and `messages.db` are 4 KB each (empty).
- `/opt/casa/data` is 739 MB total: `casa.db` 197 MB, `claude-files` 209 MB
  (842 files), `thumbs` 116 MB, three manual `casa.db.bak-*` files 44 + 68 +
  77 MB (root-owned, left by earlier maintenance and not covered by any
  retention), `tiles` 26 MB, avatars 128 KB.
- `/opt/casa/backups` is 90 MB. `casa_backup.sh` keeps the 14 newest
  `casa-*.db.gz` and `casa-config-*.tgz`. The last three dailies are 16, 30
  and 45 MB gzipped, so backup size is driven by `claude_events` growth, not
  location.
- Disk: root FS 16 GB, 11 GB used, **3.9 GB free (74% used)**. Docker build
  cache is 6.6 GB reclaimable.
- The actual disk risk is Claude event/usage tables and Docker build cache,
  not location.

## Projection of raw points

Per row, including indexes: points ~170 B, collector events ~295 B. Per day at
current rate (300 points, 200 events): 51 KB + 59 KB = **~110 KB/day**. The
high column assumes 3x the rate (more phones, denser bursts), which is
pessimistic.

| Horizon | Points only (now) | Points + events (now) | Both at 3x |
|---|---|---|---|
| 1 year | 19 MB | 40 MB | 120 MB |
| 3 years | 56 MB | 120 MB | 360 MB |
| 5 years | 93 MB | 200 MB | 600 MB |

Raw points alone: **under 100 MB over 5 years even at today's rate, under
300 MB at 3x.** Daily backups add a gzip copy, about 14 x (a third of the live
size). Even the pessimistic case fits in the 3.9 GB free disk. The comment on
`purge()` in `src/people.ts` estimates 35k rows a year. Measured reality is
~110k rows a year, about 3x that, which changes nothing.

Caveat: the rate is from 17 days of a rollout. Re-measure in a few months with:
`sqlite3 data/casa.db "select count(*) from location_points"` and
`select sum(pgsize) from dbstat where name like 'location_points%'`.

## How retention works today

- `CASA_LOCATION_KEEP_DAYS` (`src/config.ts:297`, default 0, not set in
  `/opt/casa/.env` nor in the casa-api container env).
- `People.purge(keepDays)` (`src/people.ts:3209`) runs at start and every 24 h
  (lines 1572 and 1575). With a value > 0 it deletes:
  - `location_points` older than the cutoff (by `ts`),
  - `collector_events` older than the cutoff,
  - closed `place_visits` with `left_ms` before the cutoff. Open visits and
    straddling visits are kept.
- It does **not** touch `places`, `location_pauses`, `person_contact`,
  `drive_summary_sent`, `fun_*` or any other table. There is no rollup, no
  trips table, no per-day aggregate. Trips, miles and heat cells are not
  stored anywhere.

Note: the purge deletes place visits too, so a 6-month setting also loses the
"summary is the durable artefact" the code comment in `purge()` talks about.
The comment says visits outlive the points, which is only true by the
straddle margin.

## Which features read what

| Feature | Reads raw `location_points`? | Reads `place_visits`? | Effect of a 6-month purge |
|---|---|---|---|
| Live map, `live()`, `one()` | latest row only | open visit | none |
| History page (`src/history.ts`) | **yes**, `track()` + `segmentTrips()` on read | via places | days older than 6 months show empty |
| Place visit lists, timeline | no | **yes** | visits older than 6 months deleted by `purge()` too |
| Drive summaries (`drive-summary.ts`) | last few hours | no | none |
| Smart alerts (`smart-alerts.ts`) | last hours to days | no | none |
| Fun / weekly recap (`fun.ts`) | **yes**, a week or month back | yes | none for the current window |
| Together stats (Wrapped together) | **yes**, overlap of drives from points | yes | loses everything older than 6 months |
| **Wrapped** (`src/wrapped.ts`) | **yes**: miles, trips, longest drive, heat map (fix counts per ~275 m cell), first-ever fix | **yes**: time at place, first-ever visits ("new places"), nights away | see below |

### What the 6-month purge breaks today

Wrapped is "derived on read", nothing is stored (header of `src/wrapped.ts`).
With `KEEP_DAYS=183`:

1. **Year Wrapped, from about July onward, is wrong or refuses.** In December
   it would be computed from only June onward: miles, trips, longest drive and
   heat map cover the last half year, but the card says "your year". It does
   not fail visibly, because it counts days with fixes against
   `MIN_DAYS_YEAR = 7`, not against coverage of the year.
2. **"New places" gets wrong.** First-ever visit is `MIN(arrived_ms)` per
   place over `place_visits`. Once old visits are deleted, a place visited in
   March and again in October looks new in October.
3. **The BASELINE_MS check uses `MIN(ts)` of `location_points` as the start of
   history.** After a purge, "history start" moves forward every day, so the
   starting-set exclusion shifts and real new places can be hidden or old ones
   promoted.
4. **Nights away** (judged from visits at 03:00 local) loses the first half of
   the year.
5. **History page** shows nothing for days older than 6 months. The same
   goes for trips and drive distance per day, since `segmentTrips()` needs raw
   points.
6. **Together page** loses overlap time, shared drives and shared places for
   the older half.
7. **Past-year Wrapped** (e.g. 2026 viewed in 2027) becomes impossible for the
   first months of the year.

Not affected: live map, alerts, drive-summary pushes, current-week recap.

So the answer to Devon: **yes, a 6-month purge would break the year in
review**, and it would break History for old dates. But the storage saved
would be about 10 MB a year, so there is no reason to do it.

## If raw points ever have to go (fallback design)

Only needed if the measured rate rises by 30x or more or the disk shrinks.
Keep raw points for a hot window (e.g. 180 days) and roll older days up into
compact tables first.

### Schema

```
person_day (person TEXT, day TEXT /* local YYYY-MM-DD */, n_fixes INTEGER,
  first_ts INTEGER, last_ts INTEGER, drive_m REAL, drive_count INTEGER,
  longest_drive_m REAL, drive_ms INTEGER, paused_ms INTEGER,
  away_night INTEGER /* 0/1/NULL for unknown */, PRIMARY KEY (person, day))
trip (id, person, start_ms, end_ms, distance_m, max_speed, from_place, to_place,
  gap_flag, polyline BLOB /* simplified, ~20 points */)       -- History
heat_cell (person, month TEXT, gy INTEGER, gx INTEGER, n INTEGER,
  PRIMARY KEY (person, month, gy, gx))                         -- ~275 m grid, as Wrapped
person_overlap_day (day, together_ms, shared_drive_m, shared_places JSON)
```
`place_visits` are already compact and stay (no purge of visits at all).
Estimated size: ~1 KB per person-day, so ~0.7 MB a year. It is a trivial
cost, which is the same point as the recommendation: the rollups are not
much smaller than the points they replace.

### When rollups are computed

Before the raw rows are deleted, in the same transaction as the delete:
`purge()` first calls `rollupDay(person, day)` for each day about to go and
only deletes a day if its rollup row was written. A day that fails to roll
up stays raw (fail visibly, never delete on bad data). Also roll up
yesterday nightly so rollups never lag. Reuse the existing per-day functions
in `wrapped.ts` (`day moves`, month heat cells) instead of writing new
segmenting code: the same `segmentTrips()` output feeds both.

### Reader changes

- `wrapped.ts`: the three cache grains (day moves, month heat, period result)
  become: if the day/month is inside the hot window read raw, else read the
  rollup row. Today's `signature` guard uses COUNT/MAX on `location_points`;
  for old periods use `person_day` rows. "First-ever" uses `MIN(arrived_ms)`
  over visits (kept) and the oldest `person_day.day`, no longer `MIN(ts)`.
- `history.ts`: for a day older than the hot window return trips from `trip`
  and no polyline beyond the stored simplified one; the page needs a
  "detail trimmed" note.
- `fun.ts` and `together`: windows are within a month, so they stay on raw.
  Together-for-a-year reads `person_overlap_day`.
- `purge()`: stop deleting `place_visits`; change delete order as above; add
  a test that purge never drops a day without a rollup.

### Migration / backfill

One-off script (run with the API stopped or in a transaction) that rolls up
all existing days with `rollupDay()`, then verifies row counts and that
Wrapped for a past period matches the raw computation to the mile. Only then
set `CASA_LOCATION_KEEP_DAYS`.

### Effort

About **3 to 4 days** for one worker: schema and rollup writer 1 d, Wrapped
and History readers 1 to 1.5 d, purge and backfill 0.5 d, tests (rollup
equals raw, purge refuses without rollup, year Wrapped after purge) 1 d.
Risk: rollups must reproduce `segmentTrips()` semantics including pauses and
gap handling, and a future change to the segmenter does not retroactively
fix old trips.

## What to do instead (cheap, worth doing)

1. **Leave `CASA_LOCATION_KEEP_DAYS` unset.** No env change on CT117.
2. **Bound `collector_events` only** (the 295 B/row debug trail, ~21 MB/yr):
   small code change to purge them at 90 days independently of the point
   retention (new constant, e.g. `CASA_COLLECTOR_KEEP_DAYS=90`). Effort: under
   half a day with a test. Optional, saves almost nothing, but it is a
   trail nothing reads after the first weeks.
3. Fix the comment in `purge()` (35k rows/yr is about 110k) and in
   `docs/map-review.md:84`.
4. Watch the real disk consumers instead: `claude_events`/`claude_usage`
   (~180 MB and growing, makes the daily backup 45 MB), the 6.6 GB Docker
   build cache, and the three manual `casa.db.bak-*` files (190 MB) that no
   retention covers. Those are the 3.9 GB free-space risk.
5. If Devon does want a limit anyway, the exact value for 6 months is
   `CASA_LOCATION_KEEP_DAYS=183`, set in `/opt/casa/.env` and applied by
   redeploy. **Do not set it** without the rollup design above, for the
   reasons in "What the 6-month purge breaks today".
