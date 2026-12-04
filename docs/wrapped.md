# Casa Wrapped (map-review item B9)

A year-in-review for the two-person household, plus any past year and a month
view. Reached from **Map → Fun → Casa Wrapped ✨**, route
`#map/wrapped[/me|together[/<year>[/<month>]]]`.

Files: `src/wrapped.ts` (aggregation), `src/wrapped-text.ts` (the fun-fact
words, same tone rules as `fun-text.ts`), `src/wrapped-routes.ts`,
`web/assets/wrapped-view.js` + `wrapped.css`, tests `test/wrapped.test.mjs`,
render check `tools/map-render/wrapped-shots.mjs`.

## API

`GET /api/v1/wrapped?scope=me|together[&year=2026[&month=3]]` — `people`
surface gate, then the same visibility rules as the Map.

| Answer | Meaning |
|---|---|
| `200 {ok:true, …}` | stats, chart, top places, new places, nights, busiest day, longest drive, heat cells, walks, facts |
| `200 {ok:false, reason:"Not enough history yet: 3 days", days, needed}` | thin history (needs 7 days with fixes for a year, 3 for a month). The page says so; it never draws a card of zeros |
| `400` | bad scope/year/month, future period, or the caller is not on the map |
| `403` | Together: the caller is not one of the two, cannot see both, or one has hidden their stats (reason in `error`) |
| `500 {error}` | the aggregation failed; the page shows the reason with Retry |

## Where the numbers come from (derived on read, nothing stored)

- **Miles driven/walked, trips, longest drive, top speed, busiest day, trips by
  month**: `location_points` through `segmentTrips()` (src/trips.ts), the same
  segmenter the History page and the drive-summary push use. "Drive summaries"
  are therefore consistent by construction. A trip is a drive; a move below
  ~15 mph is a walk. A drive that crosses local midnight is split in two
  (one day is the unit of work).
- **Time at each place, visit counts, first-ever visits, nights away**:
  `place_visits`. Overlapping rows are clipped (nobody is in two places).
  "New places" are first-ever visits to a saved place inside the period, not
  Home, and not within the first 7 days of that person's history (that is the
  starting set, not discovery). A **night away** is judged at 03:00 local from
  the visit covering it; a quiet-phone gap row counts only when it last saw
  them at Home, a paused or unobserved night is *unknown* (shown as such), never
  "away".
- **Heat-map**: `location_points` grouped in SQL into ~275 m cells, one month
  at a time. Weight is fix count (fixes are thinned on ingest, so "brighter
  means more fixes", not exactly more hours).
- **Miley's walks**: the collar's `walk` moves (≥ 8 min, 0.4–3 m/s) that a
  person's own `walk` move overlapped by ≥ 50% and started within 400 m of.
  The collar in a car is a drive, never a walk. No collar data → a visible
  "No walks found" line, not a missing section. A role that cannot see the
  collar gets no walks section at all.

## Privacy

- **You** = the caller's own full stats; the request carries no person key, so
  there is no way to ask for anyone else's page.
- **Together** uses only what both already share: time together (visit overlap
  at the same saved place or unnamed spot ≤ 200 m), drives made side by side,
  nights both were away at the same place, places both went, the heat-map cells
  *both* have been to, walks both were on, and household sums. No per-person
  split, no busiest day, no solo walks or places.
- **Pause**: fixes and visit time inside a pause are cut from every number and
  from the heat-map; a paused night is unknown.
- **Hide my stats** (Fun settings) leaves the person out of Together (403 with
  the reason); their own page still works and says so.
- No street, coordinate or speed is ever in a sentence; places are saved-place
  names or "Somewhere".

## Time zone

The household's (`env.tz`), everywhere: a day is a local calendar day, a year
runs local 1 Jan to 1 Jan (23:30 on 31 Dec Chicago is last year even though it
is already January in UTC), a month ends at its own local midnight (DST-safe),
nights are judged at 03:00 local.

## Performance

No new table. In-memory caches, each guarded by a *signature* of the rows it was
built from (count and newest timestamp, pauses, saved places, and the clock for
a period still running), so new data invalidates by itself and nothing is
hooked into ingest:

1. one person-day's moves,
2. one person-month's heat cells,
3. the whole (person, period).

A past day is segmented once; the current year to date redoes only today. Reads
go a day / a month at a time and the loop yields (`setImmediate`) between
pages; concurrent requests share one computation. `stats()` exposes the work
counters.

## The heat-map is tile-less on purpose

Another worker is changing the tile layer and redesigning `map-view.js`. The
heat-map is a self-contained **canvas dot-density** drawing on a dark,
tile-less background: no Leaflet, no tile proxy, no Map-tab code, works
offline. Home and saved places are labelled. "Around town" frames the cells
holding 97% of the fixes (so one far road trip does not shrink Home to a dot);
"Everywhere" frames all of them. If a basemap is wanted later, `projectHeat()`
returns screen-space dots, so it can be drawn over any tile layer.

## Hooks into shared files (kept minimal)

- `web/assets/fun-view.js`: one link row in the Fun screen and one click line.
- `web/assets/app.js`: one import, one `panel === 'wrapped'` branch, the route
  mapping, and `map/wrapped` excluded from the Map's "visible" test.
- `web/index.html`: `wrapped.css` and `<section id="view-wrapped">`.
- `src/server.ts`: construct `Wrapped`, register the routes, close on shutdown.

Assets are at `?v=47` like their siblings; no bump.

## Not built

Per-person pages for the partner (by design), a year-over-year comparison, a
shareable image export, and Miley walks when the collar has no data.
