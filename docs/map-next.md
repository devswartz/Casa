# map-next: a vector Map tab (research + prototype, 2026-12-09)

## Recommendation

**Move the Map tab to MapLibre GL JS drawing casa's own vector tiles
(Protomaps basemap, a local PMTiles extract on CT117). Keep satellite as Esri
raster, but only at street level (map zoom ≥ 14), with the vector map's own
street names on top. Do not go native MapKit.**

- **Disk on CT117: ~750 MB** (Wisconsin z0–15 695 MB + world z0–6 45 MB +
  fonts/sprites 11 MB). CT117 had 4.4 GB free today.
- **Memory stays flat.** Ten fly-outs z18 → z3 → z18 in WebKit (iPhone 14
  emulation): MapLibre's browser processes ended at ~810 MB vs Leaflet's
  ~990 MB, and MapLibre's peak never left ~870 MB; Leaflet's climbed to
  ~1.28 GB during the zooms. One canvas, 31 DOM nodes (Leaflet: 104 nodes,
  64 `<img>`). Neither crashed here: desktop WebKit does not enforce iOS's
  per-page memory limit, so what matters is the peak, and Leaflet's peak is
  the one that grows with zoom-outs (worker f0a53c1e is fixing that crash).
- **Smoother in WebKit**: during the zoom torture MapLibre held ~25 fps with
  a worst frame of 122 ms; Leaflet ~17 fps with frames up to 2.1 s (tile
  decode/DOM churn). Moves overran their duration by 39 ms vs 149 ms. First
  view: 2 tiles / 176 KB vs 46 tiles / 822 KB, first paint ~1.0 s vs 1.3 s.
- **One counter-result**: in headless Chromium (software GPU) MapLibre at 2×
  ran 10–18 fps where Leaflet ran 46; at 1× it ran 41–50 fps. The cost
  scales with pixels, not JavaScript, so it is the software GPU (§4). A
  real iPhone GPU removes it, but **Devon's two-minute phone check (§9) is
  the gate before the port starts**; MapKit only if that check janks (§10).
- **Port effort: ~7–10 worker-days**, staged behind a toggle, Leaflet kept as
  the fallback until every overlay passes `tools/map-render`. Server side is
  done on this branch (`/api/v1/tiles/vec/*`, tested).
