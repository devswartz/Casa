# Toll route

More -> Toll route. Give a destination and see the sensible ways to drive there: routes for which no other
is both faster and cheaper in tolls (a slower one has to save at least $5 an hour), up to six of them, with the best pick for your preferences.
Then open one in Apple Maps or Google Maps.

- **Area:** the states in `tools/toll/states.txt`; the page names those the installed road file holds.
  Anything further than 4 km from a road there is refused.
- **Data:** our own copy of OpenStreetMap roads and the operators' published prices. No map company's
  routing is used. Building and updating it: `tools/toll/README.md`. Files: `<data>/tolls/`.
- **Code:** `src/toll/` (search in its own thread, ended after ten idle minutes), `web/assets/toll-view.js`,
  API `/api/v1/tolls`. The road file is cut into tiles: a trip loads every road near its ends and only the
  bigger ones between, so memory follows the length of the trip, not the number of states. Preferences and
  saved trips are per person, in `casa.db`.

## What the numbers are

| Shown | How sure |
|---|---|
| Tolls | official price for the chosen day and way of paying |
| A note at a toll | the price depends on the hour (the highest is used), or I-PASS is not accepted there |
| Price unknown | a toll road without a verified price. Named, kept out of budgets, never picked, never $0 |
| Time | **estimate**: speed limits, lights and stop signs. No live traffic |
| Fuel | **estimate**: distance, your mpg and your gas price |

The pick is the lowest sum of tolls, fuel and time (your $ per hour) among routes with known prices that
fit your limits. If none fits, nothing is picked.

## Opening a route in a map app

The link holds the start, the destination and up to three **route points** (the app shows them as stops).
They are chosen by playing the map app on our own roads at three speed models, and the fewest that keep the
route are used. A route that three points cannot hold says so. Apple/Google Maps has the final say on the
route, because it also looks at traffic.

## Privacy

Place search is done on the server, offline. Only the "look up this address" button sends something out:
the typed text, to the US Census address service, with no name or position. Opening a map link gives Apple
or Google the start and destination.

## Limits

- Indiana Toll Road prices are unknown, so routes over it are shown but never recommended.
- Other roads without a verified price: `tools/toll/README.md`, "Without a price".
- "Tag" is an I-PASS: where the operator gives its own state's tags a lower price, that price is not used.
- No live traffic, closures or lane tolls by time of day. Kennedy reversible lanes are left out.
- Fuel is added after the search: a route that is shorter but slower at the same toll is not listed.
- The last stretch on residential streets is approximate. Turn bans that span several roads are not known.
- Long trips (Chicago to Cleveland) often cannot be held by three points.

## Tests

`test/toll-route.test.mjs`; `test/toll-route-browser.test.mjs` needs playwright and Chromium, and is skipped
without them (`CASA_CHROMIUM=/path/to/chrome` names one).
