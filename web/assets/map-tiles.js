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
 *     grey, inside a memory budget an iPhone survives (see MEMORY below).
 *     Three things, measured on an iPhone (docs/map-engine.md §5b, §5c):
 *     - Leaflet's mobile default `updateWhenIdle` waits for the finger AND
 *       the inertia to stop before asking for a single new tile; turned off,
 *       tiles stream in during the pan.
 *     - An edge buffer: from zoom 14 in, one ring of tiles beyond the screen
 *       is loaded as real tiles, so the first swipe in any direction lands
 *       on pixels that are already there.
 *     - An underlay one zoom coarser, drawn 2x (512 px tiles): a handful of
 *       requests cover the screen, so anything the sharp layer has not got
 *       yet (a fast fling, a pinch) shows a soft version of the right place
 *       instead of a hole.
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

/*
 * MEMORY. Every tile the base keeps is a decoded bitmap, and on the dark map
 * each one also carries a CSS filter on a translate3d layer, which WebKit may
 * back with its own surface at screen resolution: ~2.4 MB for a 256 px tile
 * at 3x, ~38 MB for a 1024 px one. The first version of this file (e2c5933)
 * kept a ring, keepBuffer 3 and a 1024 px underlay with its own ring, and let
 * a pinch request every zoom it passed through: 32-46 tiles at rest worth
 * ~500 MB of filtered surface, 200+ tiles over 14 levels during zoom
 * out/in, and iPhones killed the page (black screen, or a reload) on zoom out.
 * The budget now, measured by test/map-memory-bench.mjs (docs/map-engine.md
 * §5c), is about the screen's worth of tiles plus one ring, with one coarse
 * screen behind it:
 *   - sharp layer: keepBuffer 1; the ring only at zoom EDGE_MIN_ZOOM+, where
 *     a pan crosses ground fast enough to need it;
 *   - during a pinch the sharp layer does NOT fetch the zooms it passes
 *     through (updateWhenZooming false): the underlay, a few tiles a level,
 *     is what keeps up, and the sharp tiles load where the fingers stop;
 *   - the underlay is ONE zoom coarser at 512 px, the screen only, and only
 *     at zoom UNDER_MIN_ZOOM+ (zoomed out, the sharp layer is a handful of
 *     tiles the server keeps warm anyway);
 *   - finer levels left behind by a zoom out are dropped as soon as Leaflet
 *     prunes, instead of two levels of children being kept;
 *   - at most MAX_INFLIGHT tile loads at once across the base, so a fast
 *     gesture cannot queue hundreds of decodes; a tile pruned while waiting
 *     is never fetched.
 */

/** Tiles loaded beyond each screen edge by the sharp layer (at EDGE_MIN_ZOOM and closer). */
export const EDGE_BUFFER_TILES = 1;
/** Below this tile zoom the sharp layer loads the screen only. */
export const EDGE_MIN_ZOOM = 14;
/** How many zooms coarser the underlay is (its 256 px tiles are drawn 2^UNDER_OFFSET times larger). */
export const UNDER_OFFSET = 1;
/** The underlay is only on the map from this zoom in. */
export const UNDER_MIN_ZOOM = 12;
/** Tile loads in flight at once, across the base layers. */
export const MAX_INFLIGHT = 8;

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
  };
  if (under) {
    return {
      ...common,
      tileSize: 256 << UNDER_OFFSET, zoomOffset: -UNDER_OFFSET,
      minZoom: UNDER_MIN_ZOOM,
      /* The one layer that follows a pinch: a few tiles per level. */
      updateWhenZooming: true,
      keepBuffer: 0, edgeBufferTiles: 0, zIndex: 0,
    };
  }
  return {
    ...common,
    updateWhenZooming: false,
    keepBuffer: 1, edgeBufferTiles: lean ? 0 : EDGE_BUFFER_TILES, edgeMinZoom: EDGE_MIN_ZOOM,
    zIndex: 1, attribution,
  };
}

/**
 * One queue for the base's tile loads: at most `max` in flight. A queued tile
 * that Leaflet prunes before its turn (it sets the src to a blank data URI)
 * is skipped, never fetched. Exported for tests.
 */
export function tileQueue(max = MAX_INFLIGHT) {
  const waiting = [];
  const flying = new Set();
  const pump = () => {
    while (flying.size < max && waiting.length) {
      const [img, url] = waiting.shift();
      if (img.getAttribute('src')) continue;          // pruned (blank src) while waiting
      flying.add(img);
      const done = () => { img.removeEventListener('load', done); img.removeEventListener('error', done); flying.delete(img); pump(); };
      img.addEventListener('load', done);
      img.addEventListener('error', done);
      img.src = url;
    }
  };
  return {
    load(img, url) { waiting.push([img, url]); pump(); },
    get inflight() { return flying.size; },
    get waiting() { return waiting.length; },
  };
}

