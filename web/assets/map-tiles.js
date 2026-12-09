/*
 * The map's pixels: which tiles, and when to fetch them.
 *
 * Kept out of map-view.js on purpose — that module is the Map tab's UI; this
 * one is the engine underneath it (docs/map-engine.md). Everything here talks
 * only to casa's own tile proxy (/api/v1/tiles/…, src/tiles.ts), so the
 * browser never contacts a tile host, and adds nothing a phone has to wait
 * for: the pins are drawn before any of this runs.
 *
 * Two jobs:
 *
 *  1. HYBRID LABELS. Satellite shows plain imagery until the map is zoomed
 *     right in, then street names fade in over it. Zoomed out, names on a
 *     photo are clutter that hides the very roofs and fields that make
 *     satellite worth choosing; at street level they are the only way to say
 *     *where* somebody is. The cut-off is LABEL_MIN_ZOOM, chosen from
 *     screenshots (docs/map-engine.md §4): at 17 the overlay already crowds a
 *     phone, at 18 it reads as "the street they are on".
 *
 *  0. THE BASE ITSELF (`attachBase`): built so a pan or a pinch never shows
 *     grey. Three things, measured on an iPhone (docs/map-engine.md §6):
 *     - Leaflet's mobile default `updateWhenIdle` waits for the finger AND
 *       the inertia to stop before asking for a single new tile; turned off,
 *       tiles stream in during the pan.
 *     - An edge buffer: one ring of tiles beyond the screen is loaded as
 *       real tiles, so the first swipe in any direction lands on pixels that
 *       are already there.
 *     - An underlay two zooms coarser, drawn 4x (1024 px tiles): four
 *       requests cover a phone screen several times over, so anything the
 *       sharp layer has not got yet (a fast fling, a zoom out) shows a soft
 *       version of the right place instead of a hole.
 *
 *  2. WARMING. After the first view has settled and the phone is idle, fetch
 *     (at low priority) the tiles of the view a tap on a person opens — zoom
 *     16 around each person and Home — so that tap paints at once instead of
 *     grey-then-picture. Bounded, done once per spot per visit, and skipped
 *     entirely under Save-Data.
 */

/** Street names on satellite appear at this zoom and above (Leaflet zooms in 0.5 steps). */
export const LABEL_MIN_ZOOM = 18;
/** The view a tap on a person opens (map-view.js fitTo: one point → zoom 16). */
export const WARM_ZOOM = 16;
/** At most this many tiles warmed per visit: ~25 KB each, so ~1 MB on a phone plan, once. */
export const WARM_MAX_TILES = 40;

export const LABEL_URL = '/api/v1/tiles/lbl/{z}/{x}/{y}.png';

/** Should street names show over satellite at this zoom? Pure, for tests. */
export function labelsVisible(base, zoom) {
  return base === 'sat' && Number.isFinite(zoom) && zoom >= LABEL_MIN_ZOOM;
}

/**
 * The tile coordinates covering a `w`×`h` px view centred on lat/lon at zoom
 * `z`, plus a one-tile margin. Pure Web-Mercator arithmetic (the same Leaflet
 * does), so it is testable without a map.
 */
export function tilesAround(lat, lon, z, w, h) {
  const n = 2 ** z;
  const px = ((lon + 180) / 360) * n * 256;
  const s = Math.sin((Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180);
  const py = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n * 256;
  const x0 = Math.floor((px - w / 2) / 256), x1 = Math.floor((px + w / 2) / 256);
  const y0 = Math.max(0, Math.floor((py - h / 2) / 256)), y1 = Math.min(n - 1, Math.floor((py + h / 2) / 256));
  const out = [];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) out.push({ z, x: ((x % n) + n) % n, y });
  }
  return out;
}

export function tileUrl(template, t) {
  return template.replace('{z}', t.z).replace('{x}', t.x).replace('{y}', t.y);
}

