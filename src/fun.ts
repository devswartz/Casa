/**
 * THE MAP'S FUN SET: status / mood, place badges, streaks, the weekly recap
 * and homecoming celebrations. The words live in src/fun-text.ts.
 *
 * PRIVATE BY DEFAULT. Everything that pushes or puts a number on someone's
 * card is OPT-IN: the automatic "🚗 Driving" status (the person's own switch;
 * OFF by default since the Map's speed chip became the driving signal, and the
 * Map no longer draws it — docs/map-review.md A4), streaks (the person's own switch), the weekly recap push (the
 * viewer's switch) and the cheer added to a Home arrival push (the viewer's
 * switch). Only the in-app homecoming confetti is on by default, and each
 * viewer can turn it off. Anyone can hide their own stats from every recap.
 *
 * PAUSED = NO LOCATION. A person who has paused sharing has no automatic
 * status, no streak, no recap line and no celebration. A paused STRETCH in
 * the past is cut out of every aggregate (`unpaused()`), so a stop is never
 * bridged across it and time spent paused is never counted as anything.
 *
 * VISIBILITY. Nothing here decides who may see whom: the routes pass the
 * caller's `visibleTo(role)` set and the recap push uses the same rule as
 * place alerts (the `people` surface, then the person's `visible_to`).
 *
 * STORAGE is four small tables in casa.db, all `CREATE TABLE IF NOT EXISTS`,
 * so an existing database migrates in place. Nothing here is a second copy of
 * anybody's location: streaks, recaps and homecomings are derived on read
 * from `location_points` through People's public `track()`.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { dayRange, haversineM, resolvePlace, type Place, type TrackPoint } from './people.js';
import { hhmm, inQuiet, type AlertMode, type Quiet, type Viewer } from './place-alerts.js';
import { placeType } from './place-alert-text.js';
import { segmentTrips, type MoveSeg, type Segment, type StopSeg } from './trips.js';
import { coupleOf, togetherSince, togetherWeek, type Couple, type CoupleRow, type TogetherWeek } from './together.js';
import { AUTO_DRIVING, celebratePushLine, recapPush, togetherLine, STREAK_WORDS, SUPERLATIVES, type SuperlativeKey } from './fun-text.js';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MILE_M = 1609.344;
const MPS_TO_MPH = 2.236936;
/** ~15 mph: the same "driving" line trips.ts draws. */
export const DRIVE_MPS = 6.7;

// ---------------------------------------------------------------- status ---

export const STATUS_FOR = ['1h', 'today', 'cleared'] as const;
export type StatusFor = (typeof STATUS_FOR)[number];
export const STATUS_MAX_CHARS = 30;

export interface Status { emoji: string; text: string; until_ms: number | null; set_ms: number; auto?: false }
export interface AutoStatus { emoji: string; text: string; auto: true }

const graphemes = (s: string): string[] => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].map((g) => g.segment);

/**
 * A status as typed, cleaned, or the one-line reason it is refused. The emoji
 * is one emoji grapheme or nothing; the text is ≤ 30 characters (graphemes),
 * single-line, and at least one of the two is present.
 */
export function normStatus(emoji: unknown, text: unknown): { emoji: string; text: string } | string {
  const e = typeof emoji === 'string' ? emoji.trim() : '';
  const t = typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  if (emoji !== undefined && emoji !== null && typeof emoji !== 'string') return 'emoji must be a string';
  if (text !== undefined && text !== null && typeof text !== 'string') return 'text must be a string';
  if (e && (graphemes(e).length !== 1 || !/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(e))) return 'emoji must be a single emoji';
  if (graphemes(t).length > STATUS_MAX_CHARS) return `text must be at most ${STATUS_MAX_CHARS} characters`;
  if (!e && !t) return 'send an emoji, some text, or both';
  return { emoji: e, text: t };
}

/** The house's calendar day for `ms`, YYYY-MM-DD. */
export function localDay(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/** When a status chosen at `now` expires: in an hour, at local midnight, or never (null). */
export function statusUntil(choice: StatusFor, now: number, tz: string): number | null {
  if (choice === '1h') return now + HOUR;
  if (choice === 'today') return dayRange(localDay(now, tz), tz).end;
  return null;
}

/**
 * "🚗 Driving", derived from the live row and nothing else, or null. Shown
 * only while the person's own switch is on, the reading is fresh, sharing is
 * not paused, and the speed is a car's. Never stored.
 */
export function autoStatus(row: { speed_mps?: number | null; stale?: boolean; paused?: unknown }, enabled: boolean): AutoStatus | null {
  if (!enabled || row.paused || row.stale) return null;
  const v = row.speed_mps;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < DRIVE_MPS) return null;
  return { ...AUTO_DRIVING, auto: true };
}

