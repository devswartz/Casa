/**
 * What a toll point costs on a given day with a given way of paying. Prices come
 * from rates.json (tools/toll/rates.mjs), each with the dates it is good for.
 * No price for that day means UNKNOWN: never zero.
 */
import type { Graph } from './graph.js';

export type Payment = 'tag' | 'cash';
export interface Price { from: string; to: string; tag: number; cash: number; src: string }
export interface TicketTable { from: string; to: string; tag: Record<string, number | null>; cash: Record<string, number | null>; src: string }
export interface Rates {
  version: 1; read: string;
  sources: Record<string, { name: string; url: string }>;
  point: Record<string, { name: string; prices: Price[] }>;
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
  /** Per event of the graph: 0 flat, 1 in, 2 out. */
  mode: Uint8Array;
  /** Per event: cents of a flat toll, or UNKNOWN. */
  flat: Int32Array;
  /** Per event: the number of its interchange, from 1; 0 for a flat toll. */
  gate: Uint8Array;
  /** [entry gate * gates + exit gate] -> cents or UNKNOWN. */
  ticket: Int32Array;
  gates: number;
  gateKey: string[];
  /** The road a gate belongs to, and the bit of a toll point without a price: positions in `bits`. */
  bits: string[];
  /** Bit per event if its price is unknown today. */
  evBit: Int32Array;
  /** Bit per unknown toll road of the graph. */
  unkBit: Int32Array;
  ticketBit: number;
}
const FACILITY: Record<string, string> = { il: 'Illinois Tollway', sky: 'Chicago Skyway', oh: 'Ohio Turnpike' };
export const facilityOf = (key: string): string => FACILITY[key.split(':')[0]!] ?? key;

export function tariff(g: Graph, r: Rates, day: string, pay: Payment): Tariff {
  const E = g.events.length, bits = g.unknowns.slice(1);
  const bit = (name: string): number => { let i = bits.indexOf(name); if (i < 0) { i = bits.length; bits.push(name); } return 1 << Math.min(i, 30); };
  const gateKey = ['', ...new Set(g.events.flatMap((e) => (e && e.mode !== 'flat' ? [e.key] : [])))], G = gateKey.length;
  const t: Tariff = { mode: new Uint8Array(E), flat: new Int32Array(E), gate: new Uint8Array(E), ticket: new Int32Array(G * G).fill(UNKNOWN), gates: G, gateKey, bits, evBit: new Int32Array(E), unkBit: Int32Array.from(g.unknowns, (_, i) => (i ? 1 << (i - 1) : 0)), ticketBit: 0 };
  g.events.forEach((e, i) => {
    if (!e) return;
    t.mode[i] = e.mode === 'flat' ? 0 : e.mode === 'in' ? 1 : 2;
    if (e.mode === 'flat') { t.flat[i] = pointCents(r, e.key, day, pay); if (t.flat[i] === UNKNOWN) t.evBit[i] = bit(`${facilityOf(e.key)}: ${r.point[e.key]?.name ?? `toll point ${e.key.split(':')[1]}`}`); } else t.gate[i] = gateKey.indexOf(e.key);
  });
  for (let a = 1; a < G; a++) for (let b = 1; b < G; b++) t.ticket[a * G + b] = a === b ? UNKNOWN : ticketCents(r, gateKey[a]!, gateKey[b]!, day, pay);
  if (G > 1) t.ticketBit = bit(facilityOf(gateKey[1]!));
  return t;
}
