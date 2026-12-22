/**
 * The fewest route points that make Apple Maps or Google Maps drive a route.
 *
 * Between two stops a map app takes its own fastest way. We cannot ask it, so we
 * play it with our own roads: put the points in, take the fastest way from stop
 * to stop, and see whether the same roads and the same tolls come out. It has to
 * hold three times: with our speeds, with slower town roads and with slower
 * motorways, because the app's speeds are not ours. That makes "should follow" a
 * well-founded guess and never a promise.
 */
import { edgePoints, metres, LINK, TRUNK, type Graph } from './graph.js';
import { Heap, follow, type Ends } from './search.js';
import type { Tariff } from './price.js';

export type Follows = 'likely' | 'unsure' | 'no';
export interface Guide { stops: { lat: number; lon: number; road: string }[]; follows: Follows; /** Share of the route that comes out the same in the worst of the trials. */ share: number }

/** Time multipliers: town roads and highways, motorways and their ramps. */
const MODELS: [number, number][] = [[1, 1], [1.15, 1], [1, 1.1]];
const NOBODY = -1;
interface Tree { d: Float64Array; via: Int32Array }

function grow(g: Graph, m: number, seeds: [number, number][], back: boolean, limit: number): Tree {
  const [slow, fast] = MODELS[m]!; const d = new Float64Array(g.n).fill(Infinity), via = new Int32Array(g.n).fill(NOBODY), h = new Heap();
  for (const [v, c] of seeds) if (c < d[v]!) { d[v] = c; h.push(c, v); }
  while (h.size) {
    const c = h.top(), v = h.pop(); if (c > d[v]!) continue; if (c > limit) break;
    const a = back ? g.rfirst[v]! : g.first[v]!, b = back ? g.rfirst[v + 1]! : g.first[v + 1]!;
    for (let i = a; i < b; i++) { const e = back ? g.redge[i]! : i, u = back ? g.from[e]! : g.to[e]!, nc = c + g.ds[e]! * (g.cls[e]! >= LINK ? fast : slow); if (nc < d[u]!) { d[u] = nc; via[u] = e; h.push(nc, u); } }
  }
  return { d, via };
}
const walkBack = (g: Graph, t: Tree, v: number): number[] | null => { if (t.d[v] === Infinity) return null; const out: number[] = []; while (t.via[v]! >= 0) { out.push(t.via[v]!); v = g.from[t.via[v]!]!; } return out.reverse(); };
const walkOn = (g: Graph, t: Tree, v: number): number[] | null => { if (t.d[v] === Infinity) return null; const out: number[] = []; while (t.via[v]! >= 0) { out.push(t.via[v]!); v = g.to[t.via[v]!]!; } return out; };

/** One per trip: the ways out of the start and into the destination are the same for every route. */
export class Guider {
  private readonly out: Tree[]; private readonly home: Tree[];
  constructor(private readonly g: Graph, private readonly t: Tariff, start: Ends, end: Ends, longest: number) {
    this.out = MODELS.map((_, m) => grow(g, m, start.at, false, longest * 1.2)); this.home = MODELS.map((_, m) => grow(g, m, end.at, true, longest * 1.2));
  }

  /** Drive the route through these stops (places in `edges`) as an app would: how much is the same? 0 when the tolls differ. `trees[k]` are the ways out of stop k. */
  private trial(edges: number[], own: Set<number>, len: number, cents: number, unknown: number, m: number, stops: number[], trees: Tree[][]): number {
    const { g } = this, h = this.home[m]!; let path: number[] | null = [];
    if (!stops.length) { let best = -1, bd = Infinity; for (const [v, c] of this.starts()) if (c + h.d[v]! < bd) { bd = c + h.d[v]!; best = v; } path = best < 0 ? null : walkOn(g, h, best); } else {
      for (let k = 0; k < stops.length; k++) { const e = edges[stops[k]!]!, leg = walkBack(g, k ? trees[k - 1]![m]! : this.out[m]!, g.from[e]!); if (!leg) return 0; path.push(...leg, e); }
      const z = walkOn(g, h, g.to[edges[stops.at(-1)!]!]!); if (!z) return 0; path.push(...z);
    }
    if (!path) return 0; const f = follow(g, this.t, path); if (f.cents !== cents || f.unknown !== unknown) return 0;
    let same = 0; for (const e of new Set(path)) if (own.has(e)) same += g.m[e]!; return same / Math.max(len, f.m);
  }
  private starts(): [number, number][] { const o = this.out[0]!; return this.seeds ??= [...o.via.keys()].filter((v) => o.d[v] !== Infinity && o.via[v] === NOBODY).map((v) => [v, o.d[v]!]); }
  private seeds?: [number, number][];

