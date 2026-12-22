/** Which of the routes suits this person: the budget and the time limit first, then what their time is worth. */
export interface Prefs {
  /** Dollars an hour of driving less is worth. */
  hourValue: number;
  /** Most to pay in tolls, in cents; null = no limit. */
  maxToll: number | null;
  /** Longest drive in minutes; null = no limit. */
  maxMinutes: number | null;
  pay: 'tag' | 'cash';
  mpg: number;
  /** Dollars a gallon. */
  gas: number;
}
export interface Option {
  minutes: number;
  /** Known tolls in cents. When `unknown` is not empty this is only a part of what the drive costs. */
  cents: number;
  /** Toll roads on the way without a verified price. */
  unknown: string[];
  fuelCents: number;
}
export type Fit = 'ok' | 'over-budget' | 'too-slow' | 'unknown';

/** An unknown price is never inside a budget, whatever the known part says. */
export function fit(o: Option, p: Prefs): Fit {
  if (o.unknown.length) return 'unknown';
  if (p.maxToll !== null && o.cents > p.maxToll) return 'over-budget';
  if (p.maxMinutes !== null && o.minutes > p.maxMinutes) return 'too-slow';
  return 'ok';
}
/** Everything in cents: tolls, fuel and time. */
export const weigh = (o: Option, p: Prefs): number => o.cents + o.fuelCents + (o.minutes / 60) * p.hourValue * 100;

export interface Ranking { pick: number | null; fastest: number | null; cheapest: number | null; order: number[]; fits: Fit[] }
export function rank(list: Option[], p: Prefs): Ranking {
  const fits = list.map((o) => fit(o, p)); const all = list.map((_, i) => i), known = all.filter((i) => fits[i] !== 'unknown');
  const best = (from: number[], cost: (o: Option) => number, then: (o: Option) => number): number | null => from.reduce<number | null>((b, i) => { if (b === null) return i; const d = cost(list[i]!) - cost(list[b]!) || then(list[i]!) - then(list[b]!); return d < 0 ? i : b; }, null);
  const group: Record<Fit, number> = { ok: 0, 'over-budget': 1, 'too-slow': 1, unknown: 2 };
  return {
    fits,
    pick: best(all.filter((i) => fits[i] === 'ok'), (o) => weigh(o, p), (o) => o.minutes),
    fastest: best(known, (o) => o.minutes, (o) => o.cents),
    cheapest: best(known, (o) => o.cents, (o) => o.minutes),
    order: all.sort((a, b) => group[fits[a]!] - group[fits[b]!] || weigh(list[a]!, p) - weigh(list[b]!, p)),
  };
}

/** The few worth showing: the pick, the fastest and the cheapest, then the ones that really differ. */
export function shortlist(list: Option[], r: Ranking, most = 6): number[] {
  const keep: number[] = []; const add = (i: number | null): void => { if (i !== null && !keep.includes(i)) keep.push(i); };
  add(r.pick); add(r.fastest); add(r.cheapest);
  const differs = (a: Option, b: Option): boolean => Math.abs(a.minutes - b.minutes) >= 3 && Math.abs(a.cents - b.cents) >= 50;
  const known = r.order.filter((i) => r.fits[i] !== 'unknown'), blind = r.order.filter((i) => r.fits[i] === 'unknown');
  for (const i of known) if (keep.length < most - 1 && keep.every((j) => differs(list[i]!, list[j]!))) add(i);
  // Of the routes with an unknown toll, only those that could beat the fastest known one.
  const limit = r.fastest === null ? Infinity : list[r.fastest]!.minutes - 1; const shown: number[] = [];
  for (const i of blind.sort((a, b) => list[a]!.unknown.length - list[b]!.unknown.length || list[a]!.minutes - list[b]!.minutes)) if (keep.length < most && shown.length < (known.length ? 2 : most) && list[i]!.minutes < limit && shown.every((j) => differs(list[i]!, list[j]!))) { add(i); shown.push(i); }
  return r.order.filter((i) => keep.includes(i));
}
