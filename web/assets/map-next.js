/*
 * map-next: the Map tab redrawn with MapLibre GL over casa's own vector
 * tiles (local PMTiles, src/vectiles.ts). A prototype behind /map-next; the
 * live Map tab (map-view.js + Leaflet) is untouched. docs/map-next.md has
 * the measurements and the plan.
 *
 * What it shows, end to end:
 *  - the Protomaps basemap, light or dark following the phone, crisp at any
 *    fractional zoom, labels at every zoom;
 *  - satellite only at street level (map zoom >= 14, fading in to 15),
 *    256 px tiles, with the vector map's own labels on top: zoomed out
 *    there is no imagery in memory at all;
 *  - the raster street map only where the vector extract has no detail
 *    (travel outside the region), so the map is never blank;
 *  - instant open: the last camera is remembered and the map is created
 *    before any data arrives;
 *  - people as DOM markers (as Leaflet does now), one track line that
 *    simplifies itself per zoom, place zones as circles from zoom 12 and as
 *    clustered dots below it, and a one-tap Find Miley.
 *
 * Pure helpers are exported for test/map-next-client.test.mjs.
 */
import { layers, namedFlavor } from './vendor/protomaps-basemaps.js?v=1';

const CAMERA_KEY = 'casa.mapnext.camera';
/** Satellite appears from this map zoom (fully opaque one zoom later). */
export const SAT_FROM = 14;
/** Place circles from this zoom; clustered dots below it. */
export const ZONES_FROM = 12;
/** The world overview's depth: past it, a view outside the regional extract has no vector detail. */
export const OVERVIEW_MAX = 6;

/** A circle of `radiusM` metres as a 64-gon (MapLibre has no metre-radius circle). */
export function circlePolygon(lat, lon, radiusM, steps = 64) {
  const R = 6_371_008.8;
  const d = radiusM / R;
  const la = (lat * Math.PI) / 180;
  const lo = (lon * Math.PI) / 180;
  const ring = [];
  for (let i = 0; i <= steps; i++) {
    const b = (2 * Math.PI * (i % steps)) / steps;
    const lat2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
    const lon2 = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(lat2));
    ring.push([+((lon2 * 180) / Math.PI).toFixed(6), +((lat2 * 180) / Math.PI).toFixed(6)]);
  }
  return { type: 'Polygon', coordinates: [ring] };
}

/** Is the whole view inside one of the detailed (beyond-overview) archives? */
export function detailCovers(meta, b) {
  if (!meta || !meta.available) return false;
  return meta.archives.some((a) => a.maxzoom > OVERVIEW_MAX
    && b.west >= a.bounds[0] && b.south >= a.bounds[1] && b.east <= a.bounds[2] && b.north <= a.bounds[3]);
}

/** Remembered camera, if it is a sane one. */
export function readCamera(storage) {
  try {
    const c = JSON.parse(storage.getItem(CAMERA_KEY) || 'null');
    if (c && Number.isFinite(c.lat) && Number.isFinite(c.lon) && Number.isFinite(c.zoom)
      && Math.abs(c.lat) <= 85 && Math.abs(c.lon) <= 180 && c.zoom >= 2 && c.zoom <= 19) return c;
  } catch { /* unreadable: start fresh */ }
  return null;
}
export function writeCamera(storage, map) {
  const c = map.getCenter();
  try { storage.setItem(CAMERA_KEY, JSON.stringify({ lat: +c.lat.toFixed(6), lon: +c.lng.toFixed(6), zoom: +map.getZoom().toFixed(2) })); } catch { /* private mode */ }
}

const empty = () => ({ type: 'FeatureCollection', features: [] });

/**
 * The whole style: basemap + satellite + raster fallback + our overlays, so a
 * light/dark switch is one setStyle() and the overlays ride along.
 */
/** Layers a calm phone map can do without: shop/POI icons and labels, 3D-ish building fills below z15. */
export const LITE_DROP = /^(pois|buildings?)$/;