- **Risks**: +277 KB gzip JS on the Map tab (lazy, like Leaflet's 147 KB raw);
  WebGL context loss on iOS when backgrounded (must re-create the map); the
  extract is a snapshot (refresh monthly with one script); outside Wisconsin
  the map falls back to the raster street map (looks different, never blank).

What Devon checks on the phone: §9.

## 1. What was built (nothing deployed, live map untouched)

| piece | where |
|---|---|
| PMTiles v3 reader, no dependency (header, directories, leaves, run lengths); verified byte-for-byte against go-pmtiles `pmtiles tile` on the real extract | `src/vectiles.ts` |
| `GET /api/v1/tiles/vec/{z}/{x}/{y}.mvt` (204 when no archive has it), `/vec/meta` (coverage, errors), `/vec/glyphs/{stack}/{range}.pbf`, `/vec/sprite/{light,dark}[@2x].{json,png}`; all behind the same `people` gate as the raster tiles | `src/routes.ts` |
| Prototype page `/map-next` (`?demo=1` for neutral demo data, `?sat=1`, `?pr=3` for full 3× rendering) | `web/map-next.html`, `web/assets/map-next.js` |
| Vendored MapLibre GL JS 5.24.1 and `@protomaps/basemaps` 5.7.2 (both BSD-3) | `web/assets/vendor/` |
| Provisioning (pinned go-pmtiles with sha256, extract, fonts, sprites, atomic rename, disk check) | `scripts/map-next-provision.sh` |
| Local server over the real `dist/` modules, Leaflet baseline page, perf harness, screenshots | `tools/map-next/` |
| Tests: 7 server (reader with a tiny PMTiles writer incl. leaf directories, routes, gate, 204, ETag/304, gzip/identity, path refusal) + 6 client (style, circles, coverage, camera, overlays) | `test/map-next.test.mjs`, `test/map-next-client.test.mjs` |

The prototype draws: the basemap in light or dark following the phone
(switches live), satellite only from z14 (fades in to z15) with vector labels
over it, the raster street map only outside the extract, the remembered
camera on open, people as DOM markers, a day track, place zones (circles from
z12, clustered dots below), and a one-tap **Find Miley** (flies to z17).

Screenshots (WebKit, iPhone 14): `/home/agent/scratch/map-next/shots/` on
CT105 — `light-z3/z6/z10/z13/z16/z18`, `dark-z13/z16`, `light-sat-z12/z17`,
`light-chicago-z12` (fallback).

## 2. The data: Protomaps daily build, extracted locally

Home is in south-east Wisconsin (from HA `zone.home`). `pmtiles extract`
reads only the byte ranges it needs from the ~140 GB planet build, so the
extract downloads exactly its own size. Measured with `--dry-run` on build
20261208:

| extract | tiles | size |
|---|---|---|
| Wisconsin z0–15 (`-93.2,42.3,-86.2,47.4`) | 450 k | **695 MB** |
| Wisconsin + margin incl. Chicago z0–15 (`-93.6,41.6,-85.9,47.6`) | 580 k | 1.1 GB |
| Wisconsin z0–14 | 118 k | 343 MB |
| Home metro box z0–15 (~130 × 155 km) | 31 k | 98 MB |
| World z0–6 | | **45 MB** |
| World z0–7 | | 191 MB |
| Upper Midwest z0–10 (`-104,36,-80,50`) | | 143 MB |

The real download (Wisconsin z15 + world z6) took **17 s** on CT105.
Recommended: **world z0–6 + Wisconsin z0–15 = 740 MB**. z15 vector tiles
carry everything to building outlines and house numbers; MapLibre's vector
tiles are 512 px, so z15 tiles are native detail at map zoom 16 and overzoom
cleanly to 19 (screenshot `light-z18.png` shows house numbers). Stopping at
z14 halves the disk but loses footpaths, buildings and house numbers at
street level: not worth 350 MB.

**Licences.** Map data: OpenStreetMap, ODbL. Displaying rendered tiles is a
"produced work": attribution required ("© OpenStreetMap"), no share-alike on
the app. The page shows "Protomaps © OpenStreetMap" (and "Imagery © Esri"
when satellite is on). Style: `@protomaps/basemaps` BSD-3, visual design CC0.
Fonts: Noto Sans, OFL. MapLibre: BSD-3. go-pmtiles: BSD-3 (only on the server).

**Provisioning on CT117** (not done; Devon/manager decision):

```
cd /opt/casa && git pull                      # via the normal deploy, once this is merged
bash scripts/map-next-provision.sh --data /opt/casa/data      # ~2 min, writes data/map/
```

It refuses without free space for the region + 1 GB, writes beside the
target and renames into place, and records the build date in
`data/map/BUILD`. Refresh: run it again (monthly is plenty; a cron is
optional). `data/` is gitignored; the container sees `/data/map`.
`GET /api/v1/tiles/vec/meta` shows what casa opened and any archive that
failed to open (with the reason). Lower `CASA_TILE_CACHE_MB` from 1024 to
512 once vector is the default: street raster tiles then serve only travel.

## 3. Serving: z/x/y from casa, not HTTP Range

The usual PMTiles setup puts the archive on a static host and lets the
browser do Range requests. Not here:

- through Cloudflare every tile would be a Range request on one private,
  authenticated 700 MB object: not cached, and the client first needs the
  directory (an extra round trip before any tile);
- it needs the `pmtiles` JS library and a custom protocol in MapLibre;
- a z/x/y URL is cached by the browser like any image, gets an ETag (304s),
  and sits behind the same gate as the raster tiles.

Cost on the server: two or three positioned reads per tile (header and root
directory in memory, 64 leaf directories cached), no decompression (tiles
are sent as stored, `Content-Encoding: gzip`). Nothing leaves the box. A tile
no archive has is **204** (MapLibre draws it empty; no console errors). The
most detailed archive whose zoom range and bounds cover a tile answers.
Cache: `private, max-age=604800` + ETag of archive version and z/x/y (a new
extract changes every ETag).

## 4. Measurements (WebKit, iPhone 14 emulation)

Setup: `tools/map-next/serve.mjs --delay 150` (every tile response +150 ms,
the LTE + tunnel stand-in from map-engine.md §5b; server tile caches warm),
`tools/map-next/perf.mjs` (Playwright 1.65 WebKit, iPhone 14 viewport
390×844 @3x). Both engines show the same demo overlays (2 people, 5 zones,
a 121-point track) in downtown Milwaukee (public places, not Home). The
Leaflet page uses the live `attachBase` from `map-tiles.js` with the Map
tab's own options (underlay, edge ring). MapLibre renders at 2× (see §6).

Caveats, honestly: CT105 has no GPU for the browser, so WebGL is software
rasterised, which penalises MapLibre; the box was under load (load average
~12 on 8 cores) from other sessions, so treat ±20 % as noise; WebKit exposes
no JS heap, so memory is the RSS of the browser's own process tree (UI,
WebContent, Network), sampled every 250 ms. Playwright's WebKit cannot
throttle CPU; the Chromium pass with 4× CPU throttling is the slower-phone
stand-in.

