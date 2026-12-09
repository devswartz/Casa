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

Caveat (§2 numbers): the mock then served JS uncompressed with `no-store`
from its own file reader. Since Stage 0 (§5a) web/ is served by the real
`src/static.ts`, and `--h2` serves HTTPS + HTTP/2 the way Cloudflare does.
Under `--h2` the browser does not keep the HTTP cache for a self-signed
origin, so `warm` tile numbers are only meaningful without it.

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
- **Preloading Leaflet** for Home: it would cost Home 147 KB. It is
  preloaded only when the page opens on `#map` (§5a).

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

**Stage 0 — app shell (biggest load win, app-wide). Shipped; see §5a.**

**Update 2026-12-09: option E was prototyped and measured; see `docs/map-next.md`** (recommendation, sizes, port plan).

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

## 5a. Stage 0: the app shell loads in parallel (shipped)

Measured with `tools/map-engine/perf.mjs` on the merged tree (main with the
two-person Map, Wrapped, pet-find), iPhone 14, LTE (70 ms RTT, 12 Mbit/s),
three runs each, median shown. web/ is served by the **real** `src/static.ts`
through the mock (earlier numbers in §2 came from the mock's own `no-store`
file reader, so they are not directly comparable). `appReady` = boot screen
gone; `moduleDone` = last app module arrived; `moduleWaves` = fetch depth of
the app's modules as the network saw it (1 = all requested at once).

**HTTP/2 + TLS (`--h2`, how Cloudflare serves production):**

| route | pass | metric | before | after |
|---|---|---|---|---|
| home | cold / warm-server | app ready | 1499 / 1502 ms | 633 / 635 ms |
| home | cold / warm-server | modules done, waves | 1269 ms, 5 | 403 ms, 1 |
| home | all | JS on the wire | 959 KB (48 req) | 268 KB (43 req) |
| map | cold / warm-server | partner pin | 1718 / 1713 ms | 731 / 729 ms |
| map | warm-server | first tile / settled | 1937 / 2039 ms | 961 / 1072 ms |
| map | all | JS on the wire (with Leaflet) | 1106 KB (49 req) | 305 KB (44 req) |
| both | warm | app ready / pin | 330 / 421 ms | 312 / 408 ms |