/**
 * Street names over satellite. `getBase()` says which base layer is up; call
 * `sync()` after the base changes. Zoom changes are watched here.
 *
 * The layer is only ON the map while satellite is chosen and the zoom is
 * within half a step of the cut-off, so the drawn map and a zoomed-out
 * satellite view never request a single label tile. Visibility is a class on
 * its own pane, faded with CSS (styles: `.map-stage .leaflet-labels-pane`),
 * so names fade in and out rather than blink.
 */
export function attachLabels(L, map, getBase) {
  const pane = map.createPane('labels');
  pane.classList.add('leaflet-labels-pane');
  pane.style.zIndex = '350';            // over tiles (200), under places and routes (400)
  pane.style.pointerEvents = 'none';
  const layer = L.tileLayer(LABEL_URL, {
    pane: 'labels', minZoom: 3, maxZoom: 19, keepBuffer: 1, className: 'people-tile lbl',
  });
  const sync = () => {
    const z = map.getZoom();
    const base = getBase();
    const near = base === 'sat' && z >= LABEL_MIN_ZOOM - 0.5;
    if (near && !map.hasLayer(layer)) layer.addTo(map);
    if (!near && map.hasLayer(layer)) {
      /* Let the fade finish before the tiles go. */
      pane.classList.remove('on');
      setTimeout(() => { if (!(getBase() === 'sat' && map.getZoom() >= LABEL_MIN_ZOOM - 0.5)) map.removeLayer(layer); }, 400);
    }
    pane.classList.toggle('on', labelsVisible(base, z));
  };
  map.on('zoomend', sync);
  sync();
  return { layer, pane, sync };
}

/**
 * Warm the tile cache around the given points once the current view has
 * loaded. `template` is the base layer's URL; `points` a list of [lat, lon].
 * Returns the URLs it asked for (for tests and the perf harness).
 */
const warmed = new Set();
export function warmAround(template, points, { w = 390, h = 844, zoom = WARM_ZOOM, max = WARM_MAX_TILES } = {}) {
  if (typeof navigator !== 'undefined' && navigator.connection?.saveData) return [];
  const urls = [];
  for (const [lat, lon] of points) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    for (const t of tilesAround(lat, lon, zoom, w, h)) {
      const u = tileUrl(template, t);
      if (warmed.has(u) || urls.includes(u)) continue;
      if (warmed.size + urls.length >= max) break;
      urls.push(u);
    }
  }
  if (typeof Image === 'undefined') return urls;
  for (const u of urls) {
    warmed.add(u);
    const img = new Image();
    img.decoding = 'async';
    try { img.fetchPriority = 'low'; } catch { /* older Safari */ }
    img.src = u;
  }
  return urls;
}

/** Run `fn` when the phone has a moment: after the tiles' first `load`, then idle. */
export function whenSettled(tileLayer, fn) {
  const idle = (cb) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(cb, { timeout: 3000 }) : setTimeout(cb, 600));
  if (tileLayer && typeof tileLayer.once === 'function' && tileLayer.isLoading?.()) tileLayer.once('load', () => idle(fn));
  else idle(fn);
}

/**
 * Point a tile layer at another URL (the Map/Satellite toggle).
 *
 * NOT `layer.setUrl(url)`. That calls Leaflet 1.9.4's `GridLayer.redraw()`,
 * which sets the layer's tile zoom to `map.getZoom()` WITHOUT rounding it —
 * every other path (`_setView`, used by add, zoom and viewreset) rounds. The
 * map snaps to half zooms (`zoomSnap: 0.5`), so a toggle made at, say, 13.5
 * asked for `/api/v1/tiles/sat/13.5/2954/4236.jpg`: no such tile, the proxy
 * answers 404 by design (src/tiles.ts `parseTile`), and the whole map went
 * grey under the pins and routes. Panning (and so Follow) keeps that broken
 * tile zoom; only a zoom change healed it. Seen live on 2026-12-05.
 *
 * Removing the layer and adding it back runs `onAdd`, whose `_resetView`
 * rounds the zoom, and builds a fresh container with the new class names.
 * Public API only; returns the same layer.
 */
