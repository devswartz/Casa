/*
 * Step 2 of the toll-route build: the extracts of every state -> one road graph.
 *   node tools/toll/build.mjs <out dir> <map date> <a.v8> <b.v8> ...
 * Writes graph.bin and geo.bin. Needs `npm run build` first (it uses dist/toll/graph.js,
 * the same code the server reads them with).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { deserialize } from 'node:v8';
import { join } from 'node:path';
import { CLASSES, encodeGraph, metres } from '../../dist/toll/graph.js';
import { IL_NAMES, IL_NODES, IL_UNSURE, IL_WAYS, OH, OH_MAIN, OH_REACH, UNPRICED } from './plazas.mjs';

const [, , outDir, mapDate, ...files] = process.argv;
if (!files.length) { console.error('usage: build.mjs <out dir> <map date> <state.v8> ...'); process.exit(2); }
const t0 = Date.now(); const say = (s) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s  ${s}`);

// ---- all states together: roads once, points by one running number ----------
const ways = new Map(), restr = [], points = new Map(), at = new Map(); const lat = [], lon = []; let ctrl = new Map();
for (const f of files) {
  const d = deserialize(readFileSync(f));
  for (let i = 0; i < d.ids.length; i++) if (!at.has(d.ids[i]) && d.lat6[i] !== 0x7fffffff) { at.set(d.ids[i], lat.length); lat.push(d.lat6[i] / 1e6); lon.push(d.lon6[i] / 1e6); }
  for (const w of d.ways) if (!ways.has(w.id)) ways.set(w.id, w);
  for (const p of d.points) points.set(p.id, p);
  restr.push(...d.restr); for (let i = 0; i < d.ctrl.length; i += 2) ctrl.set(d.ctrl[i], d.ctrl[i + 1]);
}
const osm = (id) => at.get(id); const N = lat.length; const P = (i) => [lat[i], lon[i]];
const signal = new Uint8Array(N); for (const [id, k] of ctrl) { const i = osm(id); if (i !== undefined) signal[i] = k; }
say(`${ways.size} roads, ${N} points`);

// ---- one directed piece per pair of neighbouring points --------------------
const SPEED = { motorway: 65, trunk: 55, primary: 42, secondary: 38, tertiary: 33, unclassified: 28, motorway_link: 42, trunk_link: 32, primary_link: 25, secondary_link: 25, tertiary_link: 22 };
const R = []; // roads as we use them
for (const w of ways.values()) {
  const h = w.t.highway, n = w.n.map(osm).filter((x) => x !== undefined); if (n.length < 2 || /reversible|alternating/.test(w.t.oneway ?? '')) continue;
  const link = h.endsWith('_link'), motor = h === 'motorway';
  const one = w.t.oneway === '-1' ? -1 : w.t.oneway === 'yes' || ((motor || /roundabout|circular/.test(w.t.junction ?? '')) && w.t.oneway !== 'no') ? 1 : 0;
  const limit = parseInt(w.t.maxspeed, 10); const known = limit > 0 ? (/mph/.test(w.t.maxspeed) ? limit : limit / 1.609) : 0;
  // People drive about the limit on a motorway and a good deal below it elsewhere; ramps are slowed by their curves.
  const mph = link ? Math.min(SPEED[h], known || 99) : known ? known * (motor ? 1 : h === 'trunk' ? 0.94 : 0.85) : SPEED[h] * (motor ? 1 : 0.92);
  R.push({ id: w.id, n: one < 0 ? n.reverse() : n, one: one !== 0, cls: h === 'motorway' ? 6 : link ? 5 : CLASSES.indexOf(h), motorLink: h === 'motorway_link', mps: mph * 0.44704, t: w.t, toll: w.t.toll === 'yes',
    name: (/^(motorway|trunk|primary)$/.test(h) && w.t.ref ? w.t.ref.split(';').slice(0, 2).join('/') : w.t.name || w.t.ref || '') });
}
ways.clear();
const byId = new Map(R.map((r) => [r.id, r]));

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

// ---- junctions: where roads meet, end, turn or charge -----------------------
const use = new Uint8Array(N); // 1 seen once, 2+ junction
for (const r of R) r.n.forEach((n, i) => { use[n] = Math.min(9, use[n] + 1); });
const keep = new Uint8Array(N); const ends = new Map();
for (const r of R) { for (const n of r.n) if (use[n] > 1) keep[n] = 1; for (const n of [r.n[0], r.n.at(-1)]) { keep[n] = 1; const l = ends.get(n); if (l) l.push(r); else ends.set(n, [r]); } }
const locked = new Uint8Array(N); for (const x of restr) { const i = osm(x.via); if (i !== undefined) locked[i] = 1; } for (const e of ev.values()) locked[e.a] = locked[e.b] = 1;
const unkOf = (r) => (r.toll ? (r.fac.startsWith('?') ? r.fac.slice(1) : unsure.get(r.id)) : undefined);
// Two roads joined end to end with nothing else there, alike in every way that matters, are one road.
for (const [n, l] of ends) { if (locked[n] || use[n] !== 2 || l.length !== 2 || l[0] === l[1]) continue; const [a, b] = l; if (a.one === b.one && a.cls === b.cls && a.name === b.name && unkOf(a) === unkOf(b) && (!a.one || (a.n[0] === n) !== (b.n[0] === n))) keep[n] = 0; }
for (const e of ev.values()) keep[e.a] = keep[e.b] = 1;

// ---- edges between junctions -------------------------------------------------
const simplify = (pts, tol) => { if (pts.length < 3) return pts; const on = new Uint8Array(pts.length); on[0] = on[pts.length - 1] = 1; const st = [[0, pts.length - 1]]; while (st.length) { const [a, b] = st.pop(); const A = pts[a], B = pts[b], k = Math.cos(A[0] * Math.PI / 180), dx = (B[1] - A[1]) * k, dy = B[0] - A[0], L = Math.hypot(dx, dy) || 1e-12; let m = 0, mi = -1; for (let i = a + 1; i < b; i++) { const x = (pts[i][1] - A[1]) * k, y = pts[i][0] - A[0]; const d = (L > 1e-9 ? Math.abs(x * dy - y * dx) / L : Math.hypot(x, y)) * 111195; if (d > m) { m = d; mi = i; } } if (m > tol) { on[mi] = 1; st.push([a, mi], [mi, b]); } } return pts.filter((_, i) => on[i]); };
const halves = []; // pieces of roads between kept points, to be chained over the ends that were merged
for (const r of R) { let s = 0; for (let i = 1; i < r.n.length; i++) if (keep[r.n[i]] || i === r.n.length - 1) { if (i > s) halves.push({ r, n: r.n.slice(s, i + 1) }); s = i; } }
const open = new Map(); const add = (n, h) => { const l = open.get(n); if (l) l.push(h); else open.set(n, [h]); };
for (const h of halves) for (const n of [h.n[0], h.n.at(-1)]) if (!keep[n]) add(n, h);
const node = new Int32Array(N).fill(-1); const nodes = []; const num = (i) => { if (node[i] < 0) { node[i] = nodes.length; nodes.push(P(i)); } return node[i]; };
const edges = []; const wayAtOut = [], wayAtIn = [];
const done = new Set();
for (const h0 of halves) {
  if (done.has(h0) || (!keep[h0.n[0]] && !keep[h0.n.at(-1)])) continue;
  const chain = [{ h: h0, rev: !keep[h0.n[0]] }]; done.add(h0);
  for (;;) { const c = chain.at(-1), end = c.rev ? c.h.n[0] : c.h.n.at(-1); if (keep[end]) break; const nx = open.get(end).find((x) => x !== c.h && !done.has(x)); if (!nx) break; done.add(nx); chain.push({ h: nx, rev: nx.n[0] !== end }); }
  let list = [], secs = 0, len = 0, stop = [0, 0];
  for (const { h, rev } of chain) { const n = rev ? [...h.n].reverse() : h.n; let d = 0; for (let i = 1; i < n.length; i++) d += metres(P(n[i - 1]), P(n[i])); len += d; secs += d / h.r.mps; list = list.length ? list.concat(n.slice(1)) : [...n]; }
  const wait = (i) => (signal[i] === 2 ? 11 : signal[i] === 1 ? 5 : 0); let mid = 0; for (let i = 1; i < list.length - 1; i++) mid += wait(list[i]);
  stop = [wait(list[0]) / 2, wait(list.at(-1)) / 2];
  const r = h0.r, back = chain[0].rev && r.one; // a one-way chain entered from its far end
  if (back) list.reverse();
  const first = back ? chain.at(-1).h.r.id : r.id, last = back ? r.id : chain.at(-1).h.r.id;
  const from = num(list[0]), to = num(list.at(-1)); const loop = from === to;
  if (loop && r.cls < 5) continue; // a road that comes back to where it started leads nowhere new
  const geo = simplify(list.map(P), 8).slice(1, -1); const ds = Math.round((secs + mid + stop[0] + stop[1]) * 10);
  if (ds > 65000 || len > 65000) throw new Error(`a road of ${Math.round(len)} m without a junction at ${P(list[0])}`);
  const base = { ds, m: len, cls: r.cls, name: r.name, unknown: unkOf(r) };
  const e = (a, b) => { const x = list.length === 2 ? ev.get(segKey(a, b)) : undefined; if (x) x.used = true; return x && { key: x.key, mode: x.mode }; };
  const i = edges.length; edges.push({ from, to, ...base, geo, ev: e(list[0], list[1]) }); wayAtOut.push(first); wayAtIn.push(last);
  if (!r.one) { edges[i].twin = i + 1; edges.push({ from: to, to: from, ...base, geo: [...geo].reverse(), ev: e(list[1], list[0]), twin: i }); wayAtOut.push(last); wayAtIn.push(first); }
}
for (const e of ev.values()) if (!e.used) throw new Error(`toll point ${e.key} at ${P(e.a)} was lost`);
say(`${nodes.length} junctions, ${edges.length} edges`);

// ---- only what can be reached from everywhere --------------------------------
const csr = (from, to) => { const f = new Uint32Array(nodes.length + 1); for (const e of edges) f[e[from] + 1]++; for (let i = 0; i < nodes.length; i++) f[i + 1] += f[i]; const nx = f.slice(), l = new Uint32Array(edges.length); edges.forEach((e) => { l[nx[e[from]]++] = e[to]; }); return { f, l }; };
const reach = (g, s) => { const seen = new Uint8Array(nodes.length); seen[s] = 1; const q = [s]; while (q.length) { const v = q.pop(); for (let i = g.f[v]; i < g.f[v + 1]; i++) if (!seen[g.l[i]]) { seen[g.l[i]] = 1; q.push(g.l[i]); } } return seen; };
const seed = edges.find((e) => e.cls === 6).from; const fw = reach(csr('from', 'to'), seed), bw = reach(csr('to', 'from'), seed);
const re = new Int32Array(nodes.length).fill(-1); const N2 = []; nodes.forEach((p, i) => { if (fw[i] && bw[i]) { re[i] = N2.length; N2.push(p); } });
const map = new Int32Array(edges.length).fill(-1); let k = 0; edges.forEach((e, i) => { if (re[e.from] >= 0 && re[e.to] >= 0) map[i] = k++; });
const E2 = edges.filter((_, i) => map[i] >= 0).map((e) => ({ ...e, from: re[e.from], to: re[e.to], ...(e.twin !== undefined ? { twin: map[e.twin] } : {}) }));

// ---- banned turns --------------------------------------------------------------
const inAt = new Map(), outAt = new Map(); const vias = new Set(restr.map((x) => osm(x.via)).filter((i) => i !== undefined && node[i] >= 0).map((i) => re[node[i]]));
edges.forEach((e, i) => { if (map[i] < 0) return; const a = re[e.from], b = re[e.to]; if (vias.has(a)) (outAt.get(a) ?? outAt.set(a, []).get(a)).push(i); if (vias.has(b)) (inAt.get(b) ?? inAt.set(b, []).get(b)).push(i); });
const bans = [];
for (const x of restr) {
  const i = osm(x.via); const v = i === undefined || node[i] < 0 ? -1 : re[node[i]]; if (v < 0) continue;
  for (const a of inAt.get(v) ?? []) if (x.from.includes(wayAtIn[a])) for (const b of outAt.get(v) ?? []) { const hit = x.to.includes(wayAtOut[b]); if (edges[a].twin === b) continue; if (x.only ? !hit && x.to.some((w) => (outAt.get(v) ?? []).some((o) => wayAtOut[o] === w)) : hit) bans.push([map[a], map[b]]); }
}
const { graph, geo } = encodeGraph({ nodes: N2, edges: E2, bans, meta: { date: mapDate, area: 'Illinois, Indiana and Ohio', built: new Date().toISOString().slice(0, 10), states: ['Illinois', 'Indiana', 'Ohio'] } });
writeFileSync(join(outDir, 'graph.bin'), graph); writeFileSync(join(outDir, 'geo.bin'), geo);
say(`${N2.length} junctions kept, ${bans.length} banned turns; graph.bin ${(graph.length / 1e6).toFixed(1)} MB, geo.bin ${(geo.length / 1e6).toFixed(1)} MB`);
