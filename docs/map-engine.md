# Map engine: load speed, tiles, and the basemap

Owner of this layer: the tile proxy (`src/tiles.ts`, the `/api/v1/tiles/*`
routes in `src/routes.ts`), `web/assets/map-tiles.js`, and the tools in
`tools/map-engine/`. The Map tab's UI (dock, cards, rail) is `map-view.js`
and is not covered here; the engine hooks into it in three small places.

## 1. How it was measured

`tools/map-engine/perf.mjs` (needs `npm run build` and `playwright` resolvable):
a mock casa (`tools/map-engine/mock.mjs`) serves `web/` and canned people and
places in the Quad Cities; **`/api/v1/tiles/*` is answered by the real
`dist/tiles.js`** (`getTile`, `tileHeaders`, `notModified`) over a throwaway
cache directory, so cold numbers include the real fetch to OSM / Esri.
iPhone 14 viewport (390×844 @3x), LTE emulated through CDP (70 ms RTT,
12 Mbit/s down). Times are ms from navigation start.

- **cold**: empty server tile cache and empty browser cache.
- **warm-server**: server cache filled, empty browser cache (a new phone, or
  a phone that evicted its cache: the common case for tiles).
- **warm**: same browser reloaded (HTTP cache warm).

Caveat: the mock serves JS uncompressed from loopback; production goes
through Cloudflare (compressed, HTTP/2) and the service worker caches
versioned assets cache-first, so production warm loads are at least this good.

## 2. Before and after (street map, phone, LTE)

| pass | metric | before | after |
|---|---|---|---|
| cold | partner pin | 1853 | 1794 |
| cold | first tile / settled | 7094 / 7261 (one slow OSM run) | 2005 / 2171 |
| warm-server | partner pin | 1857 | 1778 |
| warm-server | first tile / settled | 2033 / 2201 | 1954 / 2121 |
| warm | partner pin / settled | 486 / 501 | 400 / 414 |
| all | visible tiles | 12 tiles, ~306 KB (≈25 KB each) | same 12, then 27 warmed tiles at idle |
| all | JS | 43 modules, 864 KB uncompressed (Leaflet 147 KB) | 44 modules, 871 KB |
| all | DOM nodes in the Map view | 119 | 120 |

Satellite (before): cold settled 2272 ms, 12 tiles, 240 KB (≈20 KB each).
Run-to-run noise is about ±150 ms on warm passes; cold depends on OSM/Esri.

What the timeline shows (warm-server, before):
`app.js` 79–534 ms → module waves → `map-view.js` 1147 → `places.js` 1375 →
Leaflet **and** `/api/v1/people` start at 1694 → `/api/v1/places` waited for
people (1768–1842) → pins 1857 → tiles 1860–2204. So:

1. **Pins are already drawn before tiles.** Nothing to fix there.
2. **~1.7 s of the 1.9 s is the JavaScript module waterfall**, depth × RTT.
   That is app-wide, not map-specific (see §5 stage 0).
3. Places waited a whole round trip behind people: fixed (fetched together).
4. Tiles: once requested they settle in ~150–350 ms; a server-cache miss
   adds ~100–400 ms of upstream time per tile (OSM measured ~100 ms, Esri
   ~240 ms from CT105).
5. **Static assets were served `no-cache` with no validator**, so whenever
   the service worker was not in charge (first visit, evicted worker, a web
   view without one) every Map open re-downloaded all ~860 KB of JS. Fixed
   with ETags (304s).

The 20-second poll: `load()` → `paint()` re-renders the dock and calls
`syncMap`, which updates markers in place (no layer re-creation, no re-fit
unless the page changed). It did not show up as a cost worth chasing in these
runs; it is UI-owned (`map-view.js`), so it is left to that worker.

## 3. What shipped (least risky first)

- **Tile ETags and 304s** (`tileHeaders`, `notModified`): strong ETag of the
  bytes. Cache-Control stays `private, max-age=2592000, immutable` — `private`
  so Cloudflare never keeps a shared copy of which squares this household
  looks at.
- **In-memory hot set** in front of the disk cache: LRU bounded by bytes,
  `CASA_TILE_MEM_MB` (default 48; 0 disables). Ages out with
  `CASA_TILE_CACHE_DAYS`. Spares a stat + read + hash on every repeat.
- **Static asset ETags** (`src/static.ts`): weak ETag (size+mtime) and
  Last-Modified; freshness rule unchanged (`no-cache`).
- **Places fetched beside people** (`map-view.js load()`): one round trip
  less before the pins (~60–80 ms on LTE).
- **Tile warming** (`map-tiles.js warmAround`): after the first view has
  loaded and the phone is idle, fetch at low priority the zoom-16 view around
  each person and Home, which is exactly the view a tap on a pin opens. At
  most 40 tiles (~1 MB) per visit, once per tile, skipped under Save-Data.
- **Satellite street names only when very zoomed in** (§4).

Not done, on purpose:
- **Retina tile size.** OSM raster tiles exist only at 256 px. Leaflet's
  `detectRetina` asks for zoom+1 tiles: 4× the requests and half-size labels
  (unreadable on a phone). Real crispness needs vector tiles (§5).
- **WebP transcoding** (sharp is available): measured −14% on OSM PNGs,
  −17% on Esri JPEGs (with a second lossy generation), −60% on label tiles.
  Not worth an Accept/Vary negotiation and a second cache format yet.
- **Service-worker tile cache.** The browser HTTP cache already keeps tiles a
  month (`immutable`), and the worker's rule "never touch /api/" is a
  deliberate safety property (web/sw.js). Not worth breaking.
- **Preloading Leaflet** from `index.html`: out of this worker's scope
  (web/index.html), and it would cost Home 147 KB. See stage 0.