export function buildStyle({ origin, flavor, maxzoom, sat, fallback, data, lite = false }) {
  const base = layers('protomaps', namedFlavor(flavor), { lang: 'en' }).filter((l) => !lite || !LITE_DROP.test(l.id));
  const firstSymbol = base.findIndex((l) => l.type === 'symbol');
  const under = base.slice(0, firstSymbol);
  const labels = base.slice(firstSymbol);
  const dark = flavor === 'dark';
  const accent = '#2f6fde';
  return {
    version: 8,
    glyphs: `${origin}/api/v1/tiles/vec/glyphs/{fontstack}/{range}.pbf`,
    sprite: `${origin}/api/v1/tiles/vec/sprite/${flavor}`,
    sources: {
      protomaps: {
        type: 'vector', tiles: [`${origin}/api/v1/tiles/vec/{z}/{x}/{y}.mvt`], minzoom: 1, maxzoom,
        attribution: '<a href="https://protomaps.com">Protomaps</a> © <a href="https://openstreetmap.org/copyright">OpenStreetMap</a>',
      },
      sat: {
        type: 'raster', tiles: [`${origin}/api/v1/tiles/sat/{z}/{x}/{y}.jpg`], tileSize: 256, minzoom: SAT_FROM, maxzoom: 19,
        attribution: 'Imagery © Esri',
      },
      osm: { type: 'raster', tiles: [`${origin}/api/v1/tiles/{z}/{x}/{y}.png`], tileSize: 256, minzoom: OVERVIEW_MAX + 1, maxzoom: 19, attribution: '© OpenStreetMap' },
      zones: { type: 'geojson', data: data.zones || empty() },
      places: { type: 'geojson', data: data.places || empty(), cluster: true, clusterMaxZoom: ZONES_FROM - 1, clusterRadius: 44 },
      // geojson-vt simplifies per zoom: a day's track is a handful of segments zoomed out.
      track: { type: 'geojson', data: data.track || empty(), tolerance: 1.2 },
    },
    layers: [
      ...under,
      { id: 'fallback', type: 'raster', source: 'osm', layout: { visibility: fallback ? 'visible' : 'none' },
        paint: dark ? { 'raster-brightness-max': 0.55, 'raster-saturation': -0.6 } : {} },
      { id: 'sat', type: 'raster', source: 'sat', minzoom: SAT_FROM, layout: { visibility: sat ? 'visible' : 'none' },
        paint: { 'raster-opacity': ['interpolate', ['linear'], ['zoom'], SAT_FROM, 0, SAT_FROM + 1, 1], 'raster-fade-duration': 150 } },
      { id: 'zone-fill', type: 'fill', source: 'zones', minzoom: ZONES_FROM,
        paint: { 'fill-color': accent, 'fill-opacity': ['interpolate', ['linear'], ['zoom'], ZONES_FROM, 0, ZONES_FROM + 0.5, 0.12] } },
      { id: 'zone-line', type: 'line', source: 'zones', minzoom: ZONES_FROM,
        paint: { 'line-color': accent, 'line-width': 1.5, 'line-opacity': ['interpolate', ['linear'], ['zoom'], ZONES_FROM, 0, ZONES_FROM + 0.5, 0.8] } },
      { id: 'track-casing', type: 'line', source: 'track', layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': dark ? '#0b1b33' : '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 3, 16, 8] } },
      { id: 'track', type: 'line', source: 'track', layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': accent, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 1.5, 16, 5] } },
      ...labels,
      { id: 'place-cluster', type: 'circle', source: 'places', filter: ['has', 'point_count'],
        paint: { 'circle-color': accent, 'circle-opacity': 0.85, 'circle-radius': ['step', ['get', 'point_count'], 12, 5, 16, 20, 20], 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } },
      { id: 'place-cluster-n', type: 'symbol', source: 'places', filter: ['has', 'point_count'],
        layout: { 'text-field': ['get', 'point_count_abbreviated'], 'text-font': ['Noto Sans Medium'], 'text-size': 12 }, paint: { 'text-color': '#fff' } },
      { id: 'place-dot', type: 'circle', source: 'places', filter: ['!', ['has', 'point_count']], maxzoom: ZONES_FROM,
        paint: { 'circle-color': accent, 'circle-radius': 5, 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } },
      { id: 'place-name', type: 'symbol', source: 'places', filter: ['!', ['has', 'point_count']], minzoom: 13,
        layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Medium'], 'text-size': 12, 'text-offset': [0, 1.2], 'text-anchor': 'top', 'text-optional': true },
        paint: { 'text-color': dark ? '#cfe0ff' : '#1d4fa8', 'text-halo-color': dark ? '#000' : '#fff', 'text-halo-width': 1.5 } },
    ],
  };
}

/** People, places and a track as the overlays want them. */
export function overlayData({ people = [], places = [], track = [] }) {
  const pts = places.filter((p) => Number.isFinite(+p.lat) && Number.isFinite(+p.lon));
  return {
    zones: { type: 'FeatureCollection', features: pts.map((p) => ({ type: 'Feature', properties: { id: p.id, name: p.name }, geometry: circlePolygon(+p.lat, +p.lon, Math.max(10, +p.radius_m || 100)) })) },
    places: { type: 'FeatureCollection', features: pts.map((p) => ({ type: 'Feature', properties: { id: p.id, name: p.name || '' }, geometry: { type: 'Point', coordinates: [+p.lon, +p.lat] } })) },
    track: { type: 'FeatureCollection', features: track.length > 1 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: track.map((f) => [+f.lon, +f.lat]) } }] : [] },
    people: people.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon)),
  };
}

