/**
 * Arrival / departure pushes for saved places: "🦊 Vida just rolled into
 * Home 🏠", "Devon left Work — safe travels 🚗". The words themselves live in
 * src/place-alert-text.ts; nothing in this file decides them.
 *
 * WHAT IT READS. Only the visit machine in src/people.ts, through the
 * read-only `People.alertView()`: the open visit (already through hysteresis
 * and the dwell fold), the newest fix, and a plausibility verdict on the fix
 * that opened the visit. It never looks at raw coordinates and never puts one
 * in a push — a notification names a person and a place, nothing else.
 *
 * WHAT IT SENDS THROUGH. casa's one push channel, APNs via src/push.ts, the
 * same device table and pruning rules the Claude hub uses. No new channel.
 *
 * THE FOUR GATES, in order, each a pure function below so it can be tested in
 * both directions:
 *
 *  1. `step()` — DEBOUNCE. A change of place is only CONFIRMED once the new
 *     stretch has lasted the dwell (never shorter than the visit machine's own
 *     `CASA_LOCATION_MIN_DWELL_SEC`, so a stay casa later folds away as GPS
 *     noise can never have produced an alert). Coming back before the dwell
 *     cancels the pending departure. Boot seeds silently. `fastArrivalOk()`
 *     shortens only an ARRIVAL's dwell to 60 s when the phone reports it has
 *     stopped inside with tight fixes; `nextDueMs()` + a per-person timer
 *     re-evaluate the moment a dwell completes instead of on the 30 s tick.
 *  2. `judge()` — BAD DATA. An event older than `maxAgeMs` (a phone draining a
 *     backlog, a stream that was offline and caught up) is `stale`; one
 *     triggered by an implausible opening fix is `implausible`; the same
 *     (person, place, kind) inside `cooldownMs` is `duplicate`. None of those
 *     is sent. The tracked state still advances, so a burst of old events is
 *     absorbed, not queued.
 *  3. `recipients()` — PERMISSION. A viewer is told about a person only when
 *     their role may open the `people` surface AND the person's `visible_to`
 *     lists that role — the same two gates as maySeePerson()/nudgeFor(). Then
 *     their own preference for that (person, place, kind), default OFF, and
 *     their quiet hours. A person is never told about themselves unless they
 *     switched that on for themselves explicitly.
 *  4. Delivery — every failure is counted and kept in `stats()`, which
 *     /api/v1/health and the settings page both show.
 *
 * ARRIVED TOGETHER (between gates 2 and 3, `arrivedWith()`). When two people
 * (never a pet) arrive at a place together, NEITHER arrival is announced. It is
 * decided at the instant the arrival is confirmed, with no extra delay, from
 * the other person's current state:
 *   - the other crossed into the SAME place no more than `crossMs` before this
 *     arrival (or any time after it), per the visit machine → together;
 *   - the other is not in the place but their newest fix is fresh (under
 *     `freshMs`), accurate, and within `nearM` of the place's edge → together;
 *   - the other was inside the place well before (already there), is far, is
 *     paused, or their position is stale or unknown → NOT together, and the
 *     alert goes out as today. Unknown never suppresses anything.
 * A suppression is remembered for the partner at that place for `rememberMs`,
 * so their own arrival, confirmed moments later, is suppressed too. That
 * memory is in-process: a restart forgets it, which fails toward SENDING (the
 * partner's alert can still be caught by the "crossed in" rule). Leave alerts
 * are never touched. Each suppression is logged, counted (`together`) and
 * kept in `recent` with verdict `together`.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { FUTURE_TOLERANCE_MS, haversineM } from './people.js';
import { funText, pickIndex, poolFor, randomPicker } from './place-alert-text.js';

export type AlertKind = 'arrive' | 'leave';
export type AlertMode = 'live' | 'dry-run' | 'off';

export interface AlertConfig {
  /** A named place must hold this long before the arrival is believed. */
  arriveDwellMs: number;
  /** Away (or elsewhere) must hold this long before the departure is believed. */
  leaveDwellMs: number;
  /** Events older than this when confirmed are never sent. */
  maxAgeMs: number;
  /** One push per (person, place, kind) per this window. */
  cooldownMs: number;
}

/** Defaults. The dwells are floored at the visit machine's own fold threshold
 *  by `alertConfig()`, so an alert can never fire for a stay casa later erases. */
export const ALERT_DEFAULTS: AlertConfig = {
  arriveDwellMs: 3 * 60_000,
  leaveDwellMs: 3 * 60_000,
  maxAgeMs: 10 * 60_000,
  cooldownMs: 15 * 60_000,
};

export function alertConfig(minDwellSec: number, over: Partial<AlertConfig> = {}): AlertConfig {
  const floor = Math.max(0, Number.isFinite(minDwellSec) ? minDwellSec * 1000 : 0);
  const c = { ...ALERT_DEFAULTS, ...over };
  return { ...c, arriveDwellMs: Math.max(c.arriveDwellMs, floor), leaveDwellMs: Math.max(c.leaveDwellMs, floor) };
}

