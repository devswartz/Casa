# Map → The Day: a still phone is not "No location"

A phone at rest sends nothing (iOS wakes it only on a region exit or a
significant change). So a long silence between a stop and the next move is the
normal shape of a person sitting still. Before 2026-12-06 every such silence
was drawn as a hatched **No location** row.

## Why it said "No location"

Not a stale-data rule misfiring. The visit store writes a `gap` row whenever a
fix arrives more than 2 h after the previous one at a *different* place
(`VISIT_GAP_MS`), with no coordinates, and the UI hardcoded "No location" for
every gap row. The place was only shown as "· last seen at X" when the last
visit was a saved place (`last_place`). A single-fix stop at an unsaved spot
(the 12:05 row) left nothing to name.

## The rule (`heldGap()` in `src/people.ts`, read time, no schema change)

A gap row is a **stationary silence** and is shown by its place only if ALL hold:

1. A fix exists at/before the gap start and one at/after its end.
2. The silence is under 12 h (`HELD_MAX_MS`, same bound as the live "held at a place" rule).
3. The last fix before was a stop: speed unknown or under 2 m/s (`HELD_SLOW_MPS`). **Exempt when the row before the gap is a drive ending there**: a drive's arrival fix still carries driving speed.
4. The first fix after is within 1.5 km (`HELD_NEAR_M`) of that last fix, i.e. the next movement starts from where they were. (Was 500 m; real fixes before and after a long silence differ by GPS drift: 502 m and 506 m on 2026-12-06 failed it by metres.)
5. A name exists: saved place last seen, else the saved place on the last fix, else the town of the last fix from the offline gazetteer (`src/area-names.ts`, no network, no paid service), else the town of the next fix. "Unknown area" is not a name.

Otherwise it stays a hatched **No location** (fail visibly): resurfacing far
away, going quiet mid-drive, silences over 12 h, and the live open tail.

The API adds `held_name` / `held_place_id` to each visit (null unless held).
`gap` stays true, so every figure that excludes holes still excludes them
(Stops/Travelled unchanged); only the "Most of this day has no location"
sentence ignores held gaps. Not used: battery/heartbeat (not stored historically).

## What the row looks like

Held: exactly a normal stop: the place or town name and the time range
(`8:01 AM – 12:00 PM`), no extra hint (the "no updates" text was removed
2026-12-06: confusing to non-technical users). Unknown: hatched, `No location`,
plus `· last seen at X` when known.

## 2026-12-06 real data (why the first rule missed)

Speed was NULL on every fix (so the speed condition was not the cause). The
two gaps failed only the 500 m test: Bend City 8:01 AM-12:00 PM, last fix to
next fix 502 m (saved place Bend City); 12:05-2:30 PM, 506 m (no saved place,
named by the gazetteer town). Both now resolve as held at 1.5 km.

Tests: `test/people.test.mjs` ("held gap"), `test/map.test.mjs`.

## Tapping a row shows its place (2026-12-06)

Every row of The Day is tappable on a person's card. The sheet shrinks to a
small card (same mechanism as a trip's) so the pin is not hidden, and
**Whole day** (or Escape) returns to the list.

- **Stop at a saved place / Home**: pans and zooms to the place centre, drops a labelled pin.
- **Unsaved stop**: same, at the row's own coordinates, labelled with the town name or "Away".
- **Held gap**: the saved place centre, else the last fix. The API adds `held_lat` / `held_lon` (the fix the name was derived from; already visible in the day's track).
- **Drive**: unchanged, selects the trip and fits the route start to end.
- **"No location" hole**: nothing to show; tapping toggles a small note "No location was reported".

Plain click handlers (no `window.confirm`), so they work in the iOS web view.
Tests: `test/map.test.mjs` ("tapping a day row"), `test/people.test.mjs` (held gap lat/lon).
