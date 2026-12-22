/**
 * Every route worth considering: the exact set where no other route is both
 * quicker and cheaper (the Pareto set), not a weighted blend. A blend can only
 * find routes on the outer edge of that set and misses, for example, the middle
 * route in 13 h/$100, 14 h/$60, 15 h/$0 when the budget is $60.
 *
 * A search label is (junction, time, tolls so far, ticket in hand, toll roads
 * without a price). One label replaces another only when it is at least as good
 * in all of them: a route over a road whose price nobody knows can never push
 * out a route whose price is known.
 */
import type { Graph } from './graph.js';
import { UNKNOWN, type Tariff } from './price.js';

export interface Ends { /** [junction, seconds/10 to reach it from the address] */ at: [number, number][] }
export interface Found { ds: number; cents: number; unknown: number; edges: number[] }
export interface Limits { maxCents?: number; maxDs?: number; /** Leave out every route over a road without a price. */ knownOnly?: boolean; maxLabels?: number }

/** A binary heap of numbered items with a number to sort by. */
export class Heap {
  private k = new Float64Array(1024); private v = new Uint32Array(1024); size = 0;
  push(key: number, val: number): void {
    if (this.size === this.k.length) { const k = new Float64Array(this.size * 2), v = new Uint32Array(this.size * 2); k.set(this.k); v.set(this.v); this.k = k; this.v = v; }
    let i = this.size++; const { k, v } = this;
    while (i > 0) { const p = (i - 1) >> 1; if (k[p]! <= key) break; k[i] = k[p]!; v[i] = v[p]!; i = p; }
    k[i] = key; v[i] = val;
  }
  top(): number { return this.k[0]!; }
  pop(): number {
    const { k, v } = this, out = v[0]!, n = --this.size; if (n > 0) { const key = k[n]!, val = v[n]!; let i = 0; for (;;) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && k[c + 1]! < k[c]!) c++; if (k[c]! >= key) break; k[i] = k[c]!; v[i] = v[c]!; i = c; } k[i] = key; v[i] = val; }
    return out;
  }
}

/** Shortest time (or least known toll) from every junction to the destination. */
export function toEnd(g: Graph, end: Ends, cost: (e: number) => number, limit = Infinity): Float64Array {
  const d = new Float64Array(g.n).fill(Infinity), h = new Heap();
  for (const [v, c] of end.at) if (c < d[v]!) { d[v] = c; h.push(c, v); }
  while (h.size) { const c = h.top(), v = h.pop(); if (c > d[v]!) continue; if (c > limit) break; for (let i = g.rfirst[v]!; i < g.rfirst[v + 1]!; i++) { const e = g.redge[i]!, x = cost(e); if (x === Infinity) continue; const u = g.from[e]!, nc = c + x; if (nc < d[u]!) { d[u] = nc; h.push(nc, u); } } }
  return d;
}

