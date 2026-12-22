/** One question ("from here to there, on this day, for this person"), answered from the road graph. */
import { TRUNK, metres, type Graph } from './graph.js';
import { facilityOf, tariff, type Rates } from './price.js';
import { follow, pareto, type Ends } from './search.js';
import { fit, rank, shortlist, type Fit, type Option, type Prefs } from './rank.js';
import { Guider, type Follows } from './waypoints.js';
import { appleLink, googleLink, type Point } from './links.js';

export interface Ask { from: Point; to: Point; day: string; prefs: Prefs }
export interface RouteOut extends Option {
  miles: number; fit: Fit; roads: string[];
  tolls: { name: string; cents: number | null }[];
  /** Against the fastest route with a known price: minutes longer, cents of toll and fuel less. */
  slower: number | null; saves: number | null;
  /** Only for a route with an unknown toll: it beats the pick when that toll is below this, in cents. */
  worthBelow: number | null;
  points: { lat: number; lon: number; road: string }[]; follows: Follows; share: number;
  apple: string; google: string; tags: ('pick' | 'fastest' | 'cheapest')[];
}
export interface Answer { routes: RouteOut[]; found: number; complete: boolean; notes: string[]; sources: { name: string; url: string }[]; mapDate: string }
export class TollError extends Error { constructor(readonly status: number, message: string) { super(message); } }

const WALK = 11.2; // metres a second on the small streets that are not in the graph (25 mph)
/** The nearest junctions a car can start from or arrive at; never on a motorway or a ramp. */
export function snap(g: Graph, p: Point): Ends {
  const k = Math.cos((p[0] * Math.PI) / 180), near: [number, number][] = [];
  for (let v = 0; v < g.n; v++) {
    const y = (g.lat[v]! / 1e6 - p[0]) * 111_195; if (y > 4000 || y < -4000) continue; const x = (g.lon[v]! / 1e6 - p[1]) * 111_195 * k; const d = Math.hypot(x, y); if (d > 4000) continue;
    let ok = false; for (let e = g.first[v]!; e < g.first[v + 1]! && !ok; e++) ok = g.cls[e]! < TRUNK; for (let i = g.rfirst[v]!; i < g.rfirst[v + 1]! && !ok; i++) ok = g.cls[g.redge[i]!]! < TRUNK; if (ok) near.push([v, d]);
  }
  near.sort((a, b) => a[1] - b[1]); const seen = new Set<number>(), at: [number, number][] = [];
  for (const [v, d] of near) { if (!seen.has(Math.round(d)) && seen.size >= 5) break; if (d > near[0]![1] * 2 + 400) break; seen.add(Math.round(d)); at.push([v, Math.round((d * 1.25 * 10) / WALK)]); }
  return { at };
}

export function answer(g: Graph, rates: Rates, q: Ask): Answer {
  const { prefs } = q; const area = String(g.meta['area'] ?? 'Illinois, Indiana and Ohio');
  const start = snap(g, q.from), end = snap(g, q.to);
  if (!start.at.length || !end.at.length) throw new TollError(422, `The ${start.at.length ? 'destination' : 'start'} is outside the area covered (${area}).`);
  if (metres(q.from, q.to) < 300) throw new TollError(422, 'The start and the destination are the same place.');
  const t = tariff(g, rates, q.day, prefs.pay); const r = pareto(g, t, start, end);
  if (!r.routes.length) throw new TollError(422, 'No way was found between these two places.');
  const names = (bits: number): string[] => t.bits.filter((_, i) => (bits >> Math.min(i, 30)) & 1);
  const all = r.routes.map((x) => { const f = follow(g, t, x.edges); const miles = f.m / 1609.344; return { x, f, miles, o: { minutes: x.ds / 600, cents: x.cents, unknown: names(x.unknown), fuelCents: Math.round((miles / prefs.mpg) * prefs.gas * 100) } satisfies Option }; });
  const list = all.map((a) => a.o), ranking = rank(list, prefs), show = shortlist(list, ranking);
  const guider = new Guider(g, t, start, end, Math.max(...show.map((i) => all[i]!.x.ds)));
  const fast = ranking.fastest === null ? null : all[ranking.fastest]!; const best = ranking.pick === null ? null : all[ranking.pick]!;
  const money = (o: Option): number => o.cents + o.fuelCents, time = (o: Option): number => (o.minutes / 60) * prefs.hourValue * 100;
  const routes = show.map((i): RouteOut => {
    const { x, f, miles, o } = all[i]!, known = !o.unknown.length; const guide = guider.guide(x.edges); const via = guide.stops.map((s): Point => [s.lat, s.lon]);
    return {
      ...o, miles, fit: fit(o, prefs), roads: roadsOf(g, x.edges),
      tolls: f.paid.map((p) => ({ name: p.entry !== undefined ? `Ohio Turnpike${p.cents === null ? '' : `, exit ${p.entry.split(':')[1]} to ${p.key.split(':')[1]}`}` : [facilityOf(p.key), rates.point[p.key]?.name].filter((s, n, l) => s && l.indexOf(s) === n).join(': '), cents: p.cents })),
      slower: known && fast ? o.minutes - fast.o.minutes : null, saves: known && fast ? money(fast.o) - money(o) : null,
      worthBelow: !known && best ? Math.max(0, Math.round(money(best.o) + time(best.o) - money(o) - time(o))) : null,
      points: guide.stops, follows: guide.follows, share: guide.share,
      apple: appleLink(q.from, q.to, via), google: googleLink(q.from, q.to, via),
      tags: [...(i === ranking.pick ? ['pick' as const] : []), ...(i === ranking.fastest ? ['fastest' as const] : []), ...(i === ranking.cheapest ? ['cheapest' as const] : [])],
    };
  });
  const notes: string[] = []; const keys = new Set(show.flatMap((i) => all[i]!.f.paid.map((p) => p.key)));
  if (keys.has('sky') && prefs.pay === 'tag') notes.push('Some tag issuers add 3 cents per trip on the Chicago Skyway; that is not included.');
  if (ranking.pick === null) notes.push(ranking.fastest === null ? 'Every route uses a toll road without a verified price, so none can be recommended.' : 'No route with a known price fits your toll budget and time limit.');
  if (!r.complete) notes.push('The search stopped early on this long trip; a better route may exist.');
  const used = new Set([...keys].flatMap((k) => (k.startsWith('oh:') && k !== 'oh:4' && k !== 'oh:239' ? rates.ticket['oh']!.tables : rates.point[k]?.prices ?? []).filter((p) => p.from <= q.day && q.day <= p.to).map((p) => p.src)));
  return { routes, found: r.routes.length, complete: r.complete, notes, sources: [...used].flatMap((s) => rates.sources[s] ?? []), mapDate: String(g.meta['date'] ?? '') };
}

/** The roads that make up most of the way, in the order they are driven. */
export function roadsOf(g: Graph, edges: number[]): string[] {
  const len = new Map<string, number>(); let total = 0;
  for (const e of edges) { const n = g.names[g.name[e]!]!; total += g.m[e]!; if (n) len.set(n, (len.get(n) ?? 0) + g.m[e]!); }
  const big = [...len].sort((a, b) => b[1] - a[1]).filter(([, m], i) => i < 2 || m > total * 0.05).slice(0, 5).map(([n]) => n);
  return [...len.keys()].filter((n) => big.includes(n));
}
