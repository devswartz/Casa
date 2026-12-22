/*
 * Step 2 of the toll-route build: the toll roads of all states together -> which toll is paid where.
 *   node tools/toll/tolls.mjs <out tolls.v8> <a.v8> <b.v8> ...
 * Works on the tolled ways and the ways that touch them only. Also notes which ways are in the
 * extracts of two states, so that every road is built once and fits at the border.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { metres } from '../../dist/toll/graph.js';
import { placer } from './place.mjs';
import { road, timer } from './roads.mjs';
import { IL_NAMES, IL_NODES, IL_UNSURE, IL_WAYS, OH, OH_MAIN, OH_REACH } from './plazas.mjs';

const [, , out, ...files] = process.argv;
if (!files.length) { console.error('usage: tolls.mjs <out tolls.v8> <state.v8> ...'); process.exit(2); }
const say = timer();
// The areas whose state is part of this build.
const have = new Set(files.map((f) => f.split('/').at(-1).replace(/\.v8$/, ''))), dir = new URL('./areas/', import.meta.url);
const AREAS = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => ({ file: f, ...JSON.parse(readFileSync(new URL(f, dir), 'utf8')) })).filter((a) => a.states.some((s) => have.has(s)));
const spots = new Set(); for (const a of AREAS) for (const x of a.points) for (const w of [x.place].flat()) for (const p of [w?.at, w?.ramps, ...(w?.into ?? [])]) if (p) for (let i = -1; i < 2; i++) for (let j = -1; j < 2; j++) spots.add(`${Math.floor(p[0] * 100) + i} ${Math.floor(p[1] * 100) + j}`);

// ---- the ways that matter here, from every state; and who builds a way two states have --
const ways = new Map(), points = new Map(), exits = new Map(), at = new Map(), lat = [], lon = [], owner = new Map(), shared = new Set();
files.forEach((f, s) => {
  const d = deserialize(readFileSync(f)); const tolled = new Set(d.points.map((p) => p.id)); for (const w of d.ways) { if (w.t.toll === 'yes') for (const n of w.n) tolled.add(n); if (owner.has(w.id)) shared.add(w.id); else owner.set(w.id, s); }
  for (let i = 0; i < d.ids.length; i++) if (spots.has(`${Math.floor(d.lat6[i] / 1e4)} ${Math.floor(d.lon6[i] / 1e4)}`)) tolled.add(d.ids[i]);
  const need = new Set(), take = (w) => { ways.set(w.id, w); for (const n of w.n) need.add(n); };
  for (const w of d.ways) if (!ways.has(w.id) && w.n.some((n) => tolled.has(n))) take(w);
  // A toll road can have a free stretch in several pieces: two motorway pieces further out as well.
  for (let hop = 0; hop < 2; hop++) { const ends = new Set(); for (const w of ways.values()) if (w.t.toll !== 'yes' && /^motorway/.test(w.t.highway)) { ends.add(w.n[0]); ends.add(w.n.at(-1)); } for (const w of d.ways) if (!ways.has(w.id) && /^motorway/.test(w.t.highway) && (ends.has(w.n[0]) || ends.has(w.n.at(-1)))) take(w); }
  for (let i = 0; i < d.ids.length; i++) if (need.has(d.ids[i]) && !at.has(d.ids[i]) && d.lat6[i] !== 0x7fffffff) { at.set(d.ids[i], lat.length); lat.push(d.lat6[i] / 1e6); lon.push(d.lon6[i] / 1e6); }
  for (const p of d.points) points.set(p.id, p); for (const p of d.exits) exits.set(p.id, p);
});
// Where another road meets a way that two states have, both must see a junction.
const locks = new Set();
for (const f of files) {
  const d = deserialize(readFileSync(f)); const use = new Map(); for (const w of d.ways) if (shared.has(w.id)) w.n.forEach((n, i) => use.set(n, (use.get(n) ?? 0) + (i && i < w.n.length - 1 ? 0 : 1)));
  for (const w of d.ways) for (const n of w.n) if (use.has(n)) use.set(n, use.get(n) + 1); for (const [n, k] of use) if (k > 1) locks.add(n);
}
const osm = (id) => at.get(id); const N = lat.length; const P = (i) => [lat[i], lon[i]]; const idOf = new Float64Array(N); for (const [id, i] of at) idOf[i] = id;
const R = []; for (const w of ways.values()) { const r = road(w, w.n.map(osm).filter((x) => x !== undefined)); if (r) R.push(r); }
const byId = new Map(R.map((r) => [r.id, r]));
say(`${R.length} roads on or beside a toll road, ${shared.size} roads in two states, ${locks.size} junctions on those`);

// ---- which toll road is it, and where do you pay ----------------------------
const TOLL = R.filter((r) => r.toll); const tollAt = new Map(); // point -> toll roads there
for (const r of TOLL) for (const n of r.n) { const l = tollAt.get(n); if (l) l.push(r); else tollAt.set(n, [r]); }
const inBox = (p, s, w, n, e) => p[0] > s && p[0] < n && p[1] > w && p[1] < e;
const facility = (r) => {
  const nm = r.t.name ?? '', ref = r.t.ref ?? '', p = P(r.n[0]);
  if (/Chicago Skyway/.test(nm)) return 'sky';
  if (/Ohio Turnpike/.test(nm)) return 'oh';
  for (const u of BLANK) if ((u.x.test(nm) || u.x.test(ref) || u.x.test(r.t['bridge:name'] ?? '')) && (!u.box || inBox(p, ...u.box))) return `?${u.name}`;
  if (inBox(p, 41.3, -89.7, 42.51, -87.524) && (/Toll/.test(nm) || /^(I (88|90|294|355|390|490|94)|IL 390)/.test(ref))) return 'il';
  if (/^I (480|680|80|76)/.test(ref) && inBox(p, 40.8, -84.9, 41.8, -80.5)) return 'oh';
  for (const a of FACS) if (a.name?.test(nm) || a.name?.test(r.t['bridge:name'] ?? '') || a.ref?.test(ref)) if (!a.box || inBox(p, ...a.box)) return a.id;
  return null;
};
// Toll roads an area file knows but has no price for.
const BLANK = AREAS.flatMap((a) => (a.unknown ?? []).map((u) => ({ ...u, x: new RegExp(u.road) })));
const FACS = AREAS.flatMap((a) => a.roads.map((x) => ({ ...x, name: x.name && new RegExp(x.name), ref: x.ref && new RegExp(x.ref) })));
for (const r of TOLL) if (!r.cls || r.cls !== 5) r.fac = facility(r);
// Ramps and unnamed pieces belong to the toll road they touch.
let queue = TOLL.filter((r) => r.fac);
while (queue.length) { const next = []; for (const r of queue) for (const n of [r.n[0], r.n.at(-1), ...r.n]) for (const o of tollAt.get(n)) if (!o.fac) { o.fac = r.fac; next.push(o); } queue = next; }
// A ramp cut off from its toll road by a short piece the map does not mark as tolled still belongs to it.
{ const known = TOLL.filter((r) => r.fac && r.cls === 6); for (const r of TOLL) if (!r.fac && r.cls === 5 && !r.t.name) { let bd = 300; for (const o of known) for (const n of o.n) for (const m of [r.n[0], r.n.at(-1)]) if (Math.abs(lat[n] - lat[m]) < 0.003) { const d = metres(P(n), P(m)); if (d < bd) { bd = d; r.fac = o.fac; } } } }
// One that touches no toll road at all is told by the place it is in (roads with a box and any name).
for (const r of TOLL) if (!r.fac && r.cls === 5) r.fac = facility(r);
const nameless = new Set(TOLL.filter((r) => !r.fac));
for (const r of TOLL) r.fac ??= `?${r.t.name || (r.t.ref ? `Toll road ${r.t.ref}` : 'Toll road without a name')}`;
const IL_HERE = have.has('illinois'), ilWays = IL_HERE ? IL_WAYS : {};
const unsure = new Map(Object.entries(IL_HERE ? IL_UNSURE : {}).flatMap(([name, ids]) => ids.map((i) => [i, `Illinois Tollway: ${name}`])));
for (const id of [...unsure.keys(), ...Object.keys(ilWays).map(Number)]) if (!byId.has(id)) throw new Error(`the map has no way ${id} any more: check tools/toll/plazas.mjs`);

const ev = new Map(); const segKey = (a, b) => a * N + b; const put = (a, b, key, mode, why) => { const k = segKey(a, b); const had = ev.get(k); if (had && had.key !== key) throw new Error(`two toll points on one piece of road: ${had.key} and ${key} at ${P(a)}`); ev.set(k, { key, mode, a, b, why }); };
const pieces = (r) => { const out = []; for (let i = 0; i + 1 < r.n.length; i++) { out.push([r.n[i], r.n[i + 1]]); if (!r.one) out.push([r.n[i + 1], r.n[i]]); } return out; };
const nearestPiece = (rs, p, max) => { let best = null, bd = max; for (const r of rs) for (const [a, b] of pieces(r)) { const A = P(a), B = P(b); if (Math.abs(A[0] - p[0]) > 0.03) continue; const len = metres(A, B) || 1, k = Math.cos(p[0] * Math.PI / 180); const t = Math.max(0, Math.min(1, ((p[0] - A[0]) * (B[0] - A[0]) + (p[1] - A[1]) * (B[1] - A[1]) * k * k) / (((B[0] - A[0]) ** 2 + ((B[1] - A[1]) * k) ** 2) || 1))); const d = metres(p, [A[0] + t * (B[0] - A[0]), A[1] + t * (B[1] - A[1])]); if (d < bd) { bd = d; best = { r, a, b, d, len }; } } return best; };
const IL = TOLL.filter((r) => r.fac === 'il'), SKY = TOLL.filter((r) => r.fac === 'sky'), OHW = TOLL.filter((r) => r.fac === 'oh');

// Illinois: every gantry with a plaza number, on the piece of road that ends (or starts) there.
const loose = [];
const atGantry = new Map(); for (const p of points.values()) { const i = osm(p.id); if (i !== undefined) atGantry.set(i, []); }
for (const r of R) if (!r.toll) for (const n of r.n) atGantry.get(n)?.push(r);
const ilWay = new Set(Object.keys(ilWays).map(Number));
for (const p of points.values()) {
  if (!inBox([p.lat, p.lon], 41.3, -89.7, 42.51, -87.524)) continue;
  let key = p.id in IL_NODES ? IL_NODES[p.id] : undefined; if (key === null) continue;
  if (key === undefined) { const m = IL_NAMES.find(([re]) => re.test(p.t.name ?? '')); key = (m && (typeof m[1] === 'function' ? m[1](p) : m[1])) || (p.t.ref ?? '').replace(/^15[AB]$/, '15') || null; }
  const i = osm(p.id); const on = i === undefined ? [] : (tollAt.get(i) ?? []).filter((r) => r.fac === 'il');
  // A numbered gantry on a ramp the map forgot to mark as tolled is on that ramp, not on the toll road beside it.
  if (key && !on.length && i !== undefined) on.push(...(atGantry.get(i) ?? []));
  if (on.some((r) => ilWay.has(r.id)) || on.some((r) => unsure.has(r.id))) continue;
  if (!key) { const s = nearestPiece(IL, [p.lat, p.lon], 30); if (s && !ilWay.has(s.r.id)) loose.push(`${p.id} ${p.lat.toFixed(4)},${p.lon.toFixed(4)} ${p.t.name ?? ''} way ${s.r.id}`); continue; }
  if (on.length) { for (const r of on) for (const [a, b] of pieces(r)) if (b === i) put(a, b, `il:${key}`, 'flat', 'gantry'); if (![...ev.values()].some((e) => e.b === i)) for (const r of on) for (const [a, b] of pieces(r)) if (a === i) put(a, b, `il:${key}`, 'flat', 'gantry'); continue; }
  const s = nearestPiece(IL.filter((r) => !unsure.has(r.id)), [p.lat, p.lon], 30);
  if (s && !ilWay.has(s.r.id)) put(s.a, s.b, `il:${key}`, 'flat', 'beside'); else if (!s) loose.push(`${p.id} ${p.lat.toFixed(4)},${p.lon.toFixed(4)} ${key} no toll road within 30 m`);
}
for (const [id, key] of Object.entries(ilWays)) { const n = byId.get(Number(id)).n; put(n[0], n[1], `il:${key}`, 'flat', 'by hand'); }
// Skyway: one barrier for both directions.
for (const p of points.values()) if (/Skyway/.test(p.t.name ?? '') || inBox([p.lat, p.lon], 41.73, -87.575, 41.74, -87.555)) { const i = osm(p.id); for (const r of (i === undefined ? [] : tollAt.get(i) ?? [])) if (r.fac === 'sky') for (const [a, b] of pieces(r)) if (b === i) put(a, b, 'sky', 'flat', 'booth'); }
if (![...ev.values()].some((e) => e.key === 'sky')) for (const r of SKY) for (const [a, b] of pieces(r)) if ((lon[a] < -87.566) !== (lon[b] < -87.566) && Math.abs(lat[a] - 41.735) < 0.01) put(a, b, 'sky', 'flat', 'line');
// Ohio: barriers across the road, then every way on or off at an interchange.
for (const [mp, la, lo, east, west] of OH_MAIN) for (const r of OHW) for (const [a, b] of pieces(r)) if ((lon[a] < lo) !== (lon[b] < lo) && Math.abs(lat[a] - la) < 0.02) { const mode = lon[b] > lon[a] ? east : west; if (mode) put(a, b, `oh:${mp}`, mode, 'barrier'); }
{
  const tolled = new Set(OHW.flatMap((r) => pieces(r).map(([a, b]) => segKey(a, b))));
  const free = new Map(); for (const r of R) if (!r.toll) for (const [a, b] of pieces(r)) { free.set(a, (free.get(a) ?? 0) | 1); free.set(b, (free.get(b) ?? 0) | 2); } // 1 leaves, 2 arrives
  const inT = new Map(), outT = new Map(); for (const r of OHW) for (const [a, b] of pieces(r)) { outT.set(a, true); inT.set(b, true); }
  for (const r of OHW) for (const [a, b] of pieces(r)) {
    for (const [mp, la, lo] of OH) {
      if (metres(P(a), [la, lo]) > OH_REACH && metres(P(b), [la, lo]) > OH_REACH) continue;
      const on = (free.get(a) ?? 0) & 2, off = (free.get(b) ?? 0) & 1;
      const ramp = r.cls === 5 || !r.t.ref; // some connectors are drawn as motorway without a number
      if (on && ramp) put(a, b, `oh:${mp}`, 'in', 'ramp'); else if (off && ramp) put(a, b, `oh:${mp}`, 'out', 'ramp');
    }
    // MP 142 (I-90) and 151 (I-480) are splits of the turnpike itself.
    for (const [mp, re, box] of [[142, /^I 90$/, [41.36, -82.3, 41.46, -82.05]], [151, /^I 480/, [41.36, -82.03, 41.4, -81.93]]]) if (re.test(r.t.ref ?? '') && inBox(P(a), ...box)) {
      if ((free.get(a) ?? 0) & 2 && !inT.get(a)) put(a, b, `oh:${mp}`, 'in', 'split'); else if ((free.get(b) ?? 0) & 1 && !outT.get(b)) put(a, b, `oh:${mp}`, 'out', 'split');
    }
  }
  void tolled;
}
// Everything else comes from the area files.
{
  const place = placer({ R, P, osm, exits, points, put }), wrong = [];
  for (const a of AREAS) {
    for (const x of a.points) for (const w of [x.place].flat()) { try { place(x.key, w); } catch (e) { wrong.push(`${a.file} ${x.key}: ${e.message}`); } }
    for (const [id, t] of Object.entries(a.tickets ?? {})) {
      const mine = new Set(TOLL.filter((r) => r.fac === id)); if (!mine.size) { wrong.push(`${a.file}: no toll road ${id} in the map`); continue; }
      for (const b of t.barriers ?? []) { try { place(`${id}:${b.gate}`, b, b.mode ?? 'in', b.back ?? 'out'); } catch (e) { wrong.push(`${a.file} ${id}:${b.gate}: ${e.message}`); } }
      // A way on or off: where the toll road and any other road touch, near an interchange.
      const other = new Map(); for (const r of R) if (!mine.has(r)) for (const [a, b] of pieces(r)) { other.set(a, (other.get(a) ?? 0) | 1); other.set(b, (other.get(b) ?? 0) | 2); }
      const used = new Set();
      for (const r of mine) if (r.cls === 5 || !r.t.ref) for (const [a, b] of pieces(r)) {
        const on = (other.get(a) ?? 0) & 2, off = (other.get(b) ?? 0) & 1; if (!on && !off) continue;
        let g = null, bd = Infinity; for (const x of t.gates) { const d = metres(P(on ? a : b), [x[2], x[3]]); if (d < bd && d < (x[4] ?? t.reach ?? 1700)) { bd = d; g = x[0]; } } if (g === null) continue;
        if (!ev.has(segKey(a, b))) put(a, b, `${id}:${g}`, on ? 'in' : 'out', 'ramp'); used.add(String(g));
      }
      // The same for a ramp the map does not mark as tolled: the toll point is on the ramp, the main road goes on.
      const onMain = new Set(); for (const r of mine) if (r.cls !== 5) for (const n of r.n) onMain.add(n);
      for (const r of R) if (r.cls === 5 && !r.toll) for (const [a, b] of pieces(r)) for (const [n, mode] of [[a, 'out'], [b, 'in']]) if (onMain.has(n) && !ev.has(segKey(a, b))) {
        let g = null, bd = Infinity; for (const x of t.gates) { const d = metres(P(n), [x[2], x[3]]); if (d < bd && d < (x[4] ?? t.reach ?? 1700)) { bd = d; g = x[0]; } } if (g === null) continue;
        put(a, b, `${id}:${g}`, mode, 'free ramp'); used.add(String(g));
      }
      const missing = t.gates.map((g) => String(g[0])).filter((g) => !used.has(g) && !(t.barriers ?? []).some((b) => String(b.gate) === g)); if (missing.length) wrong.push(`${a.file} ${id}: nothing found at ${missing.join(', ')}`);
    }
  }
  if (wrong.length) { console.error(wrong.join('\n')); if (!process.env.TOLL_DEBUG) process.exit(1); }
}
// A toll point on a toll road we had no name for: the road around it, up to the next toll road, is that toll's.
{
  const ids = new Set(FACS.map((x) => x.id)), start = [], done = new Map();
  for (const e of ev.values()) { const id = e.key.split(':')[0]; if (ids.has(id)) for (const r of tollAt.get(e.a) ?? []) if (r.n.includes(e.b) && nameless.has(r)) start.push([r, id, P(e.a)]); }
  while (start.length) { const [r, id, p] = start.shift(); if (done.has(r)) continue; done.set(r, id); r.fac = id; for (const n of r.n) for (const o of tollAt.get(n)) if (nameless.has(o) && !done.has(o) && Math.min(metres(P(o.n[0]), p), metres(P(o.n.at(-1)), p)) < 5000) start.push([o, id, p]); }
}
// A barrier covers every lane beside it: a road that leaves the main road before the barrier and
// comes back after it (cash lanes, a road for the next exit) pays there too.
const NEAR = 2500; let beside = 0;
{
  const fac = TOLL.filter((r) => !r.fac.startsWith('?')), main = new Map(), into = new Map(), all = new Map(); const push = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
  // Short pieces without a toll mark between tolled ramps are part of the way round.
  const links = R.filter((r) => r.motorLink && !r.toll && r.n.some((n) => tollAt.has(n)));
  for (const r of [...fac, ...links]) for (const [a, b] of pieces(r)) { push(all, a, b); if (r.cls === 6) { push(main, a, b); push(into, b, a); } }
  const walk = (from, ahead, next, back) => { const d = new Map([[from, 0]]), q = [from]; while (q.length) { const v = q.shift(); for (const u of next.get(v) ?? []) { const x = d.get(v) + metres(P(v), P(u)); if (x < NEAR && u !== ahead && !d.has(u) && !ev.has(back ? segKey(u, v) : segKey(v, u))) { d.set(u, x); q.push(u); } } } return d; };
  const onMain = new Set(fac.filter((r) => r.cls === 6).flatMap((r) => pieces(r).map(([a, b]) => segKey(a, b))));
  for (const e of [...ev.values()].filter((e) => onMain.has(segKey(e.a, e.b)))) for (let again = 0; ; again++) {
    if (again > 12) throw new Error(`cannot close the way round toll point ${e.key} at ${P(e.a)}`);
    const before = walk(e.a, e.b, into, true), after = walk(e.b, e.a, main); const from = new Map([...before.keys()].map((v) => [v, -1])); const q = [...before.keys()]; let hit = -1;
    while (q.length && hit < 0) { const v = q.shift(); for (const u of all.get(v) ?? []) { if (from.has(u) || ev.has(segKey(v, u)) || metres(P(u), P(e.a)) > NEAR * 1.3) continue; from.set(u, v); if (after.has(u)) { hit = u; break; } q.push(u); } }
    if (hit < 0) break;
    const path = [hit]; while (from.get(path[0]) >= 0) path.unshift(from.get(path[0]));
    // Where that way crosses the line of the barrier.
    const A = P(e.a), B = P(e.b), k = Math.cos(A[0] * Math.PI / 180), ux = (B[1] - A[1]) * k, uy = B[0] - A[0]; const side = (n) => (lon[n] - (A[1] + B[1]) / 2) * k * ux + (lat[n] - (A[0] + B[0]) / 2) * uy;
    let i = path.findIndex((n, j) => j > 0 && side(path[j - 1]) < 0 && side(n) >= 0); if (i < 1) i = path.length - 1;
    if (process.env.TOLL_DEBUG) console.log(`beside ${e.key}: ${P(path[i - 1]).join()} ${Math.round(metres(P(path[i - 1]), A))} m from the barrier, leaves ${P(path[0]).join()} back ${P(hit).join()}`);
    put(path[i - 1], path[i], e.key, e.mode, 'beside the barrier'); beside++;
  }
}
// The same plaza twice in a row (two rows of gantries) is one payment. Only close together:
// an exit and the entrance beyond the cross street carry the same number and are two.
const outP = new Map(); for (const r of TOLL) for (const [a, b] of pieces(r)) { const l = outP.get(a); if (l) l.push(b); else outP.set(a, [b]); }
let twice = 0;
for (const e of [...ev.values()]) {
  if (e.mode !== 'flat' || !ev.has(segKey(e.a, e.b))) continue;
  const seen = new Set([e.b]); let q = [[e.b, 0, e.a]];
  while (q.length) { const nx = []; for (const [n, d, last] of q) for (const b of outP.get(n) ?? []) { if (b === last) continue; const k = segKey(n, b), o = ev.get(k); if (o && o !== e && o.key === e.key) { ev.delete(k); twice++; if (process.env.TOLL_DEBUG) console.log('second', o.key, P(e.a).join(), '->', P(o.a).join()); continue; } const dd = d + metres(P(n), P(b)); if (dd < (e.key === 'il:304' ? 500 : 100) && !seen.has(b)) { seen.add(b); nx.push([b, dd, n]); } } q = nx; }
}
// Whoever leaves a ticket road where no gate is known can no longer hand the ticket in: that is an "end".
// Not on a ramp or a short piece without a toll mark that leads back to the toll road.
{
  let ends = 0; const BACK = 1500, next = new Map(), prev = new Map(), add = (m, a, x) => { const l = m.get(a); if (l) l.push(x); else m.set(a, [x]); };
  for (const r of R) if (!r.toll || r.fac.startsWith('?')) for (const [a, b] of pieces(r)) if (!ev.has(segKey(a, b))) { add(next, a, [b, r.cls]); if (r.cls >= 5) add(prev, b, a); }
  for (const id of ['oh', ...AREAS.flatMap((a) => Object.keys(a.tickets ?? {}))]) {
    const mine = new Set(TOLL.filter((r) => r.fac === id).flatMap((r) => r.n)), back = new Map([...mine].map((n) => [n, 0]));
    for (const v of back.keys()) for (const u of prev.get(v) ?? []) { const d = back.get(v) + metres(P(u), P(v)); if (d < BACK && !back.has(u)) back.set(u, d); }
    const seen = new Set(mine);
    for (const v of seen) for (const [u, cls] of next.get(v) ?? []) { if (cls >= 5 && back.has(u)) seen.add(u); else if (!mine.has(u) && !ev.has(segKey(v, u))) { put(v, u, `${id}:?`, 'end', 'end'); ends++; } }
  }
  say(`${ends} places where a ticket is no longer good`);
}
const count = {}; for (const e of ev.values()) { const c = (count[e.key] ??= []); c.push(`${e.mode}${e.why === 'beside' ? '*' : ''}`); }
say(`${ev.size} toll points on roads (${beside} beside a barrier added, ${twice} second rows dropped); not used: ${loose.length}`);
if (process.env.TOLL_DEBUG) { console.log(Object.entries(count).map(([k, v]) => `${k}: ${v.join(' ')}`).join('\n')); console.log(loose.join('\n')); console.log([...new Set(TOLL.map((r) => r.fac))].join(', ')); }

for (const a of AREAS) for (const u of a.unsure ?? []) { const x = new RegExp(u.road); for (const r of TOLL) if ((x.test(r.t.name ?? '') || x.test(r.t.ref ?? '')) && (!u.box || inBox(P(r.n[0]), ...u.box))) unsure.set(r.id, u.name); for (const id of u.ways ?? []) unsure.set(id, u.name); }

// ---- the check: one toll point twice on one way along the road --
{
  const again = new Map(), nx = new Map(); for (const r of R) for (const [a, b] of pieces(r)) if (r.toll || r.cls === 5) { const l = nx.get(a); if (l) l.push(b); else nx.set(a, [b]); }
  for (const e of ev.values()) if (e.mode === 'flat') { const d = new Map([[e.a, 0], [e.b, 0]]), q = [e.b], from = new Map([[e.b, e.a]]); while (q.length) { const v = q.shift(); for (const u of nx.get(v) ?? []) { if (u === from.get(v)) continue; const o = ev.get(segKey(v, u)); if (o && o !== e && o.key === e.key) { if (!e.key.startsWith('il:')) again.set(e.key, `${P(e.a).map((x) => x.toFixed(4))} and ${P(o.a).map((x) => x.toFixed(4))}`); continue; } const x = d.get(v) + metres(P(v), P(u)); if (x < 3000 && !d.has(u)) { d.set(u, x); from.set(u, v); q.push(u); } } } }
  for (const [k, w] of again) console.log(`${k} can be met twice: ${w}`);
}
// ---- the check: is there a way onto a priced toll road, along it and off again that meets no toll point? --
{
  const priced = TOLL.filter((r) => !r.fac.startsWith('?') && !unsure.has(r.id)), next = new Map(), on = new Set(), off = new Set(), facAt = new Map();
  for (const r of priced) for (const [a, b] of pieces(r)) { facAt.set(a, r.fac); facAt.set(b, r.fac); if (!ev.has(segKey(a, b))) { const l = next.get(a); const x = [b, metres(P(a), P(b)), r.cls === 6]; if (l) l.push(x); else next.set(a, [x]); } }
  for (const r of R) if (!r.toll) for (const [a, b] of pieces(r)) { on.add(b); off.add(a); }
  const rides = [];
  for (const s of on) if (next.has(s)) { const d = new Map([[s, 0]]), q = [s]; let best = 0, end = -1; while (q.length) { const v = q.shift(); if (v !== s && off.has(v) && d.get(v) > best) { best = d.get(v); end = v; } if (v !== s && on.has(v) && off.has(v)) continue; for (const [u, m, big] of next.get(v) ?? []) { const x = d.get(v) + (big ? m : 0); if (!d.has(u)) { d.set(u, x); q.push(u); } } } if (best > 800) rides.push([facAt.get(s), Math.round(best), P(s).map((x) => x.toFixed(4)).join(), P(end).map((x) => x.toFixed(4)).join()]); }
  const by = {}; for (const [f, ...x] of rides) (by[f] ??= []).push(x);
  for (const [f, l] of Object.entries(by)) { console.log(`${f}: ${l.length} ways along it without a toll point${process.env.TOLL_FREE ? '' : ' (TOLL_FREE=1 lists them)'}`); if (process.env.TOLL_FREE && (process.env.TOLL_FREE === '1' || process.env.TOLL_FREE === f)) for (const x of l.sort((a, b) => b[0] - a[0]).slice(0, 60)) console.log('   ', x.join('  ')); }
}

// ---- the answer: toll points by the two map points of their piece of road, and the ways without a price --
const unk = new Map(); for (const r of TOLL) { const u = r.fac.startsWith('?') ? r.fac.slice(1) : unsure.get(r.id); if (u) unk.set(r.id, u); }
writeFileSync(out, serialize({ files: files.map((f) => f.split('/').at(-1)), events: [...ev.values()].map((e) => [idOf[e.a], idOf[e.b], e.key, e.mode]), unk, shared: new Map([...shared].map((w) => [w, owner.get(w)])), locks: Float64Array.from(locks) }));
say(`written: ${ev.size} toll points, ${unk.size} ways without a price`);