// ---------------------------------------------------------- place badges ---

/** The badge kinds a place can show. Editor kinds plus two the name can suggest. */
export const BADGE_KINDS = ['home', 'work', 'school', 'gym', 'church', 'family', 'store', 'town', 'food'] as const;
export type BadgeKind = (typeof BADGE_KINDS)[number];
const EDITOR_KINDS = new Set(['home', 'work', 'school', 'gym', 'church', 'family', 'store']);

/**
 * The place's badge: the kind picked in the editor, else a guess from its
 * name (the place-alert guesser, src/place-alert-text.ts), else null — the
 * map draws the generic pin. 'other' in the editor still lets the name guess.
 */
export function badgeOf(place: Pick<Place, 'name' | 'icon'>): BadgeKind | null {
  if (place.icon && EDITOR_KINDS.has(place.icon)) return place.icon as BadgeKind;
  const t = placeType(place.name);
  return (BADGE_KINDS as readonly string[]).includes(t) ? (t as BadgeKind) : null;
}

// ----------------------------------------------------------- aggregation ---

/** [from, to) minus every paused window: the stretches that may be counted. */
export function unpaused(from: number, to: number, pauses: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let at = from;
  for (const [a, b] of [...pauses].sort((x, y) => x[0] - y[0])) {
    if (b <= at || a >= to) continue;
    if (a > at) out.push([at, Math.min(a, to)]);
    at = Math.max(at, b);
  }
  if (at < to) out.push([at, to]);
  return out;
}

export interface PersonWeek {
  miles: number;
  drives: number;
  longest_mi: number;
  top_mph: number | null;
  home_h: number;
  /** Named places other than Home, by visits. */
  places: Array<{ id: string; name: string; visits: number; dwell_ms: number }>;
}

/**
 * One person's week from their segments (already cut at pauses). Pure.
 * `openUntil`: an open stop at the very end is extended to this (they are
 * still there), or not at all when null.
 */