/** What People.alertView() hands over. No coordinates by construction. */
export interface Observation {
  place_id: string | null;
  place_name: string | null;
  /** When the current stretch (the open visit) began: its first fix. */
  arrived_ms: number;
  last_fix_ms: number;
  /** implausibleFix() on the fix that opened the visit, or null. */
  implausible: string | null;
}

/** Per-person tracked state. `confirmed === undefined` means "not seeded yet". */
export interface Track {
  confirmed?: string | null;
  confirmed_name?: string | null;
  /** First moment seen somewhere other than `confirmed`, while unconfirmed. */
  leave_at: number | null;
}

export interface PlaceEvent {
  person: string;
  kind: AlertKind;
  place_id: string;
  place_name: string;
  /** When it happened (fix time), not when it was confirmed. */
  at_ms: number;
}

/**
 * Gate 1: one observation in, the confirmed transitions out.
 *
 * Pure. Called on every stored point and on a timer (the phone goes quiet on
 * arrival, so the dwell often completes with no new fix).
 */
export function step(person: string, track: Track, obs: Observation, now: number, cfg: AlertConfig): { track: Track; events: PlaceEvent[] } {
  // Boot, or a person seen for the first time: whatever is true now was not
  // just observed happening. Seed silently.
  if (track.confirmed === undefined) {
    return { track: { confirmed: obs.place_id, confirmed_name: obs.place_name, leave_at: null }, events: [] };
  }
  if (obs.place_id === track.confirmed) {
    // Back before the dwell: the departure never happened.
    return { track: { ...track, confirmed_name: obs.place_name ?? track.confirmed_name ?? null, leave_at: null }, events: [] };
  }
  const leaveAt = track.leave_at ?? obs.arrived_ms;
  const dwell = obs.place_id === null ? cfg.leaveDwellMs : cfg.arriveDwellMs;
  if (now - obs.arrived_ms < dwell) {
    return { track: { ...track, leave_at: leaveAt }, events: [] };
  }
  const events: PlaceEvent[] = [];
  if (track.confirmed !== null) {
    events.push({ person, kind: 'leave', place_id: track.confirmed, place_name: track.confirmed_name ?? track.confirmed, at_ms: Math.min(leaveAt, obs.arrived_ms) });
  }
  if (obs.place_id !== null) {
    events.push({ person, kind: 'arrive', place_id: obs.place_id, place_name: obs.place_name ?? obs.place_id, at_ms: obs.arrived_ms });
  }
  return { track: { confirmed: obs.place_id, confirmed_name: obs.place_name, leave_at: null }, events };
}

/**
 * Gate 1b: the FAST ARRIVAL path. When may an arrival be believed before the
 * full dwell?
 *
 * Measured on CT117 (2026-12-06, 58 arrivals): the phone's first fix inside a
 * place lands within seconds of the crossing, and then the 180 s dwell is ~90%
 * of the wait for the push. The dwell exists so a drive-by or a GPS blip never
 * alerts. Evidence that rules both out does the same job sooner: the phone
 * itself says it has STOPPED, inside the place, with a tight fix.
 *
 * All of these, or the normal dwell applies:
 *  - a pending ARRIVAL at a named place (never a departure: leaving keeps its
 *    full dwell), the opening fix plausible, no collector exit since it opened;
 *  - at least `fastDwellMs` since the first fix inside;
 *  - at least `minFixes` fixes in the visit, EVERY one with a known accuracy
 *    no worse than `maxAccuracyM` and inside the radius — one coarse or edge
 *    fix and the fast path is off for this visit (never act on bad data);
 *  - the NEWEST fix: speed known and at most `maxSpeedMps` (stopped or on
 *    foot — a drive-by is moving), firmly inside (its depth inside the radius
 *    at least its own accuracy), and no older than `maxFixAgeMs`.
 * judge() still runs afterwards, unchanged: stale, implausible, cooldown.
 * Pure.
 */
export interface FastArrivalConfig {
  fastDwellMs: number;
  maxAccuracyM: number;
  maxSpeedMps: number;
  minFixes: number;
  maxFixAgeMs: number;
}

export const FAST_ARRIVAL_DEFAULTS: FastArrivalConfig = {
  fastDwellMs: 60_000,
  maxAccuracyM: 25,
  maxSpeedMps: 1.0,
  minFixes: 2,
  maxFixAgeMs: 2 * 60_000,
};

