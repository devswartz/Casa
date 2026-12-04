/**
 * CASA WRAPPED — the year in review for the two-person household.
 *
 * DERIVED ON READ, like src/fun.ts: nothing here is a second copy of anybody's
 * location. The sources are the forever history in casa.db — `location_points`
 * (miles, trips, longest drive, the heat-map), `place_visits` (time at each
 * place, first-ever visits, nights away) — and `segmentTrips()` from
 * src/trips.ts, the same segmenter the History page and the drive-summary push
 * use, so a number here cannot disagree with either.
 *
 * PRIVACY (docs/map-review.md §1.6, B9):
 *  - The "me" page is the caller's OWN full stats and nobody else's.
 *  - The "together" page uses only what both people already share: time and
 *    drives that overlap, places both were at, nights both were away, and the
 *    household sums. No per-person split, no solo walk, no solo place.
 *  - Paused time is cut out of everything (visits are clipped, fixes inside a
 *    pause are never read, a night spent paused is "unknown", not "away").
 *  - Hide-my-stats (fun_person.hide_stats) leaves the person out of the
 *    together page, exactly as it leaves them out of the weekly recap. Their
 *    own page still shows them their own numbers, with a note.
 *  - A person's data is never an input to anyone else's page.
 *
 * TIME ZONE: the household's (`tz`), everywhere: a "day" is a local calendar
 * day, a "year" is local 1 Jan to 1 Jan, a night is judged at 03:00 local.
 *
 * PERFORMANCE: nothing is stored. Work is cached in memory at three grains,
 * each guarded by a SIGNATURE of the rows it came from (count, newest ts,
 * pauses, places), so new data invalidates by itself and no hook into the
 * ingest path is needed:
 *   - one local day's moves, per (person, day);
 *   - one month's heat-map cells, per (person, month);
 *   - the whole (person, period) result.
 * A past day is therefore segmented once; the current year to date only
 * re-does today. Reads page by day / month, and the loop yields to the event
 * loop (setImmediate) between pages, so no turn blocks for long.
 *
 * THIN DATA fails visibly: under MIN_DAYS_YEAR (MIN_DAYS_MONTH for a month)
 * days with fixes the answer is `ok:false` with "Not enough history yet: 3
 * days", never a card of zeros.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { dayRange, haversineM, type Place } from './people.js';
import { badgeOf, localDay, unpaused } from './fun.js';
import { segmentTrips, type MoveSeg } from './trips.js';
import { areaOf } from './area-names.js';
import { soloFacts, thinReason, togetherFacts } from './wrapped-text.js';

const MIN = 60_000;
const HOUR = 3_600_000;
const MILE_M = 1609.344;
const MPS_TO_MPH = 2.236936;
export const MIN_DAYS_YEAR = 7;
export const MIN_DAYS_MONTH = 3;
/** Places first seen inside the first week of anyone's history are the starting set, not "new". */
export const BASELINE_MS = 7 * 24 * HOUR;
/** A visit shorter than this (after pauses are cut) is a drive-by, not a visit. */
const VISIT_MIN_MS = 5 * MIN;
/** Heat-map grid: ~275 m cells. */
const CELL_LAT = 0.0025;
const HEAT_MAX_CELLS = 3000;
/** A night's evidence must be a visit, and a quiet-phone "gap" only counts when it last saw them Home. */
const NIGHT_HOUR = 3;

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

// --------------------------------------------------------------- periods ---

export interface Period {
  kind: 'year' | 'month';
  year: number;
  /** 1–12 for a month view, else null. */
  month: number | null;
  /** [from, to): the local calendar span, whole year or whole month. */
  from: number;
  to: number;
  /** The span that has happened so far: min(to, now). */
  upto: number;
  /** "2026" or "March 2026". */
  label: string;
  /** True while the period is still running. */
  partial: boolean;
}

/** The period asked for, or the one-line reason it is refused. */
export function parsePeriod(year: unknown, month: unknown, now: number, tz: string): Period | string {
  const thisYear = Number(localDay(now, tz).slice(0, 4));
  const y = year === undefined || year === '' || year === null ? thisYear : Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > thisYear) return y > thisYear ? 'That year has not happened yet' : 'year must be a four-digit year';
  const m = month === undefined || month === '' || month === null ? null : Number(month);
  if (m !== null && (!Number.isInteger(m) || m < 1 || m > 12)) return 'month must be 1 to 12';
  const iso = (yy: number, mm: number) => `${String(yy).padStart(4, '0')}-${String(mm).padStart(2, '0')}-01`;
  const from = dayRange(iso(y, m ?? 1), tz).start;
  const to = m === null ? dayRange(iso(y + 1, 1), tz).start : dayRange(m === 12 ? iso(y + 1, 1) : iso(y, m + 1), tz).start;
  if (from > now) return m === null ? 'That year has not happened yet' : 'That month has not happened yet';
  const label = m === null ? String(y) : `${new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'long' }).format(new Date(from + 12 * HOUR))} ${y}`;
  return { kind: m === null ? 'year' : 'month', year: y, month: m, from, to, upto: Math.min(to, now), label, partial: to > now };
}

export interface DaySpan { day: string; start: number; end: number }

/** Every local day of [from, upto), DST-safe (each step is a real dayRange). */
export function daysOf(from: number, upto: number, tz: string): DaySpan[] {
  const out: DaySpan[] = [];
  let day = localDay(from + 6 * HOUR, tz);
  for (let guard = 0; guard < 400; guard++) {
    const r = dayRange(day, tz);
    if (r.start >= upto) break;
    out.push({ day, start: r.start, end: r.end });
    day = localDay(r.end + 6 * HOUR, tz);
  }
  return out;
}