**First view** (z16, cold browser, server warm, +150 ms per tile):

| | Leaflet (live base) | MapLibre (map-next) |
|---|---|---|
| first paint (nav → map drawn) | 1.30 s | 0.95–1.15 s |
| tile requests / bytes for the first view | 46 / 822 KB (screen + edge ring + underlay) | **2 / 176 KB** (two 512 px z15 tiles) |
| DOM nodes / `<img>` / `<canvas>` after the run | 104 / 64 / 0 | **31 / 0 / 1** |

**Zoom torture**: `flyTo` z18 → z3 → z18, 1.5 s each way, ten times (40 s
of motion); then twelve 300 px pans at z15. Frame intervals counted only
while moving. "Overrun" = how long past its nominal duration each move
ended (felt as lag).

| WebKit, street map | Leaflet | MapLibre |
|---|---|---|
| zoom: fps / p95 frame / worst frame | 16.7 / 154 ms / **2,118 ms** | **24.6 / 78 ms / 122 ms** |
| zoom: overrun per move | 149 ms | **39 ms** |
| pan: fps / p95 / overrun | 15.5 / 119 ms / 22 ms | 17.6 / 93 ms / 54 ms |
| browser RSS: start → peak during zooms → end | 619 → **1,284** → 991 MB | 710 → **856** → 805 MB |
| tiles fetched during the torture | 1,141 raster, 22 MB | 775 vector, 48 MB |
| page crashes | 0 | 0 |

| WebKit, satellite on | Leaflet | MapLibre |
|---|---|---|
| first paint | 2.07 s | 1.28 s |
| zoom: fps / p95 / worst / overrun | 14.2 / 203 / 1,106 ms / 134 ms | **18.6 / 96 / 130 ms / 52 ms** |
| RSS start → peak → end | 612 → 1,261 → 1,018 MB | 721 → **918** → 912 MB |
| satellite tiles fetched | 1,138 (16 MB) | **423 (7 MB)**: none below z14 |

A repeat WebKit street run (`webkit-street-2.json`, partly overlapped with
another run, so noisier) agreed: Leaflet zoom 13.6 fps, worst frame 1.2 s,
peak 1,289 MB; MapLibre 22.1 fps, worst 144 ms, peak 912 MB.

**Chromium, the honest counter-result.** In headless Chromium (WebGL by
SwiftShader, a software GPU) MapLibre at 2× was slower than Leaflet:

| Chromium | Leaflet | MapLibre 2× | MapLibre 1× |
|---|---|---|---|
| zoom fps / p95 (CPU 4× throttled) | 45.8 / 34 ms | 10.6 / 200 ms | 20.8 / 100 ms |
| zoom fps / p95 (no throttle) | | 18.3 / 117 ms | **41.4 / 50 ms** |
| pan fps (no throttle) | | 12.3 | **50.2** |

Halving the pixels doubles MapLibre's frame rate, and removing POIs and
buildings (`?lite=1`) changed nothing: the cost is **pixel fill in a
software GPU**, not JavaScript. Chromium composites Leaflet's `<img>` tiles
with its own optimised CPU path, which is why Leaflet looks good there. On an
iPhone the fill is done by the GPU (a few hundred thousand pixels a frame is
trivial for it), so the WebKit numbers above, where Leaflet's real costs
(image decode, DOM churn, memory) show, are the closer stand-in. **This is
exactly the thing Devon's phone confirms in two minutes (§9) before the port
starts**; if it janks there, see §10.

Data use: flights through every zoom fetch more bytes with vector tiles
(mid-zoom vector tiles are 40–90 KB gzip; 48 MB vs 22 MB over 20 flights,
cold cache each request in Playwright). Normal use is the first-view row:
4.7× fewer bytes than the raster map.

## 5. Satellite: raster, street level only

- Satellite is the memory hog: each Esri tile is a 256 px JPEG decoded to a
  bitmap (~256 KB of RAM each, ~1 MB at @2x), and zoomed out a phone screen
  holds dozens of them for imagery nobody reads at that scale.