/** What People.arrivalEvidence() hands over: distances to the boundary, no coordinates. */
export interface ArrivalEvidence {
  place_id: string;
  arrived_ms: number;
  exited: boolean;
  fixes: Array<{ ts: number; accuracy: number | null; speed: number | null; depth_m: number }>;
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** True when `obs` is an arrival still waiting for its dwell. */
export function pendingArrival(track: Track, obs: Observation): boolean {
  return track.confirmed !== undefined && obs.place_id !== null && obs.place_id !== track.confirmed;
}

export function fastArrivalOk(track: Track, obs: Observation, ev: ArrivalEvidence | null | undefined, now: number, f: FastArrivalConfig): boolean {
  if (!pendingArrival(track, obs) || obs.implausible || !ev) return false;
  if (ev.place_id !== obs.place_id || ev.arrived_ms !== obs.arrived_ms || ev.exited) return false;
  if (now - obs.arrived_ms < f.fastDwellMs) return false;
  if (ev.fixes.length < Math.max(2, f.minFixes)) return false;
  for (const x of ev.fixes) {
    if (!finite(x.accuracy) || x.accuracy < 0 || x.accuracy > f.maxAccuracyM) return false;
    if (!finite(x.depth_m) || x.depth_m < 0) return false;
  }
  const last = ev.fixes[ev.fixes.length - 1]!;
  if (!finite(last.ts) || last.ts <= obs.arrived_ms || last.ts > now + FUTURE_TOLERANCE_MS || now - last.ts > f.maxFixAgeMs) return false;
  if (!finite(last.speed) || last.speed < 0 || last.speed > f.maxSpeedMps) return false;
  return last.depth_m >= (last.accuracy as number);
}

/**
 * When the pending change (if any) next becomes decidable: the end of its
 * dwell, or sooner when the fast path's evidence is already in and only the
 * fast dwell is outstanding. Null when nothing is pending. Pure. The engine
 * sets a timer for it, so a confirmation lands on time instead of on the next
 * 30 s tick (the phone is usually silent by then).
 */
export function nextDueMs(track: Track, obs: Observation, ev: ArrivalEvidence | null | undefined, now: number, cfg: AlertConfig, f: FastArrivalConfig | null): number | null {
  if (track.confirmed === undefined || obs.place_id === track.confirmed) return null;
  let due = obs.arrived_ms + (obs.place_id === null ? cfg.leaveDwellMs : cfg.arriveDwellMs);
  if (f && pendingArrival(track, obs)) {
    const at = Math.max(now, obs.arrived_ms + f.fastDwellMs);
    if (at < due && fastArrivalOk(track, obs, ev, at, f)) due = at;
  }
  return due;
}

export type Verdict = 'send' | 'stale' | 'implausible' | 'duplicate';

export const cooldownKey = (e: Pick<PlaceEvent, 'person' | 'place_id' | 'kind'>): string => `${e.person}|${e.place_id}|${e.kind}`;

/** Gate 2: is this event good enough to tell anybody about? Pure. */
export function judge(e: PlaceEvent, obs: Observation, now: number, lastSent: ReadonlyMap<string, number>, cfg: AlertConfig): Verdict {
  if (!Number.isFinite(e.at_ms) || e.at_ms > now + FUTURE_TOLERANCE_MS || now - e.at_ms > cfg.maxAgeMs) return 'stale';
  if (!Number.isFinite(obs.last_fix_ms) || now - obs.last_fix_ms > cfg.maxAgeMs + cfg.leaveDwellMs) return 'stale';
  if (obs.implausible) return 'implausible';
  const prev = lastSent.get(cooldownKey(e));
  if (prev !== undefined && now - prev < cfg.cooldownMs) return 'duplicate';
  return 'send';
}

// ------------------------------------------------------ arrived together ---

export interface TogetherConfig {
  /** The other person's fix must be within this of the place's edge. */
  nearM: number;
  /** ...and no older than this when the arrival is confirmed. */
  freshMs: number;
  /** Crossing into the same place up to this long BEFORE the arrival still counts as together. */
  crossMs: number;
  /** A suppression covers the partner's own arrival at that place for this long. */
  rememberMs: number;
}

export const TOGETHER_DEFAULTS: TogetherConfig = {
  nearM: 150,
  freshMs: 2 * 60_000,
  crossMs: 3 * 60_000,
  rememberMs: 10 * 60_000,
};

/** The other person, as seen at the instant someone's arrival is confirmed. */
export interface Companion {
  person: string;
  /** People.alertView(), or null when unknown. */
  obs: Observation | null;
  /** Their newest stored fix, or null. */
  fix: { ts: number; lat: number; lon: number; accuracy: number | null } | null;
  paused: boolean;
}

export interface PlaceGeo { lat: number; lon: number; radius_m: number }

export type TogetherWhy = 'crossed_in' | 'nearby';

/**
 * Did this ARRIVAL happen together with one of `others`? Pure.
 *
 * Only positive evidence suppresses: a paused, unknown, stale or inaccurate
 * companion is never "together". `others` must already exclude the arriving
 * person and every pet.
 */
export function arrivedWith(
  e: PlaceEvent, others: readonly Companion[], place: PlaceGeo | null, now: number,
  cfg: AlertConfig, t: TogetherConfig = TOGETHER_DEFAULTS,
): { person: string; why: TogetherWhy } | null {
  if (e.kind !== 'arrive') return null;
  for (const o of others) {
    if (o.person === e.person || o.paused) continue;
    const ob = o.obs;
    if (ob && ob.place_id === e.place_id) {
      // Inside the same place. Together only if they crossed in around the
      // same moment; inside since well before is "already there".
      const fresh = Number.isFinite(ob.last_fix_ms) && now - ob.last_fix_ms <= cfg.maxAgeMs && ob.last_fix_ms <= now + FUTURE_TOLERANCE_MS;
      if (fresh && !ob.implausible && Number.isFinite(ob.arrived_ms) && ob.arrived_ms >= e.at_ms - t.crossMs) return { person: o.person, why: 'crossed_in' };
      continue;
    }
    const f = o.fix;
    if (!f || !place) continue;
    if (![f.ts, f.lat, f.lon, place.lat, place.lon, place.radius_m].every(Number.isFinite)) continue;
    if (now - f.ts > t.freshMs || f.ts > now + FUTURE_TOLERANCE_MS) continue;
    if (f.accuracy !== null && (!Number.isFinite(f.accuracy) || f.accuracy > t.nearM)) continue;
    const fromEdge = haversineM(f.lat, f.lon, place.lat, place.lon) - place.radius_m;
    if (fromEdge <= t.nearM) return { person: o.person, why: 'nearby' };
  }
  return null;
}

export interface Viewer {
  user: string;
  role: string;
  /** canSurface(policy, role, 'people').allow */
  surfaceAllowed: boolean;
}

export interface PrefRow { viewer: string; person: string; place_id: string; arrive: boolean; leave: boolean }
export interface Quiet { start: string; end: string }

/** "HH:MM" → minutes since midnight, or null. */
export function hhmm(s: unknown): number | null {
  if (typeof s !== 'string') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Inside [start, end), wrapping midnight when end < start. start === end is "never". */
export function inQuiet(q: Quiet | null | undefined, minuteOfDay: number): boolean {
  if (!q) return false;
  const a = hhmm(q.start); const b = hhmm(q.end);
  if (a === null || b === null || a === b) return false;
  return a < b ? minuteOfDay >= a && minuteOfDay < b : minuteOfDay >= a || minuteOfDay < b;
}

export type SkipReason = 'not_allowed' | 'not_enabled' | 'quiet_hours';

/**
 * Gate 3: who is told. Pure.
 *
 * `visibleTo` is the person's `visible_to` from config/people.yaml. Default
 * OFF is structural: no preference row, no push — self included, so "do not
 * tell me about my own arrivals unless I asked" needs no special case, and
 * none is added that could drift from it.
 */
export function recipients(
  e: PlaceEvent, visibleTo: readonly string[], viewers: readonly Viewer[],
  prefOf: (viewer: string, person: string, place: string) => { arrive: boolean; leave: boolean } | undefined,
  quietOf: (viewer: string) => Quiet | null, minuteOfDay: number,
): { send: string[]; skipped: Array<{ user: string; why: SkipReason }> } {
  const send: string[] = [];
  const skipped: Array<{ user: string; why: SkipReason }> = [];
  for (const v of viewers) {
    if (!v.surfaceAllowed || !visibleTo.includes(v.role)) { skipped.push({ user: v.user, why: 'not_allowed' }); continue; }
    const pref = prefOf(v.user, e.person, e.place_id);
    if (!pref || pref[e.kind] !== true) { skipped.push({ user: v.user, why: 'not_enabled' }); continue; }
    if (inQuiet(quietOf(v.user), minuteOfDay)) { skipped.push({ user: v.user, why: 'quiet_hours' }); continue; }
    send.push(v.user);
  }
  return { send, skipped };
}

/**
 * Which playful line an event gets: a template index (see
 * src/place-alert-text.ts), plus what the template needs to know beyond the
 * event itself. Chosen ONCE per event so everybody told sees the same line.
 */
export interface Flair { index: number; placeKind?: string | null; pet?: boolean }

/**
 * The words on the lock screen. Person and place names, never a position.
 *
 * With `flair` (what the engine always passes) the title is one of the
 * playful templates in src/place-alert-text.ts; without it, the plain
 * "Vida arrived at Work" — kept as the fallback and as the reference wording.
 */
export function alertText(e: PlaceEvent, personName: string, viewer: string, timeLabel: string, flair?: Flair): { title: string; body: string } {
  const self = viewer === e.person;
  if (flair) {
    const title = funText({ kind: e.kind, who: personName, place: e.place_name, placeKind: flair.placeKind, pet: flair.pet }, flair.index, self);
    return { title, body: timeLabel };
  }
  const who = self ? 'You' : personName;
  const title = e.kind === 'arrive' ? `${who} arrived at ${e.place_name}` : `${who} left ${e.place_name}`;
  return { title, body: timeLabel };
}

// --------------------------------------------------------------- engine ---

export interface AlertsDeps {
  dataDir: string;
  mode: AlertMode;
  tz: string;
  cfg: AlertConfig;
  people: {
    list(): Array<{ key: string; name: string; visible_to: string[]; ha_person?: string | null }>;
    alertView(person: string): Observation | null;
    /** The saved places, for the icon kind that picks a message pool and the "nearby" test. Optional: a bare stub still works. */
    places?(): Array<{ id: string; icon: string | null; lat?: number; lon?: number; radius_m?: number }>;
    /** Newest stored fix, for "arrived together". Absent → only the crossed-in rule applies. */
    lastPoint?(person: string): { ts: number; lat: number; lon: number; accuracy: number | null } | null;
    isPaused?(person: string, nowMs?: number): boolean;
    /** The open visit's fixes as boundary distances, for the fast arrival path. Optional: without it every arrival waits the full dwell. */
    arrivalEvidence?(person: string): ArrivalEvidence | null;
  };
  /** Arrived-together thresholds; TOGETHER_DEFAULTS when absent. */
  together?: TogetherConfig;
  /** Fast arrival thresholds (see fastArrivalOk). `false` turns the fast path off. */
  fast?: Partial<FastArrivalConfig> | false;
  /** Template picker, `n` → [0, n). Math.random when absent; tests pass seededPicker(). */
  pick?: (n: number) => number;
  /**
   * An extra line for an ARRIVAL push body ("Back from a 120-mile adventure
   * 🎉"), per viewer, or null. The Map's fun set (src/fun.ts `cheer`): only
   * for Home after a long trip, and only for a viewer who opted in.
   */
  cheer?: (person: string, placeId: string, arrivedMs: number, viewer: string) => string | null;
  /** Every casa user who could be told anything, with their role. */
  viewers: () => Viewer[];
  push: {
    configured(): boolean;
    sendToUser(user: string, payload: unknown): Promise<{ sent: number; failed: number; pruned: number; errors: string[] }>;
  };
  log: (m: string) => void;
  now?: () => number;
}

export interface AlertLogEntry {
  at: number;
  person: string;
  kind: AlertKind;
  place: string;
  event_ms: number;
  verdict: Verdict | 'no_recipients' | 'together';
  to: string[];
  skipped: Array<{ user: string; why: SkipReason }>;
  dry_run: boolean;
  errors: string[];
}

export class PlaceAlerts {
  private db: Database.Database;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastSent = new Map<string, number>();
  /** Last template index per pool, so the same line never comes up twice running. */
  private lastLine = new Map<string, number>();
  private busy = new Set<string>();
  readonly counts = { sent: 0, would_send: 0, failed: 0, pruned: 0, stale: 0, implausible: 0, duplicate: 0, quiet_hours: 0, together: 0 };
  /** `${person}|${place}` → until when that person's arrival there is suppressed (arrived together with someone). */
  private togetherUntil = new Map<string, { until: number; with: string }>();
  /** Per-person timer for the moment a pending change's dwell completes. Only while start()ed. */
  private dueTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Arrivals confirmed by the fast path rather than the full dwell. */
  fastArrivals = 0;
  last_error: string | null = null;
  last_error_at: number | null = null;
  /** Per-viewer last delivery problem, for that viewer's settings page. */
  private viewerError = new Map<string, { at: number; error: string }>();
  readonly recent: AlertLogEntry[] = [];

  constructor(private readonly deps: AlertsDeps) {
    this.db = new Database(join(deps.dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS place_alert_prefs (
        viewer   TEXT NOT NULL,
        person   TEXT NOT NULL,
        place_id TEXT NOT NULL,
        arrive   INTEGER NOT NULL DEFAULT 0,
        leave    INTEGER NOT NULL DEFAULT 0,
        updated_ms INTEGER NOT NULL,
        PRIMARY KEY (viewer, person, place_id)
      );
      CREATE TABLE IF NOT EXISTS place_alert_quiet (
        viewer TEXT PRIMARY KEY,
        start  TEXT NOT NULL,
        end    TEXT NOT NULL,
        updated_ms INTEGER NOT NULL
      );
      -- The confirmed place per person survives a restart, so a deploy in the
      -- middle of a dwell neither loses the event nor re-seeds over it.
      CREATE TABLE IF NOT EXISTS place_alert_track (
        person TEXT PRIMARY KEY,
        confirmed TEXT,
        confirmed_name TEXT,
        leave_at INTEGER,
        updated_ms INTEGER NOT NULL
      );
    `);
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  get mode(): AlertMode { return this.deps.mode; }

  // ------------------------------------------------------------ prefs ---
  prefs(viewer: string): PrefRow[] {
    return (this.db.prepare('SELECT viewer,person,place_id,arrive,leave FROM place_alert_prefs WHERE viewer=? AND (arrive=1 OR leave=1)').all(viewer) as Array<Record<string, unknown>>)
      .map((r) => ({ viewer: String(r.viewer), person: String(r.person), place_id: String(r.place_id), arrive: r.arrive === 1, leave: r.leave === 1 }));
  }

  setPref(viewer: string, person: string, placeId: string, arrive: boolean, leave: boolean): void {
    if (!arrive && !leave) {
      this.db.prepare('DELETE FROM place_alert_prefs WHERE viewer=? AND person=? AND place_id=?').run(viewer, person, placeId);
      return;
    }
    this.db.prepare(`INSERT INTO place_alert_prefs (viewer,person,place_id,arrive,leave,updated_ms) VALUES (?,?,?,?,?,?)
      ON CONFLICT(viewer,person,place_id) DO UPDATE SET arrive=excluded.arrive, leave=excluded.leave, updated_ms=excluded.updated_ms`)
      .run(viewer, person, placeId, arrive ? 1 : 0, leave ? 1 : 0, this.now());
  }

  private prefOf = (viewer: string, person: string, place: string): { arrive: boolean; leave: boolean } | undefined => {
    const r = this.db.prepare('SELECT arrive,leave FROM place_alert_prefs WHERE viewer=? AND person=? AND place_id=?').get(viewer, person, place) as { arrive: number; leave: number } | undefined;
    return r ? { arrive: r.arrive === 1, leave: r.leave === 1 } : undefined;
  };

  quiet(viewer: string): Quiet | null {
    const r = this.db.prepare('SELECT start,end FROM place_alert_quiet WHERE viewer=?').get(viewer) as Quiet | undefined;
    return r ?? null;
  }

  setQuiet(viewer: string, q: Quiet | null): void {
    if (!q) { this.db.prepare('DELETE FROM place_alert_quiet WHERE viewer=?').run(viewer); return; }
    this.db.prepare(`INSERT INTO place_alert_quiet (viewer,start,end,updated_ms) VALUES (?,?,?,?)
      ON CONFLICT(viewer) DO UPDATE SET start=excluded.start, end=excluded.end, updated_ms=excluded.updated_ms`)
      .run(viewer, q.start, q.end, this.now());
  }

  viewerStatus(viewer: string): { at: number; error: string } | null {
    return this.viewerError.get(viewer) ?? null;
  }

  // ------------------------------------------------------------ track ---
  private loadTrack(person: string): Track {
    const r = this.db.prepare('SELECT confirmed,confirmed_name,leave_at FROM place_alert_track WHERE person=?').get(person) as
      { confirmed: string | null; confirmed_name: string | null; leave_at: number | null } | undefined;
    return r ? { confirmed: r.confirmed, confirmed_name: r.confirmed_name, leave_at: r.leave_at } : { leave_at: null };
  }

  private saveTrack(person: string, t: Track): void {
    this.db.prepare(`INSERT INTO place_alert_track (person,confirmed,confirmed_name,leave_at,updated_ms) VALUES (?,?,?,?,?)
      ON CONFLICT(person) DO UPDATE SET confirmed=excluded.confirmed, confirmed_name=excluded.confirmed_name, leave_at=excluded.leave_at, updated_ms=excluded.updated_ms`)
      .run(person, t.confirmed ?? null, t.confirmed_name ?? null, t.leave_at, this.now());
  }

  // ------------------------------------------------------------- loop ---
  start(tickMs = 30_000): void {
    if (this.deps.mode === 'off' || this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, tickMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.dueTimers.values()) clearTimeout(t);
    this.dueTimers.clear();
    this.db.close();
  }

  async tick(): Promise<void> {
    for (const p of this.deps.people.list()) await this.observe(p.key);
  }

  /** Evaluate one person now. Safe to call on every stored point. */
  async observe(person: string): Promise<AlertLogEntry[]> {
    if (this.deps.mode === 'off' || this.busy.has(person)) return [];
    this.busy.add(person);
    try {
      const obs = this.deps.people.alertView(person);
      if (!obs) return [];
      const now = this.now();
      const before = this.loadTrack(person);
      const { cfg, ev } = this.cfgFor(person, before, obs, now);
      const { track, events } = step(person, before, obs, now, cfg);
      if (track.confirmed !== before.confirmed || track.leave_at !== before.leave_at || track.confirmed_name !== before.confirmed_name || before.confirmed === undefined) {
        this.saveTrack(person, track);
      }
      this.scheduleDue(person, track, obs, ev, now);
      const out: AlertLogEntry[] = [];
      for (const e of events) out.push(await this.dispatch(e, obs, now));
      return out;
    } finally {
      this.busy.delete(person);
    }
  }

  private fastCfg(): FastArrivalConfig | null {
    return this.deps.fast === false ? null : { ...FAST_ARRIVAL_DEFAULTS, ...(this.deps.fast ?? {}) };
  }

  /**
   * The dwell config for this observation: the normal one, or — for a
   * pending arrival the fast path vouches for — the arrival dwell shortened to
   * the fast dwell. Reads evidence only while an arrival is pending.
   */
  private cfgFor(person: string, track: Track, obs: Observation, now: number): { cfg: AlertConfig; ev: ArrivalEvidence | null } {
    const f = this.fastCfg();
    if (!f || !pendingArrival(track, obs) || !this.deps.people.arrivalEvidence) return { cfg: this.deps.cfg, ev: null };
    let ev: ArrivalEvidence | null = null;
    try { ev = this.deps.people.arrivalEvidence(person); } catch { return { cfg: this.deps.cfg, ev: null }; }
    if (now - obs.arrived_ms >= this.deps.cfg.arriveDwellMs || !fastArrivalOk(track, obs, ev, now, f)) return { cfg: this.deps.cfg, ev };
    this.fastArrivals += 1;
    const last = ev!.fixes[ev!.fixes.length - 1]!;
    this.deps.log(`place-alerts: fast arrival ${person} at ${obs.place_name ?? obs.place_id} after ${Math.round((now - obs.arrived_ms) / 1000)} s (stopped ${last.speed} m/s, ±${Math.round(last.accuracy ?? 0)} m, ${ev!.fixes.length} fixes)`);
    return { cfg: { ...this.deps.cfg, arriveDwellMs: Math.min(this.deps.cfg.arriveDwellMs, f.fastDwellMs) }, ev };
  }

  /** Re-evaluate exactly when the pending change becomes decidable, not on the next tick. */
  private scheduleDue(person: string, track: Track, obs: Observation, ev: ArrivalEvidence | null, now: number): void {
    const old = this.dueTimers.get(person);
    if (old) { clearTimeout(old); this.dueTimers.delete(person); }
    if (!this.timer) return; // not started (tests, mode off): the caller drives observe()
    const due = nextDueMs(track, obs, ev, now, this.deps.cfg, this.fastCfg());
    if (due === null) return;
    const t = setTimeout(() => {
      this.dueTimers.delete(person);
      void this.observe(person).catch((err) => this.deps.log(`place-alerts: ${(err as Error).message}`));
    }, Math.min(Math.max(0, due - now) + 50, this.deps.cfg.leaveDwellMs + this.deps.cfg.arriveDwellMs));
    t.unref?.();
    this.dueTimers.set(person, t);
  }

  private minuteOfDay(ms: number): number {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: this.deps.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    return h * 60 + m;
  }

  private timeLabel(ms: number): string {
    return new Intl.DateTimeFormat('en-US', { timeZone: this.deps.tz, hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
  }

  private record(entry: AlertLogEntry): AlertLogEntry {
    this.recent.unshift(entry);
    this.recent.length = Math.min(this.recent.length, 50);
    return entry;
  }

  private async dispatch(e: PlaceEvent, obs: Observation, now: number): Promise<AlertLogEntry> {
    const base = { at: now, person: e.person, kind: e.kind, place: e.place_name, event_ms: e.at_ms, dry_run: this.deps.mode === 'dry-run' };
    const verdict = judge(e, obs, now, this.lastSent, this.deps.cfg);
    if (verdict !== 'send') {
      this.counts[verdict] += 1;
      this.deps.log(`place-alerts: ${e.person} ${e.kind} ${e.place_name} not sent (${verdict}, event ${Math.round((now - e.at_ms) / 1000)} s old)`);
      return this.record({ ...base, verdict, to: [], skipped: [], errors: [] });
    }
    const pc = this.deps.people.list().find((p) => p.key === e.person);
    const partner = this.togetherCheck(e, pc, now);
    if (partner) {
      this.lastSent.set(cooldownKey(e), now);
      this.counts.together += 1;
      this.deps.log(`place-alerts: ${e.person} arrive ${e.place_name} not sent (arrived together with ${partner.person}, ${partner.why})`);
      return this.record({ ...base, verdict: 'together', to: [], skipped: [], errors: [] });
    }
    const { send, skipped } = recipients(e, pc?.visible_to ?? [], this.deps.viewers(), this.prefOf, (v) => this.quiet(v), this.minuteOfDay(now));
    this.counts.quiet_hours += skipped.filter((s) => s.why === 'quiet_hours').length;
    // Cooldown is per EVENT, not per recipient: the event happened and was handled.
    this.lastSent.set(cooldownKey(e), now);
    if (send.length === 0) return this.record({ ...base, verdict: 'no_recipients', to: [], skipped, errors: [] });
    const errors: string[] = [];
    const flair = this.flairFor(e, pc);
    for (const viewer of send) {
      const words = alertText(e, pc?.name ?? e.person, viewer, this.timeLabel(e.at_ms), flair);
      let cheer: string | null = null;
      if (e.kind === 'arrive') { try { cheer = this.deps.cheer?.(e.person, e.place_id, e.at_ms, viewer) ?? null; } catch { /* a cheer is decoration */ } }
      const { title } = words;
      const body = cheer ? `${words.body} · ${cheer}` : words.body;
      if (this.deps.mode === 'dry-run') {
        this.counts.would_send += 1;
        this.deps.log(`place-alerts DRY RUN: would push to ${viewer}: "${title}" (${body})`);
        continue;
      }
      const payload = { aps: { alert: { title, body }, sound: 'default', 'thread-id': `place-${e.person}` }, casa_url: 'casa://map' };
      const r = await this.deps.push.sendToUser(viewer, payload);
      this.counts.sent += r.sent;
      this.counts.pruned += r.pruned;
      if (r.failed > 0) {
        this.counts.failed += r.failed;
        const msg = `${viewer}: ${r.errors.join('; ')}`.slice(0, 300);
        errors.push(msg);
        this.last_error = msg;
        this.last_error_at = now;
        this.viewerError.set(viewer, { at: now, error: r.errors.join('; ').slice(0, 300) });
        this.deps.log(`place-alerts: delivery FAILED for "${title}" → ${msg}`);
      } else {
        this.viewerError.delete(viewer);
        this.deps.log(`place-alerts: sent "${title}" to ${viewer} (${r.sent} device${r.sent === 1 ? '' : 's'})`);
      }
    }
    return this.record({ ...base, verdict: 'send', to: send, skipped, errors });
  }

  /**
   * Arrived together? Only for a PERSON's arrival (never a pet's, never a
   * leave). Consumes a remembered suppression first; otherwise asks
   * arrivedWith() and, on a match, remembers it for the partner here.
   * Any error reading the companion's state counts as "not together": the
   * alert goes out, and the error is logged.
   */
  private togetherCheck(e: PlaceEvent, pc: { ha_person?: string | null } | undefined, now: number): { person: string; why: TogetherWhy | 'remembered' } | null {
    if (e.kind !== 'arrive' || !pc?.ha_person) return null;
    const t = this.deps.together ?? TOGETHER_DEFAULTS;
    for (const [k, v] of this.togetherUntil) if (v.until <= now) this.togetherUntil.delete(k);
    const key = `${e.person}|${e.place_id}`;
    const memo = this.togetherUntil.get(key);
    if (memo) { this.togetherUntil.delete(key); return { person: memo.with, why: 'remembered' }; }
    let hit: { person: string; why: TogetherWhy } | null = null;
    try {
      const p = this.deps.people;
      const others: Companion[] = p.list()
        .filter((o) => o.key !== e.person && !!o.ha_person)
        .map((o) => ({ person: o.key, obs: p.alertView(o.key), fix: p.lastPoint?.(o.key) ?? null, paused: p.isPaused?.(o.key, now) ?? false }));
      const pl = p.places?.().find((q) => q.id === e.place_id);
      const geo = pl && typeof pl.lat === 'number' && typeof pl.lon === 'number' && typeof pl.radius_m === 'number' ? { lat: pl.lat, lon: pl.lon, radius_m: pl.radius_m } : null;
      hit = arrivedWith(e, others, geo, now, this.deps.cfg, t);
    } catch (err) {
      this.deps.log(`place-alerts: arrived-together check FAILED for ${e.person} at ${e.place_name} (${(err as Error).message}); sending as usual`);
      return null;
    }
    if (hit) this.togetherUntil.set(`${hit.person}|${e.place_id}`, { until: now + t.rememberMs, with: e.person });
    return hit;
  }

  /** Pick this event's line. Pure presentation: no gate above reads it. */
  private flairFor(e: PlaceEvent, pc: { ha_person?: string | null } | undefined): Flair {
    let placeKind: string | null = null;
    try { placeKind = this.deps.people.places?.().find((q) => q.id === e.place_id)?.icon ?? null; } catch { /* the name still guesses a pool */ }
    // A pet is a tracker: a member with no `person` entity (PersonLive.kind).
    const pet = !!pc && !pc.ha_person;
    const pool = poolFor({ kind: e.kind, place: e.place_name, placeKind, pet });
    const index = pickIndex(pool.list.length, this.lastLine.get(pool.key), this.deps.pick ?? randomPicker);
    this.lastLine.set(pool.key, index);
    return { index, placeKind, pet };
  }

  /** One clearly labelled test push to the caller's OWN devices. */
  async test(viewer: string): Promise<{ sent: number; failed: number; errors: string[]; dry_run: boolean }> {
    const payload = { aps: { alert: { title: 'Test: place alerts', body: 'This is a test. Arrival and departure alerts can reach this phone.' }, sound: 'default', 'thread-id': 'place-test' }, casa_url: 'casa://alerts' };
    if (this.deps.mode !== 'live') {
      this.deps.log(`place-alerts DRY RUN: would send a test push to ${viewer}`);
      return { sent: 0, failed: 0, errors: [], dry_run: true };
    }
    const r = await this.deps.push.sendToUser(viewer, payload);
    if (r.failed > 0) {
      this.counts.failed += r.failed;
      this.last_error = `${viewer} (test): ${r.errors.join('; ')}`.slice(0, 300);
      this.last_error_at = this.now();
      this.viewerError.set(viewer, { at: this.now(), error: r.errors.join('; ').slice(0, 300) });
    } else {
      this.viewerError.delete(viewer);
    }
    return { sent: r.sent, failed: r.failed, errors: r.errors, dry_run: false };
  }

  /** For /api/v1/health. Counts and the last problem; names but never positions. */
  stats(): Record<string, unknown> {
    return {
      mode: this.deps.mode,
      apns_configured: this.deps.push.configured(),
      ...this.counts,
      fast_arrivals: this.fastArrivals,
      last_error: this.last_error,
      last_error_at: this.last_error_at,
      recent: this.recent.slice(0, 10),
    };
  }
}