// ----------------------------------------------------------- derived data ---

/** One move, compact: [start, end, metres, from lat/lon, to lat/lon], names and top speed. */
export interface Move {
  kind: 'drive' | 'walk';
  s: number; e: number; m: number;
  fl: number; fo: number; tl: number; to: number;
  from: string; dest: string;
  top: number | null;
}

interface DayAgg { day: string; points: number; moves: Move[] }

export interface PlaceStat { id: string; name: string; kind: string | null; visits: number; dwell_ms: number }
/** Unsaved stays grouped by the town they were in or near ("Oshkosh, WI"), named on this server (src/area-names.ts). */
export interface AreaStat { name: string; visits: number; dwell_ms: number }
interface VisitSpan { a: number; b: number; id: string | null; lat: number | null; lon: number | null }
export interface Cell { lat: number; lon: number; n: number }
export interface Night { day: string; away: boolean; place: string | null; lat: number | null; lon: number | null }

export interface PersonData {
  key: string;
  name: string;
  period: Period;
  /** Days with at least one fix. */
  days_with_data: number;
  drive_m: number; drives: number; drive_ms: number;
  walk_m: number; walks: number;
  top_mps: number | null;
  longest: { m: number; s: number; from: string; dest: string } | null;
  moves: Move[];
  byDay: Map<string, { m: number; trips: number }>;
  home_ms: number;
  places: PlaceStat[];
  areas: AreaStat[];
  spans: VisitSpan[];
  new_places: Array<{ id: string; name: string; first_ms: number }>;
  heat: Cell[];
  nights: Night[];
}

const placeSig = (places: readonly Place[]): string => places.map((p) => `${p.id}:${p.lat.toFixed(5)},${p.lon.toFixed(5)},${p.radius_m}`).join(';');
const winSig = (w: ReadonlyArray<readonly [number, number]>): string => w.map(([a, b]) => `${a}-${b}`).join(',');

export interface WrappedDeps {
  dataDir: string;
  tz: string;
  people: {
    list(): Array<{ key: string; name: string; visible_to: string[]; ha_person?: string | null }>;
    visibleTo(role: string): Array<{ key: string; name: string }>;
    places(): Place[];
    pauseWindows?(person: string, fromMs: number, toMs: number): Array<[number, number]>;
  };
  /** Has this person switched "hide my stats" on? */
  hidden: (person: string) => boolean;
  log?: (m: string) => void;
  now?: () => number;
}

export interface WrappedView {
  ok: true;
  scope: 'me' | 'together';
  person: { key: string; name: string } | null;
  with: Array<{ key: string; name: string }>;
  period: Period;
  years: number[];
  note: string | null;
  stats: Record<string, number | null>;
  chart: { unit: 'month' | 'day'; bars: Array<{ key: string; label: string; miles: number; trips: number }> };
  top_places: PlaceStat[];
  /** Solo only: unsaved stays by area, most visits first. */
  top_areas?: AreaStat[];
  new_places: Array<{ id: string; name: string; first_ms: number }>;
  nights: { away: number; unknown: number; longest_stretch: number };
  busiest: { day: string; label: string; miles: number; trips: number } | null;
  longest_drive: { day: string; label: string; miles: number; from: string; to: string; top_mph: number | null } | null;
  most_together_day: { day: string; label: string; ms: number } | null;
  walks: { dog: string; count: number; miles: number; longest_mi: number } | { dog: string; count: 0; reason: string } | null;
  heat: { cells: Cell[]; total: number; bbox: { s: number; w: number; n: number; e: number } | null; focus: { s: number; w: number; n: number; e: number } | null; home: { lat: number; lon: number } | null; places: Array<{ id: string; name: string; lat: number; lon: number; kind: string | null }> };
  facts: string[];
  generated_ms: number;
}

export interface WrappedThin {
  ok: false;
  scope: 'me' | 'together';
  period: Period;
  years: number[];
  reason: string;
  days: number;
  needed: number;
}

export type WrappedResult = WrappedView | WrappedThin;

/** An error the caller should show as-is (a refusal, not a crash). */
export class WrappedRefusal extends Error {
  constructor(readonly status: number, msg: string) { super(msg); }
}

export class Wrapped {
  private conn: Database.Database | null = null;
  private dayCache = new Map<string, { sig: string; agg: DayAgg }>();
  private heatCache = new Map<string, { sig: string; cells: Cell[] }>();
  private personCache = new Map<string, { sig: string; val: PersonData }>();
  private inflight = new Map<string, Promise<PersonData>>();
  /** Counters for tests and the stats line: how much work was actually done. */
  readonly work = { days: 0, heat: 0, people: 0 };