**HTTP/1.1 (the mock's default; Chromium queues 6 requests per host):**

| route | pass | metric | before | after |
|---|---|---|---|---|
| home | cold / warm-server | app ready | 1818 / 1821 ms | 1117 / 1113 ms |
| home | cold / warm-server | modules done, waves | 1586 ms, 3 | 887 ms, 1 |
| map | cold / warm-server | partner pin | 1922 / 1916 ms | 1217 / 1215 ms |
| map | warm-server | settled | 2341 ms | 1686 ms |
| both | warm | app ready / pin | 315 / 415 ms | 302 / 393 ms |

Where the win comes from (HTTP/2, home, warm-server; ablation with
`CASA_MODULE_PRELOAD=off`): compression + lazy views alone take app ready from
1502 to **812 ms** (waves still 4); the modulepreload hints take it on to
**635 ms** (waves 1). Be honest about production: **Cloudflare already
compresses** JS for browsers, so for a phone on the internet the "before" is
close to the 812 ms row and the real gain is the preload part, about
**180 ms (~22%) on LTE, more on a high-RTT link** (it removes ~4 round trips).
Compression at the origin matters for the LAN path, the tunnel hop and any
client that reaches the box directly. Warm loads were already served by the
service worker (cache-first) and are execution-bound (~300 ms); unchanged.

What shipped:

1. **Modulepreload hints** (`src/static.ts`). index.html is served with
   `<link rel="modulepreload">` for every module in app.js's **static** import
   graph, inserted before `</head>`, plus the same list as a
   `Link: <…>; rel=modulepreload` header. The graph is parsed from the files
   being served (line-start `import … from`, `export … from`, bare `import '…'`;
   dynamic `import()` is not followed), so in the image the hints carry the
   Docker-stamped `?v=<hash>` and are byte-for-byte the URLs the imports
   resolve to; in a dev checkout they say `?v=55` and match the same way. It is
   cached and recomputed when index.html or any module in the graph changes
   (one stat per module per shell load). `CASA_MODULE_PRELOAD=off` serves
   index.html untouched. The Docker build fails if the list is empty or names
   a URL that is not this build's.
2. **Compression** (`src/static.ts`): `.js .css .html .json .svg
   .webmanifest` ≥ 1 KB are sent `br` (else `gzip`) per `Accept-Encoding`,
   compressed once per file version and kept in memory (fast brotli first so
   no request waits on quality 11, which replaces it in the background).
   `Vary: Accept-Encoding`; the weak ETag and 304s are unchanged.
3. **Immutable for this build's URLs.** The Dockerfile writes the stamp hash
   to `web/asset-version`; a request whose `?v=` equals it is served
   `public, max-age=31536000, immutable`. Any other `?v=` (an old page after a
   deploy) and every dev checkout (no file) keep `no-cache`. This only matters
   where the service worker is not in charge (first visit, an evicted worker);
   there it removes the 304 round trip per module.
4. **Lazy views** (`web/assets/app.js`): Docs (+ docs-md), History, Smart
   alerts and Wrapped load on first use (`lazyView` / `lazyMount`, same
   show/hide or mount shape). ~80 KB raw out of the start-up download. A module
   that cannot load says so in its view (a reload fixes it: browsers remember a
   failed import for the page's lifetime). Not done for Books/Movies/players:
   they are constructed at boot and making them lazy is a refactor, not an edit.
5. **Leaflet preload on a #map deep link** (`web/index.html`, an inline
   script): `rel=preload` for leaflet.js/.css at the exact URLs map-view.js
   loads, so it downloads with the modules instead of after them.

Kept, checked: the `?v=` convention and the Dockerfile sed (the lazy
`import('./x.js?v=55')` strings are stamped like any other); the service
worker (preloaded and lazy modules are same-origin `/assets/…?v=<this>` so
they are `shell`, cache-first; `public` passes `storable()`); the iOS shell
(it loads the same origin, so it gets the same HTML); the demo (same image);
the Claude page (unchanged module, preloaded with the rest).

Not done, on purpose:
- **An esbuild bundle.** With the hints the waterfall depth is already 1 and
  the remaining time is bytes and execution; a bundle would save the per-request
  overhead of ~43 multiplexed HTTP/2 streams (tens of ms) at the cost of a new
  build step, source maps for debuggability, and a second cache-busting
  scheme. Not worth it now.
- **Early Hints (103).** Cloudflare only turns `rel=preload`/`preconnect`
  Link headers into Early Hints, not `rel=modulepreload`, and `rel=preload
  as=script` for modules would fetch in the wrong mode (a second download).
  The header is still sent: harmless, and picked up by browsers that read it.

**(c) Cloudflare tunnel, HTTP/2 and keep-alive.** Browsers talk HTTP/2 (or
HTTP/3) to Cloudflare's edge, so all ~45 module requests are multiplexed on
one connection and the HTTP/1.1 six-per-host queueing in the second table
does not apply to production. cloudflared keeps a pool of long-lived
connections to the origin (HTTP/1.1 keep-alive to Fastify, or HTTP/2 with
`http2Origin: true` in the tunnel config), so the hop to CT117 adds no TCP
handshake per request; nothing to change. Things to watch: Cloudflare's
"Browser Cache TTL" must stay at "Respect existing headers" (otherwise it
caps the immutable year at its own TTL, harmless but wasteful); and anything
that rewrites HTML at the edge (Rocket Loader, HTML minify) must stay off so
the modulepreload tags reach the browser intact.

## 5b. Pan and zoom feel already there (2026-12-09)

Devon: on the iPhone, panning and zooming showed the map catching up.

**Why.** Three things, in order of size:

1. Leaflet's **mobile default `updateWhenIdle: true`**: on a phone, no new
   tile is even requested until the finger is up AND the inertia has
   stopped. Everything the pan reveals is grey until then.
2. **Nothing beyond the screen** was loaded (`keepBuffer` only *keeps*
   tiles you have already seen, it never fetches), and there was no coarser
   picture underneath, so a pan or a zoom-out revealed bare background.
3. A **server-cache miss** costs an upstream fetch on top of the tunnel
   round trip: measured from CT117 OSM 75–250 ms, Esri 180–380 ms per tile.
   The server cache then held 3,435 tiles / 45 MB (map ~2,060, sat 1,222,
   labels 157), so most first looks at a new area were misses.

**Measured** (WebKit, iPhone 14 emulation, warm server cache, +150 ms per
tile request to stand in for LTE + tunnel; ad-hoc script, controlled drags
held still before release so there is no fling):

| move | before: grey, worst moment | after: grey | after: soft (underlay only) | tile requests before → after |
|---|---|---|---|---|
| pan 600 px down | 70 % of the screen | 0 % | ≤ 1.5 % avg | 9 → 18 |
| pan 350/300 diagonal | 76 % | 0 % | ≤ 0.4 % avg | 12 → 24 |
| zoom out one step | 18 % | 0 % | 0 % | 15 → 51 |

With a fast fling (inertia) the old map stayed fully grey for the whole 3 s
sample, because nothing loads until the inertia ends.

**What changed.**

- `map-tiles.js attachBase`: the Map tab's base is now two layers from the
  same proxy URL:
  - the sharp layer with `updateWhenIdle: false`, `updateInterval: 100`,
    `keepBuffer: 3`, and an **edge buffer** of one tile ring beyond the
    screen (`edgeBufferTiles`, a one-method override of Leaflet 1.9's
    `_getTiledPixelBounds`; loading is still centre-out, so the screen fills
    first);
  - an **underlay** two zooms coarser drawn at 1024 px (`zoomOffset: -2`):
    about four requests cover a phone screen several times over, so a fling
    or a zoom out shows a soft picture of the right place, never a hole.
    (**Superseded by §5c**: this cost too much memory and crashed iPhones on
    zoom out; now one zoom coarser at 512 px, a smaller ring, keepBuffer 1.)
  - Under Save-Data neither the ring nor the underlay is used.
- **Fail visibly**: if tiles fail to load in a view (the proxy answers 502
  when upstream is down and nothing is cached) the map note says "Some map
  tiles could not load; parts of the map may be blurry or missing." The
  next clean load clears it. The underlay covering a hole does not hide it.
- **Server warm** (`src/tiles.ts startTileKeeper`): two minutes after start
  and daily, fetch the missing or expired tiles around Home (zoom 6–12 a
  768 px square, zoom 13–16 two phone screens wide) and the saved places,
  most visited in the last 60 days first (zoom 15–17, one phone screen).
  Zoom 13+ is capped at 240 tiles per layer, under OSM's "no more than 250
  tiles at zoom 13+" bulk rule; one upstream fetch at a time with a 1 s
  gap; five failures in a row stop the pass with the reason recorded. Map
  and satellite (not labels). One household: ~250 tiles per layer, ~10 MB
  in all, once a month. `CASA_TILE_WARM=off` disables it.
- **Disk cap** (`CASA_TILE_CACHE_MB`, default 1024): measured at start and
  kept by every write; past the cap the oldest-fetched tiles are deleted
  down to 90 %. `GET /api/v1/tiles/status` (people surface) reports disk
  bytes/files, cap, evictions, the memory hot set and the last warm
  (planned, fetched, failed, error).

**Not done.** A service-worker tile cache: CasaHub is a WKWebView without
app-bound domains, where service workers do not run, and the HTTP cache
already keeps tiles a month (`immutable`). Vector tiles: still stage 1/2
above. The dark-map filter stays per tile (see the note in styles.css).

## 5c. Zoom out crashed the page on iPhone (2026-12-09)

Devon: after §5b, zooming out on the Map tab reloaded the page or left a
black screen (CasaHub and Safari) that only a force-close cleared. iOS was
killing the page's web content process for memory.

**Why.** On the dark map every tile carries a CSS filter on a `translate3d`
layer, which WebKit may give its own surface at screen resolution:
~2.4 MB for a 256 px tile at 3x, **~38 MB for a 1024 px one**. §5b kept
keepBuffer 3 plus a ring on the sharp layer, a 1024 px underlay with its own
ring and keepBuffer 2, and both layers fetched every zoom a pinch passed
through (`updateWhenZooming`), with Leaflet's `noPrune` keeping each level
until the pinch ended. Two Leaflet races then kept coarse parents (drawn up
to 64x) after the gesture: a pinch ending exactly on a snap zoom never
re-ran `_setView`, and a parent is only let go once its child has faded in,
which the 250 ms post-load prune can miss.

**Measured** (`test/map-memory-bench.mjs`, WebKit, iPhone 14 at 390x664 @3x,
every tile 150 ms, dark map; "layer MB" = filtered tiles x drawn size x 9 x 4,
the worst case; RSS is Linux WebKit's web process, a proxy):

| | before §5b (c20e10d^) | §5b (e2c5933) | now |
|---|---|---|---|
| tiles at rest, z4–18 | 6–12 | 24–46 | 8–36 |
| layer MB at rest | 14–27 | 54–644 (z5–12 ≈ 630) | 18–122 |
| 10 pinches 16→10→16: peak tiles / levels | 74 / 7 | 178–215 / 13–14 | 60–73 / 10–11 |
| … peak decoded bitmaps | 15.5 MB | 42–51 MB | 13–18 MB |
| … settled after: layer MB | 27 | 500 – 97,555 (parents left at 64x) | 103.5 every run (6/6) |
| … web process RSS peak | 418 MB | 479–519 MB | 423–437 MB |
| … grey, average over the gesture | 51 % | 9–16 % | 33–45 % |
| six one-step pinch-outs: grey avg / max | — | 0 / 0 | 0.1–2 % / 5–28 % |
| pan 600 px in 450 ms: grey max | 50 % | 0 | 0 |

The fast 6-zoom pinch (0.9 s) is greyer than §5b: the sharp layer no longer
fetches mid-pinch and the underlay is one level behind at that speed. A
normal one-step zoom out stays almost clean, and a pan stays clean.

**What changed** (`web/assets/map-tiles.js`, comment "MEMORY"):

- sharp layer: `keepBuffer` 1; the ring only at tile zoom 14+
  (`EDGE_MIN_ZOOM`); `updateWhenZooming: false`, so a pinch loads where the
  fingers stop, not every level on the way;
- underlay: **one** zoom coarser at **512 px** (`zoomOffset -1`), screen
  only (`keepBuffer 0`, no ring), only at zoom 12+ (`UNDER_MIN_ZOOM`); it is
  the layer that follows a pinch, a few tiles per level;
- `_pruneTiles` also drops levels more than one zoom finer than the current
  one (what a zoom out leaves); `_onMoveEnd` re-settles a layer whose tile
  zoom is stale or whose pruning a pinch left off; `_onOpaqueTile` prunes
  parents as soon as the child is opaque;
- `tileQueue`: at most `MAX_INFLIGHT` (8) base tile loads at once; a tile
  Leaflet prunes while waiting is never fetched. Leaflet already blanks a
  removed tile's `src`, and the Map/Satellite swap removes the layers (all
  tiles released) before re-adding them; the bench counts confirm nothing
  accumulates.
- iOS (`ios/Casa/WebShellView.swift`): `webViewWebContentProcessDidTerminate`
  reloads the page, so if iOS does kill it, the map comes back instead of a
  black screen. Ships with the next TestFlight build.

The History view's small map is a plain `L.tileLayer` and is untouched.

Run: `NODE_PATH=~/.npm/_npx/e41f203b7505f1fb/node_modules node
test/map-memory-bench.mjs [map-tiles.js] [--base map|sat] [--json f]`
(pass an older map-tiles.js via `git show <rev>:web/assets/map-tiles.js` to
compare). `test/map-instant.test.mjs` holds the budget arithmetic.

## 6. Deploy notes

Stage 0: no new dependencies; the image writes `web/asset-version` itself.
Under 2 MB of RAM for compressed assets, and a few seconds of one CPU core
in the background after the first requests of a deploy (brotli quality 11).
Optional `CASA_MODULE_PRELOAD=off`.

Engine: no new dependencies, no downloads, no server disk beyond the existing tile
cache (`data/tiles/lbl/` appears beside `data/tiles/sat/`, ~5 KB per label
tile, only for areas viewed at zoom ≥ 17.5). Optional env:
`CASA_TILE_MEM_MB` (default 48 MB of RAM), `CASA_TILE_LABEL_URL`. Normal
pull deploy; nothing to do by hand.

Pan/zoom (§5b): optional `CASA_TILE_CACHE_MB` (default 1024; CT117 had
4.7 GB free on 2026-12-09) and `CASA_TILE_WARM` (default on). The first
warm runs two minutes after start; check `GET /api/v1/tiles/status`.

## 7. Tools

- `node tools/map-engine/perf.mjs [--net 4g|none] [--base map|sat] [--route map|home] [--h2] [--runs N] [--json f]`
- `node tools/map-engine/budget.mjs` — the perf budget, Map and home routes
  (warm passes gated). Module waterfall: `moduleWaves` ≤ 2 and `moduleDone`
  ≤ 1.1 s on warm-server (a breach means the preload hints stopped covering
  the import graph). Map warm-server: pins ≤ 1.8 s, settled ≤ 2.6 s, JS on
  the wire ≤ 500 KB; Map warm: pins ≤ 1 s, settled ≤ 1.3 s, zero tile bytes.
  Home warm-server: app ready ≤ 1.4 s, JS ≤ 450 KB; home warm ≤ 0.8 s. Page
  errors fail.
- `node tools/map-engine/shots.mjs [outdir]` — phone and desktop, street and
  satellite at z16/17/17.5/18/19, printing whether labels are on.
- Tests: `test/map-engine.test.mjs`, `test/static-preload.test.mjs` (preload
  graph and tags/header, compression, immutable rule, lazy views, Leaflet URL).
