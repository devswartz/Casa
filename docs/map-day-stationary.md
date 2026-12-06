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
3. The last fix before was a stop: speed unknown or under 2 m/s (`HELD_SLOW_MPS`).
4. The first fix after is within 500 m (`HELD_NEAR_M`) of that last fix, i.e. the next movement starts from where they were.
5. A name exists: saved place last seen, else the saved place on the last fix, else the town from the offline gazetteer (`src/area-names.ts`, no network, no paid service). "Unknown area" is not a name.

Otherwise it stays a hatched **No location** (fail visibly): resurfacing far
away, going quiet mid-drive, silences over 12 h, and the live open tail.

The API adds `held_name` / `held_place_id` to each visit (null unless held).
`gap` stays true, so every figure that excludes holes still excludes them
(Stops/Travelled unchanged); only the "Most of this day has no location"
sentence ignores held gaps. Not used: battery/heartbeat (not stored historically).

## What the row looks like

Held: the place or town name in normal stop style, sub line
`8:01 AM – 12:00 PM · no updates`. Unknown: hatched, `No location`, plus
`· last seen at X` when known.

Tests: `test/people.test.mjs` ("held gap"), `test/map.test.mjs`.
