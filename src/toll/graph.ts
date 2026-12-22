/**
 * The compact road graph behind the "Toll route" page (docs/toll-route.md).
 *
 * One file of typed arrays, read once and used in place: no parsing, no objects.
 * Junctions are numbers, roads are directed edges sorted by the junction they
 * leave. A banned turn is stored as a copy of the junction without that turn, so
 * the search itself never has to know about turn restrictions.
 *
 * The same code writes the file (tools/toll/build.mjs) and reads it, and the
 * tests build small graphs with it.
 */
import { readFileSync } from 'node:fs';

/** Road classes, smallest to largest; a link is the ramp of its class. */
export const CLASSES = ['unclassified', 'tertiary', 'secondary', 'primary', 'trunk', 'motorway_link', 'motorway'] as const;
export const LINK = 5;
export const TRUNK = 4;

/** What happens when a car drives over an edge with a toll point on it. */
export interface TollEvent {
  /** Price key in rates.json: `il:9`, `sky`, `oh:4`; for a ticket road the interchange, `oh:161`. */
  key: string;
  /** flat = pay here; in / out = enter or leave a road priced by where you got on and off. */
  mode: 'flat' | 'in' | 'out';
}
export interface EdgeInput {
  from: number; to: number;
  /** Tenths of a second, and metres. */
  ds: number; m: number; cls: number; name?: string;
  ev?: TollEvent;
  /** A toll is charged here but nobody has a verified price: the name to show. */
  unknown?: string;
  /** Points between the two ends, in the direction of travel. */
  geo?: [number, number][];
  /** Position in the input of the same road the other way round. */
  twin?: number;
}
export interface GraphInput {
  nodes: [number, number][];
  edges: EdgeInput[];
  /** Turns that are not allowed: [edge in, edge out], positions in `edges`. */
  bans?: [number, number][];
  meta?: Record<string, unknown>;
}

const ARRAYS = [
  ['lat', Int32Array], ['lon', Int32Array], ['first', Uint32Array], ['to', Uint32Array], ['twin', Uint32Array], ['geoAt', Uint32Array],
  ['ds', Uint16Array], ['m', Uint16Array], ['name', Uint16Array], ['ev', Uint16Array], ['geoN', Uint16Array], ['cls', Uint8Array], ['unk', Uint8Array],
] as const;
export const NONE = 0xffffffff;

export interface Graph {
  n: number; e: number;
  lat: Int32Array; lon: Int32Array; first: Uint32Array; to: Uint32Array; twin: Uint32Array; geoAt: Uint32Array;
  ds: Uint16Array; m: Uint16Array; name: Uint16Array; ev: Uint16Array; geoN: Uint16Array; cls: Uint8Array; unk: Uint8Array;
  /** Edges by the junction they arrive at, and the junction each edge leaves. */
  rfirst: Uint32Array; redge: Uint32Array; from: Uint32Array;
  names: string[];
  /** Index 0 means "none" in both. */
  events: (TollEvent | null)[];
  unknowns: string[];
  geo: Int32Array;
  meta: Record<string, unknown>;
}

