/*
 * Step 1 of the toll-route build: one state's OSM file -> the roads, toll points,
 * turn restrictions and named places the later steps need.
 *   node tools/toll/extract.mjs <state.osm.pbf> <out.v8>
 */
import { writeFileSync } from 'node:fs';
import { serialize } from 'node:v8';
import { PbfFile } from './pbf.mjs';

const [, , src, out] = process.argv;
if (!src || !out) { console.error('usage: extract.mjs <state.osm.pbf> <out.v8>'); process.exit(2); }
const t0 = Date.now();
const DRIVE = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link']);
const LOCAL = new Set(['residential', 'living_street']);
const KEEP = ['highway', 'name', 'ref', 'oneway', 'junction', 'maxspeed', 'toll', 'operator', 'destination', 'destination:ref', 'nat_name', 'official_name', 'bridge:name', 'tunnel:name', 'hov'];
const POI = ['amenity', 'shop', 'tourism', 'leisure', 'aeroway', 'office', 'historic', 'railway', 'man_made', 'natural', 'building', 'landuse'];
const SKIP = { amenity: /^(parking|bench|waste|toilets|bicycle_parking|vending|post_box|shelter|drinking_water|parking_space|atm|telephone|fountain|grave_yard)/, railway: /^(?!station|halt)/, natural: /^(?!beach|peak|bay)/, building: /^(?!hospital|school|university|church|stadium|hotel|civic|train_station)/, landuse: /^(?!retail|cemetery|commercial)/, man_made: /^(?!lighthouse|tower)/, historic: /^(?!museum|monument|memorial|castle|site)/ };
const poiKind = (t) => { for (const k of POI) if (t[k] && !SKIP[k]?.test(t[k])) return t[k] === 'yes' ? k : t[k]; return null; };

const f = new PbfFile(src);
const ways = [], streets = [], areas = [], restr = [];
// Large sites (airports, parks) are relations made of ways seen earlier: remember one node of each way, by rising way id.
const wayIds = [], wayNode = [];
const wayStart = (id) => { let a = 0, b = wayIds.length - 1; while (a <= b) { const c = (a + b) >> 1; if (wayIds[c] === id) return wayNode[c]; if (wayIds[c] < id) a = c + 1; else b = c - 1; } return null; };
// A few points of the outline: their middle is where the place is.
const some = (l, n = 4) => l.length <= n ? l : Array.from({ length: n }, (_, i) => l[Math.floor((i * l.length) / n)]);
f.rest((id, t, refs) => {
  const h = t.highway; // refs() can be read once.
  const r0 = h ? null : refs(); if (r0) { wayIds.push(id); wayNode.push(r0[0]); }
  if (h && (DRIVE.has(h) || LOCAL.has(h))) {
    const r = refs();
    if (DRIVE.has(h)) {
      if (t.area === 'yes' || /^(no|private)$/.test(t.motor_vehicle || t.vehicle || t.access || '') ) return;
      const k = {}; for (const n of KEEP) if (t[n]) k[n] = t[n];
      ways.push({ id, t: k, n: r });
    }
    if (t.name) streets.push({ name: t.name, n: r[r.length >> 1], len: r.length });
    return;
  }
  if (t.name) { const k = poiKind(t); if (k) areas.push({ name: t.name, k, city: t['addr:city'], street: t['addr:street'], no: t['addr:housenumber'], ns: some(r0 ?? refs()) }); }
}, (id, t, members) => {
  if (t.type === 'multipolygon' || t.type === 'boundary') {
    const k = t.name && poiKind(t); if (!k) return;
    const ns = some(members().filter((x) => x.type === 1 && x.role !== 'inner').map((x) => wayStart(x.ref)).filter((x) => x !== null), 12);
    if (ns.length) areas.push({ name: t.name, k, city: t['addr:city'], street: t['addr:street'], no: t['addr:housenumber'], ns });
    return;
  }
  if (t.type !== 'restriction') return;
  const r = t.restriction || t['restriction:motorcar'];
  if (!/^(no|only)_/.test(r || '') || /motorcar|motor_vehicle/.test(t.except || '')) return;
  const m = members();
  const via = m.filter((x) => x.role === 'via');
  if (via.length !== 1 || via[0].type !== 0) return; // a restriction through a whole way is left out (documented)
  const from = m.filter((x) => x.role === 'from' && x.type === 1).map((x) => x.ref), to = m.filter((x) => x.role === 'to' && x.type === 1).map((x) => x.ref);
  if (from.length && to.length) restr.push({ only: r.startsWith('only'), via: via[0].ref, from, to });
});
console.log(`${src}: ${ways.length} roads, ${streets.length} named streets, ${areas.length} areas, ${restr.length} restrictions, ${Date.now() - t0} ms`);

const need = [];
for (const w of ways) for (const n of w.n) need.push(n);
for (const s of streets) need.push(s.n);
for (const a of areas) need.push(...a.ns);
let ids = Float64Array.from(need).sort(); need.length = 0;
let m = 0; for (let i = 0; i < ids.length; i++) if (i === 0 || ids[i] !== ids[i - 1]) ids[m++] = ids[i];
ids = ids.slice(0, m);
const lat6 = new Int32Array(m).fill(0x7fffffff), lon6 = new Int32Array(m);
const points = [], exits = [], places = [], pois = [], ctrl = [];
let c = 0;
f.nodes(0, Math.min(f.firstWay + 1, f.data.length), (id, y, x, t) => {
  while (c < m && ids[c] < id) c++;
  const onRoad = c < m && ids[c] === id;
  if (onRoad) { lat6[c] = Math.round(y * 1e6); lon6[c] = Math.round(x * 1e6); }
  if (!t) return;
  if (t.barrier === 'toll_booth' || t.highway === 'toll_gantry') points.push({ id, lat: y, lon: x, t });
  if (onRoad && t.highway === 'motorway_junction') exits.push({ id, lat: y, lon: x, ref: t.ref ?? '', name: t.name ?? '' });
  if (onRoad && (t.highway === 'traffic_signals' || t.highway === 'stop')) ctrl.push(id, t.highway === 'stop' ? 1 : 2);
  if (t.place && t.name && /^(city|town|village|hamlet|suburb|neighbourhood|locality)$/.test(t.place)) places.push({ name: t.name, k: t.place, lat: y, lon: x, pop: Number(t.population) || 0 });
  else if (t.name) { const k = poiKind(t); if (k) pois.push({ name: t.name, k, lat: y, lon: x, city: t['addr:city'], street: t['addr:street'], no: t['addr:housenumber'] }); }
});
f.close();
writeFileSync(out, serialize({ ways, streets, areas, restr, ids, lat6, lon6, points, exits, places, pois, ctrl: Float64Array.from(ctrl) }));
console.log(`${src}: ${m} road points, ${points.length} toll points, ${places.length} places, ${pois.length} named spots, ${Date.now() - t0} ms`);