## 4. Satellite street names (hybrid)

Layer `lbl`: Esri **World Transportation** reference tiles (transparent PNG,
road names and shields). Same host as the imagery, fetched through the same
proxy (`/api/v1/tiles/lbl/{z}/{x}/{y}`), so no new party sees anything.
Env: `CASA_TILE_LABEL_URL`.

Rule (`map-tiles.js`): **labels show at zoom ≥ 18 on satellite only**. The
layer is only on the map at zoom ≥ 17.5 (so it has loaded by the time it is
shown); below that not a single label tile is requested. Visibility is a
class on its own pane with a 0.35 s opacity fade (none under reduced motion).

Chosen from screenshots (`/home/agent/map-shots-engine/`):
- `phone-sat-z16.png`, `phone-sat-z17.png`: plain imagery. At 17 the overlay
  would already put names on half the blocks of the screen.
- `phone-sat-z18.png`: "Kirkwood Blvd" and route shields on the street the
  person is on. That is the point at which names answer "where".
- `phone-sat-z19.png`, desktop equivalents, and `*-map-*` (street map,
  unchanged) are there too.

## 5. Better look: options, and the staged plan

| option | look | load cost | privacy | effort | disk |
|---|---|---|---|---|---|
| A. OSM raster + invert filter (current) | OK, olive parks, blurry at 3× | lowest | proxy | done | cache only |
| B. Carto Dark Matter raster @2x | proper dark, crisp | low | proxy | S | cache only — **now needs an API key** (tested: "API KEY REQUIRED" tile), so not usable without Devon signing up |
| C. Esri Dark Gray Canvas raster | dark, sparse, native zoom only to 16 | low | proxy, same host as satellite | S | cache only — too little street detail at 17–19 |
| D. MapLibre GL + OpenFreeMap vector tiles through the proxy | best: true dark/light styles, crisp, rotatable, 3D later | +~220 KB gz JS, GPU | proxy (OpenFreeMap sees tile coords, as OSM does now) | L | cache only |
| E. MapLibre GL + **self-hosted PMTiles** (Protomaps basemap) | as D | as D | nobody outside sees the viewport | L | regional extract + fallback |
| F. protomaps-leaflet (canvas vector renderer inside Leaflet) | crisp, keeps every Leaflet layer | +~100 KB | as E | M | as E |

A full move to MapLibre (D/E) is too large to do safely in one pass: pins,
stacks/fan-out, photo pins, history lines, place circles, the place editor's
draggable pin and the pause/fun overlays are all Leaflet layers in
`map-view.js` (UI-owned and being redesigned now). So this pass shipped the
incremental wins above, and the rest is staged:

**Stage 0 — app shell (biggest load win, app-wide).** The JS module waterfall
is ~1.7 s of the ~1.9 s to pins on LTE. Either emit
`Link: <…>; rel=modulepreload` for app.js's static import graph from
`src/static.ts` (computed from the served files at startup, so URLs carry the
same `?v=<hash>` the Dockerfile stamps; Cloudflare turns these into Early
Hints), or bundle in the Docker build. Also consider `immutable` caching for
assets whose `?v=` matches the deployed hash (the hash is in the URL). Needs
the shell owner's sign-off because it touches every tab.

**Stage 1 — vector tiles behind a toggle (F, then E).** Keep Leaflet. Add a
`vec` base in `map-tiles.js` rendered by protomaps-leaflet from a PMTiles
archive served by casa (`/api/v1/tiles/vec/{z}/{x}/{y}.mvt`, a byte-range
reader over the file in `data/`). Dark and light themes. Every existing layer
keeps working because it is still Leaflet. Outside the extract, fall back to
the OSM raster layer automatically (bounds check per view) so the map is
**never blank** when someone travels.

**Stage 2 — MapLibre main map (D/E), with the Leaflet path kept as a toggle**
until pins, stacks, photo pins, history, circles, editor and overlays are
re-implemented as MapLibre markers/layers and pass `tools/map-render/*`.

Disk for stage 1/2 on CT117 (**estimates — measure before deciding**):
the Protomaps planet build is ~120 GB (z0–15); an Iowa + Illinois extract is
on the order of 1–2 GB; a Quad Cities metro box (~40 × 30 km) tens of MB. To
measure exactly, in /tmp on CT105 (not production):
`pmtiles extract https://build.protomaps.com/<date>.pmtiles qc.pmtiles --bbox=-91.0,41.3,-90.1,41.8`
(go-pmtiles reads only the byte ranges it needs). Raster fallback worldwide
stays as now (disk cache, ~25 KB per tile actually viewed).

## 6. Deploy notes

No new dependencies, no downloads, no server disk beyond the existing tile
cache (`data/tiles/lbl/` appears beside `data/tiles/sat/`, ~5 KB per label
tile, only for areas viewed at zoom ≥ 17.5). Optional env:
`CASA_TILE_MEM_MB` (default 48 MB of RAM), `CASA_TILE_LABEL_URL`. Normal
pull deploy; nothing to do by hand.

## 7. Tools

- `node tools/map-engine/perf.mjs [--net 4g|none] [--base map|sat] [--json f]`
- `node tools/map-engine/budget.mjs` — the perf budget (warm passes gated:
  warm-server pins ≤ 2.3 s, settled ≤ 3 s, JS ≤ 950 KB; warm pins ≤ 1 s,
  settled ≤ 1.3 s, zero tile bytes; page errors fail).
- `node tools/map-engine/shots.mjs [outdir]` — phone and desktop, street and
  satellite at z16/17/17.5/18/19, printing whether labels are on.
- Tests: `test/map-engine.test.mjs`.
