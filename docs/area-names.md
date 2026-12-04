# Area names for unsaved spots

When someone is somewhere that is not a saved place, Casa names the area
("Near Oshkosh, WI") instead of "Somewhere", "Away" or "Out". The name is
worked out **on the household's own server** from a list of towns built into
Casa. No coordinate is sent to any lookup service: `src/area-names.ts` makes no
network call and imports only `node:fs`, `node:zlib` and `node:url` (a test
checks this).

## Wording

Distance is measured from the chosen town's centre. `reach` is the town's size
as a radius (US: from its land area; elsewhere: estimated from population).

| Band | When | Label | In a sentence |
|---|---|---|---|
| in | within max(1.25 × reach, 2 km) | `Oshkosh, WI` | "in Oshkosh, WI", "drove to Oshkosh" |
| near | up to 8 km beyond that | `Near Oshkosh, WI` | "near Oshkosh, WI", "drove to the Oshkosh area" |
| far | up to 80 km (US) | `6 mi NW of Oshkosh, WI` | "near Oshkosh, WI" |
| far, abroad | up to 150 km | `Near Paris, France` | "near Paris, France" |
| none | nothing in reach (sea, ice) | `Unknown area` | (old wording kept) |

US towns always carry their state (there are two Oshkoshes). Names are plain
ASCII. Which town: being inside a town's circle beats being near one; among
circles the lowest `distance / sqrt(circle)` wins, so the middle of Santa
Monica or Evanston is not swallowed by the big city next door
(`test/area-names.test.mjs` pins 15 known landmarks).

Lookups use a 0.5° grid and are memoised per ~100 m cell (0.001°), computed at
the cell's centre so one spot always reads the same.

## Where it shows

**Saved place names always win**; an area is only ever asked for when a
position resolved to no saved place.

- History stops and trip ends (`src/trips.ts` `Where.place_name` / `.area`).
- Map: the person's where line and the hero (`PersonLive.area`), and unnamed
  stays in the person's day list (`Visit.area_name`).
- Widgets and Siri (`src/glance.ts`). The lock screen's private line still says
  "Out".
- Check-in answers ("okay · near Oshkosh, WI"), the "somewhere new" smart alert,
  drive-summary titles ("Vida drove to the Oshkosh area").
- Wrapped: unsaved stays grouped by town ("Out and about in ...").

**Privacy.** An area follows the same rule as coordinates and is stricter where
it can be: `PersonLive.area` is null while sharing is paused and during a
silence (`gap`); glance and the Map check `paused` again before naming one.
Per-person separation is unchanged: an area travels only on rows the viewer
could already see.

If the list cannot be loaded, the server logs
`[area-names] gazetteer unavailable` once and every surface keeps its old
wording ("Somewhere"). A wrong town would be worse than none.

## The data

`src/geo/gazetteer.tsv.gz` (about 600 KB, ~39,000 places), built by
`tools/gazetteer/build.mjs`. The runtime image copies `src/geo/` beside `dist/`
(Dockerfile); `CASA_GAZETTEER` overrides the path.

Sources: US Census Gazetteer (public domain), Natural Earth (public domain).

- **US Census Bureau Gazetteer Files, national places** (incorporated places
  and census-designated places with internal point and land area). A work of
  the US Government, so public domain (17 U.S.C. 105).
  <https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.html>
- **Natural Earth 1:10m populated places**, for outside the US and Puerto Rico.
  Natural Earth's terms: "All versions of Natural Earth raster + vector map
  data ... are in the public domain", "No permission is needed to use Natural
  Earth." <https://www.naturalearthdata.com/about/terms-of-use/>

Neither source requires anything to be shown in the app. GeoNames was
considered and not used, because it is CC BY.

## Refreshing the list

Download into a scratch directory outside the repo, then build from the repo
root. Check the Census year in the URL (a new Gazetteer comes out each year):

```
mkdir -p /tmp/gaz && cd /tmp/gaz
curl -sSfLO https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2025_Gazetteer/2025_Gaz_place_national.zip
unzip -o 2025_Gaz_place_national.zip
curl -sSfLO https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_populated_places_simple.geojson
cd - && node tools/gazetteer/build.mjs /tmp/gaz
npm run build && timeout 900 npm test
```

The build prints the place count and size. Commit only
`src/geo/gazetteer.tsv.gz`, never the downloads.

## Screens

`tools/map-render/area-shots.mjs` renders History and the Map hero on a 390 px
phone from the trips fixture (made-up coordinates), with real segmentation and
real area names.
