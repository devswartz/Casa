/*
 * Step 4 of the toll-route build: the parts of all states -> one road file.
 *   node tools/toll/build.mjs <out dir> <map date> <tolls.v8> "<Name>=<part.v8>" ...
 * Writes graph.bin and geo.bin. Needs `npm run build` first (it uses dist/toll/graph.js,
 * the same code the server reads them with).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { deserialize } from 'node:v8';
import { join } from 'node:path';
import { encodeGraph } from '../../dist/toll/graph.js';
import { timer } from './roads.mjs';

const [, , outDir, mapDate, tollFile, ...files] = process.argv;
if (!files.length) { console.error('usage: build.mjs <out dir> <map date> <tolls.v8> "<Name>=<part.v8>" ...'); process.exit(2); }
const say = timer(), T = deserialize(readFileSync(tollFile)), states = files.map((f) => f.split('=')[0]);

// ---- all states together: a junction both sides of a border have is one ----------
const nodes = [], edges = [], wayAtOut = [], wayAtIn = [], num = new Map(), restr = new Map(), placed = new Set();
for (const f of files) {
  const d = deserialize(readFileSync(f.slice(f.indexOf('=') + 1))), to = new Int32Array(d.ids.length), first = edges.length;
  d.ids.forEach((id, i) => { let k = num.get(id); if (k === undefined) { k = nodes.length; nodes.push(d.nodes[i]); num.set(id, k); } to[i] = k; });
  for (const e of d.edges) { e.from = to[e.from]; e.to = to[e.to]; if (e.twin !== undefined) e.twin += first; edges.push(e); }
  for (const w of d.wayAtOut) wayAtOut.push(w); for (const w of d.wayAtIn) wayAtIn.push(w);
  for (const x of d.restr) restr.set(`${x.via} ${x.from} ${x.to} ${x.only}`, x); for (const [a, b] of d.placed) placed.add(`${a} ${b}`);
}
for (const [a, b, key] of T.events) if (!placed.has(`${a} ${b}`)) throw new Error(`toll point ${key} between map points ${a} and ${b} was lost`);
say(`${nodes.length} junctions, ${edges.length} edges`);

// ---- only what can be reached from everywhere --------------------------------
const csr = (from, to) => { const f = new Uint32Array(nodes.length + 1); for (const e of edges) f[e[from] + 1]++; for (let i = 0; i < nodes.length; i++) f[i + 1] += f[i]; const nx = f.slice(), l = new Uint32Array(edges.length); edges.forEach((e) => { l[nx[e[from]]++] = e[to]; }); return { f, l }; };
const reach = (g, s) => { const seen = new Uint8Array(nodes.length); seen[s] = 1; const q = [s]; while (q.length) { const v = q.pop(); for (let i = g.f[v]; i < g.f[v + 1]; i++) if (!seen[g.l[i]]) { seen[g.l[i]] = 1; q.push(g.l[i]); } } return seen; };
const seed = edges.find((e) => e.cls === 6).from; const fw = reach(csr('from', 'to'), seed), bw = reach(csr('to', 'from'), seed);
const re = new Int32Array(nodes.length).fill(-1); const N2 = []; nodes.forEach((p, i) => { if (fw[i] && bw[i]) { re[i] = N2.length; N2.push(p); } });
const map = new Int32Array(edges.length).fill(-1); let k = 0; edges.forEach((e, i) => { if (re[e.from] >= 0 && re[e.to] >= 0) map[i] = k++; });
const E2 = edges.filter((_, i) => map[i] >= 0).map((e) => ({ ...e, from: re[e.from], to: re[e.to], ...(e.twin !== undefined ? { twin: map[e.twin] } : {}) }));

// ---- banned turns --------------------------------------------------------------
const inAt = new Map(), outAt = new Map(); const vias = new Set([...restr.values()].map((x) => num.get(x.via)).filter((i) => i !== undefined).map((i) => re[i]));
edges.forEach((e, i) => { if (map[i] < 0) return; const a = re[e.from], b = re[e.to]; if (vias.has(a)) (outAt.get(a) ?? outAt.set(a, []).get(a)).push(i); if (vias.has(b)) (inAt.get(b) ?? inAt.set(b, []).get(b)).push(i); });
const bans = [];
for (const x of restr.values()) {
  const i = num.get(x.via), v = i === undefined ? -1 : re[i]; if (v < 0) continue;
  for (const a of inAt.get(v) ?? []) if (x.from.includes(wayAtIn[a])) for (const b of outAt.get(v) ?? []) { const hit = x.to.includes(wayAtOut[b]); if (edges[a].twin === b) continue; if (x.only ? !hit && x.to.some((w) => (outAt.get(v) ?? []).some((o) => wayAtOut[o] === w)) : hit) bans.push([map[a], map[b]]); }
}
const { graph, geo } = encodeGraph({ nodes: N2, edges: E2, bans, meta: { date: mapDate, area: `${states.slice(0, -1).join(', ')} and ${states.at(-1)}`, built: new Date().toISOString().slice(0, 10), states } });
writeFileSync(join(outDir, 'graph.bin'), graph); writeFileSync(join(outDir, 'geo.bin'), geo);
say(`${N2.length} junctions kept, ${bans.length} banned turns; graph.bin ${(graph.length / 1e6).toFixed(1)} MB, geo.bin ${(geo.length / 1e6).toFixed(1)} MB`);