/* ------------------------------------------------------------ the page -- */

/** A neutral demo (downtown Milwaukee, public places) for ?demo=1 and the perf harness. */
export function demoData() {
  const c = { lat: 43.0389, lon: -87.9065 };
  const track = [];
  for (let i = 0; i <= 120; i++) {
    const t = i / 120;
    track.push({ lat: c.lat + 0.03 * Math.sin(t * Math.PI) + 0.002 * Math.sin(t * 40), lon: c.lon - 0.08 + 0.12 * t });
  }
  return {
    people: [
      { key: 'devon', name: 'Devon', lat: c.lat, lon: c.lon },
      { key: 'miley', name: 'Miley', kind: 'pet', lat: c.lat + 0.004, lon: c.lon + 0.006 },
    ],
    places: [
      { id: 'a', name: 'Library', lat: 43.0396, lon: -87.9241, radius_m: 80 },
      { id: 'b', name: 'Lakefront', lat: 43.0350, lon: -87.8970, radius_m: 200 },
      { id: 'c', name: 'Market', lat: 43.0336, lon: -87.9101, radius_m: 60 },
      { id: 'd', name: 'Park', lat: 43.0518, lon: -87.8862, radius_m: 250 },
      { id: 'e', name: 'Work', lat: 43.0450, lon: -87.9480, radius_m: 120 },
    ],
    track,
  };
}

