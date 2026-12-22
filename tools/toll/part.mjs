/*
 * Step 3 of the toll-route build: one state's extract -> its roads as edges between junctions.
 *   node tools/toll/part.mjs <tolls.v8> <state.v8> <out part.v8>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { metres } from '../../dist/toll/graph.js';
import { road, timer } from './roads.mjs';

const [, , tollFile, file, out] = process.argv;
if (!out) { console.error('usage: part.mjs <tolls.v8> <state.v8> <out part.v8>'); process.exit(2); }
const say = timer(), T = deserialize(readFileSync(tollFile)), d = deserialize(readFileSync(file)), me = T.files.indexOf(file.split('/').at(-1));
if (me < 0) throw new Error(`${file} was not part of the toll step`);
const at = new Map(), lat = [], lon = []; for (let i = 0; i < d.ids.length; i++) if (d.lat6[i] !== 0x7fffffff) { at.set(d.ids[i], lat.length); lat.push(d.lat6[i] / 1e6); lon.push(d.lon6[i] / 1e6); }
const osm = (id) => at.get(id), N = lat.length, P = (i) => [lat[i], lon[i]]; const idOf = new Float64Array(N); for (const [id, i] of at) idOf[i] = id;
const signal = new Uint8Array(N); for (let i = 0; i < d.ctrl.length; i += 2) { const n = osm(d.ctrl[i]); if (n !== undefined) signal[n] = d.ctrl[i + 1]; }
const R = []; for (const w of d.ways) { const r = road(w, w.n.map(osm).filter((x) => x !== undefined)); if (r) R.push(r); } d.ways = null; const restr = d.restr;
const mine = (r) => (T.shared.get(r.id) ?? me) === me;
const segKey = (a, b) => a * N + b, ev = new Map(); for (const [a, b, key, mode] of T.events) { const x = osm(a), y = osm(b); if (x !== undefined && y !== undefined) ev.set(segKey(x, y), { a: x, b: y, key, mode }); }
const unkOf = (r) => T.unk.get(r.id);

// ---- junctions: where roads meet, end, turn or charge -----------------------
const use = new Uint8Array(N); // 1 seen once, 2+ junction
for (const r of R) r.n.forEach((n, i) => { use[n] = Math.min(9, use[n] + 1); });
const keep = new Uint8Array(N); const ends = new Map();
for (const r of R) { for (const n of r.n) if (use[n] > 1) keep[n] = 1; for (const n of [r.n[0], r.n.at(-1)]) { keep[n] = 1; const l = ends.get(n); if (l) l.push(r); else ends.set(n, [r]); } }
const locked = new Uint8Array(N); for (const x of restr) { const i = osm(x.via); if (i !== undefined) locked[i] = 1; } for (const e of ev.values()) locked[e.a] = locked[e.b] = 1; for (const id of T.locks) { const i = osm(id); if (i !== undefined) locked[i] = 1; }
// Two roads joined end to end with nothing else there, alike in every way that matters, are one road.
for (const [n, l] of ends) { if (locked[n] || use[n] !== 2 || l.length !== 2 || l[0] === l[1]) continue; const [a, b] = l; if (a.one === b.one && a.cls === b.cls && a.name === b.name && unkOf(a) === unkOf(b) && (!a.one || (a.n[0] === n) !== (b.n[0] === n))) keep[n] = 0; }
for (let i = 0; i < N; i++) if (locked[i] && use[i]) keep[i] = 1;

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
  if (done.has(h0) || !mine(h0.r) || (!keep[h0.n[0]] && !keep[h0.n.at(-1)])) continue;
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
const ids = new Float64Array(nodes.length); node.forEach((k, i) => { if (k >= 0) ids[k] = idOf[i]; });
writeFileSync(out, serialize({ ids, nodes, edges, wayAtOut, wayAtIn, restr, placed: [...ev.values()].filter((e) => e.used).map((e) => [idOf[e.a], idOf[e.b]]) }));
say(`${file.split('/').at(-1)}: ${nodes.length} junctions, ${edges.length} edges`);