/**
 * A TileLayer that (1) also loads `edgeBufferTiles` rings beyond the visible
 * area from tile zoom `edgeMinZoom` in, (2) drops levels more than one zoom
 * finer than the current one whenever it prunes, (3) loads through a shared
 * `tileQueue` when given one (`opts.queue`), (4) always settles on the
 * map's zoom when a move ends (see `_onMoveEnd`) and (5) lets go of a
 * tile's parents as soon as it is opaque (`_onOpaqueTile`).
 *
 * (1) overrides Leaflet 1.9's `_getTiledPixelBounds`, the box `_update` turns
 * into the tile range to load (sorted centre-out, so the screen still fills
 * first); `keepBuffer` pruning works on the same range. (3) is Leaflet's own
 * `createTile` with the `src` assignment handed to the queue.
 */
let Buffered = null;
export function bufferedTileLayer(L, url, opts) {
  if (!Buffered) {
    const base = L.TileLayer.prototype;
    Buffered = L.TileLayer.extend({
      _getTiledPixelBounds(center) {
        const b = base._getTiledPixelBounds.call(this, center);
        const o = this.options;
        const n = o.edgeBufferTiles || 0;
        if (!n || (o.edgeMinZoom != null && !(this._tileZoom >= o.edgeMinZoom))) return b;
        const pad = this.getTileSize().multiplyBy(n);
        return new L.Bounds(b.min.subtract(pad), b.max.add(pad));
      },
      /* A pinch that ends exactly on a snap zoom (or at a zoom limit) ends
         without the plain 'zoom' event that would re-run _setView: the layer
         keeps the tile zoom it had when the fingers went down, and the
         `_noPrune` flag the pinch set, so it neither loads the new zoom nor
         ever lets go of the levels it passed through. Settle it here. */
      _onMoveEnd() {
        const map = this._map;
        if (!map || map._animatingZoom) return;
        const z = Math.round(map.getZoom());
        const inRange = z >= this.options.minZoom && z <= this.options.maxZoom;
        if (this._noPrune || (inRange && this._clampZoom(z) !== this._tileZoom)) { this._resetView(); return; }
        base._onMoveEnd.call(this);
      },
      /* Leaflet keeps a tile's parents until the tile has faded in, and
         prunes them 250 ms after the last load or when a later fade frame
         finds an already-opaque tile. Under load the fade outlasts the
         first and the second never comes, so coarse parents (here drawn 2x
         to 64x) stayed behind until the next move. Prune once the frame
         a tile turns opaque is done, unless a pinch is still holding on. */
      _onOpaqueTile() {
        if (this._pruneSoon) return;
        const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (f) => setTimeout(f, 16);
        this._pruneSoon = raf(() => { this._pruneSoon = 0; if (this._map && !this._noPrune) this._pruneTiles(); });
      },
      _pruneTiles() {
        base._pruneTiles.call(this);
        const z = this._tileZoom;
        if (!this._map || z == null) return;
        for (const key of Object.keys(this._tiles || {})) {
          if (this._tiles[key].coords.z > z + 1) this._removeTile(key);
        }
      },
      createTile(coords, done) {
        const q = this.options.queue;
        if (!q) return base.createTile.call(this, coords, done);
        const tile = document.createElement('img');
        L.DomEvent.on(tile, 'load', L.Util.bind(this._tileOnLoad, this, done, tile));
        L.DomEvent.on(tile, 'error', L.Util.bind(this._tileOnError, this, done, tile));
        tile.alt = '';
        tile.setAttribute('role', 'presentation');
        q.load(tile, this.getTileUrl(coords));
        return tile;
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
  const queue = tileQueue();
  const under = lean ? null : bufferedTileLayer(L, url, { ...baseOptions(className, attribution, { under: true }), queue });
  const main = bufferedTileLayer(L, url, { ...baseOptions(className, attribution, { lean }), queue });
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
    main, under, queue,
    swap(nextUrl, nextClass, nextAttr) {
      failed = 0;
      if (main.options) main.options.attribution = nextAttr;
      if (under) swapTileUrl(under, nextUrl, nextClass);
      swapTileUrl(main, nextUrl, nextClass);
    },
  };
}
