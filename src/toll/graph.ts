/**
 * The compact road graph behind the "Toll route" page (docs/toll-route.md).
 *
 * The road file is cut into tiles of half a degree. A trip loads the big roads of the
 * tiles between its ends, and every road near the ends, as one graph of typed arrays: so
 * memory depends on the length of the trip and not on how many states the file covers.
 * Junctions are numbers, roads are directed edges sorted by the junction they
 * leave. A banned turn is stored as a copy of the junction without that turn, so
 * the search itself never has to know about turn restrictions.
 *
 * The same code writes the file (tools/toll/build.mjs) and reads it, and the
 * tests build small graphs with it.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

/** Road classes, smallest to largest; a link is the ramp of its class. */
export const CLASSES = ['unclassified', 'tertiary', 'secondary', 'primary', 'trunk', 'motorway_link', 'motorway'] as const;
export const LINK = 5;
export const TRUNK = 4;

/** What happens when a car drives over an edge with a toll point on it. */
export interface TollEvent {
  /** Price key in rates.json: `il:9`, `sky`, `oh:4`; for a ticket road the interchange, `oh:161`. */
  key: string;
  /** flat = pay here; in / out = enter or leave a road priced by where you got on and off; end = too far from that road to hand its ticket in. */
  mode: 'flat' | 'in' | 'out' | 'end';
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

/** What a tile holds: per junction, then per edge. `to`, `twin` and `name` count through the whole file. */
const NODE = [['lat', Int32Array], ['lon', Int32Array]] as const;
const EDGE = [
  ['to', Uint32Array], ['twin', Uint32Array], ['geoAt', Uint32Array], ['name', Uint32Array],
  ['ds', Uint16Array], ['m', Uint16Array], ['ev', Uint16Array], ['geoN', Uint16Array], ['unk', Uint16Array], ['cls', Uint8Array],
] as const;
type Arrays = { -readonly [K in (typeof NODE | typeof EDGE)[number] as K[0]]: InstanceType<K[1]> };
export const NONE = 0xffffffff;
const MAGIC = 0x4c4c4f54, FORMAT = 2;
/** Tiles per degree. */
const PER = 2;
/** Roads a long trip uses away from its ends; everything smaller is loaded near the ends only. */
const BIG = 2;

export interface Graph extends Arrays {
  n: number; e: number; first: Uint32Array;
  /** Edges by the junction they arrive at, and the junction each edge leaves. */
  rfirst: Uint32Array; redge: Uint32Array; from: Uint32Array;
  /** The name of an edge's road, '' when it has none. */
  nameOf(e: number): string;
  /** `n` points of the stored shapes from point `at` on: lat, lon, lat, lon ... in millionths. */
  shape(at: number, n: number): Int32Array;
  /** Index 0 means "none" in both. */
  events: (TollEvent | null)[];
  unknowns: string[];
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
  // Junctions tile by tile, in each tile those on a big road first; then the edges in the order of the junctions they leave.
  const small = new Uint8Array(n).fill(1); for (const x of E) { const s = input.edges[x.i]!; if (s.cls >= BIG || s.ev || s.unknown) small[x.from] = small[x.to] = 0; }
  const tile = Int32Array.from(lat, (la, i) => tileAt(la / 1e6, lon[i]! / 1e6));
  const byTile = Uint32Array.from({ length: n }, (_, i) => i).sort((a, b) => tile[a]! - tile[b]! || small[a]! - small[b]! || a - b);
  const now = new Uint32Array(n); byTile.forEach((old, i) => { now[old] = i; });
  for (const x of E) { x.from = now[x.from]!; x.to = now[x.to]!; }
  const order = Uint32Array.from({ length: e }, (_, i) => i).sort((a, b) => E[a]!.from - E[b]!.from || a - b);
  const place = new Uint32Array(input.edges.length); order.forEach((k, at) => { if (k < input.edges.length) place[k] = at; });
  const g = {
    lat: Int32Array.from(byTile, (i) => lat[i]!), lon: Int32Array.from(byTile, (i) => lon[i]!), first: new Uint32Array(n + 1), to: new Uint32Array(e), twin: new Uint32Array(e).fill(NONE), geoAt: new Uint32Array(e),
    ds: new Uint16Array(e), m: new Uint16Array(e), name: new Uint32Array(e), ev: new Uint16Array(e), geoN: new Uint16Array(e), cls: new Uint8Array(e), unk: new Uint16Array(e),
  };
  const table = (): { list: string[]; at: (s: string) => number } => { const m = new Map<string, number>([['', 0]]); const list = ['']; return { list, at: (s) => { let i = m.get(s); if (i === undefined) { i = list.length; list.push(s); m.set(s, i); } return i; } }; };
  const names = table(), events = table(), unknowns = table();
  const geo: number[] = []; const shape = new Map<number, number>();
  const put = (a: Uint16Array, at: number, v: number, what: string): void => { if (v < 0 || v > 0xffff) throw new Error(`${what} ${v} does not fit`); a[at] = v; };
  order.forEach((k, at) => {
    const x = E[k]!, s = input.edges[x.i]!;
    g.to[at] = x.to; g.cls[at] = s.cls; g.first[x.from + 1]!++;
    put(g.ds, at, Math.max(1, Math.round(s.ds)), 'travel time'); put(g.m, at, Math.round(s.m), 'length'); g.name[at] = names.at(s.name ?? ''); put(g.ev, at, events.at(s.ev ? `${s.ev.mode} ${s.ev.key}` : ''), 'toll point');
    put(g.unk, at, unknowns.at(s.unknown ?? ''), 'road without a price');
    if (s.twin !== undefined) g.twin[at] = place[s.twin]!;
    // geoAt counts points; the lowest bit says the shape is stored for the other direction.
    const other = s.twin !== undefined ? shape.get(s.twin) : undefined, own = shape.get(x.i); const pts = s.geo ?? [];
    put(g.geoN, at, pts.length, 'shape');
    if (own !== undefined) g.geoAt[at] = own * 2;
    else if (other !== undefined) g.geoAt[at] = other * 2 + 1;
    else { const start = geo.length / 2; shape.set(x.i, start); g.geoAt[at] = start * 2; for (const p of pts) geo.push(Math.round(p[0] * 1e6), Math.round(p[1] * 1e6)); }
  });
  for (let i = 0; i < n; i++) g.first[i + 1]! += g.first[i]!;
  // The names as one text with the place where each starts, so that nothing has to be parsed.
  const texts = names.list.map((s) => Buffer.from(s)), starts = new Uint32Array(texts.length + 1); texts.forEach((t, i) => { starts[i + 1] = starts[i]! + t.length; });
  const bytes = (a: ArrayBufferView): Buffer => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
  const pad = (b: Buffer): Buffer => (b.length % 8 ? Buffer.concat([b, Buffer.alloc(8 - (b.length % 8))]) : b);
  const parts: Buffer[] = [pad(bytes(starts)), pad(Buffer.concat(texts))], tiles: number[][] = []; let at = parts[0]!.length + parts[1]!.length;
  for (let a = 0; a < n;) {
    const id = tile[byTile[a]!]!; let b = a, big = 0; while (b < n && tile[byTile[b]!] === id) { if (!small[byTile[b]!]) big++; b++; }
    const ea = g.first[a]!, eb = g.first[b]!; const block = [pad(bytes(g.first.slice(a, b + 1).map((x) => x - ea))), ...NODE.map(([k]) => pad(bytes(g[k].subarray(a, b)))), ...EDGE.map(([k]) => pad(bytes(g[k].subarray(ea, eb))))];
    const size = block.reduce((s, x) => s + x.length, 0); tiles.push([id, a, b - a, big, ea, eb - ea, at, size]); parts.push(...block); at += size; a = b;
  }
  const words = JSON.stringify({ n, e, names: names.list.length, text: starts.at(-1), tiles, events: events.list, unknowns: unknowns.list, meta: input.meta ?? {} });
  const head = Buffer.from(words + ' '.repeat(7 - ((Buffer.byteLength(words) + 7) % 8)));
  const size = Buffer.alloc(16); size.writeUInt32LE(MAGIC, 0); size.writeUInt32LE(FORMAT, 4); size.writeUInt32LE(head.length, 8);
  return { graph: Buffer.concat([size, head, ...parts]), geo: Buffer.from(Int32Array.from(geo).buffer) };
}

const tileAt = (la: number, lo: number): number => Math.floor((la + 90) * PER) * 1000 + Math.floor((lo + 180) * PER);
/** Part of a file, or of a buffer in the tests, in memory of its own (typed arrays need an aligned start). */
type Read = (at: number, bytes: number) => ArrayBuffer;
const fromBuffer = (b: Buffer): Read => (at, bytes) => { if (at + bytes > b.length) throw new Error('the road file is cut short'); return new Uint8Array(b.subarray(at, at + bytes)).buffer; };
const fromFile = (fd: number): Read => (at, bytes) => { const b = new Uint8Array(bytes); for (let got = 0; got < bytes;) { const k = readSync(fd, b, got, bytes - got, at + got); if (!k) throw new Error('the road file is cut short'); got += k; } return b.buffer; };

interface Tile { id: number; a: number; n: number; big: number; ea: number; e: number; at: number; size: number }
export type Detail = 'all' | 'big' | null;

interface Head { names: number; text: number; tiles: number[][]; events: string[]; unknowns: string[]; meta: Record<string, unknown> }
function readHead(read: Read): { head: Head; size: number } {
  const s = new Uint32Array(read(0, 16)); if (s[0] !== MAGIC) throw new Error('this is not a toll-route road file'); if (s[1] !== FORMAT) throw new Error(`road file format ${s[1]} is not known here (this version reads ${FORMAT})`);
  return { head: JSON.parse(Buffer.from(read(16, s[2]!)).toString()) as Head, size: 16 + s[2]! };
}
/** What the road file says about itself, such as the states it covers. */
export function metaOf(graphFile: string): Record<string, unknown> { const fd = openSync(graphFile, 'r'); try { return readHead(fromFile(fd)).head.meta; } finally { closeSync(fd); } }

/** The road file, opened: only its list of tiles and the road names stay in memory. */
export class Roads {
  readonly meta: Record<string, unknown>;
  private readonly tiles: Tile[]; private readonly names: Uint32Array; private readonly text: Buffer; private readonly base: number;
  private readonly events: string[]; private readonly unknowns: string[];
  private last: { key: string; g: Graph } | null = null;
  constructor(private readonly read: Read, private readonly shapes: Read, private readonly shut: () => void = () => {}) {
    const { head: h, size } = readHead(read); this.base = size; this.meta = h.meta; this.events = h.events; this.unknowns = h.unknowns;
    this.tiles = h.tiles.map(([id, a, n, big, ea, e, at, size]) => ({ id: id!, a: a!, n: n!, big: big!, ea: ea!, e: e!, at: at!, size: size! }));
    const N = 4 * (h.names + 1); this.names = new Uint32Array(read(this.base, N)); this.text = Buffer.from(read(this.base + Math.ceil(N / 8) * 8, h.text));
  }
  static open(graphFile: string, geoFile: string): Roads {
    const a = openSync(graphFile, 'r'); let b: number; try { b = openSync(geoFile, 'r'); if (fstatSync(b).size % 8) throw new Error('the road shapes file is cut short'); } catch (e) { closeSync(a); throw e; }
    return new Roads(fromFile(a), fromFile(b), () => { closeSync(a); closeSync(b); });
  }
  static of(graph: Buffer, geo: Buffer): Roads { return new Roads(fromBuffer(graph), fromBuffer(geo)); }
  close(): void { this.shut(); }

