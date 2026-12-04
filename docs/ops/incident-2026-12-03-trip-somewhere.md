# Incident 2026-12-03: "Work → Somewhere" and "top 105 mph"

**Report.** On Devon's History for Thursday 2026-12-03 (America/Chicago):

- Work 5:55 AM – 2:36 PM
- Drive **Work → Somewhere**, 2:36 – 3:04 PM, 13.6 mi, 28 min, avg 29 mph, **top 105 mph**
- Home 3:04 PM – 9:36 PM

The drive ends at the same moment the Home stay starts, so why "Somewhere"?
And is 105 mph real?

**Answer.** Both are bugs in `src/trips.ts`. Neither is caused by bad data.
The drive really ended at Home, and the car's real top speed was about
**64 mph**. Both are fixed in the same commit as this note.

Investigated read-only against `/opt/casa/data/casa.db` on CT117
(`sqlite3 -readonly`). This repo is public, so this note gives distances only,
never coordinates.

## What History shows, and where it comes from

History (`src/history.ts`) does **not** read `place_visits`. Each request
derives stops and moves from `location_points` with `segmentTrips()`, and
stores nothing. The "Home 3:04 PM" row is a *stop segment*, not a visit row.
The visit table agrees with it anyway: visit `home` opened at 15:04:19.

Replaying the stored day through the deployed `segmentTrips()` gives the
screenshot exactly:

```
STOP  Work       05:55:09 – 14:36:16
DRIVE Work -> Somewhere 14:36:16 – 15:04:19  13.6 mi  top 105 mph
STOP  Home       15:04:19 – 21:36:18
```

## Timeline of the arrival (local time; distance from Home's centre; Home radius 100 m)

| time | source | acc | reported speed | from Home |
|---|---|---|---|---|
| 15:03:50 | casa:ios | 5 m | 32 mph | 247 m |
| 15:04:01 | casa:ios | 5 m | 29 mph | 163 m |
| 15:04:12 | casa:ios | 5 m | 10 mph | 154 m |
| **15:04:19** | ha:device_tracker | 6 m | — | **107 m** |
| 15:04:23 | casa:ios | 7 m | 18 mph | 75 m |
| 15:04:34 | casa:ios | 6 m | 8 mph | 16 m |
| 15:08:07 → | both | 8–30 m | 0 | 4–7 m |

## Root cause 1: "Somewhere"

A stop is a run of fixes that all lie within `stopRadiusM` (120 m) of the
run's **first** fix. Here the run starts at the 15:04:19 fix, 107 m out. A
move includes the first fix of the stop that follows it, so the distance runs
door to door. That means the drive's **last fix is the stop's edge fix**.

The two labels were then worked out from different points:

- **stop**: `resolvePlace(centroid of the stop)`, which is a few metres from
  Home, so **Home**.
- **drive.to**: `resolvePlace(last fix)`, which is 107 m from a 100 m Home,
  so **Somewhere**.

Of the candidate causes listed in the brief, these are ruled out:

- The phone did not stop reporting before pulling in. There are fixes every
  11 s all the way to the driveway.
- Coordinate jitter is not the cause, and nothing is cached: History derives
  everything on every read.
- The cause is not a tolerance mismatch with the visit machine either. The
  stop and the visit agree with each other; only the trip endpoint used a
  different point.

**Fix (rule 6, LABELS).** After segmentation, a move takes its `to` label
from the stop that starts on its last fix, and its `from` label from the stop
that ends on its first fix. A move always shares a fix with a stop beside it,
so the match is exact (`stop.start_ms === move.end_ms`) and needs no distance
or time tolerance. The endpoint keeps its own coordinates; only
`place_id`/`place_name` change. An endpoint with no stop beside it is still
resolved from its own fix. That covers a drive still going, and a drive that
begins or ends across a silence longer than `gapMs`.

## Root cause 2: "top 105 mph"

The phone's own reported speeds on this drive peak at **64.2 mph**, and the
implied speeds between consecutive casa:ios fixes peak at about 64 mph.
The 105 comes from a single pair of fixes:

| time | source | reported speed | position |
|---|---|---|---|
| 14:58:06 | casa:ios | 59 mph | P |
| 14:58:10 | ha:device_tracker | — | **exactly P** (byte-identical) |
| 14:58:17 | casa:ios | 63 mph | 301 m on |

HA's device_tracker re-reported the phone's 14:58:06 position, stamped with
HA's own clock **4 s late**. The next real fix is 301 m on and was really
11 s later. Measured from the relay's late stamp, the pair gives
301 m / 6.4 s = 47 m/s = **105 mph**. That is under the 250 mph
`MAX_PLAUSIBLE_MPS` cap, so the old code took it as the top speed. The same
relay pattern appears at 15:03:07: an identical position stamped 1 s later.

**Fix, two parts:**