/** Build the two files: the graph, and the shapes of the roads between junctions. */
export function encodeGraph(input: GraphInput): { graph: Buffer; geo: Buffer } {
  const lat = input.nodes.map((p) => Math.round(p[0] * 1e6)), lon = input.nodes.map((p) => Math.round(p[1] * 1e6));
  interface E { i: number; from: number; to: number; copy: number }
  const E: E[] = input.edges.map((x, i) => ({ i, from: x.from, to: x.to, copy: i }));
  const outOf = new Map<number, number[]>();
  if (input.bans?.length) {
    // Group the bans by the edge that arrives; edges with the same set share a copy.
    const by = new Map<number, Set<number>>();
    for (const [a, b] of input.bans) { let s = by.get(a); if (!s) by.set(a, (s = new Set())); s.add(b); }
    const at = new Set([...by.keys()].map((a) => input.edges[a]!.to));
    input.edges.forEach((x, i) => { if (at.has(x.from)) { const l = outOf.get(x.from); if (l) l.push(i); else outOf.set(x.from, [i]); } });
    const made = new Map<string, number>();
    for (const [a, set] of by) {
      const v = input.edges[a]!.to; const banned = (outOf.get(v) ?? []).filter((o) => set.has(o)).sort((x, y) => x - y);
      if (!banned.length) continue;
      const key = `${v}|${banned.join()}`; let copy = made.get(key);
      if (copy === undefined) {
        copy = lat.length; lat.push(lat[v]!); lon.push(lon[v]!); made.set(key, copy);
        for (const o of outOf.get(v)!) if (!set.has(o)) E.push({ i: o, from: copy, to: -1, copy: o });
      }
      E[a]!.to = copy;
    }
    // A copied edge goes where its original goes (which may itself be a copy by now).
    for (const x of E) if (x.to < 0) x.to = E[x.copy]!.to;
  }
  const n = lat.length, e = E.length;
  const order = [...E.keys()].sort((a, b) => E[a]!.from - E[b]!.from || a - b);
  const place = new Uint32Array(input.edges.length); order.forEach((k, at) => { if (k < input.edges.length) place[k] = at; });
  const g = {
    lat: Int32Array.from(lat), lon: Int32Array.from(lon), first: new Uint32Array(n + 1), to: new Uint32Array(e), twin: new Uint32Array(e).fill(NONE), geoAt: new Uint32Array(e),
    ds: new Uint16Array(e), m: new Uint16Array(e), name: new Uint16Array(e), ev: new Uint16Array(e), geoN: new Uint16Array(e), cls: new Uint8Array(e), unk: new Uint8Array(e),
  };
  const table = (): { list: string[]; at: (s: string) => number } => { const m = new Map<string, number>([['', 0]]); const list = ['']; return { list, at: (s) => { let i = m.get(s); if (i === undefined) { i = list.length; list.push(s); m.set(s, i); } return i; } }; };
  const names = table(), events = table(), unknowns = table();
  const geo: number[] = []; const shape = new Map<number, number>();
  const put = (a: Uint16Array, at: number, v: number, what: string): void => { if (v < 0 || v > 0xffff) throw new Error(`${what} ${v} does not fit`); a[at] = v; };
  order.forEach((k, at) => {
    const x = E[k]!, s = input.edges[x.i]!;
    g.to[at] = x.to; g.cls[at] = s.cls; g.first[x.from + 1]!++;
    put(g.ds, at, Math.max(1, Math.round(s.ds)), 'travel time'); put(g.m, at, Math.round(s.m), 'length'); put(g.name, at, names.at(s.name ?? ''), 'road name'); put(g.ev, at, events.at(s.ev ? `${s.ev.mode} ${s.ev.key}` : ''), 'toll point');
    g.unk[at] = unknowns.at(s.unknown ?? '');
    if (s.twin !== undefined) g.twin[at] = place[s.twin]!;
    // geoAt counts points; the lowest bit says the shape is stored for the other direction.
    const other = s.twin !== undefined ? shape.get(s.twin) : undefined, own = shape.get(x.i); const pts = s.geo ?? [];
    put(g.geoN, at, pts.length, 'shape');
    if (own !== undefined) g.geoAt[at] = own * 2;
    else if (other !== undefined) g.geoAt[at] = other * 2 + 1;
    else { const start = geo.length / 2; shape.set(x.i, start); g.geoAt[at] = start * 2; for (const p of pts) geo.push(Math.round(p[0] * 1e6), Math.round(p[1] * 1e6)); }
  });
  if (unknowns.list.length > 31) throw new Error('more than 30 toll roads without a price: the search keeps them in one number');
  for (let i = 0; i < n; i++) g.first[i + 1]! += g.first[i]!;
  const head = Buffer.from(JSON.stringify({ format: 1, n, e, names: names.list, events: events.list, unknowns: unknowns.list, meta: input.meta ?? {} }));
  const size = Buffer.alloc(8); size.writeUInt32LE(0x4c4c4f54, 0); size.writeUInt32LE(head.length, 4);
  const pad = (b: Buffer): Buffer => (b.length % 8 ? Buffer.concat([b, Buffer.alloc(8 - (b.length % 8))]) : b);
  return { graph: Buffer.concat([size, pad(head), ...ARRAYS.map(([k]) => pad(Buffer.from(g[k].buffer)))]), geo: Buffer.from(Int32Array.from(geo).buffer) };
}