function hue(key) {
  let h = 0;
  for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 55% 45%)`;
}

async function getJson(path) {
  const r = await fetch(path, { credentials: 'same-origin' });
  if (r.status === 401) { location.assign('/'); throw new Error('signed out'); }
  if (!r.ok) throw new Error(`${path} → ${r.status}`);
  return r.json();
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function main() {
  const ml = globalThis.maplibregl;
  const q = new URLSearchParams(location.search);
  const demo = q.has('demo');
  const note = document.getElementById('mn-note');
  const say = (msg) => { note.textContent = msg || ''; note.classList.toggle('on', !!msg); };
  const origin = location.origin;
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Meta first (tiny, same box): it decides vector or raster-only. Everything else follows the map.
  let meta = null;
  try { meta = await getJson('/api/v1/tiles/vec/meta'); } catch (e) { say(`Vector map unavailable: ${e.message}. Showing the street map.`); }
  if (meta && !meta.available) say('The vector map is not installed on this server. Showing the street map.');
  if (meta && meta.errors && meta.errors.length) say(`Vector map problem: ${meta.errors.join('; ')}`);

  const cam = readCamera(localStorage);
  const region = meta && meta.archives.find((a) => a.maxzoom > OVERVIEW_MAX);
  const start = cam || (region
    ? { lon: (region.bounds[0] + region.bounds[2]) / 2, lat: (region.bounds[1] + region.bounds[3]) / 2, zoom: 7 }
    : { lon: -89.5, lat: 44.5, zoom: 6 });
  if (demo && !cam) Object.assign(start, { lat: 43.0389, lon: -87.9065, zoom: 13 });

  const state = { sat: q.get('sat') === '1', fallback: !(meta && meta.available), data: overlayData({}) };
  const style = () => buildStyle({ origin, flavor: dark.matches ? 'dark' : 'light', maxzoom: (meta && meta.maxzoom) || 15, sat: state.sat, fallback: state.fallback, data: state.data, lite: q.has('lite') });

  const map = new ml.Map({
    container: 'map',
    style: style(),
    center: [start.lon, start.lat],
    zoom: start.zoom,
    minZoom: 2,
    maxZoom: 19,
    // 3x screens cost 2.25x the fill of 2x for no visible gain on a map; ?pr=3 to compare.
    pixelRatio: Math.min(devicePixelRatio || 1, Number(q.get('pr')) || 2),
    maxTileCacheZoomLevels: 3,
    fadeDuration: 150,
    attributionControl: { compact: true },
    dragRotate: false,
    pitchWithRotate: false,
    renderWorldCopies: false,
  });
  map.touchZoomRotate.disableRotation();
  globalThis.__mapnext = map;

  // Outside the regional extract and past the overview: raster street map, never a blank.
  const checkCoverage = () => {
    const b = map.getBounds();
    const fb = !(meta && meta.available) || (map.getZoom() > OVERVIEW_MAX + 1 && !detailCovers(meta, { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() }));
    if (fb !== state.fallback) { state.fallback = fb; map.setLayoutProperty('fallback', 'visibility', fb ? 'visible' : 'none'); }
  };
  map.on('load', checkCoverage);
  map.on('moveend', () => { writeCamera(localStorage, map); checkCoverage(); });
  // The sprite lacks a few icons the style names (e.g. "townhall"): draw nothing rather than warn per frame.
  map.on('styleimagemissing', (e) => {
    if (!map.hasImage(e.id)) map.addImage(e.id, { width: 1, height: 1, data: new Uint8Array(4) });
  });
  dark.addEventListener('change', () => map.setStyle(style(), { diff: true }));

  let failed = 0;
  map.on('error', (e) => {
    // A tile that will not load is a fault to show, not a silent hole.
    if (e && e.sourceId) { failed++; say('Some map tiles could not load; parts of the map may be missing.'); }
    else if (e && e.error) console.warn('map', e.error.message);
  });

  const satBtn = document.getElementById('mn-sat');
  satBtn.setAttribute('aria-pressed', String(state.sat));
  satBtn.addEventListener('click', () => {
    state.sat = !state.sat;
    satBtn.setAttribute('aria-pressed', String(state.sat));
    map.setLayoutProperty('sat', 'visibility', state.sat ? 'visible' : 'none');
    // Satellite is a street-level view: switching it on from far out goes to where it shows.
    if (state.sat && map.getZoom() < SAT_FROM + 1) map.easeTo({ zoom: SAT_FROM + 2, duration: reduceMotion ? 0 : 500 });
  });

  // Data. Demo is local; otherwise the same endpoints the Map tab uses.
  let raw;
  if (demo) raw = demoData();
  else {
    try {
      const [pp, pl] = await Promise.all([getJson('/api/v1/people'), getJson('/api/v1/places').catch(() => ({ places: [] }))]);
      const people = (pp.people || pp || []).filter((p) => p && p.locate !== false);
      const me = q.get('track') || (people[0] && people[0].key);
      let track = [];
      if (me) {
        try { track = (await getJson(`/api/v1/people/${encodeURIComponent(me)}/timeline?day=${today()}`)).track || []; } catch { /* no track today */ }
      }
      raw = { people, places: pl.places || pl || [], track };
    } catch (e) { say(`Could not load people: ${e.message}`); raw = { people: [], places: [], track: [] }; }
  }
  state.data = overlayData(raw);
  const put = () => {
    for (const id of ['zones', 'places', 'track']) map.getSource(id)?.setData(state.data[id]);
  };
  if (map.isStyleLoaded()) put(); else map.once('load', put);

  const markers = [];
  for (const p of state.data.people) {
    const el = document.createElement('div');
    const pet = p.kind === 'pet' || p.key === 'miley';
    el.className = 'mn-pin' + (pet ? ' pet' : '');
    el.style.background = hue(p.key);
    el.textContent = pet ? '🐾' : (p.name || p.key).slice(0, 1);
    el.setAttribute('aria-label', p.name || p.key);
    markers.push(new ml.Marker({ element: el }).setLngLat([p.lon, p.lat]).addTo(map));
  }
  const miley = state.data.people.find((p) => p.key === 'miley' || p.kind === 'pet');
  const mileyBtn = document.getElementById('mn-miley');
  if (miley) {
    mileyBtn.hidden = false;
    mileyBtn.addEventListener('click', () => {
      const to = { center: [miley.lon, miley.lat], zoom: 17 };
      if (reduceMotion) map.jumpTo(to); else map.flyTo({ ...to, duration: 900, essential: true });
    });
  }
  if (!cam && state.data.people.length && !demo) {
    const b = new ml.LngLatBounds();
    for (const p of state.data.people) b.extend([p.lon, p.lat]);
    map.fitBounds(b, { padding: 80, maxZoom: 15, duration: 0 });
  }
  globalThis.__mapnextFailed = () => failed;
}

if (typeof document !== 'undefined' && globalThis.maplibregl && document.getElementById('map')) main();