1. **Root (rule 1, CLEAN).** A fix at exactly the previous kept fix's
   position within `RELAY_MS` (60 s) is a relay and is dropped. A phone
   parked and repeating one position still keeps about one fix a minute, so
   stop spans are unaffected.
2. **Robustness (TOP SPEED).** `heldTopMps()` puts every speed sample in time
   order: reported speeds, plus pair speeds that pass `pairSpeedMps`. The top
   speed is the largest **minimum of two neighbouring samples**, so one spike
   cannot set it on its own, whatever its source. A lone sample still stands
   when it is all there is. The existing floor (top is never below the
   average) is kept.

After the fix, the replay gives `DRIVE Work -> Home … top 64 mph`.

## Other trips, 2026-11-20 to 2026-12-04 (Devon, Vida; same replay)

**Wrongly labelled "Somewhere", now fixed by rule 6.** In every one of these
the move's endpoint was the edge fix of a named stop:

| person | drive | was | now | edge fix distance |
|---|---|---|---|---|
| Devon | 11-28 09:35 | → Somewhere | → Home | 102 m from Home |
| Devon | 11-29 21:16 | Wolffs → Somewhere | → Home | 108 m |
| Devon | 12-01 14:14 | Work → Somewhere | → Home | 106 m |
| Devon | 12-01 16:21 | YMCA → Somewhere | → Home | 114 m |
| Devon | 12-02 14:09 | → Somewhere | → Home | 109 m |
| Devon | 12-03 14:36 | Work → Somewhere | → Home | 107 m (this incident) |
| Vida | 12-03 14:49 | → Somewhere | → Home | 104 m |
| Vida | 12-03 22:24 | Somewhere → Wolffs | Home → Wolffs | 158 m |

The pattern is the same every time. Home's radius is 100 m, and the first
"parked" fix lands at 100–160 m, usually in the street or on the approach.

**Top speeds lowered by the fix.** The largest changes:

| person | drive | was | now |
|---|---|---|---|
| Devon | 12-01 14:14 | 117 mph | 82 mph |
| Devon | 12-03 14:36 | 105 mph | 64 mph |
| Devon | 11-29 19:06 | 73 mph | 38 mph |
| Devon | 12-01 16:21 | 49 mph | 36 mph |
| Devon | 11-29 21:16 | 47 mph | 36 mph |

Other drives moved by 0–4 mph. Two drives still show improbable tops:
Devon 11-27 at 82 mph and Vida 11-21 at 142 mph. Both are far from home,
before the iOS collector existed (HA-only fixes), and are out of scope here.

**Still "Somewhere", deliberately.** These are not label bugs. The trail has
a **silence of 21–141 min** between the named stop and the move, because the
phone said nothing as they left or arrived:

| person | drive | stop | silence | first or last fix |
|---|---|---|---|---|
| Devon | 11-28 13:03 | Home | 114 min | 182 m out |
| Devon | 11-29 09:13 | Home | 21 min | 128 m out |
| Devon | 11-29 19:06 | Wolffs | 35 min | 632 m out |
| Devon | 11-30 14:19 | Work | 94 min | 546 m out |
| Devon | 11-30 16:17 | YMCA | 34 min | 504 m out |
| Devon | 12-01 05:37 | Work (arrival) | 61 min | 439 m short |
| Devon | 12-01 18:16 | Home | 43 min | 309 m out |
| Devon | 12-02 05:48 | Home | 27 min | 323 m out |
| Devon | 12-02 14:09 | Work | 31 min | 390 m out |
| Vida | 11-29 09:11 | Wolffs | 141 min | 593 m out |

Labelling across a hole would be a guess, so the move's own endpoint stands.
These point at the collector waking late on departure, which is a separate
problem in the iOS app and its burst/geofence triggers. A test pins this
behaviour: "an endpoint across a silence is NOT given the stop on the other
side of it".

## Caches

None needs a recompute:

- History, the drive-summary push, Fun and smart alerts all call
  `segmentTrips()` on read.
- Wrapped caches day aggregates **in memory only**, so the deploy's process
  restart clears them.
- Nothing about trips is stored in the database.
- Pushes already sent with "Somewhere" in them stay as they were.

## Side note (not changed)

A move starts at the **last fix of the stop before it**. That is why the
drive reads 2:36 PM: the last Work fix before a 10-minute silence. The
geofence exit and the first moving fix were at 2:46 PM, so the 28 min
includes those 10 quiet minutes. This is rule 3 (door to door) working as
designed, but it inflates duration and deflates the average whenever the
phone is quiet at departure.

## Tests

`test/trips.test.mjs`. The fixture `homecoming()` in `test/fixtures/trips.mjs`
re-creates this incident with synthetic geometry: the real intervals,
distances and speeds, but nobody's coordinates. On the old `trips.ts` it
fails, along with the relay and spike tests. It passes on the new one.