- **In map-next satellite exists only from map zoom 14** (layer `minzoom`,
  so not one request below it), fading in between 14 and 15. Zoomed out with
  Satellite on, you see the vector map; zooming in crossfades to imagery.
  Pressing Satellite while zoomed out eases in to z16.
- 256 px tiles, no retina doubling (no `zoom+1` requests); MapLibre's tile
  cache is bounded (`maxTileCacheZoomLevels: 3`).
- **Street names over imagery come from the vector labels** (the satellite
  layer sits under the symbol layers), so the Esri "World Transportation"
  label layer (`lbl`) is no longer needed: one fewer upstream, and names are
  crisp and follow the light/dark halo (`light-sat-z17.png`).
- Is satellite needed zoomed out at all? No: below z14 it costs the most
  memory and answers nothing a drawn map does not answer better.

## 6. Phone specifics (WKWebView without app-bound domains, Safari)

- **WebGL**: WebGL 2 in WKWebView and Safari since iOS 15; no app-bound
  domain entitlement is involved (that only gates service workers and some
  JS injection APIs). MapLibre 5 needs WebGL 2.
- **Workers**: MapLibre builds its worker from a `blob:` URL. casa sends no
  Content-Security-Policy, so nothing blocks it. If a CSP is ever added it
  needs `worker-src blob:` (or use the `-csp` build with a same-origin
  worker file).
- **Memory**: one canvas + GPU textures; tile parsing happens in workers and
  is released. `pixelRatio` is capped at 2 (`?pr=3` to compare): on a 3×
  phone that cuts the drawing buffer and fill work by 56 % with no visible
  difference for map lines and text. WebKit kills a page whose WebContent
  process exceeds its budget; that is what the Leaflet zoom-out crash is,
  and MapLibre's flat curve above is the reason to switch.
- **Context loss**: iOS may drop the WebGL context when the app is
  backgrounded under memory pressure. The port must listen for
  `webglcontextlost`/`restored` (MapLibre restores, but the page should
  re-create the map if it does not within a second). Not in the prototype.
