# Toll route data

Builds the four files the Toll route page reads. They are not in git.

| File | Size | What |
|---|---|---|
| `graph.bin`, `geo.bin` | 17 MB, 3.5 MB | roads of Illinois, Indiana and Ohio, with toll points |
| `rates.json` | 0.1 MB | toll prices, each with its source and first and last day |
| `places.db` | 122 MB | towns, places and streets to search for |

## Build

```
npm ci && npm run build
bash tools/toll/all.sh <work dir>        # needs pdftotext, about 9 GB of memory and 2 GB of disk
```

Do not run it on the casa box. The result is `<work dir>/data`; put the four files in `tolls/` in casa's
data folder. A running server uses new files on the next search. Until all four are there the page says
which are missing. `TOLL_MAP_DATE=YYYY-MM-DD` sets the map date shown on the page (otherwise: the day the
map file was saved).

The steps, each usable alone: `rates.mjs` (price tables), `extract.mjs` (one state's map), `build.mjs`
(road graph), `places.mjs` (search). `plazas.mjs` is the hand-made list of which toll plaza is where.

## Prices

Two-axle cars. Read 2026-12-22 from the operators' own pages:

| Road | In force | Source |
|---|---|---|
| Illinois Tollway | to 2026-12-31 | https://agency.illinoistollway.com/toll-rates |
| Illinois Tollway | 2027-01-01 to 2027-12-31 | https://agency.illinoistollway.com/documents/d/guest/2027-auto-truck-rates_web_1126 |
| Chicago Skyway | $8.10; $8.50 from 2027-01-01 | https://www.chicagoskyway.org/toll-information/ |
| Ohio Turnpike | 2026, 2027, 2028 | https://www.ohioturnpike.org/schedule-of-tolls-(2024-2028) and the PDF of each year linked there |
| **Indiana Toll Road** | **no verified price** | see below |

- "Tag" is I-PASS / E-ZPass. "No tag" is Pay By Plate in Illinois and the cash/card price in Ohio. The
  Skyway charges the same either way; some tag issuers add 3 cents a trip, which is not included.
- A date outside a table, or a pair of exits without a number, is **price unknown**. It is never $0.
- A table that does not parse exactly stops the build.

**Indiana Toll Road.** Its site refuses automated reading, and no other official copy of the current table
was found. The lease (https://secure.in.gov/ifa/files/ITR-Second-Amendment-to-ITR-Lease-Executed-.pdf)
only gives a formula for the highest price allowed. So every trip on it is "price unknown". To add it, a
person copies the table for each entry and exit from the official site; then `rates.mjs` needs that table
and `plazas.mjs` the position of each plaza, as for Ohio.

**Also without a price:** I-490 plazas until 2027-01-01; Cline Avenue, RiverLink and the small toll
bridges; and a few Illinois ramps whose plaza could not be placed (`IL_UNSURE` in `plazas.mjs`).

## Yearly

Illinois and Skyway prices end 2027-12-31, Ohio's 2028-12-31. After that they turn into "price unknown"
until the new tables are added to `SOURCES` in `rates.mjs` and the build is run again.

## Checks made on this build

- Ohio: the 427 pairs of entrance and exit tried: none gets through without a toll; 426 have a price in the
  2026 tag table and all 426 match it.
- Every plaza in the Illinois and Ohio lists is on a road, except: Illinois 23 and Meacham Road (their ramps
  are "price unknown"), Acorn Lane (that part of I-490 is not on the map yet) and Ohio's Eastgate, which only
  charges traffic coming in from Pennsylvania, outside the area.
- `build.mjs` stops when a road in `plazas.mjs` is gone from the map.

Map data © OpenStreetMap contributors, ODbL (https://www.openstreetmap.org/copyright), from Geofabrik.
