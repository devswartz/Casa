/*
 * Step 2 of the toll-route build: the toll roads of all states together -> which toll is paid where.
 *   node tools/toll/tolls.mjs <out tolls.v8> <a.v8> <b.v8> ...
 * Works on the tolled ways and the ways that touch them only. Also notes which ways are in the
 * extracts of two states, so that every road is built once and fits at the border.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { metres } from '../../dist/toll/graph.js';
import { road, timer } from './roads.mjs';
import { IL_NAMES, IL_NODES, IL_UNSURE, IL_WAYS, OH, OH_MAIN, OH_REACH, UNPRICED } from './plazas.mjs';

const [, , out, ...files] = process.argv;
if (!files.length) { console.error('usage: tolls.mjs <out tolls.v8> <state.v8> ...'); process.exit(2); }
const say = timer();

// ---- the ways that matter here, from every state; and who builds a way two states have --
const ways = new Map(), points = new Map(), exits = new Map(), at = new Map(), lat = [], lon = [], owner = new Map(), shared = new Set();
files.forEach((f, s) => {
  const d = deserialize(readFileSync(f)); const tolled = new Set(d.points.map((p) => p.id)); for (const w of d.ways) { if (w.t.toll === 'yes') for (const n of w.n) tolled.add(n); if (owner.has(w.id)) shared.add(w.id); else owner.set(w.id, s); }
  const need = new Set(); for (const w of d.ways) if (!ways.has(w.id) && w.n.some((n) => tolled.has(n))) { ways.set(w.id, w); for (const n of w.n) need.add(n); }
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
  for (const [re, name] of UNPRICED) if (re.test(nm)) return `?${name}`;
  if (inBox(p, 41.3, -89.7, 42.51, -87.524) && (/Toll/.test(nm) || /^(I (88|90|294|355|390|490|94)|IL 390)/.test(ref))) return 'il';
  if (/^I (480|680|80|76)/.test(ref) && inBox(p, 40.8, -84.9, 41.8, -80.5)) return 'oh';
  if (/^I (65|265)/.test(ref)) return '?RiverLink bridge';
  return null;
};
for (const r of TOLL) if (!r.cls || r.cls !== 5) r.fac = facility(r);
// Ramps and unnamed pieces belong to the toll road they touch.
let queue = TOLL.filter((r) => r.fac);
while (queue.length) { const next = []; for (const r of queue) for (const n of [r.n[0], r.n.at(-1), ...r.n]) for (const o of tollAt.get(n)) if (!o.fac) { o.fac = r.fac; next.push(o); } queue = next; }
// A ramp cut off from its toll road by a short piece the map does not mark as tolled still belongs to it.
{ const known = TOLL.filter((r) => r.fac && r.cls === 6); for (const r of TOLL) if (!r.fac && r.cls === 5 && !r.t.name) { let bd = 300; for (const o of known) for (const n of o.n) for (const m of [r.n[0], r.n.at(-1)]) if (Math.abs(lat[n] - lat[m]) < 0.003) { const d = metres(P(n), P(m)); if (d < bd) { bd = d; r.fac = o.fac; } } } }
for (const r of TOLL) r.fac ??= `?${r.t.name || (r.t.ref ? `Toll road ${r.t.ref}` : 'Toll road without a name')}`;
const unsure = new Map(Object.entries(IL_UNSURE).flatMap(([name, ids]) => ids.map((i) => [i, `Illinois Tollway: ${name}`])));
for (const id of [...unsure.keys(), ...Object.keys(IL_WAYS).map(Number)]) if (!byId.has(id)) throw new Error(`the map has no way ${id} any more: check tools/toll/plazas.mjs`);

const ev = new Map(); const segKey = (a, b) => a * N + b; const put = (a, b, key, mode, why) => { const k = segKey(a, b); const had = ev.get(k); if (had && had.key !== key) throw new Error(`two toll points on one piece of road: ${had.key} and ${key} at ${P(a)}`); ev.set(k, { key, mode, a, b, why }); };
const pieces = (r) => { const out = []; for (let i = 0; i + 1 < r.n.length; i++) { out.push([r.n[i], r.n[i + 1]]); if (!r.one) out.push([r.n[i + 1], r.n[i]]); } return out; };
const nearestPiece = (rs, p, max) => { let best = null, bd = max; for (const r of rs) for (const [a, b] of pieces(r)) { const A = P(a), B = P(b); if (Math.abs(A[0] - p[0]) > 0.03) continue; const len = metres(A, B) || 1, k = Math.cos(p[0] * Math.PI / 180); const t = Math.max(0, Math.min(1, ((p[0] - A[0]) * (B[0] - A[0]) + (p[1] - A[1]) * (B[1] - A[1]) * k * k) / (((B[0] - A[0]) ** 2 + ((B[1] - A[1]) * k) ** 2) || 1))); const d = metres(p, [A[0] + t * (B[0] - A[0]), A[1] + t * (B[1] - A[1])]); if (d < bd) { bd = d; best = { r, a, b, d, len }; } } return best; };
const IL = TOLL.filter((r) => r.fac === 'il'), SKY = TOLL.filter((r) => r.fac === 'sky'), OHW = TOLL.filter((r) => r.fac === 'oh');

// Illinois: every gantry with a plaza number, on the piece of road that ends (or starts) there.
const loose = [];
const atGantry = new Map(); for (const p of points.values()) { const i = osm(p.id); if (i !== undefined) atGantry.set(i, []); }
for (const r of R) if (!r.toll) for (const n of r.n) atGantry.get(n)?.push(r);
const ilWay = new Set(Object.keys(IL_WAYS).map(Number));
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
for (const [id, key] of Object.entries(IL_WAYS)) { const n = byId.get(Number(id)).n; put(n[0], n[1], `il:${key}`, 'flat', 'by hand'); }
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
// A barrier covers every lane beside it: a road that leaves the main road before the barrier and
// comes back after it (cash lanes, a road for the next exit) pays there too.
const NEAR = 2500; let beside = 0;
{
  const fac = [...IL, ...SKY, ...OHW], main = new Map(), into = new Map(), all = new Map(); const push = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
  // Short pieces without a toll mark between tolled ramps are part of the way round.
  const links = R.filter((r) => r.motorLink && !r.toll && r.n.some((n) => tollAt.has(n)));
  for (const r of [...fac, ...links]) for (const [a, b] of pieces(r)) { push(all, a, b); if (r.cls === 6) { push(main, a, b); push(into, b, a); } }
  const walk = (from, next) => { const d = new Map([[from, 0]]), q = [from]; while (q.length) { const v = q.shift(); for (const u of next.get(v) ?? []) { const x = d.get(v) + metres(P(v), P(u)); if (x < NEAR && !d.has(u)) { d.set(u, x); q.push(u); } } } return d; };
  const onMain = new Set(fac.filter((r) => r.cls === 6).flatMap((r) => pieces(r).map(([a, b]) => segKey(a, b))));
  for (const e of [...ev.values()].filter((e) => onMain.has(segKey(e.a, e.b)))) for (let again = 0; ; again++) {
    if (again > 12) throw new Error(`cannot close the way round toll point ${e.key} at ${P(e.a)}`);
    const before = walk(e.a, into), after = walk(e.b, main); const from = new Map([...before.keys()].map((v) => [v, -1])); const q = [...before.keys()]; let hit = -1;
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
  const seen = new Set([e.b]); let q = [[e.b, 0]];
  while (q.length) { const nx = []; for (const [n, d] of q) for (const b of outP.get(n) ?? []) { const k = segKey(n, b), o = ev.get(k); if (o && o !== e && o.key === e.key) { ev.delete(k); twice++; if (process.env.TOLL_DEBUG) console.log('second', o.key, P(e.a).join(), '->', P(o.a).join()); continue; } const dd = d + metres(P(n), P(b)); if (dd < (e.key === 'il:304' ? 500 : 100) && !seen.has(b)) { seen.add(b); nx.push([b, dd]); } } q = nx; }
}
const count = {}; for (const e of ev.values()) { const c = (count[e.key] ??= []); c.push(`${e.mode}${e.why === 'beside' ? '*' : ''}`); }
say(`${ev.size} toll points on roads (${beside} beside a barrier added, ${twice} second rows dropped); not used: ${loose.length}`);
if (process.env.TOLL_DEBUG) { console.log(Object.entries(count).map(([k, v]) => `${k}: ${v.join(' ')}`).join('\n')); console.log(loose.join('\n')); console.log([...new Set(TOLL.map((r) => r.fac))].join(', ')); }


// ---- the answer: toll points by the two map points of their piece of road, and the ways without a price --
const unk = new Map(); for (const r of TOLL) { const u = r.fac.startsWith('?') ? r.fac.slice(1) : unsure.get(r.id); if (u) unk.set(r.id, u); }
writeFileSync(out, serialize({ files: files.map((f) => f.split('/').at(-1)), events: [...ev.values()].map((e) => [idOf[e.a], idOf[e.b], e.key, e.mode]), unk, shared: new Map([...shared].map((w) => [w, owner.get(w)])), locks: Float64Array.from(locks) }));
say(`written: ${ev.size} toll points, ${unk.size} ways without a price`);
