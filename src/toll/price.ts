/**
 * What a toll point costs on a given day with a given way of paying. Prices come
 * from rates.json (tools/toll/rates.mjs), each with the dates it is good for.
 * No price for that day means UNKNOWN: never zero.
 */
import type { Graph } from './graph.js';

export type Payment = 'tag' | 'cash';
export interface Price { from: string; to: string; /** null: not published, or not taken here; it shows as unknown. */ tag: number | null; cash: number | null; src: string; /** What the driver has to know about this price, such as: it is the peak price. */ note?: Partial<Record<Payment, string>> }
export interface TicketTable { from: string; to: string; tag: Record<string, number | null>; cash: Record<string, number | null>; src: string; note?: Partial<Record<Payment, string>> }
export interface Rates {
  version: 2; read: string;
  sources: Record<string, { name: string; url: string }>;
  /** What the part of a price key before the colon stands for: `il` = Illinois Tollway. */
  roads: Record<string, string>;
  point: Record<string, { name: string; prices: Price[] }>;
  /** Roads priced by where you got on and off; `name` as in `roads`. */
  ticket: Record<string, { name: string; tables: TicketTable[] }>;
}
export const UNKNOWN = -1;

export function pointCents(r: Rates, key: string, day: string, pay: Payment): number {
  const p = r.point[key]?.prices.find((x) => x.from <= day && day <= x.to);
  const c = p?.[pay];
  return typeof c === 'number' && Number.isInteger(c) && c >= 0 ? c : UNKNOWN;
}
/** `key` names the road and the interchange: `oh:161`. A pair the table marks N/A is unknown. */
export function ticketCents(r: Rates, entry: string, exit: string, day: string, pay: Payment): number {
  const [road, a] = entry.split(':'), [road2, b] = exit.split(':'); if (road !== road2) return UNKNOWN;
  const c = r.ticket[road!]?.tables.find((x) => x.from <= day && day <= x.to)?.[pay][`${a}-${b}`];
  return typeof c === 'number' && Number.isInteger(c) && c >= 0 ? c : UNKNOWN;
}

/** Everything the search needs to know about tolls, looked up once per request. */
export interface Tariff {
  /** Per event of the graph: 0 flat, 1 in, 2 out, 3 end. */
  mode: Uint8Array;
  /** Per event: cents of a flat toll, or UNKNOWN. */
  flat: Int32Array;
  /** Per event: the number of its interchange, from 1; 0 for a flat toll and for an end. */
  gate: Uint8Array;
  /** [entry gate * gates + exit gate] -> cents or UNKNOWN. */
  ticket: Int32Array;
  gates: number;
  gateKey: string[];
  /** What the search keeps apart when it has no price: one bit each, the last one shared by all beyond 31. */
  bits: string[];
  /** Bit per event if its price is unknown today; for an end, of its road. */
  evBit: Int32Array;
  /** Bit per toll road of the graph that has no price at all. */
  unkBit: Int32Array;
  /** Per gate: the bit of its road, for a trip on it without a price. */
  gateBit: Int32Array;
}
const roadOf = (key: string): string => key.split(':')[0]!;
export const facilityOf = (r: Rates, key: string): string => r.roads[key] ?? r.roads[roadOf(key)] ?? key;
/** The name of a toll point: its road and its own, or just its own when that already names the road. */
export const pointName = (r: Rates, key: string): string => { const road = facilityOf(r, key), own = r.point[key]?.name ?? (key.includes(':') ? `toll point ${key.split(':')[1]}` : road); return own.startsWith(road) ? own : `${road}: ${own}`; };

export function tariff(g: Graph, r: Rates, day: string, pay: Payment): Tariff {
  const E = g.events.length, bits = g.unknowns.slice(1);
  const bit = (name: string): number => { let i = bits.indexOf(name); if (i < 0) { i = bits.length; bits.push(name); } return 1 << Math.min(i, 30); };
  const gateKey = ['', ...new Set(g.events.flatMap((e) => (e?.mode === 'in' || e?.mode === 'out' ? [e.key] : [])))], G = gateKey.length; if (G > 255) throw new Error('more than 254 places to get on or off a ticket road in one trip');
  const t: Tariff = { mode: new Uint8Array(E), flat: new Int32Array(E), gate: new Uint8Array(E), ticket: new Int32Array(G * G).fill(UNKNOWN), gates: G, gateKey, bits, evBit: new Int32Array(E), unkBit: Int32Array.from(g.unknowns, (_, i) => (i ? 1 << Math.min(i - 1, 30) : 0)), gateBit: new Int32Array(G) };
  g.events.forEach((e, i) => {
    if (!e) return;
    t.mode[i] = e.mode === 'flat' ? 0 : e.mode === 'in' ? 1 : e.mode === 'out' ? 2 : 3;
    if (e.mode === 'flat') { t.flat[i] = pointCents(r, e.key, day, pay); if (t.flat[i] === UNKNOWN) t.evBit[i] = bit(pointName(r, e.key)); } else if (e.mode === 'end') t.evBit[i] = bit(facilityOf(r, e.key)); else t.gate[i] = gateKey.indexOf(e.key);
  });
  for (let a = 1; a < G; a++) for (let b = 1; b < G; b++) t.ticket[a * G + b] = a === b ? UNKNOWN : ticketCents(r, gateKey[a]!, gateKey[b]!, day, pay);
  for (let a = 1; a < G; a++) t.gateBit[a] = bit(facilityOf(r, gateKey[a]!));
  return t;
}