- **Bundle**: `maplibre-gl.js` 1.06 MB raw, **277 KB gzip** (brotli smaller;
  casa's static server compresses it once). Leaflet is 147 KB raw. Loaded
  only when the Map tab opens (and preloaded on a `#map` deep link, as
  Leaflet is today). `protomaps-basemaps.js` 38 KB. Style is built in the
  browser, so light/dark/language are one function call.
- **Offline**: tiles are in the browser HTTP cache for 7 days (private), so
  places you have looked at redraw without the network; CasaHub has no
  service worker (no app-bound domains) and does not need one for this.
  The server side is fully offline: no upstream at all for the street map.
  Putting the 700 MB extract on the phone is not worth it.

## 7. Devon's asks, and how map-next answers each

| ask | answer in map-next |
|---|---|
| no grey tiles | vector tiles are small and parse off-thread; MapLibre keeps parent tiles while children load, so zooming never shows background; outside the extract the raster fallback fills in |
| no lag | fractional zoom on the GPU; see §4 for frame times |
| no crash zooming out | flat memory (§4); satellite off below z14 |
| lower detail zoomed out | built into vector tiles: each zoom carries only its own detail; tracks simplify per zoom (`tolerance` in geojson-vt); places cluster below z12 |
| map stored locally | the whole Wisconsin street map is on CT117 |
| satellite at street level only | §5 |
| light and dark following the phone | `prefers-color-scheme`, live `setStyle(diff)` |
| instant open | remembered camera (`casa.mapnext.camera`), map created before any data fetch, tiles from HTTP cache; first paint ≈ settled (§4) |
| simplify tracks / cluster clutter zoomed out | geojson-vt simplification per zoom; clustered places; zone circles only from z12 |
| one-tap Miley | Find Miley button: `flyTo` z17 (jump under reduced motion) |

## 8. Port cost: what `map-view.js` draws on Leaflet

`map-view.js` (3,870 lines) uses `L.map`, 6 `L.divIcon`, 5 `L.marker`,
3 `L.polyline`, 3 `L.circleMarker`, 2 `L.circle`, and `project`/`unproject`/
`latLngToLayerPoint`/`mouseEventToLatLng` for fan-out and the editor.
`pet-find.js` adds one dashed polyline; `history-view.js` has its own small
Leaflet map; `map-tiles.js` is the base.

| feature | MapLibre equivalent | est. |
|---|---|---|
| base + Map/Satellite toggle, fault note | done in prototype (`buildStyle`, `error` event) | 0.5 d to wire into map-view |
| people pins: HTML divIcons, stacks/fan-out, photo pins, `pin-motion.js` glide, status bubbles | `maplibregl.Marker({ element })` takes the same HTML/CSS; fan-out offsets via `map.project`; motion sets `setLngLat` per frame | 1.5 d |
| place zones (metre-radius circles), place labels, cluster | GeoJSON polygons (`circlePolygon`) + fill/line; labels as symbol layer or DOM markers | 1 d |
| place editor (draggable pin + live radius ring) | `Marker({ draggable: true })` + `setData` on drag | 0.5 d |
| Day timeline / tracks: pieces, tap-hit line, stop marks, start/end dots, visit dots, trail tail | line + circle layers from GeoJSON, tap via layer `click` + `queryRenderedFeatures`; stop marks as DOM markers | 1.5 d |
| Find Miley trail (dashed) and focus | `line-dasharray`; `flyTo` | 0.25 d |
| pause/fun overlays, CSS classes on panes | DOM markers / CSS on the container | 0.5 d |
| History view's own map | same style builder; or leave on Leaflet first | 0.5–1 d |
| tests and render tools (`tools/map-render/*`, 14 scripts; map tests that assert Leaflet classes) | update selectors, run shots | 1–2 d |
| provisioning on CT117, deploy, phone check | script exists | 0.5 d |
| **total** | | **~7–10 worker-days** |

Stage it (a MapLibre base under Leaflet overlays is not possible: two
engines cannot share one map): (1) provision CT117 and deploy this branch as
is, so Devon can try `/map-next` on the phone (it is not linked from the app
and changes nothing else); (2) port map-view.js with a runtime switch
(`engine` read once at map creation, Leaflet code kept) and render-test both;
(3) make vector the default; (4) delete the Leaflet path and the `lbl` layer
a few weeks later.

## 9. What Devon checks on his phone (once provisioned and deployed)

1. Open `home.devswartz.com/map-next` in CasaHub and in Safari: map appears
   at once; second open starts where you left it.
2. Pinch from street level out to the whole US and back, fast, ten times:
   no grey squares, no reload, no crash.
3. Switch the phone to dark mode with the page open: the map turns dark.
4. Satellite on at street level: photo with crisp street names; zoom out
   past the neighbourhood: it turns into the drawn map, smoothly.
5. Find Miley: one tap lands on her at street level.
6. Drag to Chicago or Minneapolis at city zoom: the older street map
   appears (outside the extract), never a blank.

## 10. Native MapKit instead? (only if MapLibre janks — it does not)

| | MapLibre in WKWebView | MKMapView in CasaHub |
|---|---|---|
| smoothness | GPU, fractional zoom; measured above | best possible (Apple's engine, 120 Hz) |
| memory | flat in our runs; one WebGL context | managed by the system |
| satellite | Esri raster through casa | Apple imagery, free, hybrid built in |
| privacy | nothing leaves casa (street map); Esri sees casa's IP | Apple sees every viewport from each phone |
| web (Safari, desktop) | same code | still needs MapLibre or Leaflet: **two map implementations** |
| overlays | port ~7–10 d | rewrite every pin/track/zone/editor in Swift + a JS↔native bridge + gesture routing between web cards and a native map view: **3–5 weeks** |
| shipping a change | deploy | **TestFlight / App Store release per change** |

Verdict: MapKit buys a little more smoothness at the price of splitting iOS
from web, a release per change, and Apple seeing the viewport. Not
recommended unless MapLibre measured on Devon's phone still janks.

## 11. Reproduce

```
npm run build
bash scripts/map-next-provision.sh --data ~/scratch/map-next          # or point CASA_VECTOR_DIR at existing archives
CASA_VECTOR_DIR=~/scratch/map-next/map node tools/map-next/serve.mjs --delay 150
#   http://127.0.0.1:8790/map-next?demo=1   and the Leaflet baseline at /leaflet
node tools/map-next/shot.mjs [outdir]
node tools/map-next/perf.mjs [--browser webkit|chromium] [--cpu 4] [--loops 10] [--sat] [--json f]
```

On CT105 the extract used here is at `/home/agent/scratch/map-next/data/`
(`wisconsin-z15.pmtiles`, `world-z6.pmtiles`, `assets/`); perf JSON in
`/home/agent/scratch/map-next/perf/`.