export function swapTileUrl(layer, url, className) {
  const map = layer._map || null;
  if (map) map.removeLayer(layer);
  if (className != null) layer.options.className = className;
  layer.setUrl(url, true);              // noRedraw: the re-add below draws it
  if (map) layer.addTo(map);
  return layer;
}


/* ---------------------------------------------------------------- base -- */

/** Tiles loaded beyond each screen edge by the sharp layer. */
export const EDGE_BUFFER_TILES = 1;
/** How many zooms coarser the underlay is (its tiles are drawn 2^UNDER_OFFSET times larger). */
export const UNDER_OFFSET = 2;

/** Is the phone asking to save data? Then no edge buffer and no underlay. */
function saveData() {
  return typeof navigator !== 'undefined' && !!navigator.connection?.saveData;
}

/**
 * Leaflet options for the base layers. Pure, for tests. `under` is the coarse
 * underlay; otherwise the sharp layer.
 */
export function baseOptions(className, attribution, { under = false, lean = saveData() } = {}) {
  const common = {
    minZoom: 3, maxZoom: 19, className,
    /* Leaflet's mobile default is true: no tile is requested until the pan
       and its inertia have stopped, which is the "catching up" itself. */
    updateWhenIdle: false,
    updateInterval: 100,
    updateWhenZooming: true,
  };
  if (under) {
    return {
      ...common,
      tileSize: 256 << UNDER_OFFSET, zoomOffset: -UNDER_OFFSET,
      minZoom: 3 + UNDER_OFFSET,           // below that the sharp layer is a few tiles anyway
      keepBuffer: 2, edgeBufferTiles: lean ? 0 : 1, zIndex: 0,
    };
  }
  return { ...common, keepBuffer: 3, edgeBufferTiles: lean ? 0 : EDGE_BUFFER_TILES, zIndex: 1, attribution };
}

/**
 * A TileLayer that also loads `edgeBufferTiles` rings beyond the visible
 * area. The one override is Leaflet 1.9's `_getTiledPixelBounds`, the box
 * `_update` turns into the tile range to load (sorted centre-out, so the
 * screen still fills first); `keepBuffer` pruning works on the same range.
 */
let Buffered = null;
export function bufferedTileLayer(L, url, opts) {
  if (!Buffered) {
    Buffered = L.TileLayer.extend({
      _getTiledPixelBounds(center) {
        const b = L.TileLayer.prototype._getTiledPixelBounds.call(this, center);
        const n = this.options.edgeBufferTiles || 0;
        if (!n) return b;
        const pad = this.getTileSize().multiplyBy(n);
        return new L.Bounds(b.min.subtract(pad), b.max.add(pad));
      },
    });
  }
  return new Buffered(url, opts);
}

/**
 * The map's base: a coarse underlay and the sharp layer over it, both from
 * casa's proxy. `onFault(msg|'')` is told when tiles fail to load in a view
 * (so the page can say so) and when a later view loads cleanly. Returns the
 * layers and `swap(url, className, attribution)` for the Map/Satellite toggle.
 */
export function attachBase(L, map, url, className, attribution, onFault = () => {}) {
  const lean = saveData();
  const under = lean ? null : bufferedTileLayer(L, url, baseOptions(className, attribution, { under: true }));
  const main = bufferedTileLayer(L, url, baseOptions(className, attribution, { lean }));
  if (under) under.addTo(map);
  main.addTo(map);
  /* An upstream failure answers 502 (src/tiles.ts): the underlay may still
     cover the hole with a soft picture, but the page must say tiles failed
     rather than pass a blurry square off as the map. */
  let failed = 0;
  main.on('tileerror', () => { failed += 1; });
  main.on('load', () => {
    onFault(failed ? 'Some map tiles could not load; parts of the map may be blurry or missing.' : '');
    failed = 0;
  });
  return {
    main, under,
    swap(nextUrl, nextClass, nextAttr) {
      failed = 0;
      if (main.options) main.options.attribution = nextAttr;
      if (under) swapTileUrl(under, nextUrl, nextClass);
      swapTileUrl(main, nextUrl, nextClass);
    },
  };
}
