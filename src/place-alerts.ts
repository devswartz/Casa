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
 *     `CASA_LOCATION_MIN_DWELL_SEC`). Coming back before the dwell cancels the
 *     pending departure. Boot seeds silently. `nextDueMs()` + a per-person
 *     timer re-evaluate the moment a dwell completes instead of on the 30 s
 *     tick. DEPARTURES are only ever announced this way.
 *  1b. `earlyArrival()` — ARRIVALS DO NOT WAIT (Devon, 2026-12-07: "I want the
 *     same crossing into home to fire the notification, no wait. I don't care
 *     about drive-bys"). The first CONFIDENT evidence of being inside a saved
 *     place — a fix whose accuracy circle lies inside the radius, from any
 *     source (casa:ios or the HA tracker), or a collector entry edge carrying
 *     such a fix — announces the arrival at once: no dwell, no speed test. The
 *     arrival is remembered in the track (`announced`), so the dwell's own
 *     later confirmation of that arrival is not sent again, GPS jitter at the
 *     edge cannot re-announce it, and only being CONFIDENTLY OUTSIDE (beyond
 *     radius + exit margin) for `rearmMs`, or a departure, re-arms it. This
 *     deliberately gives up, for arrivals only, the old guarantee that no
 *     alert fires for a stop the timeline later folds away: a drive-by or a
 *     one-minute drop-off now alerts. The timeline itself is untouched.
 *     An arrival with no confident fix still falls back to the dwell.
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
  /** A named place must hold this long before the arrival is believed —
   *  unless earlyArrival() had confident evidence first (the usual case). */
  arriveDwellMs: number;
  /** Away (or elsewhere) must hold this long before the departure is believed. */
  leaveDwellMs: number;
  /** Events older than this when confirmed are never sent. */
  maxAgeMs: number;
  /** One push per (person, place, kind) per this window. */
  cooldownMs: number;
}

/** Defaults. The dwells are floored at the visit machine's own fold threshold
 *  by `alertConfig()`, so a DEPARTURE (and a dwell-confirmed arrival) can never
 *  fire for a stay casa later erases. Early arrivals do not have that
 *  guarantee, by Devon's choice (2026-12-07): a drive-by can alert. */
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
  /** A place whose ARRIVAL was already announced early (earlyArrival) and is
   *  not yet `confirmed`, or cleared. One arrival alert per visit. */
  announced?: string | null;
  announced_name?: string | null;
  /** When the evidence behind `announced` was taken (fix / edge time). */
  announced_ms?: number | null;
  /** Since when the person has been confidently outside `announced`. */
  out_since?: number | null;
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
 * Gate 1b: EARLY ARRIVAL. Devon's decision (2026-12-07): an arrival is
 * announced on the FIRST confident evidence of being inside a saved place,
 * whichever source has it first. Replaces the 60 s "fast path", which waited
 * for a stopped fix the phone rarely sends in time (3 of 24 arrivals).
 *
 * Confident means `confidentInside()`: a known accuracy no worse than
 * `maxAccuracyM` and the whole accuracy circle inside the radius (depth inside
 * >= accuracy) — the same per-fix rule the fast path used. No dwell, no speed,
 * no fix count. Evidence is either:
 *  - a fix in the OPEN visit at that place (People.arrivalEvidence()), the
 *    visit's opening fix plausible and no collector exit since it opened —
 *    event time is the visit's arrival (its first fix inside); or
 *  - a collector ENTRY edge for that place carrying such a fix
 *    (People.entryEdge()), at most `edgeMaxAgeMs` old, with no exit after it
 *    and no stored fix newer than it (a newer fix is the better witness and
 *    the visit decides) — event time is the edge.
 * Never for a place already `confirmed` or already `announced`; never before
 * the track is seeded (boot is not an arrival). judge() still runs afterwards,
 * unchanged: stale, implausible, cooldown. Pure.
 */
export interface EarlyArrivalConfig {
  maxAccuracyM: number;
  edgeMaxAgeMs: number;
  /** Confidently outside an announced place this long re-arms its arrival. */
  rearmMs: number;
  /** "Confidently outside" = beyond radius + max(this, the fix's accuracy). The visit machine's CASA_LOCATION_EXIT_MARGIN_M. */
  exitMarginM: number;
}

export const EARLY_ARRIVAL_DEFAULTS: EarlyArrivalConfig = {
  maxAccuracyM: 25,
  edgeMaxAgeMs: 2 * 60_000,
  rearmMs: 3 * 60_000,
  exitMarginM: 50,
};