  /** One graph of the tiles that `detail` asks for, by the middle of the tile. The last one is kept: a changed preference asks for the same. */
  load(detail: (lat: number, lon: number) => Detail): Graph {
    const pick = this.tiles.map((t) => detail((Math.floor(t.id / 1000) + 0.5) / PER - 90, ((t.id % 1000) + 0.5) / PER - 180));
    const key = pick.map((p) => (p === 'all' ? 2 : p ? 1 : 0)).join(''); if (this.last?.key !== key) { this.last = null; this.last = { key, g: this.join(pick) }; }
    return this.last.g;
  }
  private join(pick: Detail[]): Graph {
    const T = this.tiles, K = T.length, put = new Int32Array(K).fill(-1), own: ({ first: Uint32Array; edge: Int32Array } & Arrays)[] = []; let n = 0, most = 0;
    for (let i = 0; i < K; i++) {
      if (!pick[i]) continue; const t = T[i]!, buf = this.read(this.base + t.at, t.size); let at = 0;
      const take = <A>(C: new (b: ArrayBuffer, at: number, n: number) => A, size: number, count: number): A => { const a = new C(buf, at, count); at += Math.ceil((size * count) / 8) * 8; return a; };
      const o: Record<string, unknown> = { first: take(Uint32Array, 4, t.n + 1), edge: new Int32Array(t.e).fill(-1) };
      for (const [k, C] of NODE) o[k] = take(C as Int32ArrayConstructor, C.BYTES_PER_ELEMENT, t.n); for (const [k, C] of EDGE) o[k] = take(C as Uint32ArrayConstructor, C.BYTES_PER_ELEMENT, t.e);
      own[i] = o as unknown as (typeof own)[number]; put[i] = n; n += pick[i] === 'all' ? t.n : t.big; most += t.e;
    }
    const tileOf = (v: number): number => { let a = 0, b = K - 1; while (a < b) { const c = (a + b + 1) >> 1; if (T[c]!.a <= v) a = c; else b = c - 1; } return a; };
    const edgeTile = (x: number): number => { let a = 0, b = K - 1; while (a < b) { const c = (a + b + 1) >> 1; if (T[c]!.ea <= x) a = c; else b = c - 1; } return a; };
    const g = { n, e: 0, first: new Uint32Array(n + 1) } as Graph; const wide = g as unknown as Record<string, Int32Array>;
    for (const [k, C] of NODE) wide[k] = new C(n); for (const [k, C] of EDGE) wide[k] = new C(most) as unknown as Int32Array;
    // Toll points and roads without a price get small numbers of their own in every trip.
    const few = (list: string[]): { list: string[]; at: (i: number) => number } => { const m = new Map([[0, 0]]), out = ['']; return { list: out, at: (i) => { let k = m.get(i); if (k === undefined) { k = out.length; out.push(list[i]!); m.set(i, k); } return k; } }; };
    const events = few(this.events), unknowns = few(this.unknowns); let e = 0;
    for (let i = 0; i < K; i++) {
      const t = own[i]; if (!t) continue; const all = pick[i] === 'all', count = all ? T[i]!.n : T[i]!.big, A = T[i]!.a, B = A + T[i]!.n;
      for (let v = 0; v < count; v++) {
        const me = put[i]! + v; g.lat[me] = t.lat[v]!; g.lon[me] = t.lon[v]!;
        for (let x = t.first[v]!; x < t.first[v + 1]!; x++) {
          const small = t.cls[x]! < BIG && !t.ev[x] && !t.unk[x]; if (small && !all) continue;
          const to = t.to[x]!, j = to >= A && to < B ? i : tileOf(to); if (!pick[j] || (small && pick[j] !== 'all')) continue;
          g.to[e] = put[j]! + to - T[j]!.a; g.twin[e] = t.twin[x]!; g.geoAt[e] = t.geoAt[x]!; g.name[e] = t.name[x]!; g.ds[e] = t.ds[x]!; g.m[e] = t.m[x]!; g.geoN[e] = t.geoN[x]!; g.cls[e] = t.cls[x]!;
          g.ev[e] = events.at(t.ev[x]!); g.unk[e] = unknowns.at(t.unk[x]!); t.edge[x] = e++;
        }
        g.first[me + 1] = e;
      }
    }
    for (let x = 0; x < e; x++) { const w = g.twin[x]!; if (w === NONE) continue; const j = edgeTile(w), k = own[j]?.edge[w - T[j]!.ea] ?? -1; g.twin[x] = k < 0 ? NONE : k; }
    g.e = e; for (const [k] of EDGE) wide[k] = wide[k]!.slice(0, e);
    g.from = new Uint32Array(e); for (let v = 0; v < n; v++) for (let i = g.first[v]!; i < g.first[v + 1]!; i++) g.from[i] = v;
    g.rfirst = new Uint32Array(n + 1); for (let i = 0; i < e; i++) g.rfirst[g.to[i]! + 1]!++;
    for (let i = 0; i < n; i++) g.rfirst[i + 1]! += g.rfirst[i]!;
    const next = g.rfirst.slice(); g.redge = new Uint32Array(e); for (let i = 0; i < e; i++) g.redge[next[g.to[i]!]!++] = i;
    g.events = events.list.map((s) => { const [mode, key] = s.split(' '); return s ? { mode: mode as TollEvent['mode'], key: key! } : null; }); g.unknowns = unknowns.list; g.meta = this.meta;
    g.nameOf = (x) => { const i = g.name[x]!; return this.text.toString('utf8', this.names[i]!, this.names[i + 1]!); };
    g.shape = (at, count) => new Int32Array(this.shapes(at * 8, count * 8));
    return g;
  }
}
/** Every road of a small file, for the tests. */
export const decodeGraph = (graph: Buffer, geo: Buffer): Graph => Roads.of(graph, geo).load(() => 'all');

/** The points of an edge in the direction of travel, both ends included. */
export function edgePoints(g: Graph, e: number): [number, number][] {
  const p = (la: number, lo: number): [number, number] => [la / 1e6, lo / 1e6];
  const out: [number, number][] = []; const start = g.geoAt[e]! >>> 1, back = g.geoAt[e]! & 1, n = g.geoN[e]!;
  if (n) { const geo = g.shape(start, n); for (let i = 0; i < n; i++) { const k = 2 * (back ? n - 1 - i : i); out.push(p(geo[k]!, geo[k + 1]!)); } }
  return [p(g.lat[g.from[e]!]!, g.lon[g.from[e]!]!), ...out, p(g.lat[g.to[e]!]!, g.lon[g.to[e]!]!)];
}
export function metres(a: readonly [number, number], b: readonly [number, number]): number {
  const k = Math.PI / 180, y = (b[0] - a[0]) * 111_195, x = (b[1] - a[1]) * 111_195 * Math.cos(((a[0] + b[0]) / 2) * k);
  return Math.hypot(x, y);
}