export function decodeGraph(file: Buffer, shapes: Buffer): Graph {
  // Typed arrays need an aligned start, which a small Buffer from the pool may not have.
  const own = (b: Buffer): ArrayBuffer => (b.byteOffset % 8 === 0 ? b.buffer as ArrayBuffer : new Uint8Array(b).buffer);
  const buf = own(file), base = buf === file.buffer ? file.byteOffset : 0;
  if (file.length < 8 || file.readUInt32LE(0) !== 0x4c4c4f54) throw new Error('this is not a toll-route road file');
  const len = file.readUInt32LE(4); const h = JSON.parse(file.toString('utf8', 8, 8 + len)) as { format: number; n: number; e: number; names: string[]; events: string[]; unknowns: string[]; meta: Record<string, unknown> };
  if (h.format !== 1) throw new Error(`road file format ${h.format} is not known here`);
  let at = 8 + Math.ceil(len / 8) * 8; const a: Record<string, unknown> = {};
  for (const [k, T] of ARRAYS) {
    const count = k === 'lat' || k === 'lon' ? h.n : k === 'first' ? h.n + 1 : h.e; const bytes = count * T.BYTES_PER_ELEMENT;
    if (at + bytes > file.length) throw new Error('the road file is cut short');
    a[k] = new T(buf, base + at, count); at += Math.ceil(bytes / 8) * 8;
  }
  const g = a as unknown as Graph; g.n = h.n; g.e = h.e; g.names = h.names; g.unknowns = h.unknowns; g.meta = h.meta;
  g.events = h.events.map((s) => { const [mode, key] = s.split(' '); return s ? { mode: mode as TollEvent['mode'], key: key! } : null; });
  const gb = own(shapes); g.geo = new Int32Array(gb, gb === shapes.buffer ? shapes.byteOffset : 0, shapes.length >> 2);
  g.from = new Uint32Array(g.e); for (let v = 0; v < g.n; v++) for (let i = g.first[v]!; i < g.first[v + 1]!; i++) g.from[i] = v;
  g.rfirst = new Uint32Array(g.n + 1); for (let i = 0; i < g.e; i++) g.rfirst[g.to[i]! + 1]!++;
  for (let i = 0; i < g.n; i++) g.rfirst[i + 1]! += g.rfirst[i]!;
  const next = g.rfirst.slice(); g.redge = new Uint32Array(g.e); for (let i = 0; i < g.e; i++) g.redge[next[g.to[i]!]!++] = i;
  return g;
}
export const loadGraph = (graphFile: string, geoFile: string): Graph => decodeGraph(readFileSync(graphFile), readFileSync(geoFile));

/** The points of an edge in the direction of travel, both ends included. */
export function edgePoints(g: Graph, e: number): [number, number][] {
  const p = (la: number, lo: number): [number, number] => [la / 1e6, lo / 1e6];
  const out: [number, number][] = []; const start = g.geoAt[e]! >>> 1, back = g.geoAt[e]! & 1, n = g.geoN[e]!;
  for (let i = 0; i < n; i++) { const k = 2 * (start + (back ? n - 1 - i : i)); out.push(p(g.geo[k]!, g.geo[k + 1]!)); }
  return [p(g.lat[g.from[e]!]!, g.lon[g.from[e]!]!), ...out, p(g.lat[g.to[e]!]!, g.lon[g.to[e]!]!)];
}
export function metres(a: readonly [number, number], b: readonly [number, number]): number {
  const k = Math.PI / 180, y = (b[0] - a[0]) * 111_195, x = (b[1] - a[1]) * 111_195 * Math.cos(((a[0] + b[0]) / 2) * k);
  return Math.hypot(x, y);
}