export function pareto(g: Graph, t: Tariff, start: Ends, end: Ends, lim: Limits = {}): { routes: Found[]; labels: number; complete: boolean } {
  const G = t.gates;
  const time = toEnd(g, end, (e) => g.ds[e]!);
  const s0 = Math.min(...start.at.map(([v, c]) => c + time[v]!)); if (!Number.isFinite(s0)) return { routes: [], labels: 0, complete: true };
  // The quickest route without any toll bounds the rest: nothing slower than it can be worth it.
  const paid = (e: number): boolean => g.unk[e]! > 0 || g.ev[e]! > 0;
  const free = toEnd(g, end, (e) => (paid(e) ? Infinity : g.ds[e]!));
  let cap = Math.min(...start.at.map(([v, c]) => c + free[v]!)); if (!Number.isFinite(cap)) cap = s0 * 3 + 36_000;
  cap = Math.min(cap, lim.maxDs ?? Infinity);
  // A lower bound for the tolls still to pay; a ticket is priced at its exit, so it adds nothing here.
  const toll = toEnd(g, end, (e) => { const v = g.ev[e]!; return v && t.mode[v] === 0 && t.flat[v]! > 0 ? t.flat[v]! : 0; });
  const maxC = lim.maxCents ?? Infinity, maxLabels = lim.maxLabels ?? 6_000_000;

  let size = 1 << 18, n = 0;
  let ds = new Int32Array(size), ct = new Int32Array(size), un = new Int32Array(size), via = new Int32Array(size), prev = new Int32Array(size), next = new Int32Array(size), tk = new Uint8Array(size), dead = new Uint8Array(size);
  const grow = (): void => { size *= 2; const more = <A extends Int32Array | Uint8Array>(a: A): A => { const b = new (a.constructor as new (n: number) => A)(size); b.set(a); return b; }; ds = more(ds); ct = more(ct); un = more(un); via = more(via); prev = more(prev); next = more(next); tk = more(tk); dead = more(dead); };
  const head = new Int32Array(g.n).fill(-1), heap = new Heap();
  const access = new Map(end.at); const done: { ds: number; cents: number; un: number; label: number }[] = [];
  const beaten = (d: number, c: number, u: number): boolean => { for (const r of done) if (r.ds <= d && r.cents <= c && (r.un & ~u) === 0) return true; return false; };
  const offer = (v: number, d: number, c: number, u: number, k: number, e: number, from: number): void => {
    const h = time[v]!; if (d + h > cap || c + toll[v]! > maxC || beaten(d + h, c + toll[v]!, u)) return;
    let last = -1;
    for (let i = head[v]!; i >= 0; i = next[i]!) {
      if (tk[i] === k) {
        if (ds[i]! <= d && ct[i]! <= c && (un[i]! & ~u) === 0) return;
        if (d <= ds[i]! && c <= ct[i]! && (u & ~un[i]!) === 0) { dead[i] = 1; if (last < 0) head[v] = next[i]!; else next[last] = next[i]!; continue; }
      }
      last = i;
    }
    if (n === size) grow();
    ds[n] = d; ct[n] = c; un[n] = u; tk[n] = k; via[n] = e; prev[n] = from; next[n] = head[v]!; head[v] = n; heap.push(d + h, n++);
  };
  for (const [v, c] of start.at) offer(v, c, 0, 0, 0, -1, -1);
  const nodeOf = (i: number): number => { if (via[i]! >= 0) return g.to[via[i]!]!; return startOf.get(i)!; };
  const startOf = new Map<number, number>(); for (let i = 0; i < n; i++) for (const [v] of start.at) for (let j = head[v]!; j >= 0; j = next[j]!) if (j === i) startOf.set(i, v);
  let complete = true;
  while (heap.size) {
    const i = heap.pop(); if (dead[i]) continue; if (n > maxLabels) { complete = false; break; }
    const v = nodeOf(i), d = ds[i]!, c = ct[i]!, u = un[i]!, k = tk[i]!;
    if (beaten(d + time[v]!, c + toll[v]!, u)) continue;
    const a = access.get(v);
    const uu = u | t.gateBit[k]!; // a ticket never handed in has no price
    if (a !== undefined && !beaten(d + a, c, uu)) {
      const r = { ds: d + a, cents: c, un: uu, label: i };
      if (r.ds <= cap) { for (let j = done.length - 1; j >= 0; j--) { const o = done[j]!; if (r.ds <= o.ds && r.cents <= o.cents && (r.un & ~o.un) === 0) done.splice(j, 1); } done.push(r); }
    }
    const back = via[i]! >= 0 ? g.twin[via[i]!]! : -1;
    for (let e = g.first[v]!; e < g.first[v + 1]!; e++) {
      if (e === back) continue;
      let nc = c, nu = u, nk = k; const x = g.ev[e]!, w = g.unk[e]!;
      if (w) nu |= t.unkBit[w]!;
      if (x) {
        const m = t.mode[x]!;
        if (m === 0) { if (t.flat[x] === UNKNOWN) nu |= t.evBit[x]!; else nc += t.flat[x]!; } else if (m === 1) { const w = t.gate[x]!; if (!k) nk = w; else if (t.gateBit[k] !== t.gateBit[w]) { nu |= t.gateBit[k]!; nk = w; } } else { const w = t.gate[x]!, p = k ? t.ticket[k * G + w]! : UNKNOWN; if (p === UNKNOWN) nu |= t.gateBit[k]! | t.gateBit[w]!; else nc += p; nk = 0; }
      }
      if (nu && lim.knownOnly) continue;
      offer(g.to[e]!, d + g.ds[e]!, nc, nu, nk, e, i);
    }
  }
  const routes = done.map((r) => { const edges: number[] = []; for (let i = r.label; i >= 0; i = prev[i]!) if (via[i]! >= 0) edges.push(via[i]!); return { ds: r.ds, cents: r.cents, unknown: r.un, edges: edges.reverse() }; });
  return { routes: routes.sort((a, b) => a.ds - b.ds || a.cents - b.cents), labels: n, complete };
}

/** Tolls and time of a given path, counted the same way as in the search. */
export interface Paid { key: string; cents: number | null; entry?: string }
export interface Followed { ds: number; m: number; cents: number; unknown: number; paid: Paid[]; /** Toll roads of the map without any price on this path. */ blind: string[] }
export function follow(g: Graph, t: Tariff, edges: number[]): Followed {
  let ds = 0, m = 0, cents = 0, unknown = 0, k = 0; const paid: Paid[] = [], blind = new Set<string>();
  const lost = (key: string): void => { unknown |= t.gateBit[k]!; paid.push({ key, cents: null, entry: t.gateKey[k]! }); };
  for (const e of edges) {
    ds += g.ds[e]!; m += g.m[e]!; const x = g.ev[e]!, w = g.unk[e]!; if (w) { unknown |= t.unkBit[w]!; blind.add(g.unknowns[w]!); }
    if (!x) continue; const key = g.events[x]!.key, mode = t.mode[x]!, gate = t.gate[x]!;
    if (mode === 0) { const c = t.flat[x]!; if (c === UNKNOWN) { unknown |= t.evBit[x]!; paid.push({ key, cents: null }); } else { cents += c; paid.push({ key, cents: c }); } } else if (mode === 1) {
      if (k && t.gateBit[k] !== t.gateBit[gate]) { lost(t.gateKey[k]!); k = 0; } if (!k) k = gate;
    } else { const c = k ? t.ticket[k * t.gates + gate]! : UNKNOWN; if (c === UNKNOWN) { unknown |= t.gateBit[k]! | t.gateBit[gate]!; paid.push({ key, cents: null, entry: t.gateKey[k]! }); } else { cents += c; paid.push({ key, cents: c, entry: t.gateKey[k]! }); } k = 0; }
  }
  if (k) lost(t.gateKey[k]!);
  return { ds, m, cents, unknown, paid, blind: [...blind] };
}
