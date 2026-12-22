# Toll route data

Builds the four files the Toll route page reads. They are not in git.

| File | Size | What |
|---|---|---|
| `graph.bin`, `geo.bin` | 98 MB, 28 MB | roads of the states in `states.txt`, with toll points |
| `rates.json` | 0.4 MB | toll prices, each with its source and first and last day |
| `places.db` | 715 MB | towns, places and streets to search for |

## Build

```
npm ci && npm run build
bash tools/toll/all.sh <work dir>        # needs pdftotext, about 14 GB of memory and 15 GB of disk
```

Do not run it on the casa box. The result is `<work dir>/data`; put the four files in `tolls/` in casa's
data folder, **together with the program version that built them**: a road file or price file of another
version is refused, and the page says so. A running server uses new files on the next search.
`TOLL_MAP_DATE=YYYY-MM-DD` sets the map date shown on the page (otherwise: the day the map file was saved).

The steps, each usable alone: `rates.mjs` (prices), `extract.mjs` (one state's map), `tolls.mjs` (which toll
is paid where, all states together), `part.mjs` (one state's roads), `build.mjs` (joins the states),
`places.mjs` (search), `check.mjs` (prices and toll points belong together; the trips in `known.json`, whose
price the operator prints, come out to the cent).

## Adding a toll road or a state

A state: a line in `states.txt`. Toll roads: a file in `areas/`, used when one of its `states` is in the build:

- `roads`: which roads of the map it is, by name, number or box, and the title shown.
- `points`: each toll point with its place (the forms are described at the top of `place.mjs`) and its prices,
  each with first and last day and source. A place that finds no road stops the build.
- `tickets`: gates of a road priced by entrance and exit. Its price table (`ticket`) can be in the same file, or
  in a folder outside git given as `TOLL_TABLES`: operators' whole tables are not published in this repository.
- A price of `null` is a toll the operator does not print: "price unknown".
- `unknown`: toll roads that are "price unknown" on purpose. A toll road nobody described is unknown as well.

Three rules of `tolls.mjs` to know about:

- A ramp or a piece of motorway without a toll tag that joins a toll road belongs to it only as far as the
  tagged part; it is read two pieces further out, so that a free stretch does not cut the road in two.
- Where a ticket road can be left at a place without a known gate, there is an `end` mark: a ticket in hand
  there makes the road "price unknown" instead of being carried into town.
- A gap in the map stays a gap. MD 43 onto the I-95 express lanes north is one (13 m): that entrance is not offered.

`plazas.mjs` is the older hand-made list for Illinois and Ohio, whose prices `rates.mjs` reads from the
operators' own files.

## Prices

Two-axle cars, read 2026-12-22 from the operators' own pages. The source of each price is in the area file.

| Road | Known until | Source |
|---|---|---|
| Illinois Tollway | 2027-12-31 | https://agency.illinoistollway.com/toll-rates and its 2027 table |
| Chicago Skyway | 2027-12-31 | https://www.chicagoskyway.org/toll-information/ |
| Ohio Turnpike | 2028-12-31 | https://www.ohioturnpike.org/schedule-of-tolls-(2024-2028) |
| Pennsylvania: Turnpike with the Northeast Extension, I-376, 43, 66, 576; Delaware River bridges | 2027-12-31 | `areas/pennsylvania.json` |
| West Virginia Turnpike; RiverLink (to 2027-06-30), Mackinac, Grosse Ile and Bay City bridges; Cline Avenue and Parkersburg (to 2026-12-31) | 2027-12-31 | `areas/corridor.json` |
| New York: Thruway, bridges and tunnels of the MTA, the Port Authority and the Bridge Authority, congestion zone | 2027-12-31 | `areas/new-york.json`, `areas/new-jersey.json` |
| New Jersey: Turnpike and Garden State Parkway (**to 2026-12-31**), Atlantic City Expressway | 2027-12-31 | `areas/new-jersey.json` |
| Delaware: I-95, Route 1, US 301, Memorial Bridge | 2027-12-31 | `areas/delaware.json` |
| Maryland: harbor tunnels, I-95 with its express lanes, Hatem, Bay and Nice bridges, MD 200 | 2027-12-31 | `areas/maryland.json` |
| Virginia: Richmond (Route 895 to 2027-03-31), Dulles Toll Road and Greenway, Bay Bridge-Tunnel, Jordan Bridge (to 2026-12-31) | 2027-12-31 | `areas/virginia.json` |
| Florida: Turnpike with all its expressways, the Orlando, Tampa and Miami expressways, Alligator Alley, Skyway, Pinellas Bayway, Mid-Bay and Garcon Point bridges, five local bridges and causeways | 2027-06-30 where prices follow the yearly index (Turnpike, Orlando, Tampa), else 2027-12-31 | `areas/florida.json` |
| South Carolina: Southern Connector (I-185) | 2027-12-31 | `areas/southeast.json` |

Wisconsin and Tennessee have no toll roads.

- "Tag" is an I-PASS, so an out-of-state E-ZPass. Where it is not accepted, the price is what the booth takes and
  a note says so. "No tag" is cash or a bill by plate, whichever the road has.
- An operator that gives no last day gets 2027-12-31; one that changes prices every January and has not
  published the next gets the last day of the year.
- A date outside a table, or a pair of exits without a number, is **price unknown**. It is never $0.
- A table that does not parse exactly, two prices for one day or an unknown source stop the build.

## Without a price

**Indiana Toll Road.** Its site refuses automated reading, and no other official copy of the current table
was found. The lease (https://secure.in.gov/ifa/files/ITR-Second-Amendment-to-ITR-Lease-Executed-.pdf)
only gives a formula for the highest price allowed. So every trip on it is "price unknown". To add it, a
person copies the table for each entry and exit from the official site; then an area file needs its
gates and its table. Its 2027 table is expected on 2027-01-01.

**Also:** the bridges and the tunnel to Canada; Newell, Wayne Six and Cannonball bridges; I-490 plazas until
2027-01-01; and a few Illinois ramps whose plaza could not be placed (`IL_UNSURE` in `plazas.mjs`);
the Cape May County, Atlantic Beach, Dingmans and Margate bridges; and the express lanes around Washington and
in Hampton Roads, whose price changes by the minute. The full list is `unknown` in the area files.

**In the South:** the Triangle and Monroe expressways and the ferries of North Carolina; all express lanes in Florida,
Georgia and Charlotte; the toll bridges of Alabama; in Florida the Lee County bridges, Bob Sikes, Boca Grande,
Orchard Pond, SR 516 and exit 37 of the Homestead Extension (its price is published, but not which way it is
taken). A driver who paid Beachline West gets part of the exit 8 toll of SR 528 back; the amount is not published,
so such a trip shows up to $1.38 too much. Texas is not in the data yet.

## Yearly

After its last day a price turns into "price unknown" until the new one is added (`SOURCES` in `rates.mjs`, or
the area file) and the build is run again. `check.mjs` lists what has no price today and next February.

## Checks made on this build

- Ohio: the 427 pairs of entrance and exit tried: none gets through without a toll; 426 have a price in the
  2026 tag table and all 426 match it.
- Every plaza in the Illinois and Ohio lists is on a road, except: Illinois 23 and Meacham Road (their ramps
  are "price unknown") and Acorn Lane (that part of I-490 is not on the map yet).
- Pennsylvania Turnpike: all 380 printed pairs of the 2026 ticket table equal the sum of the toll points between.
- Ticket roads in New York, New Jersey and Maryland: 3169 priced pairs of gates in all; a way along the road was
  found for each, except the gap above. `known.json` has trips whose price the operators print.
- `tolls.mjs` stops when a road in `plazas.mjs` is gone from the map.

Map data © OpenStreetMap contributors, ODbL (https://www.openstreetmap.org/copyright), from Geofabrik.