  guide(edges: number[], most = 3): Guide {
    const { g } = this, own = new Set(edges), f = follow(g, this.t, edges), K = MODELS.length;
    const test = (stops: number[], trees: Tree[][] = []): { base: number; worst: number } => { let base = 0, worst = 1; for (let m = 0; m < K; m++) { const s = this.trial(edges, own, f.m, f.cents, f.unknown, m, stops, trees); if (!m) { base = s; if (s < 0.9) return { base, worst: 0 }; } worst = Math.min(worst, s); } return { base, worst }; };
    let best: { stops: number[]; base: number; worst: number } = { stops: [], ...test([]) };
    const good = (x: { worst: number }): boolean => x.worst >= 0.9;
    // A later answer with more points must really be better.
    const offer = (stops: number[], r: { base: number; worst: number }): void => { const level = (x: { base: number; worst: number }): number => (x.worst >= 0.9 ? 2 : x.base >= 0.9 ? 1 : 0); const a = level(r), b = level(best); if (a > b || (a === b && a > 0 && stops.length === best.stops.length && r.worst + r.base * 0.01 + 0.0001 * this.fitness(edges[stops[0]!]!) > best.worst + best.base * 0.01 + 0.0001 * this.fitness(edges[best.stops[0]!]!))) best = { stops, ...r }; };
    if (!good(best) && most > 0) for (const i of this.spots(edges, 0, edges.length - 1, 28)) offer([i], test([i]));
    // More points: each as far along as the app surely follows by itself, then every last point is tried.
    const stops: number[] = [], trees: Tree[][] = [];
    while (!good(best) && stops.length + 1 < most) {
      const last = stops.at(-1) ?? NOBODY, from = trees.at(-1) ?? this.out;
      const reach = MODELS.map((_, m) => { const o = from[m]!, [slow, fast] = MODELS[m]!; let at = o.d[g.from[edges[last + 1]!]!]!, r = last; for (let i = last + 1; i < edges.length; i++) { if (at > o.d[g.from[edges[i]!]!]! + 1) break; r = i; at += g.ds[edges[i]!]! * (g.cls[edges[i]!]! >= LINK ? fast : slow); } return r; });
      let next: number | undefined; for (const r of [Math.min(...reach), reach[0]!]) { const span = r - last; for (const part of [0.6, 0.2, 0]) next ??= this.spots(edges, last + 1 + Math.floor(span * part), Math.min(r, edges.length - 1), 1)[0]; }
      if (next === undefined) break;
      let left = 0; for (let j = next; j < edges.length; j++) left += g.ds[edges[j]!]!;
      stops.push(next); trees.push(MODELS.map((_, m) => grow(g, m, [[g.to[edges[next!]!]!, 0]], false, left * 1.15)));
      for (const j of this.spots(edges, next + 1, edges.length - 1, 24)) offer([...stops, j], test([...stops, j], trees));
    }
    return { stops: best.stops.map((i) => { const p = this.place(edges[i]!); return { lat: p[0], lon: p[1], road: g.names[g.name[edges[i]!]!]! }; }), follows: good(best) ? 'likely' : best.base >= 0.9 ? 'unsure' : 'no', share: good(best) ? best.worst : best.base };
  }
  /** Long stretches of big road make the clearest points; never on a ramp or a toll point. */
  private fitness(e: number): number { const { g } = this; if (g.cls[e] === LINK || g.ev[e]) return 0; return Math.min(g.m[e]!, 3000) * (g.cls[e]! > LINK ? 1.5 : g.cls[e] === TRUNK ? 1.2 : 1) / 4500; }
  private spots(edges: number[], from: number, to: number, count: number): number[] {
    const out = new Set<number>(); const total = to - from + 1; if (total <= 0) return []; const parts = Math.min(count, total);
    // The best stretch of each part, so that every part of the way gets its try.
    for (let p = 0; p < parts; p++) { let b = -1, bf = 0; for (let i = from + Math.floor((p * total) / parts); i < from + Math.floor(((p + 1) * total) / parts); i++) { const x = this.g.m[edges[i]!]! < 150 ? 0 : this.fitness(edges[i]!); if (x > bf) { bf = x; b = i; } } if (b >= 0) out.add(b); }
    return [...out];
  }
  /** The spot on this road furthest from any other road, so that an app cannot put the point on the wrong one. */
  private place(e: number): [number, number] {
    const { g } = this, line = edgePoints(g, e), len = line.slice(1).reduce((s, p, i) => s + metres(line[i]!, p), 0);
    const along = (want: number): [number, number] => { let d = 0; for (let i = 1; i < line.length; i++) { const a = line[i - 1]!, b = line[i]!, x = metres(a, b); if (d + x >= want) { const k = x ? (want - d) / x : 0; return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]; } d += x; } return line.at(-1)!; };
    const tries = [0.5, 0.4, 0.6, 0.3, 0.7].map((k) => along(len * k)); const c = tries[0]!, R = 0.03 + len / 111_195; const near: [number, number][][] = [];
    for (let i = 0; i < g.e; i++) { if (i === e || i === g.twin[e]) continue; const a = g.from[i]!, b = g.to[i]!, s = 0.01 + g.m[i]! / 111_195; if (Math.abs(g.lat[a]! / 1e6 - c[0]) > R + s || Math.abs(g.lon[a]! / 1e6 - c[1]) > (R + s) * 1.5) continue; if (Math.abs(g.lat[b]! / 1e6 - c[0]) > R + s) continue; near.push(edgePoints(g, i)); }
    const gap = (p: [number, number]): number => { let m = 60; for (const l of near) for (let i = 1; i < l.length; i++) { const a = l[i - 1]!, b = l[i]!, k = Math.cos((p[0] * Math.PI) / 180); const bx = (b[1] - a[1]) * k, by = b[0] - a[0], px = (p[1] - a[1]) * k, py = p[0] - a[0], q = Math.max(0, Math.min(1, (px * bx + py * by) / (bx * bx + by * by || 1))); m = Math.min(m, Math.hypot(px - bx * q, py - by * q) * 111_195); } return m; };
    let best = c, bg = gap(c); for (const p of tries.slice(1)) { const x = gap(p); if (x > bg + 5) { bg = x; best = p; } } return best;
  }
}