  constructor(private readonly deps: WrappedDeps) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }
  get tz(): string { return this.deps.tz; }

  private get db(): Database.Database {
    this.conn ??= new Database(join(this.deps.dataDir, 'casa.db'), { readonly: true, fileMustExist: true });
    return this.conn;
  }

  close(): void { this.conn?.close(); this.conn = null; }
  clear(): void { this.dayCache.clear(); this.heatCache.clear(); this.personCache.clear(); }

  private pausesOf(person: string, from: number, to: number): Array<[number, number]> {
    return this.deps.people.pauseWindows?.(person, from, to) ?? [];
  }

  // ------------------------------------------------------------- years --

  /** The calendar years this person has any history in, oldest first. Empty when there is none. */
  years(keys: readonly string[]): number[] {
    let first = Infinity;
    for (const k of keys) {
      const r = this.db.prepare('SELECT MIN(ts) m FROM location_points WHERE person=?').get(k) as { m: number | null };
      if (r.m !== null && r.m < first) first = r.m;
    }
    if (!Number.isFinite(first)) return [];
    const now = this.now();
    const a = Number(localDay(first, this.tz).slice(0, 4));
    const b = Number(localDay(now, this.tz).slice(0, 4));
    const out: number[] = [];
    for (let y = a; y <= b; y++) out.push(y);
    return out;
  }

  // ---------------------------------------------------------- per day --

  private async dayAgg(key: string, d: DaySpan, places: Place[], psig: string, now: number): Promise<DayAgg> {
    const stop = Math.min(d.end, now);
    const c = this.db.prepare('SELECT COUNT(*) n, MAX(ts) m FROM location_points WHERE person=? AND ts>=? AND ts<?').get(key, d.start, d.end) as { n: number; m: number | null };
    const pauses = this.pausesOf(key, d.start, d.end);
    const sig = `${c.n}|${c.m}|${winSig(pauses)}|${psig}|${d.end > now ? Math.floor(now / (5 * MIN)) : ''}`;
    const ck = `${key}|${d.day}`;
    const hit = this.dayCache.get(ck);
    if (hit && hit.sig === sig) return hit.agg;
    let moves: Move[] = [];
    if (c.n > 0) {
      const fixes = this.db.prepare('SELECT ts,lat,lon,accuracy,speed FROM location_points WHERE person=? AND ts>=? AND ts<? ORDER BY ts').all(key, d.start, d.end) as Array<{ ts: number; lat: number; lon: number; accuracy: number | null; speed: number | null }>;
      for (const [a, b] of unpaused(d.start, stop, pauses)) {
        const slice = fixes.filter((p) => p.ts >= a && p.ts < b);
        for (const s of segmentTrips(slice, places, b)) {
          if (s.kind === 'stop') continue;
          const m = s as MoveSeg;
          if (!m.ended) continue;
          moves.push({ kind: m.kind, s: m.start_ms, e: m.end_ms, m: m.distance_m, fl: m.from.lat, fo: m.from.lon, tl: m.to.lat, to: m.to.lon, from: m.from.place_name, dest: m.to.place_name, top: m.top_mps });
        }
      }
    }
    const agg: DayAgg = { day: d.day, points: c.n, moves };
    if (this.dayCache.size > 4000) this.dayCache.clear();
    this.dayCache.set(ck, { sig, agg });
    this.work.days += 1;
    return agg;
  }

  // ---------------------------------------------------------- heat map --

  private async heatMonth(key: string, from: number, to: number, lonStep: number, psig: string): Promise<Cell[]> {
    const pauses = this.pausesOf(key, from, to);
    const c = this.db.prepare('SELECT COUNT(*) n, MAX(ts) m FROM location_points WHERE person=? AND ts>=? AND ts<?').get(key, from, to) as { n: number; m: number | null };
    const sig = `${c.n}|${c.m}|${winSig(pauses)}|${lonStep}|${psig}`;
    const ck = `${key}|${from}|${to}`;
    const hit = this.heatCache.get(ck);
    if (hit && hit.sig === sig) return hit.cells;
    const out: Cell[] = [];
    if (c.n > 0) {
      const cut = pauses.map(() => 'NOT (ts>=? AND ts<?)').join(' AND ');
      const args: number[] = pauses.flatMap(([a, b]) => [a, b]);
      const rows = this.db.prepare(
        `SELECT CAST((lat+90)/? AS INTEGER) gy, CAST((lon+180)/? AS INTEGER) gx, COUNT(*) n FROM location_points
          WHERE person=? AND ts>=? AND ts<? ${cut ? `AND ${cut}` : ''} GROUP BY gy, gx`,
      ).all(CELL_LAT, lonStep, key, from, to, ...args) as Array<{ gy: number; gx: number; n: number }>;
      for (const r of rows) out.push({ lat: (r.gy + 0.5) * CELL_LAT - 90, lon: (r.gx + 0.5) * lonStep - 180, n: r.n });
    }
    if (this.heatCache.size > 600) this.heatCache.clear();
    this.heatCache.set(ck, { sig, cells: out });
    this.work.heat += 1;
    return out;
  }

  // -------------------------------------------------------- per person --

  /** Everything one person's page (and the together page) is built from. */
  async person(key: string, period: Period): Promise<PersonData> {
    const cfg = this.deps.people.list().find((p) => p.key === key);
    if (!cfg) throw new WrappedRefusal(404, 'not_found');
    const now = this.now();
    const places = this.deps.people.places();
    const psig = placeSig(places);
    const pauses = this.pausesOf(key, period.from, period.to);
    const pts = this.db.prepare('SELECT COUNT(*) n, MAX(ts) m FROM location_points WHERE person=? AND ts>=? AND ts<?').get(key, period.from, period.upto) as { n: number; m: number | null };
    const vis = this.db.prepare('SELECT COUNT(*) n, MAX(id) i, SUM(COALESCE(left_ms,0)) l FROM place_visits WHERE person=?').get(key) as { n: number; i: number | null; l: number | null };
    const sig = `${pts.n}|${pts.m}|${vis.n}|${vis.i}|${vis.l}|${winSig(pauses)}|${psig}|${period.partial ? Math.floor(now / (5 * MIN)) : ''}`;
    const ck = `${key}|${period.from}|${period.to}`;
    const hit = this.personCache.get(ck);
    if (hit && hit.sig === sig) return hit.val;
    const running = this.inflight.get(`${ck}|${sig}`);
    if (running) return running;
    const p = this.computePerson(key, cfg.name, period, places, psig, now).then((v) => {
      this.personCache.set(ck, { sig, val: v });
      if (this.personCache.size > 120) this.personCache.delete(this.personCache.keys().next().value as string);
      this.work.people += 1;
      return v;
    }).finally(() => { this.inflight.delete(`${ck}|${sig}`); });
    this.inflight.set(`${ck}|${sig}`, p);
    return p;
  }

  private async computePerson(key: string, name: string, period: Period, places: Place[], psig: string, now: number): Promise<PersonData> {
    const tz = this.deps.tz;
    const days = daysOf(period.from, period.upto, tz);
    const home = places.find((p) => p.id === 'home') ?? places.find((p) => p.ha_zone === 'zone.home') ?? null;
    const byId = new Map(places.map((p) => [p.id, p] as const));
    const pauses = this.pausesOf(key, period.from, period.to);

    // Moves: one local day at a time, yielding between days.
    const moves: Move[] = [];
    const byDay = new Map<string, { m: number; trips: number }>();
    let withData = 0;
    for (const d of days) {
      const agg = await this.dayAgg(key, d, places, psig, now);
      if (agg.points > 0) withData += 1;
      for (const m of agg.moves) {
        moves.push(m);
        if (m.kind === 'drive') {
          const v = byDay.get(d.day) ?? { m: 0, trips: 0 };
          v.m += m.m; v.trips += 1; byDay.set(d.day, v);
        }
      }
      await tick();
    }
    let drive_m = 0; let drives = 0; let drive_ms = 0; let walk_m = 0; let walks = 0; let top: number | null = null;
    let longest: PersonData['longest'] = null;
    for (const m of moves) {
      if (m.kind === 'drive') {
        drive_m += m.m; drives += 1; drive_ms += m.e - m.s;
        if (m.top !== null && (top === null || m.top > top)) top = m.top;
        if (!longest || m.m > longest.m) longest = { m: m.m, s: m.s, from: m.from, dest: m.dest };
      } else { walk_m += m.m; walks += 1; }
    }

    // Visits: time at places, first-ever visits.
    const spans: VisitSpan[] = [];
    const tally = new Map<string, PlaceStat>();
    const areaTally = new Map<string, AreaStat>();
    let home_ms = 0;
    let lastA = -Infinity; let lastId = 0;
    let covered = -Infinity;
    for (;;) {
      const rows = this.db.prepare(
        `SELECT id,place_id,arrived_ms a,left_ms b,lat,lon FROM place_visits
          WHERE person=? AND gap=0 AND arrived_ms<? AND COALESCE(left_ms,?)>?
            AND (arrived_ms>? OR (arrived_ms=? AND id>?)) ORDER BY arrived_ms, id LIMIT 2000`,
      ).all(key, period.upto, period.upto, period.from, lastA, lastA, lastId) as Array<{ id: number; place_id: string | null; a: number; b: number | null; lat: number | null; lon: number | null }>;
      for (const r of rows) {
        const end = Math.min(r.b ?? now, period.upto);
        // A person is in one place at a time: where two rows overlap, the later one starts when the earlier ended.
        const lo = Math.max(r.a, period.from, covered);
        if (end > covered) covered = end;
        for (const [x, y] of unpaused(lo, end, pauses)) {
          spans.push({ a: x, b: y, id: r.place_id, lat: r.lat, lon: r.lon });
          if (r.place_id) {
            if (r.place_id === home?.id) { home_ms += y - x; continue; }
            const pl = byId.get(r.place_id);
            const t = tally.get(r.place_id) ?? { id: r.place_id, name: pl?.name ?? 'A saved place', kind: pl ? badgeOf(pl) : null, visits: 0, dwell_ms: 0 };
            t.dwell_ms += y - x;
            if (y - x >= VISIT_MIN_MS) t.visits += 1;
            tally.set(r.place_id, t);
          } else if (r.lat !== null && r.lon !== null) {
            // An unsaved stay counts toward the town it was in or near; a far one ("12 mi N of") is not "in" anywhere.
            const ar = areaOf(r.lat, r.lon);
            if (!ar?.place || (ar.band !== 'in' && ar.band !== 'near')) continue;
            const t = areaTally.get(ar.place) ?? { name: ar.place, visits: 0, dwell_ms: 0 };
            t.dwell_ms += y - x;
            if (y - x >= VISIT_MIN_MS) t.visits += 1;
            areaTally.set(ar.place, t);
          }
        }
      }
      if (rows.length < 2000) break;
      const last = rows[rows.length - 1]!; lastA = last.a; lastId = last.id;
      await tick();
    }
    const areasOut = [...areaTally.values()].filter((t) => t.visits > 0)
      .sort((a, b) => b.visits - a.visits || b.dwell_ms - a.dwell_ms || a.name.localeCompare(b.name));
    const placesOut = [...tally.values()].filter((t) => t.visits > 0)
      .sort((a, b) => b.visits - a.visits || b.dwell_ms - a.dwell_ms || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

    // First-ever visits. The very first week of history is the starting set, not "new".
    const first = this.db.prepare('SELECT place_id, MIN(arrived_ms) f FROM place_visits WHERE person=? AND gap=0 AND place_id IS NOT NULL GROUP BY place_id').all(key) as Array<{ place_id: string; f: number }>;
    const hs = this.db.prepare('SELECT MIN(arrived_ms) a FROM place_visits WHERE person=?').get(key) as { a: number | null };
    const hp = this.db.prepare('SELECT MIN(ts) a FROM location_points WHERE person=?').get(key) as { a: number | null };
    const began = Math.min(hs.a ?? Infinity, hp.a ?? Infinity);
    const new_places = first
      .filter((r) => r.f >= period.from && r.f < period.upto && r.f > began + BASELINE_MS && r.place_id !== home?.id
        && !pauses.some(([a, b]) => r.f >= a && r.f < b) && tally.has(r.place_id))
      .map((r) => ({ id: r.place_id, name: tally.get(r.place_id)!.name, first_ms: r.f }))
      .sort((a, b) => a.first_ms - b.first_ms);

    // Heat-map cells, a month at a time.
    const lonStep = CELL_LAT / Math.max(0.2, Math.cos(((home?.lat ?? 41) * Math.PI) / 180));
    const grid = new Map<string, Cell>();
    for (const [a, b] of monthChunks(period.from, period.upto, tz)) {
      for (const c of await this.heatMonth(key, a, b, lonStep, psig)) {
        const k = `${c.lat.toFixed(6)},${c.lon.toFixed(6)}`;
        const g = grid.get(k);
        if (g) g.n += c.n; else grid.set(k, { ...c });
      }
      await tick();
    }
    const heat = [...grid.values()].sort((a, b) => b.n - a.n).slice(0, HEAT_MAX_CELLS);

    // Nights: where were they at 03:00? From the visit that covers it.
    const nights: Night[] = [];
    for (const d of days) {
      const t = d.start + NIGHT_HOUR * HOUR;
      if (t > now) continue;
      if (pauses.some(([a, b]) => t >= a && t < b)) continue;      // paused: unknown, not away
      const v = this.db.prepare('SELECT place_id, gap, last_place, lat, lon FROM place_visits WHERE person=? AND arrived_ms<=? AND (left_ms IS NULL OR left_ms>?) ORDER BY arrived_ms DESC LIMIT 1').get(key, t, t) as { place_id: string | null; gap: number; last_place: string | null; lat: number | null; lon: number | null } | undefined;
      if (!v) continue;
      if (v.gap === 1) {
        // The phone was silent. Only "last seen at Home" says anything; anything else is unknown.
        if (v.last_place && v.last_place === home?.id) nights.push({ day: d.day, away: false, place: home.id, lat: null, lon: null });
        continue;
      }
      const atHome = v.place_id === home?.id || (!!home && v.lat !== null && v.lon !== null && haversineM(v.lat, v.lon, home.lat, home.lon) <= home.radius_m);
      nights.push({ day: d.day, away: !atHome, place: v.place_id, lat: v.lat, lon: v.lon });
    }

    return { key, name, period, days_with_data: withData, drive_m, drives, drive_ms, walk_m, walks, top_mps: top, longest, moves, byDay, home_ms, places: placesOut, areas: areasOut, spans, new_places, heat, nights };
  }

  // -------------------------------------------------------------- views --

  /** The dog: the first tracker with no person entity (the collar), if the viewer may see it. */
  private dog(visible: ReadonlyArray<{ key: string }>): { key: string; name: string } | null {
    const c = this.deps.people.list().find((p) => !p.ha_person && visible.some((v) => v.key === p.key));
    return c ? { key: c.key, name: c.name } : null;
  }

  /**
   * One person's Wrapped, for that person. `role` is the caller's role: the
   * dog's walks are shown only when the caller may see the collar.
   */
  async forPerson(key: string, role: string, year: unknown, month: unknown): Promise<WrappedResult> {
    const now = this.now();
    const period = parsePeriod(year, month, now, this.tz);
    if (typeof period === 'string') throw new WrappedRefusal(400, period);
    const years = this.years([key]);
    const me = await this.person(key, period);
    const need = period.kind === 'year' ? MIN_DAYS_YEAR : MIN_DAYS_MONTH;
    if (me.days_with_data < need) return { ok: false, scope: 'me', period, years, reason: thinReason(me.days_with_data), days: me.days_with_data, needed: need };

    let walks: WrappedView['walks'] = null;
    let dogWalks: { count: number; miles: number } | null = null;
    const dog = this.dog(this.deps.people.visibleTo(role));
    if (dog) {
      const collar = await this.person(dog.key, period);
      const w = matchWalks(collar.moves, [me.moves]);
      walks = w.count > 0
        ? { dog: dog.name, count: w.count, miles: w.m / MILE_M, longest_mi: w.longest / MILE_M }
        : { dog: dog.name, count: 0, reason: `No walks with ${dog.name} found: it needs her collar and your phone both moving at walking pace` };
      if (w.count > 0) dogWalks = { count: w.count, miles: w.m / MILE_M };
    }
    const bars = chartOf(period, this.tz, [me]);
    const busiest = busiestOf([me], this.tz);
    const longest = me.longest ? { day: localDay(me.longest.s, this.tz), label: dayLabel(me.longest.s, this.tz), miles: me.longest.m / MILE_M, from: me.longest.from, to: me.longest.dest, top_mph: me.top_mps === null ? null : Math.round(me.top_mps * MPS_TO_MPH) } : null;
    const stretch = longestStretch(me.nights);
    const nights = { away: me.nights.filter((n) => n.away).length, unknown: Math.max(0, daysOf(period.from, period.upto, this.tz).length - me.nights.length), longest_stretch: stretch };
    const stats = {
      miles: me.drive_m / MILE_M, trips: me.drives, drive_h: me.drive_ms / HOUR, top_mph: me.top_mps === null ? null : Math.round(me.top_mps * MPS_TO_MPH),
      walk_miles: me.walk_m / MILE_M, walks: me.walks, home_h: me.home_ms / HOUR, new_places: me.new_places.length, places_visited: me.places.length,
      days_with_data: me.days_with_data, fixes: me.heat.reduce((n, c) => n + c.n, 0),
    };
    const facts = soloFacts({
      miles: stats.miles, trips: me.drives, walk_miles: stats.walk_miles, home_ms: me.home_ms, nights_away: nights.away, longest_away_nights: stretch,
      new_places: me.new_places, top_place: me.places[0] ? { name: me.places[0].name, visits: me.places[0].visits } : null,
      busiest: busiest ? { label: busiest.label, miles: busiest.miles, trips: busiest.trips } : null,
      longest_drive: longest ? { miles: longest.miles, from: longest.from, to: longest.to, label: longest.label } : null,
      walks_with_dog: dogWalks, dog: dog?.name ?? null,
    });
    return {
      ok: true, scope: 'me', person: { key, name: me.name }, with: [], period, years,
      note: this.deps.hidden(key) ? 'You have hidden your stats, so you are left out of the together page and the weekly recap. This page is only for you.' : null,
      stats, chart: bars, top_places: me.places.slice(0, 8), top_areas: me.areas.slice(0, 5), new_places: me.new_places, nights, busiest, longest_drive: longest, most_together_day: null, walks,
      heat: this.heatView([me.heat]), facts, generated_ms: now,
    };
  }

  /**
   * The household's page: only what both people already share. Refused
   * (a `WrappedRefusal`) when either has hidden their stats.
   */
  async together(a: string, b: string, role: string, year: unknown, month: unknown): Promise<WrappedResult> {
    const now = this.now();
    const period = parsePeriod(year, month, now, this.tz);
    if (typeof period === 'string') throw new WrappedRefusal(400, period);
    const cfg = this.deps.people.list();
    const na = cfg.find((p) => p.key === a); const nb = cfg.find((p) => p.key === b);
    if (!na || !nb) throw new WrappedRefusal(404, 'not_found');
    if (this.deps.hidden(a) || this.deps.hidden(b)) throw new WrappedRefusal(403, 'Together needs both of you to share your stats. One of you has them hidden.');
    const years = this.years([a, b]);
    const [A, B] = [await this.person(a, period), await this.person(b, period)];
    const need = period.kind === 'year' ? MIN_DAYS_YEAR : MIN_DAYS_MONTH;
    const days = Math.min(A.days_with_data, B.days_with_data);
    if (days < need) return { ok: false, scope: 'together', period, years, reason: thinReason(days), days, needed: need };

    const tz = this.deps.tz;
    const spanDays = daysOf(period.from, period.upto, tz);
    const home = this.deps.people.places().find((p) => p.id === 'home' || p.ha_zone === 'zone.home') ?? null;
    const byId = new Map(this.deps.people.places().map((p) => [p.id, p] as const));

    // Time together, from the visits both have: the same saved place, or the same unnamed spot.
    const tog = new Map<string, { id: string; ms: number }>();
    const perDay = new Map<string, number>();
    let together = 0; let togetherHome = 0;
    const bs = B.spans.slice().sort((x, y) => x.a - y.a);
    for (const x of A.spans) {
      for (const y of bs) {
        if (y.a >= x.b) break;
        if (y.b <= x.a) continue;
        const same = x.id !== null ? x.id === y.id : y.id === null && x.lat !== null && x.lon !== null && y.lat !== null && y.lon !== null && haversineM(x.lat, x.lon, y.lat, y.lon) <= 200;
        if (!same) continue;
        const lo = Math.max(x.a, y.a); const hi = Math.min(x.b, y.b);
        together += hi - lo;
        if (x.id === home?.id) togetherHome += hi - lo;
        else if (x.id) { const t = tog.get(x.id) ?? { id: x.id, ms: 0 }; t.ms += hi - lo; tog.set(x.id, t); }
        for (const d of spanDays) { const o = Math.min(hi, d.end) - Math.max(lo, d.start); if (o > 0) perDay.set(d.day, (perDay.get(d.day) ?? 0) + o); }
      }
    }
    const topTog = [...tog.values()].filter((t) => t.ms >= VISIT_MIN_MS).sort((p, q) => q.ms - p.ms || p.id.localeCompare(q.id));
    const places: PlaceStat[] = topTog.slice(0, 8).map((t) => {
      const pl = byId.get(t.id);
      const mine = A.places.find((p) => p.id === t.id);
      return { id: t.id, name: pl?.name ?? 'A saved place', kind: pl ? badgeOf(pl) : null, visits: Math.min(mine?.visits ?? 0, B.places.find((p) => p.id === t.id)?.visits ?? 0), dwell_ms: t.ms };
    });
    const bestDay = [...perDay.entries()].sort((p, q) => q[1] - p[1] || p[0].localeCompare(q[0]))[0];
    const msd = bestDay && bestDay[1] >= HOUR ? { day: bestDay[0], label: dayLabel(dayRange(bestDay[0], tz).start + 12 * HOUR, tz), ms: bestDay[1] } : null;

    // Drives made side by side.
    const joint = jointDrives(A.moves, B.moves);
    // Nights both were away, near each other.
    const nightB = new Map(B.nights.map((n) => [n.day, n] as const));
    const jointNights = A.nights.filter((n) => {
      const o = nightB.get(n.day);
      if (!n.away || !o?.away) return false;
      if (n.place && o.place) return n.place === o.place;
      return n.lat !== null && n.lon !== null && o.lat !== null && o.lon !== null && haversineM(n.lat, n.lon, o.lat, o.lon) <= 3000;
    }).map((n) => ({ day: n.day, away: true, place: n.place, lat: n.lat, lon: n.lon }));

    // New places both visited, new to the household.
    const bNew = new Set(B.new_places.map((p) => p.id));
    const newBoth = A.new_places.filter((p) => bNew.has(p.id) && topTog.some((t) => t.id === p.id));

    // The dog's walks: only walks BOTH of you were on.
    const dog = this.dog(this.deps.people.visibleTo(role));
    let walks: WrappedView['walks'] = null;
    let walksTogether: { count: number; miles: number } | null = null;
    if (dog) {
      const collar = await this.person(dog.key, period);
      const w = matchWalks(collar.moves, [A.moves, B.moves]);
      walks = w.count > 0 ? { dog: dog.name, count: w.count, miles: w.m / MILE_M, longest_mi: w.longest / MILE_M }
        : { dog: dog.name, count: 0, reason: `No walks with ${dog.name} found where you were both along` };
      if (w.count > 0) walksTogether = { count: w.count, miles: w.m / MILE_M };
    }

    const householdMiles = (A.drive_m + B.drive_m) / MILE_M;
    const stats = {
      together_h: together / HOUR, together_home_h: togetherHome / HOUR, together_out_h: (together - togetherHome) / HOUR,
      joint_miles: joint.m / MILE_M, joint_drives: joint.count, household_miles: householdMiles, household_trips: A.drives + B.drives,
      nights_away_together: jointNights.length, new_places: newBoth.length, places_together: topTog.length,
      days_with_data: days, fixes: 0,
    };
    const longestJoint = joint.longest ? { day: localDay(joint.longest.s, tz), label: dayLabel(joint.longest.s, tz), miles: joint.longest.m / MILE_M, from: joint.longest.from, to: joint.longest.dest, top_mph: null } : null;
    const facts = togetherFacts({
      together_ms: together, together_home_ms: togetherHome, joint_miles: stats.joint_miles, joint_drives: joint.count, household_miles: householdMiles,
      nights_away_together: jointNights.length, top_place: places[0] ? { name: places[0].name, ms: places[0].dwell_ms } : null,
      most_together_day: msd, new_places: newBoth, walks_together: walksTogether, dog: dog?.name ?? null,
    });
    // Heat: only the cells both have been to, weighted by the lesser count.
    const bCells = new Map(B.heat.map((c) => [`${c.lat.toFixed(6)},${c.lon.toFixed(6)}`, c.n] as const));
    const shared: Cell[] = [];
    for (const c of A.heat) { const n = bCells.get(`${c.lat.toFixed(6)},${c.lon.toFixed(6)}`); if (n) shared.push({ lat: c.lat, lon: c.lon, n: Math.min(c.n, n) }); }
    stats.fixes = shared.reduce((n, c) => n + c.n, 0);
    return {
      ok: true, scope: 'together', person: null, with: [{ key: a, name: na.name }, { key: b, name: nb.name }], period, years, note: null,
      stats, chart: chartOf(period, tz, [A, B]), top_places: places, new_places: newBoth,
      nights: { away: jointNights.length, unknown: 0, longest_stretch: longestStretch(jointNights) },
      busiest: null, longest_drive: longestJoint, most_together_day: msd, walks, heat: this.heatView([shared]), facts, generated_ms: now,
    };
  }

  private heatView(sets: Cell[][]): WrappedView['heat'] {
    const cells = (sets[0] ?? []).slice().sort((a, b) => b.n - a.n);
    const places = this.deps.people.places();
    const home = places.find((p) => p.id === 'home' || p.ha_zone === 'zone.home') ?? null;
    if (!cells.length) return { cells, total: 0, bbox: null, focus: null, home: home ? { lat: home.lat, lon: home.lon } : null, places: [] };
    const total = cells.reduce((n, c) => n + c.n, 0);
    const box = (cs: Cell[]) => ({ s: Math.min(...cs.map((c) => c.lat)), n: Math.max(...cs.map((c) => c.lat)), w: Math.min(...cs.map((c) => c.lon)), e: Math.max(...cs.map((c) => c.lon)) });
    // "Around town": the cells holding 97% of the fixes, so one far trip does not shrink home to a dot.
    let acc = 0; const core: Cell[] = [];
    for (const c of cells) { core.push(c); acc += c.n; if (acc >= total * 0.97) break; }
    const bbox = box(cells); const focus = box(core);
    const inside = places.filter((p) => p.lat >= bbox.s - 0.01 && p.lat <= bbox.n + 0.01 && p.lon >= bbox.w - 0.01 && p.lon <= bbox.e + 0.01)
      .map((p) => ({ id: p.id, name: p.name, lat: p.lat, lon: p.lon, kind: badgeOf(p) }));
    return { cells, total, bbox, focus, home: home ? { lat: home.lat, lon: home.lon } : null, places: inside };
  }

  stats(): Record<string, unknown> {
    return { day_cache: this.dayCache.size, heat_cache: this.heatCache.size, person_cache: this.personCache.size, ...this.work };
  }
}