export function weekStats(segs: readonly Segment[], homeId: string | null, openUntil: number | null): PersonWeek {
  let dist = 0; let drives = 0; let longest = 0; let top: number | null = null; let home = 0;
  const visits = new Map<string, { id: string; name: string; visits: number; dwell_ms: number }>();
  segs.forEach((s, i) => {
    if (s.kind === 'drive') {
      const m = s as MoveSeg;
      dist += m.distance_m; drives += 1;
      if (m.distance_m > longest) longest = m.distance_m;
      if (m.top_mps !== null && (top === null || m.top_mps > top)) top = m.top_mps;
    } else if (s.kind === 'stop') {
      const st = s as StopSeg;
      const end = st.open && i === segs.length - 1 && openUntil !== null ? Math.max(st.end_ms, openUntil) : st.end_ms;
      const dwell = Math.max(0, end - st.start_ms);
      if (st.place_id && st.place_id === homeId) home += dwell;
      else if (st.place_id) {
        const v = visits.get(st.place_id) ?? { id: st.place_id, name: st.place_name, visits: 0, dwell_ms: 0 };
        v.visits += 1; v.dwell_ms += dwell;
        visits.set(st.place_id, v);
      }
    }
  });
  const places = [...visits.values()].sort((a, b) => b.visits - a.visits || b.dwell_ms - a.dwell_ms || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return {
    miles: dist / MILE_M, drives, longest_mi: longest / MILE_M,
    top_mph: top === null ? null : Math.round(top * MPS_TO_MPH), home_h: home / HOUR, places,
  };
}

export interface RecapPerson extends PersonWeek { key: string; name: string; titles: SuperlativeKey[] }
export interface Recap {
  from_ms: number;
  to_ms: number;
  people: RecapPerson[];
  household: { miles: number; drives: number; top_place: { name: string; visits: number } | null };
  superlatives: Array<{ key: SuperlativeKey; emoji: string; title: string; why: string; person: string; name: string }>;
  /** Time together for the two people in the recap (B7), or null with fewer or more than two. */
  together: (TogetherWeek & { line: string | null }) | null;
}

const fmt1 = (n: number) => (n >= 10 ? String(Math.round(n)) : n.toFixed(1).replace(/\.0$/, ''));

/**
 * The household's week: per-person stats plus the superlatives. Pure and
 * deterministic — every winner is the highest value, ties broken by name and
 * then key, so the same week always gives the same card. A superlative needs
 * a real value (a mile, an hour, two places), so a quiet week awards nothing
 * rather than crowning a zero.
 */
export function buildRecap(rows: Array<{ key: string; name: string; week: PersonWeek }>, from: number, to: number): Recap {
  const people: RecapPerson[] = rows.map((r) => ({ key: r.key, name: r.name, ...r.week, titles: [] }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  const award: Array<{ key: SuperlativeKey; val: (p: RecapPerson) => number; min: number; show: (p: RecapPerson) => string }> = [
    { key: 'road_warrior', val: (p) => p.miles, min: 1, show: (p) => `${fmt1(p.miles)} mi` },
    { key: 'long_hauler', val: (p) => p.longest_mi, min: 1, show: (p) => `${fmt1(p.longest_mi)} mi` },
    { key: 'homebody', val: (p) => p.home_h, min: 1, show: (p) => `${fmt1(p.home_h)} h` },
    { key: 'explorer', val: (p) => p.places.length, min: 2, show: (p) => `${p.places.length} places` },
  ];
  const superlatives: Recap['superlatives'] = [];
  for (const a of award) {
    const best = people.filter((p) => a.val(p) >= a.min)
      .sort((x, y) => a.val(y) - a.val(x) || x.name.localeCompare(y.name) || x.key.localeCompare(y.key))[0];
    if (!best) continue;
    best.titles.push(a.key);
    const s = SUPERLATIVES[a.key];
    superlatives.push({ key: a.key, emoji: s.emoji, title: s.title, why: s.why(a.show(best)), person: best.key, name: best.name });
  }
  const byPlace = new Map<string, { name: string; visits: number; dwell: number }>();
  for (const p of people) for (const q of p.places) {
    const v = byPlace.get(q.id) ?? { name: q.name, visits: 0, dwell: 0 };
    v.visits += q.visits; v.dwell += q.dwell_ms; byPlace.set(q.id, v);
  }
  const top = [...byPlace.values()].sort((a, b) => b.visits - a.visits || b.dwell - a.dwell || a.name.localeCompare(b.name))[0];
  return {
    from_ms: from, to_ms: to, people, superlatives,
    household: { miles: people.reduce((n, p) => n + p.miles, 0), drives: people.reduce((n, p) => n + p.drives, 0), top_place: top ? { name: top.name, visits: top.visits } : null },
    together: null,
  };
}

// ---------------------------------------------------------------- streaks ---

export type DayMark = 'yes' | 'no' | 'skip' | 'pending';

/**
 * Days in a row, newest first. 'pending' (today, not decided yet) and 'skip'
 * (a paused day: neither counts nor breaks) are stepped over; the first 'no'
 * ends it. Pure.
 */
export function streakCount(marks: readonly DayMark[]): number {
  let n = 0;
  for (const m of marks) {
    if (m === 'pending' || m === 'skip') continue;
    if (m === 'no') break;
    n += 1;
  }
  return n;
}

export interface Streak { kind: 'gym' | 'home_by'; count: number; emoji: string; text: string }

// --------------------------------------------------------------- homecoming ---

export interface Homecoming { at_ms: number; away_ms: number; miles: number; big: boolean }

/**
 * Was this arrival at Home the end of a long trip? Pure over the fixes of the
 * 48 h before it. Long = away ≥ 2 h or ≥ 50 miles driven. Null when the data
 * cannot say (no fixes away from home), or when any pause overlaps the trip:
 * a trip somebody kept private is not celebrated.
 */
export function homecoming(fixes: readonly TrackPoint[], places: readonly Place[], home: Place, arrivedMs: number,
  pauses: ReadonlyArray<readonly [number, number]>, lookbackMs = 48 * HOUR): Homecoming | null {
  const from = arrivedMs - lookbackMs;
  const pts = fixes.filter((p) => p.ts >= from && p.ts < arrivedMs - MIN && Number.isFinite(p.lat) && Number.isFinite(p.lon)).slice().sort((a, b) => a.ts - b.ts);
  if (!pts.length) return null;
  const atHome = (p: TrackPoint) => resolvePlace(places as Place[], p.lat, p.lon)?.id === home.id
    || haversineM(p.lat, p.lon, home.lat, home.lon) <= home.radius_m;
  let lastHome = -1;
  for (let i = pts.length - 1; i >= 0; i--) if (atHome(pts[i]!)) { lastHome = i; break; }
  if (lastHome === pts.length - 1) return null;           // never evidently left
  const leftMs = lastHome >= 0 ? pts[lastHome]!.ts : from;
  if (pauses.some(([a, b]) => b > leftMs && a < arrivedMs)) return null;
  const trip = pts.slice(Math.max(0, lastHome));
  let dist = 0;
  for (const s of segmentTrips(trip, places, arrivedMs)) if (s.kind === 'drive') dist += s.distance_m;
  const away = arrivedMs - leftMs;
  const miles = dist / MILE_M;
  return { at_ms: arrivedMs, away_ms: away, miles: Math.round(miles * 10) / 10, big: away >= 2 * HOUR || miles >= 50 };
}

// ------------------------------------------------------------------ engine ---

export interface PersonFun { auto_drive: boolean; streaks: boolean; hide_stats: boolean; home_by: string }
export interface ViewerFun { recap_push: boolean; recap_day: number; recap_time: string; celebrate: boolean; celebrate_push: boolean }
export const PERSON_DEFAULTS: PersonFun = { auto_drive: false, streaks: false, hide_stats: false, home_by: '22:00' };
export const VIEWER_DEFAULTS: ViewerFun = { recap_push: false, recap_day: 0, recap_time: '18:00', celebrate: true, celebrate_push: false };
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface FunDeps {
  dataDir: string;
  tz: string;
  /** The place-alerts mode: live / dry-run / off for the recap push. */
  mode: AlertMode;
  people: {
    list(): Array<{ key: string; name: string; visible_to: string[]; ha_person?: string | null }>;
    visibleTo(role: string): Array<{ key: string; name: string; ha_person?: string | null }>;
    places(): Place[];
    track(key: string, fromMs: number, toMs: number, max: number): { track: TrackPoint[]; truncated: boolean };
    pauseWindows?(person: string, fromMs: number, toMs: number): Array<[number, number]>;
    isPaused?(person: string): boolean;
  };
  viewers: () => Viewer[];
  quietOf: (viewer: string) => Quiet | null;
  push: { sendToUser(user: string, payload: unknown): Promise<{ sent: number; failed: number; pruned: number; errors: string[] }> };
  log: (m: string) => void;
  now?: () => number;
}

const homeOf = (places: readonly Place[]): Place | null =>
  places.find((p) => p.id === 'home') ?? places.find((p) => p.ha_zone === 'zone.home') ?? null;

export class Fun {
  private db: Database.Database;
  private timer: ReturnType<typeof setInterval> | null = null;
  private streakCache = new Map<string, { sig: string; at: number; val: Streak[] }>();
  private recapCache = new Map<string, { at: number; val: Recap }>();
  private coupleCache = new Map<string, { at: number; since: number | null }>();
  private homeCache = new Map<string, Homecoming | null>();
  readonly counts = { recap_sent: 0, recap_would_send: 0, recap_failed: 0, recap_quiet: 0 };
  last_error: string | null = null;

  constructor(private readonly deps: FunDeps) {
    this.db = new Database(join(deps.dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      -- A person's status / mood. One row per person; absent or expired = none.
      CREATE TABLE IF NOT EXISTS person_status (
        person TEXT PRIMARY KEY, emoji TEXT NOT NULL, text TEXT NOT NULL,
        until_ms INTEGER, set_by TEXT NOT NULL, set_ms INTEGER NOT NULL
      );
      -- A person's switches ABOUT THEMSELVES (auto status, streaks, hide stats). Absent = defaults.
      CREATE TABLE IF NOT EXISTS fun_person (
        person TEXT PRIMARY KEY, auto_drive INTEGER NOT NULL DEFAULT 1, streaks INTEGER NOT NULL DEFAULT 0,
        hide_stats INTEGER NOT NULL DEFAULT 0, home_by TEXT NOT NULL DEFAULT '22:00', updated_ms INTEGER NOT NULL
      );
      -- A viewer's switches FOR THEMSELVES (recap push, celebrations). Absent = defaults.
      CREATE TABLE IF NOT EXISTS fun_viewer (
        viewer TEXT PRIMARY KEY, recap_push INTEGER NOT NULL DEFAULT 0, recap_day INTEGER NOT NULL DEFAULT 0,
        recap_time TEXT NOT NULL DEFAULT '18:00', celebrate INTEGER NOT NULL DEFAULT 1,
        celebrate_push INTEGER NOT NULL DEFAULT 0, updated_ms INTEGER NOT NULL
      );
      -- One recap push per viewer per week (keyed by the local send date), across restarts.
      CREATE TABLE IF NOT EXISTS fun_recap_sent (viewer TEXT NOT NULL, week TEXT NOT NULL, sent INTEGER NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY (viewer, week));
    `);
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }
  get mode(): AlertMode { return this.deps.mode; }
  get tz(): string { return this.deps.tz; }

  private paused(person: string): boolean {
    try { return this.deps.people.isPaused?.(person) === true; } catch { return true; }
  }

  private pausesOf(person: string, from: number, to: number): Array<[number, number]> {
    return this.deps.people.pauseWindows?.(person, from, to) ?? [];
  }

  // -------------------------------------------------------------- status --
  statusOf(person: string): Status | null {
    const r = this.db.prepare('SELECT emoji,text,until_ms,set_ms FROM person_status WHERE person=?').get(person) as Status | undefined;
    if (!r) return null;
    if (r.until_ms !== null && r.until_ms <= this.now()) {
      this.db.prepare('DELETE FROM person_status WHERE person=? AND until_ms<=?').run(person, this.now());
      return null;
    }
    return { emoji: r.emoji, text: r.text, until_ms: r.until_ms, set_ms: r.set_ms };
  }

  setStatus(person: string, s: { emoji: string; text: string }, choice: StatusFor, by: string): Status {
    const now = this.now();
    const until = statusUntil(choice, now, this.deps.tz);
    this.db.prepare(`INSERT INTO person_status (person,emoji,text,until_ms,set_by,set_ms) VALUES (?,?,?,?,?,?)
      ON CONFLICT(person) DO UPDATE SET emoji=excluded.emoji, text=excluded.text, until_ms=excluded.until_ms, set_by=excluded.set_by, set_ms=excluded.set_ms`)
      .run(person, s.emoji, s.text, until, by, now);
    return { ...s, until_ms: until, set_ms: now };
  }

  clearStatus(person: string): boolean {
    return this.db.prepare('DELETE FROM person_status WHERE person=?').run(person).changes > 0;
  }

  // --------------------------------------------------------------- prefs --
  personPrefs(person: string): PersonFun {
    const r = this.db.prepare('SELECT auto_drive,streaks,hide_stats,home_by FROM fun_person WHERE person=?').get(person) as Record<string, number | string> | undefined;
    if (!r) return { ...PERSON_DEFAULTS };
    return { auto_drive: r.auto_drive === 1, streaks: r.streaks === 1, hide_stats: r.hide_stats === 1, home_by: hhmm(r.home_by) !== null ? String(r.home_by) : PERSON_DEFAULTS.home_by };
  }

  setPersonPrefs(person: string, patch: Partial<PersonFun>): PersonFun {
    const p = { ...this.personPrefs(person), ...patch };
    this.db.prepare(`INSERT INTO fun_person (person,auto_drive,streaks,hide_stats,home_by,updated_ms) VALUES (?,?,?,?,?,?)
      ON CONFLICT(person) DO UPDATE SET auto_drive=excluded.auto_drive, streaks=excluded.streaks, hide_stats=excluded.hide_stats, home_by=excluded.home_by, updated_ms=excluded.updated_ms`)
      .run(person, +p.auto_drive, +p.streaks, +p.hide_stats, p.home_by, this.now());
    this.streakCache.delete(person);
    this.recapCache.clear();
    return p;
  }

  viewerPrefs(viewer: string): ViewerFun {
    const r = this.db.prepare('SELECT recap_push,recap_day,recap_time,celebrate,celebrate_push FROM fun_viewer WHERE viewer=?').get(viewer) as Record<string, number | string> | undefined;
    if (!r) return { ...VIEWER_DEFAULTS };
    return {
      recap_push: r.recap_push === 1, recap_day: Number(r.recap_day) % 7, recap_time: hhmm(r.recap_time) !== null ? String(r.recap_time) : VIEWER_DEFAULTS.recap_time,
      celebrate: r.celebrate === 1, celebrate_push: r.celebrate_push === 1,
    };
  }

  setViewerPrefs(viewer: string, patch: Partial<ViewerFun>): ViewerFun {
    const v = { ...this.viewerPrefs(viewer), ...patch };
    this.db.prepare(`INSERT INTO fun_viewer (viewer,recap_push,recap_day,recap_time,celebrate,celebrate_push,updated_ms) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(viewer) DO UPDATE SET recap_push=excluded.recap_push, recap_day=excluded.recap_day, recap_time=excluded.recap_time, celebrate=excluded.celebrate, celebrate_push=excluded.celebrate_push, updated_ms=excluded.updated_ms`)
      .run(viewer, +v.recap_push, v.recap_day, v.recap_time, +v.celebrate, +v.celebrate_push, this.now());
    return v;
  }

  // ------------------------------------------------------------ the row --
  /**
   * What the Map row carries for one person: their status, the automatic
   * one while driving (if they switched it on), streaks (if they switched
   * them on and have not hidden their stats) and a fresh homecoming.
   */
  rowFun(row: { key: string; kind?: string; place_id?: string | null; since_ms?: number | null; speed_mps?: number | null; stale?: boolean; paused?: unknown }): {
    status: Status | null; auto: AutoStatus | null; streaks: Streak[]; homecoming: Homecoming | null;
  } {
    const prefs = this.personPrefs(row.key);
    const paused = !!row.paused || this.paused(row.key);
    const status = this.statusOf(row.key);
    if (paused || row.kind === 'tracker') return { status, auto: null, streaks: [], homecoming: null };
    let streaks: Streak[] = [];
    if (prefs.streaks && !prefs.hide_stats) {
      try { streaks = this.streaks(row.key, prefs); } catch (err) { this.deps.log(`fun: streaks for ${row.key} failed: ${(err as Error).message}`); }
    }
    let hc: Homecoming | null = null;
    const home = homeOf(this.deps.people.places());
    const since = row.since_ms;
    if (home && row.place_id === home.id && typeof since === 'number' && this.now() - since <= 20 * MIN && this.now() >= since) {
      hc = this.homecomingAt(row.key, since);
    }
    return { status, auto: autoStatus({ ...row, paused }, prefs.auto_drive), streaks, homecoming: hc && hc.big ? hc : null };
  }

  /** The homecoming for an arrival at Home at `arrivedMs`, cached per arrival. */
  homecomingAt(person: string, arrivedMs: number): Homecoming | null {
    const k = `${person}@${arrivedMs}`;
    if (this.homeCache.has(k)) return this.homeCache.get(k)!;
    const places = this.deps.people.places();
    const home = homeOf(places);
    let v: Homecoming | null = null;
    if (home && !this.paused(person)) {
      const from = arrivedMs - 48 * HOUR;
      const fixes = this.readTrack(person, from, arrivedMs);
      v = homecoming(fixes, places, home, arrivedMs, this.pausesOf(person, from, arrivedMs + 1));
    }
    if (this.homeCache.size > 200) this.homeCache.clear();
    this.homeCache.set(k, v);
    return v;
  }

  /**
   * The cheer added to a Home arrival push, for a viewer who opted in, or
   * null. Called by place alerts (src/place-alerts.ts `cheer`).
   */
  cheer(person: string, placeId: string, arrivedMs: number, viewer: string): string | null {
    const home = homeOf(this.deps.people.places());
    if (!home || placeId !== home.id || !this.viewerPrefs(viewer).celebrate_push) return null;
    const hc = this.homecomingAt(person, arrivedMs);
    return hc && hc.big ? celebratePushLine(hc.away_ms, hc.miles) : null;
  }

  /** A day at a time, each under the track cap, so a long window is not thinned. */
  private readTrack(person: string, from: number, to: number): TrackPoint[] {
    const out: TrackPoint[] = [];
    for (let t = from; t < to; t += DAY) out.push(...this.deps.people.track(person, t, Math.min(t + DAY, to), 5000).track);
    return out;
  }

  /** Segments over [from, to), cut at every pause so nothing bridges one. */
  private segsUnpaused(person: string, from: number, to: number, places: Place[], fixes?: TrackPoint[]): Segment[] {
    const all = fixes ?? this.readTrack(person, from, to);
    const out: Segment[] = [];
    for (const [a, b] of unpaused(from, to, this.pausesOf(person, from, to))) {
      out.push(...segmentTrips(all.filter((p) => p.ts >= a && p.ts < b), places, b));
    }
    return out;
  }

  // ------------------------------------------------------------- streaks --
  streaks(person: string, prefs = this.personPrefs(person)): Streak[] {
    const now = this.now();
    const today = localDay(now, this.deps.tz);
    const sig = `${today}|${prefs.home_by}`;
    const c = this.streakCache.get(person);
    if (c && c.sig === sig && now - c.at < 10 * MIN) return c.val;
    const val = this.computeStreaks(person, prefs.home_by, now);
    this.streakCache.set(person, { sig, at: now, val });
    return val;
  }

  /** Up to 30 days back, newest first. */
  private computeStreaks(person: string, homeBy: string, now: number): Streak[] {
    const tz = this.deps.tz;
    const places = this.deps.people.places();
    const home = homeOf(places);
    const gyms = places.filter((p) => badgeOf(p) === 'gym');
    const days: Array<{ start: number; end: number }> = [];
    let d = localDay(now, tz);
    for (let i = 0; i < 30; i++) {
      const r = dayRange(d, tz);
      days.push(r);
      d = localDay(r.start - HOUR, tz);
    }
    const from = days[days.length - 1]!.start - DAY;
    const fixes = this.readTrack(person, from, now + 1);
    const pauses = this.pausesOf(person, from, now + 1);
    const pausedIn = (a: number, b: number) => pauses.some(([x, y]) => y > a && x < b);
    const out: Streak[] = [];

    if (gyms.length) {
      const ids = new Set(gyms.map((g) => g.id));
      const names = new Map<string, number>();
      const marks: DayMark[] = days.map((r, i) => {
        const segs = this.segsUnpaused(person, r.start, Math.min(r.end, now), places, fixes);
        const hit = segs.find((s) => s.kind === 'stop' && s.place_id !== null && ids.has(s.place_id) && s.dwell_ms >= 10 * MIN) as StopSeg | undefined;
        if (hit) { names.set(hit.place_name, (names.get(hit.place_name) ?? 0) + 1); return 'yes'; }
        if (i === 0) return 'pending';
        return pausedIn(r.start, r.end) ? 'skip' : 'no';
      });
      const n = streakCount(marks);
      if (n >= 2) {
        const name = [...names.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
        out.push({ kind: 'gym', count: n, ...STREAK_WORDS.gym(n, name) });
      }
    }

    const at = hhmm(homeBy);
    if (home && at !== null) {
      const sorted = fixes.slice().sort((a, b) => a.ts - b.ts);
      const marks: DayMark[] = days.map((r) => {
        // The cutoff on that calendar day, DST-safe enough for a streak: start + minutes.
        const cut = r.start + at * MIN;
        if (cut > now) return 'pending';
        if (pausedIn(cut - MIN, cut + MIN)) return 'skip';
        let last: TrackPoint | null = null;
        for (const p of sorted) { if (p.ts > cut) break; if (p.ts >= cut - DAY) last = p; }
        if (!last || pausedIn(last.ts, cut)) return last ? 'skip' : 'no';
        const there = resolvePlace(places, last.lat, last.lon)?.id === home.id;
        return there ? 'yes' : 'no';
      });
      const n = streakCount(marks);
      if (n >= 2) out.push({ kind: 'home_by', count: n, ...STREAK_WORDS.home_by(n, clockWord(homeBy)) });
    }
    return out;
  }

  // --------------------------------------------------------------- recap --
  /**
   * The week in review for the people `keys` (already narrowed to what the
   * viewer may see). People who are paused now, trackers, and people who hid
   * their stats are left out. Cached ten minutes per set of people.
   */
  recap(keys: readonly string[], now = this.now()): Recap {
    const ck = [...keys].sort().join(',');
    const c = this.recapCache.get(ck);
    if (c && now - c.at < 10 * MIN && now >= c.at) return c.val;
    const from = now - 7 * DAY;
    const places = this.deps.people.places();
    const home = homeOf(places);
    const cfg = this.deps.people.list();
    const rows: Array<{ key: string; name: string; week: PersonWeek }> = [];
    const tracks = new Map<string, { fixes: TrackPoint[]; pauses: Array<[number, number]> }>();
    for (const key of keys) {
      const pc = cfg.find((p) => p.key === key);
      if (!pc || !pc.ha_person) continue;   // a tracker (the dog's collar): no person to rank
      if (this.paused(key) || this.personPrefs(key).hide_stats) continue;
      const windows = unpaused(from, now, this.pausesOf(key, from, now));
      const fixes = this.readTrack(key, from, now);
      tracks.set(key, { fixes, pauses: this.pausesOf(key, from, now) });
      const segs: Segment[] = [];
      let lastEndsNow = false;
      for (const [a, b] of windows) {
        segs.push(...segmentTrips(fixes.filter((p) => p.ts >= a && p.ts < b), places, b));
        lastEndsNow = b === now;
      }
      rows.push({ key, name: pc.name, week: weekStats(segs, home?.id ?? null, lastEndsNow ? now : null) });
    }
    const val = buildRecap(rows, from, now);
    // Together needs exactly the two people who are in the recap (paused-now and hidden-stats people are not).
    const pair = [...tracks.keys()];
    if (pair.length === 2) {
      const t = togetherWeek({
        a: tracks.get(pair[0]!)!.fixes, b: tracks.get(pair[1]!)!.fixes, pausesA: tracks.get(pair[0]!)!.pauses, pausesB: tracks.get(pair[1]!)!.pauses,
        from, to: now, places, homeId: home?.id ?? null, tz: this.deps.tz,
      });
      val.together = { ...t, line: togetherLine(t) };
    }
    this.recapCache.set(ck, { at: now, val });
    return val;
  }

  /**
   * The couple marker for the rows a viewer may see: both within ~100 m, both
   * fresh, neither paused. `since_ms` is when they came together (a 12 h look
   * back over both tracks), or null when the history cannot say.
   */
  couple(rows: ReadonlyArray<CoupleRow>, staleMs: number, now = this.now()): (Couple & { since_ms: number | null }) | null {
    const c = coupleOf(rows, now, staleMs);
    if (!c) return null;
    let since: number | null = null;
    const ck = c.keys.join(',');
    const hit = this.coupleCache.get(ck);
    if (hit && now - hit.at < 30_000 && now >= hit.at) return { ...c, since_ms: hit.since };
    try {
      const from = now - 12 * HOUR;
      const pauses = [...this.pausesOf(c.keys[0], from, now), ...this.pausesOf(c.keys[1], from, now)];
      since = togetherSince(this.readTrack(c.keys[0], from, now + 1), this.readTrack(c.keys[1], from, now + 1), now, 12 * HOUR, this.deps.people.places(), pauses);
      this.coupleCache.set(ck, { at: now, since });
    } catch (err) { this.deps.log(`fun: couple since failed: ${(err as Error).message}`); }
    return { ...c, since_ms: since };
  }

  // ---------------------------------------------------------- recap push --
  start(tickMs = 60_000): void {
    if (this.deps.mode === 'off' || this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch((err) => this.deps.log(`fun: recap tick failed: ${(err as Error).message}`)); }, tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.db.close();
  }

  private clock(ms: number): { weekday: number; minute: number } {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: this.deps.tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    return { weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday')), minute: Number(get('hour')) * 60 + Number(get('minute')) };
  }

  /**
   * Send each opted-in viewer their recap once, on their day, in the three
   * hours after their time, outside their quiet hours. Returns who was sent
   * (or would be, in dry-run).
   */
  async tick(): Promise<string[]> {
    if (this.deps.mode === 'off') return [];
    const now = this.now();
    const { weekday, minute } = this.clock(now);
    const week = localDay(now, this.deps.tz);
    const done: string[] = [];
    const opted = this.db.prepare('SELECT viewer FROM fun_viewer WHERE recap_push=1').all() as Array<{ viewer: string }>;
    for (const { viewer } of opted) {
      const v = this.viewerPrefs(viewer);
      const at = hhmm(v.recap_time) ?? 18 * 60;
      if (weekday !== v.recap_day || minute < at || minute >= at + 180) continue;
      if (this.db.prepare('SELECT 1 FROM fun_recap_sent WHERE viewer=? AND week=?').get(viewer, week)) continue;
      const who = this.deps.viewers().find((x) => x.user === viewer);
      if (!who || !who.surfaceAllowed) continue;
      if (inQuiet(this.deps.quietOf(viewer), minute)) { this.counts.recap_quiet += 1; continue; }
      const keys = this.deps.people.visibleTo(who.role).map((p) => p.key);
      const r = this.recap(keys, now);
      const words = recapPush({ miles: r.household.miles, top_place: r.household.top_place?.name ?? null, together: r.together?.line ?? null });
      this.db.prepare('INSERT OR IGNORE INTO fun_recap_sent (viewer,week,sent,at_ms) VALUES (?,?,?,?)').run(viewer, week, 1, now);
      done.push(viewer);
      if (this.deps.mode === 'dry-run') {
        this.counts.recap_would_send += 1;
        this.deps.log(`fun DRY RUN: would push recap to ${viewer}: "${words.title}" (${words.body})`);
        continue;
      }
      const res = await this.deps.push.sendToUser(viewer, { aps: { alert: words, sound: 'default', 'thread-id': 'fun-recap' }, casa_url: 'casa://map/fun' });
      if (res.failed > 0) { this.counts.recap_failed += res.failed; this.last_error = `${viewer}: ${res.errors.join('; ')}`.slice(0, 300); this.deps.log(`fun: recap push FAILED → ${this.last_error}`); }
      else { this.counts.recap_sent += res.sent; this.deps.log(`fun: sent recap to ${viewer}`); }
    }
    this.db.prepare('DELETE FROM fun_recap_sent WHERE at_ms < ?').run(now - 60 * DAY);
    return done;
  }

  stats(): Record<string, unknown> {
    return { mode: this.deps.mode, ...this.counts, last_error: this.last_error };
  }
}

/** "22:00" → "10 PM", "21:30" → "9:30 PM". */
export function clockWord(at: string): string {
  const m = hhmm(at) ?? 0;
  const h = Math.floor(m / 60); const mm = m % 60;
  return `${h % 12 === 0 ? 12 : h % 12}${mm ? `:${String(mm).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`;
}