/** What People.arrivalEvidence() hands over: distances to the boundary, no coordinates. */
export interface ArrivalEvidence {
  place_id: string;
  arrived_ms: number;
  exited: boolean;
  fixes: Array<{ ts: number; accuracy: number | null; speed: number | null; depth_m: number }>;
}

/** What People.entryEdge() hands over: the newest entry edge with a fix. No coordinates. */
export interface EntryEdge {
  place_id: string;
  place_name: string;
  ts: number;
  accuracy: number | null;
  depth_m: number;
  exited: boolean;
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** The accuracy circle lies inside the place: known, tight, and depth >= accuracy. */
export function confidentInside(x: { accuracy: number | null; depth_m: number }, maxAccuracyM: number): boolean {
  return finite(x.accuracy) && x.accuracy >= 0 && x.accuracy <= maxAccuracyM && finite(x.depth_m) && x.depth_m >= x.accuracy;
}

/** True when `obs` is an arrival still waiting for its dwell. */
export function pendingArrival(track: Track, obs: Observation): boolean {
  return track.confirmed !== undefined && obs.place_id !== null && obs.place_id !== track.confirmed;
}

export interface EarlyHit { place_id: string; place_name: string; at_ms: number; via: 'fix' | 'edge'; evidence_ms: number; accuracy: number; depth_m: number }

export function earlyArrival(
  track: Track, obs: Observation, ev: ArrivalEvidence | null | undefined, edge: EntryEdge | null | undefined,
  now: number, c: EarlyArrivalConfig,
): EarlyHit | null {
  if (track.confirmed === undefined) return null;
  const fresh = (id: string): boolean => id !== track.confirmed && id !== (track.announced ?? null);
  if (pendingArrival(track, obs) && fresh(obs.place_id!) && !obs.implausible && ev
    && ev.place_id === obs.place_id && ev.arrived_ms === obs.arrived_ms && !ev.exited) {
    const hit = ev.fixes.find((x) => finite(x.ts) && x.ts <= now + FUTURE_TOLERANCE_MS && confidentInside(x, c.maxAccuracyM));
    if (hit) return { place_id: obs.place_id!, place_name: obs.place_name ?? obs.place_id!, at_ms: obs.arrived_ms, via: 'fix', evidence_ms: hit.ts, accuracy: hit.accuracy!, depth_m: hit.depth_m };
  }
  if (edge && fresh(edge.place_id) && !edge.exited && finite(edge.ts)
    && edge.ts <= now + FUTURE_TOLERANCE_MS && now - edge.ts <= c.edgeMaxAgeMs
    && !(finite(obs.last_fix_ms) && obs.last_fix_ms > edge.ts)
    && !(finite(track.announced_ms) && edge.ts <= track.announced_ms)
    && confidentInside(edge, c.maxAccuracyM)) {
    return { place_id: edge.place_id, place_name: edge.place_name, at_ms: edge.ts, via: 'edge', evidence_ms: edge.ts, accuracy: edge.accuracy!, depth_m: edge.depth_m };
  }
  return null;
}

/**
 * Keep or re-arm an announced arrival. Pure. `outside` is the newest fix when
 * it is CONFIDENTLY outside the announced place (beyond radius + margin,
 * margin at least its own accuracy), else null. Re-armed only after
 * `rearmMs` of that with no sighting back inside: jitter across the edge,
 * or a fix in the margin band, resets the clock.
 */
export function rearm(track: Track, obs: Observation, outside: { ts: number } | null, now: number, c: EarlyArrivalConfig): Track {
  if (!track.announced) return track;
  if (obs.place_id === track.announced || !outside || !(outside.ts > (track.announced_ms ?? -Infinity))) {
    return track.out_since == null ? track : { ...track, out_since: null };
  }
  const since = track.out_since ?? outside.ts;
  // Measured to NOW: the newest word is "outside", and a phone parked
  // elsewhere goes quiet, so waiting for a newer fix could wait forever.
  if (now - since >= c.rearmMs) return { ...track, announced: null, announced_name: null, announced_ms: null, out_since: null };
  return since === track.out_since ? track : { ...track, out_since: since };
}

/**
 * When the pending change (if any) next becomes decidable: the end of its
 * dwell. Null when nothing is pending. Pure. The engine sets a timer for it,
 * so a confirmation lands on time instead of on the next 30 s tick (the
 * phone is usually silent by then).
 */
export function nextDueMs(track: Track, obs: Observation, cfg: AlertConfig): number | null {
  if (track.confirmed === undefined || obs.place_id === track.confirmed) return null;
  return obs.arrived_ms + (obs.place_id === null ? cfg.leaveDwellMs : cfg.arriveDwellMs);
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
    /** The open visit's fixes as boundary distances, for the early arrival. Optional: without it (and entryEdge) every arrival waits the full dwell. */
    arrivalEvidence?(person: string): ArrivalEvidence | null;
    /** The newest collector entry edge carrying a fix, for the early arrival. Optional. */
    entryEdge?(person: string): EntryEdge | null;
  };
  /** Arrived-together thresholds; TOGETHER_DEFAULTS when absent. */
  together?: TogetherConfig;
  /** Early arrival thresholds (see earlyArrival). `false` turns it off: every arrival waits the dwell, as before 2026-12-07. */
  early?: Partial<EarlyArrivalConfig> | false;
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
  /** Arrivals announced early (earlyArrival) rather than after the full dwell. */
  earlyArrivals = 0;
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
    // Early arrivals (2026-12-07): the announced-but-unconfirmed arrival also
    // survives a restart, or a deploy mid-dwell would announce it twice.
    const cols = new Set((this.db.prepare('PRAGMA table_info(place_alert_track)').all() as Array<{ name: string }>).map((c) => c.name));
    for (const [col, type] of [['announced', 'TEXT'], ['announced_name', 'TEXT'], ['announced_ms', 'INTEGER'], ['out_since', 'INTEGER']] as const) {
      if (!cols.has(col)) this.db.exec(`ALTER TABLE place_alert_track ADD COLUMN ${col} ${type}`);
    }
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
    const r = this.db.prepare('SELECT confirmed,confirmed_name,leave_at,announced,announced_name,announced_ms,out_since FROM place_alert_track WHERE person=?').get(person) as
      { confirmed: string | null; confirmed_name: string | null; leave_at: number | null; announced: string | null; announced_name: string | null; announced_ms: number | null; out_since: number | null } | undefined;
    return r
      ? { confirmed: r.confirmed, confirmed_name: r.confirmed_name, leave_at: r.leave_at, announced: r.announced, announced_name: r.announced_name, announced_ms: r.announced_ms, out_since: r.out_since }
      : { leave_at: null };
  }

  private saveTrack(person: string, t: Track): void {
    this.db.prepare(`INSERT INTO place_alert_track (person,confirmed,confirmed_name,leave_at,announced,announced_name,announced_ms,out_since,updated_ms) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(person) DO UPDATE SET confirmed=excluded.confirmed, confirmed_name=excluded.confirmed_name, leave_at=excluded.leave_at,
        announced=excluded.announced, announced_name=excluded.announced_name, announced_ms=excluded.announced_ms, out_since=excluded.out_since, updated_ms=excluded.updated_ms`)
      .run(person, t.confirmed ?? null, t.confirmed_name ?? null, t.leave_at, t.announced ?? null, t.announced_name ?? null, t.announced_ms ?? null, t.out_since ?? null, this.now());
  }

  private static sameTrack(a: Track, b: Track): boolean {
    return a.confirmed === b.confirmed && a.confirmed_name === b.confirmed_name && a.leave_at === b.leave_at
      && (a.announced ?? null) === (b.announced ?? null) && (a.announced_name ?? null) === (b.announced_name ?? null)
      && (a.announced_ms ?? null) === (b.announced_ms ?? null) && (a.out_since ?? null) === (b.out_since ?? null);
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
      const early = this.earlyCfg();
      const out: AlertLogEntry[] = [];
      let track = before;
      // 1b. Early arrival: first confident evidence inside → announce now.
      const hit = early && before.confirmed !== undefined ? this.earlyHit(person, before, obs, now, early) : null;
      if (hit) {
        if (before.confirmed && obs.place_id !== before.confirmed) {
          // Still confirmed somewhere else, which the visit machine already
          // has them out of: that departure is the first half of this move.
          // Told now, before the arrival, as the dwell always paired them.
          const leave: PlaceEvent = { person, kind: 'leave', place_id: before.confirmed, place_name: before.confirmed_name ?? before.confirmed, at_ms: Math.min(before.leave_at ?? obs.arrived_ms, obs.arrived_ms) };
          out.push(await this.dispatch(leave, obs, now));
          track = { ...track, confirmed: null, confirmed_name: null, leave_at: null };
        }
        track = { ...track, announced: hit.place_id, announced_name: hit.place_name, announced_ms: hit.evidence_ms, out_since: null };
        this.earlyArrivals += 1;
        this.deps.log(`place-alerts: early arrival ${person} at ${hit.place_name} ${Math.round((now - hit.at_ms) / 1000)} s after the first fix inside (${hit.via}, ±${Math.round(hit.accuracy)} m, ${Math.round(hit.depth_m)} m inside)`);
        const e: PlaceEvent = { person, kind: 'arrive', place_id: hit.place_id, place_name: hit.place_name, at_ms: hit.at_ms };
        out.push(await this.dispatch(e, hit.via === 'edge' ? { ...obs, implausible: null, last_fix_ms: Math.max(obs.last_fix_ms, hit.evidence_ms) } : obs, now));
      } else if (early && track.announced) {
        track = rearm(track, obs, this.outsideOf(person, track.announced, early), now, early);
      }
      // 1. The dwell: departures, and arrivals nothing confident vouched for.
      const stepped = step(person, track, obs, now, this.deps.cfg);
      let next = stepped.track;
      let events = stepped.events;
      if (track.announced && next.confirmed !== track.confirmed) {
        // The dwell confirmed the announced arrival: it was already told.
        events = events.filter((e) => !(e.kind === 'arrive' && e.place_id === track.announced));
      }
      if (next.confirmed !== track.confirmed && next.confirmed !== null) {
        next = { ...next, announced: null, announced_name: null, announced_ms: null, out_since: null };
      } else {
        next = { ...next, announced: track.announced ?? null, announced_name: track.announced_name ?? null, announced_ms: track.announced_ms ?? null, out_since: track.out_since ?? null };
      }
      if (before.confirmed === undefined || !PlaceAlerts.sameTrack(before, next)) this.saveTrack(person, next);
      this.scheduleDue(person, next, obs, now);
      for (const e of events) out.push(await this.dispatch(e, obs, now));
      return out;
    } finally {
      this.busy.delete(person);
    }
  }

  private earlyCfg(): EarlyArrivalConfig | null {
    return this.deps.early === false ? null : { ...EARLY_ARRIVAL_DEFAULTS, ...(this.deps.early ?? {}) };
  }

  /** Read the evidence and ask earlyArrival(). A read that throws is no evidence: the dwell still applies. */
  private earlyHit(person: string, track: Track, obs: Observation, now: number, c: EarlyArrivalConfig): EarlyHit | null {
    let ev: ArrivalEvidence | null = null;
    let edge: EntryEdge | null = null;
    try {
      if (pendingArrival(track, obs)) ev = this.deps.people.arrivalEvidence?.(person) ?? null;
      edge = this.deps.people.entryEdge?.(person) ?? null;
    } catch (err) {
      this.deps.log(`place-alerts: arrival evidence for ${person} unreadable (${(err as Error).message}); waiting for the dwell`);
      return null;
    }
    return earlyArrival(track, obs, ev, edge, now, c);
  }

  /** The newest fix when it is CONFIDENTLY outside `placeId` (beyond radius + margin, margin >= its accuracy), else null. */
  private outsideOf(person: string, placeId: string, c: EarlyArrivalConfig): { ts: number } | null {
    try {
      const f = this.deps.people.lastPoint?.(person);
      const pl = this.deps.people.places?.().find((q) => q.id === placeId);
      if (!f || !pl || typeof pl.lat !== 'number' || typeof pl.lon !== 'number' || typeof pl.radius_m !== 'number') return null;
      if (![f.ts, f.lat, f.lon].every(Number.isFinite)) return null;
      const margin = Math.max(c.exitMarginM, finite(f.accuracy) ? f.accuracy : Infinity);
      return haversineM(f.lat, f.lon, pl.lat, pl.lon) > pl.radius_m + margin ? { ts: f.ts } : null;
    } catch { return null; }
  }

  /** Re-evaluate exactly when the pending change becomes decidable, not on the next tick. */
  private scheduleDue(person: string, track: Track, obs: Observation, now: number): void {
    const old = this.dueTimers.get(person);
    if (old) { clearTimeout(old); this.dueTimers.delete(person); }
    if (!this.timer) return; // not started (tests, mode off): the caller drives observe()
    const due = nextDueMs(track, obs, this.deps.cfg);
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
      early_arrivals: this.earlyArrivals,
      last_error: this.last_error,
      last_error_at: this.last_error_at,
      recent: this.recent.slice(0, 10),
    };
  }
}