// ---------------------------------------------------------------- helpers ---

/** [from, upto) cut at local month starts. */
export function monthChunks(from: number, upto: number, tz: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let at = from;
  while (at < upto) {
    const [y, m] = localDay(at + 6 * HOUR, tz).split('-').map(Number) as [number, number];
    const next = dayRange(m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`, tz).start;
    out.push([at, Math.min(next, upto)]);
    at = next;
  }
  return out;
}

export function dayLabel(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(ms));
}

/** The longest run of consecutive away nights. */
export function longestStretch(nights: ReadonlyArray<{ day: string; away: boolean }>): number {
  let best = 0; let run = 0; let prev: string | null = null;
  for (const n of nights.slice().sort((x, y) => x.day.localeCompare(y.day))) {
    if (!n.away) { run = 0; prev = null; continue; }
    const next = prev ? localDayAfter(prev) : null;
    run = next === n.day || prev === null ? run + 1 : 1;
    prev = n.day;
    if (run > best) best = run;
  }
  return best;
}
const localDayAfter = (iso: string): string => new Date(Date.parse(`${iso}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

function chartOf(period: Period, tz: string, people: PersonData[]): WrappedView['chart'] {
  const unit = period.kind === 'year' ? 'month' : 'day';
  const bars = new Map<string, { key: string; label: string; miles: number; trips: number }>();
  const fmt = (ms: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone: tz, ...o }).format(new Date(ms));
  if (unit === 'month') {
    for (const [a] of monthChunks(period.from, period.upto, tz)) bars.set(localDay(a + 6 * HOUR, tz).slice(0, 7), { key: localDay(a + 6 * HOUR, tz).slice(0, 7), label: fmt(a + 6 * HOUR, { month: 'short' }), miles: 0, trips: 0 });
  } else {
    for (const d of daysOf(period.from, period.upto, tz)) bars.set(d.day, { key: d.day, label: String(Number(d.day.slice(8))), miles: 0, trips: 0 });
  }
  for (const p of people) for (const [day, v] of p.byDay) {
    const b = bars.get(unit === 'month' ? day.slice(0, 7) : day);
    if (b) { b.miles += v.m / MILE_M; b.trips += v.trips; }
  }
  return { unit, bars: [...bars.values()].map((b) => ({ ...b, miles: Math.round(b.miles * 10) / 10 })) };
}

function busiestOf(people: PersonData[], tz: string): WrappedView['busiest'] {
  const days = new Map<string, { m: number; trips: number }>();
  for (const p of people) for (const [d, v] of p.byDay) { const x = days.get(d) ?? { m: 0, trips: 0 }; x.m += v.m; x.trips += v.trips; days.set(d, x); }
  const best = [...days.entries()].sort((a, b) => b[1].m - a[1].m || a[0].localeCompare(b[0]))[0];
  if (!best || best[1].m < MILE_M) return null;
  return { day: best[0], label: dayLabel(dayRange(best[0], tz).start + 12 * HOUR, tz), miles: best[1].m / MILE_M, trips: best[1].trips };
}

/** Collar walks at walking pace that a person (every list given) was on too. */
export function matchWalks(collar: readonly Move[], persons: ReadonlyArray<readonly Move[]>): { count: number; m: number; longest: number } {
  let count = 0; let m = 0; let longest = 0;
  const walks = collar.filter((c) => c.kind === 'walk' && c.e - c.s >= 8 * MIN && c.m / ((c.e - c.s) / 1000) >= 0.4 && c.m / ((c.e - c.s) / 1000) <= 3);
  for (const c of walks) {
    const withAll = persons.every((list) => list.some((p) => {
      if (p.kind !== 'walk') return false;
      const o = Math.min(p.e, c.e) - Math.max(p.s, c.s);
      return o >= 0.5 * (c.e - c.s) && haversineM(p.fl, p.fo, c.fl, c.fo) <= 400;
    }));
    if (!withAll) continue;
    count += 1; m += c.m; if (c.m > longest) longest = c.m;
  }
  return { count, m, longest };
}

/** Drives two people made side by side: overlapping in time, starting and ending close together. */
export function jointDrives(a: readonly Move[], b: readonly Move[]): { count: number; m: number; longest: Move | null } {
  const bs = b.filter((x) => x.kind === 'drive').sort((x, y) => x.s - y.s);
  let count = 0; let m = 0; let longest: Move | null = null;
  const used = new Set<Move>();
  for (const x of a) {
    if (x.kind !== 'drive') continue;
    for (const y of bs) {
      if (y.s >= x.e) break;
      if (y.e <= x.s || used.has(y)) continue;
      const o = Math.min(x.e, y.e) - Math.max(x.s, y.s);
      if (o < 0.6 * Math.min(x.e - x.s, y.e - y.s)) continue;
      if (haversineM(x.fl, x.fo, y.fl, y.fo) > 800 || haversineM(x.tl, x.to, y.tl, y.to) > 800) continue;
      used.add(y); count += 1; m += x.m;
      if (!longest || x.m > longest.m) longest = x;
      break;
    }
  }
  return { count, m, longest };
}
