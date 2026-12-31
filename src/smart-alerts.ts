/**
 * SMART ALERTS for the Map: "Miley is about 5 min from Home 🚗", plus four
 * opt-in "unexpected" nudges: hasn't left, somewhere new, phone gone quiet
 * (and back online), and late.
 *
 * OPT-IN, per viewer, per person, per alert (and per place where a place is
 * involved). DEFAULT OFF: no row, no push, and no work. A person nobody has
 * switched anything on for is never even looked at.
 *
 * SAME RAILS AS PLACE ALERTS (src/place-alerts.ts), on purpose:
 *  - the same MODE (CASA_PLACE_ALERTS: live / dry-run / off),
 *  - the same QUIET HOURS (the viewer's place-alert quiet hours),
 *  - the same PERMISSION rule: the viewer's role may open the `people`
 *    surface AND the person's `visible_to` lists that role,
 *  - the same APNs channel (src/push.ts).
 *
 * WHAT IT READS, read-only through People's public surface: `alertView()`
 * (the visit machine's current place, already through hysteresis and the dwell
 * fold, and the newest fix time), `track()` (recent fixes), `places()`.
 * The words live in src/smart-alert-text.ts. No push ever carries a
 * coordinate, a street, a speed or a distance.
 *
 * NEVER ON BAD DATA. Not acting is always fine; acting on a stale or
 * low-accuracy fix is not. Every check below fails closed:
 *  - A PAUSED person (sharing paused) has no location: nothing is evaluated,
 *    and a silence that overlaps a pause is not a silence.
 *  - ARRIVING SOON needs ≥ 3 fresh, accurate fixes, each closer to the place
 *    than the last, a heading that points at it (closing ratio and
 *    cross-track), driving speed, and the same verdict on two different
 *    newest fixes before it fires. Once per trip per place per viewer.
 *  - PHONE GONE QUIET counts the silence only from when casa itself was up to
 *    see it (a casa restart is not everybody's phone going quiet), and only
 *    when they were last moving or not at a saved place.
 *  - Every alert is once per episode per viewer (`smart_alert_fired`,
 *    survives a restart) plus a per-kind cooldown.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { FUTURE_TOLERANCE_MS, haversineM, liveSpeed, type Place, type TrackPoint } from './people.js';
import { hhmm, inQuiet, type AlertMode, type Observation, type Quiet, type Viewer } from './place-alerts.js';
import { pickIndex, randomPicker } from './place-alert-text.js';
import { smartPool, smartText, type SmartKind } from './smart-alert-text.js';
import { ageText, batteryLow, fenceOf, LOW_BATT_VALUES, PET_DEFAULTS, rearms, silentSince, staleFor, type Fence, type LiveRow, type PetCfg } from './smart-pet.js';
import { segmentTrips, type StopSeg } from './trips.js';

/** The switchable kinds. 'back' (back online) rides on 'quiet'. */
export const SMART_KINDS = ['eta', 'not_left', 'new_place', 'quiet', 'late', 'low_batt', 'pet_left', 'pet_alone_out'] as const;
export type SmartPrefKind = (typeof SMART_KINDS)[number];
/** Kinds that are set per saved place; the rest are per person. */
export const PLACE_KINDS: ReadonlySet<SmartPrefKind> = new Set(['eta', 'not_left']);

/** Each kind's option values, as offered in the UI, and the default. */
export const SMART_OPTIONS: Record<SmartPrefKind, { values: string[]; dflt: string }> = {
  eta: { values: ['3', '5', '10'], dflt: '5' },
  not_left: { values: ['t17:00', 't18:00', 't19:00', 't20:00', 'd2', 'd4', 'd8'], dflt: 't18:00' },
  new_place: { values: ['14', '30', '60'], dflt: '30' },
  quiet: { values: ['60', '90', '120'], dflt: '60' },
  late: { values: [], dflt: '22:00' },
  /** Percent at or under which the battery alert fires. */
  low_batt: { values: LOW_BATT_VALUES, dflt: '15' },
  /** Miley's fence alerts have no options: a switch each. */
  pet_left: { values: [], dflt: '' },
  pet_alone_out: { values: [], dflt: '' },
};

/** Kinds whose quiet-hours skip is a DEFERRAL: not marked, so it is told when quiet hours end if still true. */
export const DEFER_KINDS: ReadonlySet<SmartKind> = new Set(['low_batt']);

/** Normalise an option for a kind, or null when it is not one casa accepts. */
export function normOpt(kind: string, opt: unknown): string | null {
  if (typeof opt !== 'string') return null;
  switch (kind) {
    case 'eta': case 'new_place': case 'quiet': case 'low_batt':
      return SMART_OPTIONS[kind].values.includes(opt) ? opt : null;
    case 'not_left': {
      if (/^t/.test(opt)) return hhmm(opt.slice(1)) !== null ? opt : null;
      const m = /^d(\d{1,2})$/.exec(opt);
      return m && Number(m[1]) >= 1 && Number(m[1]) <= 12 ? opt : null;
    }
    case 'late': return hhmm(opt) !== null ? opt : null;
    default: return null;
  }
}

export interface SmartCfg {
  /** A fix older than this is not "now" for anybody who is away. The house's stale fuse. */
  staleMs: number;
  /** At a saved place a phone legitimately goes quiet; this long is still believed. */
  atPlaceMaxAgeMs: number;
  eta: EtaOpts;
  /** "Somewhere new": the stop must have lasted this long. */
  newStopMs: number;
  /** ...and no fix within this of it in the lookback counts as "visited". */
  newRadiusM: number;
  /** ...and the history must reach back at least this far, or "new" means nothing. */
  newMinHistoryMs: number;
  /** A saved place nearer than this names the area ("near Home"). */
  nearPlaceM: number;
  /** Speed at the last fix that counts as "moving" for the quiet alert. */
  movingMps: number;
  /** Time-of-day alerts fire only within this window after their time (a late restart is not news). */
  clockWindowMs: number;
  /** Per (viewer, person, kind, place): one push per this window, whatever the episode. */
  cooldownMs: Record<SmartKind, number>;
  pet: PetCfg;
}

export interface EtaOpts {
  windowMs: number;
  minFixes: number;
  maxFixAgeMs: number;
  maxAccuracyM: number;
  /** Total closing over the window must be at least this. */
  minClosingM: number;
  /** Closing distance / path length. 1 = dead straight at it. */
  minClosingRatio: number;
  /** How far off the line of travel the place may lie (cross-track), metres. */
  maxCrossTrackM: number;
  minSpeedMps: number;
  /** Straight-line distance × this ≈ road distance. */
  roadFactor: number;
  /** Closer than this is "arriving now", not "soon": the arrival alert's job. */
  minEtaMs: number;
}

export const ETA_DEFAULTS: EtaOpts = {
  windowMs: 10 * 60_000,
  minFixes: 3,
  maxFixAgeMs: 3 * 60_000,
  maxAccuracyM: 100,
  minClosingM: 300,
  minClosingRatio: 0.7,
  maxCrossTrackM: 1500,
  minSpeedMps: 6.7,
  roadFactor: 1.3,
  minEtaMs: 60_000,
};

const MIN = 60_000;
const HOUR = 3_600_000;
export const SMART_DEFAULTS: SmartCfg = {
  staleMs: 45 * MIN,
  atPlaceMaxAgeMs: 2 * HOUR,
  eta: ETA_DEFAULTS,
  newStopMs: 15 * MIN,
  newRadiusM: 250,
  newMinHistoryMs: 7 * 24 * HOUR,
  nearPlaceM: 15_000,
  movingMps: 2,
  clockWindowMs: 3 * HOUR,
  cooldownMs: { eta: 20 * MIN, not_left: 6 * HOUR, new_place: 2 * HOUR, quiet: 2 * HOUR, back: 0, late: 6 * HOUR, low_batt: 0, pet_left: 0, pet_alone_out: 0, pet_unsure: 0 },
  pet: PET_DEFAULTS,
};

// ------------------------------------------------------------------ ETA ---

export type EtaResult =
  | { ok: true; eta_ms: number; dist_m: number; speed_mps: number; newest_ms: number }
  | { ok: false; why: 'stale' | 'few_fixes' | 'at_place' | 'not_closing' | 'off_line' | 'not_driving' };

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** Local flat metres around `o`: plenty accurate over the ~10 km this sees. */
function enu(o: { lat: number; lon: number }, p: { lat: number; lon: number }): [number, number] {
  const k = 111_320;
  return [(p.lon - o.lon) * k * Math.cos((o.lat * Math.PI) / 180), (p.lat - o.lat) * 111_195];
}

/**
 * How long until this person reaches `place`, or why there is no answer.
 *
 * Pure. Straight-line distance to the place's EDGE times a road factor,
 * divided by the ground speed over the last few fixes. Casa has no routing
 * service and adds no external call for this. The verdict is "ok" only when
 * every one of the last `minFixes` fixes is closer than the one before (a car
 * driving PAST flips to receding at its closest point), the closing over the
 * window is most of the distance travelled (`minClosingRatio`), the place lies
 * near the line of travel (`maxCrossTrackM`: a highway that passes a few km
 * from Home never qualifies), and the speed is a car's.
 */
export function etaTo(fixes: readonly TrackPoint[], place: Pick<Place, 'lat' | 'lon' | 'radius_m'>, now: number, o: EtaOpts = ETA_DEFAULTS): EtaResult {
  const pts = fixes
    .filter((p) => finite(p.ts) && finite(p.lat) && finite(p.lon) && finite(p.accuracy) && p.accuracy <= o.maxAccuracyM)
    .filter((p) => p.ts <= now + FUTURE_TOLERANCE_MS && p.ts >= now - o.windowMs)
    .slice().sort((a, b) => a.ts - b.ts);
  const newest = pts[pts.length - 1];
  if (!newest || now - newest.ts > o.maxFixAgeMs) return { ok: false, why: 'stale' };
  if (pts.length < o.minFixes) return { ok: false, why: 'few_fixes' };
  const edge = (p: TrackPoint) => Math.max(0, haversineM(p.lat, p.lon, place.lat, place.lon) - place.radius_m);
  const all = pts.map(edge);
  if (all[all.length - 1]! <= 0) return { ok: false, why: 'at_place' };
  // The approach is the trailing run of fixes each closer than the one before;
  // what came earlier in the window (a stop, a turn, the drive the other way)
  // says nothing about it. It must hold for at least minFixes fixes.
  let s0 = all.length - 1;
  while (s0 > 0 && all[s0]! < all[s0 - 1]!) s0--;
  if (all.length - s0 < o.minFixes) return { ok: false, why: 'not_closing' };
  const run = pts.slice(s0);
  const d = all.slice(s0);
  const dLast = d[d.length - 1]!;
  let path = 0;
  for (let i = 1; i < run.length; i++) path += haversineM(run[i - 1]!.lat, run[i - 1]!.lon, run[i]!.lat, run[i]!.lon);
  const closing = d[0]! - dLast;
  if (closing < o.minClosingM || path <= 0 || closing / path < o.minClosingRatio) return { ok: false, why: 'not_closing' };
  // Cross-track: how far the place's centre lies off the line of travel.
  const first = run[Math.max(0, run.length - o.minFixes)]!;
  const [vx, vy] = enu(first, newest);
  const [px, py] = enu(newest, place);
  const vlen = Math.hypot(vx, vy);
  if (vlen <= 0) return { ok: false, why: 'not_closing' };
  const along = (vx * px + vy * py) / vlen;
  const cross = Math.abs(vx * py - vy * px) / vlen;
  if (along <= 0 || cross > o.maxCrossTrackM) return { ok: false, why: 'off_line' };
  const dt = (newest.ts - run[0]!.ts) / 1000;
  const speed = dt > 0 ? path / dt : 0;
  if (!(speed >= o.minSpeedMps)) return { ok: false, why: 'not_driving' };
  return { ok: true, eta_ms: (dLast * o.roadFactor / speed) * 1000, dist_m: dLast, speed_mps: speed, newest_ms: newest.ts };
}

// ------------------------------------------------------- clock helpers ---

/** Minutes since `at` (0..1439), wrapping midnight: how long ago today's (or last night's) `at` was. */
export const minutesSince = (minuteOfDay: number, at: number): number => (minuteOfDay - at + 1440) % 1440;

/** The home place, the same rule People uses: id `home`, else HA's zone.home. */
export const homeOf = (places: readonly Place[]): Place | null =>
  places.find((p) => p.id === 'home') ?? places.find((p) => p.ha_zone === 'zone.home') ?? null;

// --------------------------------------------------------- unexpected ---

/** A thing worth telling, before permission, quiet hours or dedupe. */
export interface SmartEvent {
  person: string;
  kind: SmartKind;
  /** '' for alerts that are not about one place. */
  place_id: string;
  /** For the words: a saved place's name only. */
  place: string | null;
  /** new_place: the stop's area phrase ("near Oshkosh, WI", src/area-names.ts), or absent. */
  area?: string;
  /** One episode = one push per viewer: a trip, a day, a visit, a silence. */
  episode: string;
  min?: number;
  time?: string;
  pct?: number;
  not_charging?: boolean;
  tracker?: boolean;
  with?: string;
  why?: string;
}

/** Hasn't left: pure. `opt` is 'tHH:MM' (still there after that time today) or 'dN' (there N hours). */
export function notLeft(obs: Observation, place: Place, opt: string, now: number, minuteOfDay: number, dayKey: (ms: number) => string, cfg: SmartCfg): SmartEvent | null {
  if (obs.place_id !== place.id || obs.implausible) return null;
  if (!finite(obs.last_fix_ms) || now - obs.last_fix_ms > cfg.atPlaceMaxAgeMs || obs.last_fix_ms > now + FUTURE_TOLERANCE_MS) return null;
  const base = { person: '', kind: 'not_left' as const, place_id: place.id, place: place.name };
  if (opt.startsWith('t')) {
    const at = hhmm(opt.slice(1));
    if (at === null) return null;
    const since = minutesSince(minuteOfDay, at);
    if (since * MIN >= cfg.clockWindowMs) return null;
    const atMs = now - since * MIN;
    // Arriving AFTER the time is not "hasn't left".
    if (obs.arrived_ms > atMs) return null;
    return { ...base, episode: `${dayKey(atMs)}@${opt}` };
  }
  const h = Number(opt.slice(1));
  if (!(h > 0) || now - obs.arrived_ms < h * HOUR) return null;
  return { ...base, episode: `${obs.arrived_ms}/${opt}` };
}

/** Late: pure. Not at Home, on a fresh fix, within the window after `at`. */
export function late(obs: Observation, home: Place | null, at: string, now: number, minuteOfDay: number, dayKey: (ms: number) => string, timeLabel: string, cfg: SmartCfg): SmartEvent | null {
  const a = hhmm(at);
  if (!home || a === null || obs.implausible) return null;
  if (!finite(obs.last_fix_ms) || now - obs.last_fix_ms > cfg.staleMs || obs.last_fix_ms > now + FUTURE_TOLERANCE_MS) return null;
  if (obs.place_id === home.id) return null;
  const since = minutesSince(minuteOfDay, a);
  if (since * MIN >= cfg.clockWindowMs) return null;
  return { person: '', kind: 'late', place_id: '', place: home.name, episode: dayKey(now - since * MIN), time: timeLabel };
}

/**
 * Phone gone quiet: pure. `silentSince` is the newest of the last fix, casa's
 * own start and the end of any pause, so a silence casa did not watch (or one
 * the person asked for) never counts.
 */
export function quiet(obs: Observation, silentSince: number, lastMoving: boolean, minutes: number, now: number): SmartEvent | null {
  if (!finite(obs.last_fix_ms) || !finite(silentSince)) return null;
  if (now - silentSince < minutes * MIN) return null;
  if (obs.place_id !== null && !lastMoving) return null;
  return { person: '', kind: 'quiet', place_id: '', place: null, episode: String(obs.last_fix_ms) };
}

/** The coarse area for "somewhere new": the nearest saved place within reach, or null. */
export function nearestPlace(places: readonly Place[], lat: number, lon: number, maxM: number): Place | null {
  let best: Place | null = null; let bd = Infinity;
  for (const p of places) {
    const d = haversineM(lat, lon, p.lat, p.lon);
    if (d < bd && d <= maxM) { best = p; bd = d; }
  }
  return best;
}

/**
 * The stop that could be "somewhere new": the open, unnamed, long-enough last
 * stop on fresh data, not inside (twice the radius of) any saved place. Pure.
 */
export function newStopCandidate(segs: ReturnType<typeof segmentTrips>, places: readonly Place[], obs: Observation, now: number, cfg: SmartCfg): StopSeg | null {
  const last = segs[segs.length - 1];
  if (!last || last.kind !== 'stop' || !last.open || last.place_id !== null) return null;
  if (obs.place_id !== null || obs.implausible) return null;
  if (now - last.end_ms > cfg.staleMs || now - last.start_ms < cfg.newStopMs) return null;
  if (places.some((p) => haversineM(p.lat, p.lon, last.lat, last.lon) <= 2 * p.radius_m)) return null;
  return last;
}

/**
 * Was the spot visited in the lookback? Pure over fixes handed in. 'unknown'
 * when the history does not reach back `minHistoryMs` — no history is not
 * evidence of novelty.
 */
export function visitedBefore(history: readonly TrackPoint[], lat: number, lon: number, fromMs: number, radiusM: number, minHistoryMs: number, now: number): 'yes' | 'no' | 'unknown' {
  let oldest = Infinity;
  for (const p of history) {
    if (!finite(p.ts) || p.ts < fromMs) continue;
    if (p.ts < oldest) oldest = p.ts;
    if (finite(p.accuracy) && p.accuracy > 200) continue;
    if (haversineM(p.lat, p.lon, lat, lon) <= radiusM) return 'yes';
  }
  return oldest <= now - minHistoryMs ? 'no' : 'unknown';
}

// --------------------------------------------------------- permission ---

export type SmartSkip = 'not_allowed' | 'quiet_hours' | 'already' | 'cooldown';

/** Who of the viewers that switched this on may be told now. Pure. */
export function smartRecipients(
  visibleTo: readonly string[], viewers: readonly Viewer[], wanting: readonly string[],
  quietOf: (viewer: string) => Quiet | null, minuteOfDay: number,
): { send: string[]; skipped: Array<{ user: string; why: SmartSkip }> } {
  const send: string[] = [];
  const skipped: Array<{ user: string; why: SmartSkip }> = [];
  for (const user of wanting) {
    const v = viewers.find((x) => x.user === user);
    if (!v || !v.surfaceAllowed || !visibleTo.includes(v.role)) { skipped.push({ user, why: 'not_allowed' }); continue; }
    if (inQuiet(quietOf(user), minuteOfDay)) { skipped.push({ user, why: 'quiet_hours' }); continue; }
    send.push(user);
  }
  return { send, skipped };
}

// --------------------------------------------------------------- engine ---

export interface SmartDeps {
  dataDir: string;
  mode: AlertMode;
  tz: string;
  cfg?: Partial<SmartCfg>;
  people: {
    list(): Array<{ key: string; name: string; visible_to: string[] }>;
    alertView(person: string): Observation | null;
    track(key: string, fromMs: number, toMs: number, max: number): { track: TrackPoint[]; truncated: boolean };
    places(): Place[];
    /** The live rows (battery, fix age, kind). Absent: battery and pet alerts never fire. */
    live?(): LiveRow[];
  };
  /** Sharing paused = no location. Absent: nobody is ever paused. */
  isPaused?: (person: string) => boolean;
  /** Template picker, `n` → [0, n). Math.random when absent; tests pass seededPicker(). */
  pick?: (n: number) => number;
  viewers: () => Viewer[];
  /** Users never told a phone went quiet or came back (env.phoneAlertsNever). */
  phoneAlertsNever?: ReadonlySet<string>;
  quietOf: (viewer: string) => Quiet | null;
  push: {
    configured(): boolean;
    sendToUser(user: string, payload: unknown): Promise<{ sent: number; failed: number; pruned: number; errors: string[] }>;
  };
  log: (m: string) => void;
  now?: () => number;
}

export interface SmartLogEntry {
  at: number;
  person: string;
  kind: SmartKind;
  place: string | null;
  title: string;
  to: string[];
  skipped: Array<{ user: string; why: SmartSkip }>;
  dry_run: boolean;
  errors: string[];
}

export interface SmartPrefView { person: string; kind: SmartPrefKind; place_id: string | null }

const kindIsAlone = (k: string): boolean => k === 'pet_alone_out';

export class SmartAlerts {
  private db: Database.Database;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = new Set<string>();
  readonly cfg: SmartCfg;
  private readonly startedAt: number;
  /** Last time each person was seen paused: a silence before it is not a silence. */
  private pausedAt = new Map<string, number>();
  /** ETA hysteresis: person|place → the newest fix that first said "approaching". */
  private approach = new Map<string, { episode: string; fix: number }>();
  /** "Somewhere new" answers, per person and stop, so history is read once per stop. */
  private novelty = new Map<string, { stop: number; answer: 'yes' | 'no' | 'unknown' }>();
  private lastLine = new Map<string, number>();
  /** "Without anybody" debounce: collar → the departure it was first seen alone for, and when. */
  private alone = new Map<string, { left: number; since: number }>();
  readonly counts = { sent: 0, would_send: 0, failed: 0, quiet_hours: 0, already: 0, cooldown: 0, paused: 0, deferred: 0 };
  last_error: string | null = null;
  readonly recent: SmartLogEntry[] = [];

  constructor(private readonly deps: SmartDeps) {
    this.cfg = { ...SMART_DEFAULTS, ...(deps.cfg ?? {}), eta: { ...ETA_DEFAULTS, ...(deps.cfg?.eta ?? {}) } };
    this.cfg.pet = { ...PET_DEFAULTS, staleMs: this.cfg.staleMs, ...(deps.cfg?.pet ?? {}) };
    this.startedAt = this.now();
    this.db = new Database(join(deps.dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      -- One row per switch a viewer turned ON. Absent = off. place_id '' = not per place.
      CREATE TABLE IF NOT EXISTS smart_alert_on (
        viewer TEXT NOT NULL, person TEXT NOT NULL, kind TEXT NOT NULL, place_id TEXT NOT NULL DEFAULT '',
        updated_ms INTEGER NOT NULL,
        PRIMARY KEY (viewer, person, kind, place_id)
      );
      -- The viewer's threshold for one (person, kind); absent = the default.
      CREATE TABLE IF NOT EXISTS smart_alert_opt (
        viewer TEXT NOT NULL, person TEXT NOT NULL, kind TEXT NOT NULL, opt TEXT NOT NULL,
        updated_ms INTEGER NOT NULL,
        PRIMARY KEY (viewer, person, kind)
      );
      -- What each viewer has been told (or deliberately not, in quiet hours),
      -- so an episode is handled once across restarts.
      -- Low battery: one alert per DISCHARGE CYCLE. A cycle ends on a fresh reading that is
      -- charging or back up past REARM_PCT, but only if a low reading was seen in it (dirty).
      CREATE TABLE IF NOT EXISTS smart_batt (person TEXT PRIMARY KEY, cycle INTEGER NOT NULL, dirty INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS smart_alert_fired (
        person TEXT NOT NULL, kind TEXT NOT NULL, place_id TEXT NOT NULL, episode TEXT NOT NULL, viewer TEXT NOT NULL,
        sent INTEGER NOT NULL, at_ms INTEGER NOT NULL,
        PRIMARY KEY (person, kind, place_id, episode, viewer)
      );
    `);
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }
  get mode(): AlertMode { return this.deps.mode; }

  /** May this user have this kind at all? The one gate for `quiet` and `back`: dispatch(), the switches and the page. */
  offers(viewer: string, kind: SmartKind): boolean {
    return !((kind === 'quiet' || kind === 'back') && this.deps.phoneAlertsNever?.has(viewer));
  }

  // ------------------------------------------------------------ prefs ---
  prefs(viewer: string): SmartPrefView[] {
    return (this.db.prepare('SELECT person,kind,place_id FROM smart_alert_on WHERE viewer=? ORDER BY person,kind,place_id').all(viewer) as Array<{ person: string; kind: SmartPrefKind; place_id: string }>)
      .map((r) => ({ person: r.person, kind: r.kind, place_id: r.place_id === '' ? null : r.place_id }));
  }

  /** The viewer's options, person → kind → opt (only those set). */
  opts(viewer: string): Record<string, Partial<Record<SmartPrefKind, string>>> {
    const out: Record<string, Partial<Record<SmartPrefKind, string>>> = {};
    for (const r of this.db.prepare('SELECT person,kind,opt FROM smart_alert_opt WHERE viewer=?').all(viewer) as Array<{ person: string; kind: SmartPrefKind; opt: string }>) {
      (out[r.person] ??= {})[r.kind] = r.opt;
    }
    return out;
  }

  optOf(viewer: string, person: string, kind: SmartPrefKind): string {
    const r = this.db.prepare('SELECT opt FROM smart_alert_opt WHERE viewer=? AND person=? AND kind=?').get(viewer, person, kind) as { opt: string } | undefined;
    return (r && normOpt(kind, r.opt)) ?? SMART_OPTIONS[kind].dflt;
  }

  setOn(viewer: string, person: string, kind: SmartPrefKind, placeId: string | null, on: boolean): void {
    const pid = placeId ?? '';
    if (on) {
      this.db.prepare(`INSERT INTO smart_alert_on (viewer,person,kind,place_id,updated_ms) VALUES (?,?,?,?,?)
        ON CONFLICT(viewer,person,kind,place_id) DO UPDATE SET updated_ms=excluded.updated_ms`).run(viewer, person, kind, pid, this.now());
    } else {
      this.db.prepare('DELETE FROM smart_alert_on WHERE viewer=? AND person=? AND kind=? AND place_id=?').run(viewer, person, kind, pid);
    }
  }

  setOpt(viewer: string, person: string, kind: SmartPrefKind, opt: string): void {
    this.db.prepare(`INSERT INTO smart_alert_opt (viewer,person,kind,opt,updated_ms) VALUES (?,?,?,?,?)
      ON CONFLICT(viewer,person,kind) DO UPDATE SET opt=excluded.opt, updated_ms=excluded.updated_ms`).run(viewer, person, kind, opt, this.now());
  }

  // ------------------------------------------------------------- loop ---
  start(tickMs = 30_000): void {
    if (this.deps.mode === 'off' || this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.db.close();
  }

  async tick(): Promise<void> {
    for (const p of this.deps.people.list()) await this.observe(p.key);
    this.db.prepare('DELETE FROM smart_alert_fired WHERE at_ms < ?').run(this.now() - 4 * 24 * HOUR);
  }

  private minuteOfDay(ms: number): number {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: this.deps.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
    return Number(parts.find((p) => p.type === 'hour')?.value ?? 0) * 60 + Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  }

  private dayKey = (ms: number): string =>
    new Intl.DateTimeFormat('en-CA', { timeZone: this.deps.tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

  /** "Thu 2:47 PM": the day is always said, a silence is days long. */
  private dayClock(ms: number): string {
    const d = new Intl.DateTimeFormat('en-US', { timeZone: this.deps.tz, weekday: 'short' }).format(new Date(ms));
    return `${d} ${this.clock(ms)}`;
  }

  private clock(ms: number): string {
    return new Intl.DateTimeFormat('en-US', { timeZone: this.deps.tz, hour: 'numeric', minute: '2-digit' }).format(new Date(ms)).replace(':00', '');
  }

  /** "22:00" → "10 PM" in the house's words, without a date or zone shift. */
  private clockOf(at: string): string {
    const m = hhmm(at) ?? 0;
    const h = Math.floor(m / 60); const mm = m % 60;
    return `${h % 12 === 0 ? 12 : h % 12}${mm ? `:${String(mm).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`;
  }

  /** Evaluate one person now. Safe to call on every stored point. */
  async observe(person: string): Promise<SmartLogEntry[]> {
    if (this.deps.mode === 'off' || this.busy.has(person)) return [];
    const now = this.now();
    let paused = false;
    try { paused = this.deps.isPaused?.(person) === true; } catch { paused = true; /* cannot tell: treat as no location */ }
    if (paused) { this.pausedAt.set(person, now); this.counts.paused += 1; for (const k of this.approach.keys()) if (k.startsWith(`${person}|`)) this.approach.delete(k); return []; }
    const rows = this.db.prepare('SELECT viewer,kind,place_id FROM smart_alert_on WHERE person=?').all(person) as Array<{ viewer: string; kind: SmartPrefKind; place_id: string }>;
    const backOwed = this.db.prepare("SELECT 1 FROM smart_alert_fired WHERE person=? AND kind='quiet' AND sent=1 LIMIT 1").get(person);
    if (rows.length === 0 && !backOwed) return [];
    const pc = this.deps.people.list().find((p) => p.key === person);
    if (!pc) return [];
    this.busy.add(person);
    try {
      const obs = this.deps.people.alertView(person);
      if (!obs) return [];
      const out: SmartLogEntry[] = [];
      for (const [ev, wanting] of this.evaluate(person, obs, rows, now)) {
        const e = await this.dispatch(pc, ev, wanting, now);
        if (e) out.push(e);
      }
      const back = await this.backOnline(pc, obs, now);
      if (back) out.push(back);
      return out;
    } finally {
      this.busy.delete(person);
    }
  }

  /** Every event some viewer's switches produce now, with the viewers who want it. */
  private evaluate(person: string, obs: Observation, rows: Array<{ viewer: string; kind: SmartPrefKind; place_id: string }>, now: number): Map<SmartEvent, string[]> {
    const out = new Map<string, { ev: SmartEvent; viewers: string[] }>();
    const add = (ev: SmartEvent | null, viewer: string) => {
      if (!ev) return;
      const e = { ...ev, person };
      const k = `${e.kind}|${e.place_id}|${e.episode}`;
      const slot = out.get(k) ?? { ev: e, viewers: [] };
      slot.viewers.push(viewer);
      out.set(k, slot);
    };
    const places = this.deps.people.places();
    const mod = this.minuteOfDay(now);
    let recent: TrackPoint[] | null = null;
    const recentFixes = () => (recent ??= this.deps.people.track(person, now - this.cfg.eta.windowMs, now + FUTURE_TOLERANCE_MS, 500).track);
    const etaCache = new Map<string, EtaResult>();
    let stop: StopSeg | null | undefined;
    const live = this.deps.people.live?.() ?? [];
    const row = live.find((x) => x.key === person) ?? null;
    let fence: Fence | undefined;
    const getFence = (): Fence | null => {
      if (!row || row.kind !== 'tracker') return null;
      fence ??= fenceOf(row, this.deps.people.track(person, now - this.cfg.pet.historyMs, now + FUTURE_TOLERANCE_MS, 2000).track,
        live.filter((x) => x.kind === 'person'), homeOf(places), now, this.cfg.pet);
      return fence;
    };
    if (row && rows.some((r) => r.kind === 'low_batt') && rearms(row, now, staleFor(row, this.cfg.staleMs))) {
      this.db.prepare('UPDATE smart_batt SET cycle=cycle+1, dirty=0 WHERE person=? AND dirty=1').run(person);
    }

    for (const r of rows) {
      const opt = this.optOf(r.viewer, person, r.kind);
      if (r.kind === 'eta') {
        const place = places.find((p) => p.id === r.place_id);
        if (!place || obs.place_id === place.id) continue;
        let res = etaCache.get(place.id);
        if (!res) {
          res = etaTo(recentFixes(), place, now, this.cfg.eta);
          etaCache.set(place.id, res);
          // Hysteresis: the same verdict on two different newest fixes, same trip.
          const key = `${person}|${place.id}`;
          const episode = String(obs.arrived_ms);
          if (!res.ok) this.approach.delete(key);
          else {
            const seen = this.approach.get(key);
            if (!seen || seen.episode !== episode) { this.approach.set(key, { episode, fix: res.newest_ms }); res = { ok: false, why: 'few_fixes' }; }
            else if (seen.fix === res.newest_ms) res = { ok: false, why: 'few_fixes' };
            etaCache.set(place.id, res);
          }
        }
        if (!res.ok || res.eta_ms < this.cfg.eta.minEtaMs || res.eta_ms > Number(opt) * MIN + 30_000) continue;
        add({ person, kind: 'eta', place_id: place.id, place: place.name, episode: String(obs.arrived_ms), min: Math.max(1, Math.round(res.eta_ms / MIN)) }, r.viewer);
      } else if (r.kind === 'not_left') {
        const place = places.find((p) => p.id === r.place_id);
        if (place) add(notLeft(obs, place, opt, now, mod, this.dayKey, this.cfg), r.viewer);
      } else if (r.kind === 'late') {
        add(late(obs, homeOf(places), opt, now, mod, this.dayKey, this.clockOf(opt), this.cfg), r.viewer);
      } else if (r.kind === 'quiet') {
        const since = Math.max(obs.last_fix_ms, this.startedAt, this.pausedAt.get(person) ?? 0);
        if (now - since < Number(opt) * MIN) continue;
        const before = this.deps.people.track(person, obs.last_fix_ms - 10 * MIN, obs.last_fix_ms + 1, 50).track.slice().reverse();
        const v = liveSpeed(before, obs.last_fix_ms);
        const ev = quiet(obs, since, v !== null && v.mps >= this.cfg.movingMps, Number(opt), now);
        add(ev && { ...ev, time: this.clock(obs.last_fix_ms) }, r.viewer);
      } else if (r.kind === 'low_batt') {
        if (!row) continue;
        const b = batteryLow(row, Number(opt), now, staleFor(row, this.cfg.staleMs));
        if (!b.ok) continue;
        this.db.prepare('INSERT INTO smart_batt (person,cycle,dirty) VALUES (?,0,1) ON CONFLICT(person) DO UPDATE SET dirty=1').run(person);
        const cycle = (this.db.prepare('SELECT cycle FROM smart_batt WHERE person=?').get(person) as { cycle: number }).cycle;
        add({ person, kind: 'low_batt', place_id: '', place: null, episode: `cycle-${cycle}`, pct: b.pct, not_charging: b.notCharging, tracker: row.kind === 'tracker', time: this.clock(row.last_ms!) }, r.viewer);
      } else if (r.kind === 'pet_left' || r.kind === 'pet_alone_out') {
        const home = homeOf(places);
        /* The silent-collar watchdog: no real report for 12 h, even when she was last seen at Home. */
        const quietSince = kindIsAlone(r.kind) && row ? silentSince(row, now) : null;
        if (quietSince !== null && home) {
          add({ person, kind: 'pet_unsure', place_id: '', place: home.name, episode: `silent-${quietSince}`, why: `the collar hasn't reported since ${this.dayClock(quietSince)}` }, r.viewer);
        }
        const f = getFence();
        if (!f || !home) continue;
        this.petEvents(person, r.kind, f, live, home, now, (ev) => add(ev, r.viewer));
      } else if (r.kind === 'new_place') {
        if (stop === undefined) {
          const segs = segmentTrips(this.deps.people.track(person, now - 6 * HOUR, now + 1, 5000).track, places, now);
          stop = newStopCandidate(segs, places, obs, now, this.cfg);
        }
        if (!stop) continue;
        const days = Number(opt);
        const ck = `${person}|${days}`;
        let n = this.novelty.get(ck);
        if (!n || n.stop !== stop.start_ms) {
          n = { stop: stop.start_ms, answer: this.visited(person, stop, now - days * 24 * HOUR, now) };
          this.novelty.set(ck, n);
        }
        if (n.answer !== 'no') continue;
        const near = nearestPlace(places, stop.lat, stop.lon, this.cfg.nearPlaceM);
        const area = stop.area?.at ?? undefined;
        add({ person, kind: 'new_place', place_id: '', place: near?.name ?? null, ...(area ? { area } : {}), episode: String(stop.start_ms) }, r.viewer);
      }
    }
    return new Map([...out.values()].map((s) => [s.ev, s.viewers]));
  }

  /**
   * Miley's fence events for one switch. "Left Home" needs a departure the
   * history shows and fires in the first minutes; "without anybody" needs every
   * phone fresh and far, held `aloneDebounceMs`. A collar last seen OUTSIDE
   * and gone stale, or a phone gone stale while she is out and nobody else is
   * near, is told as "can't tell" under the without-anybody switch.
   */
  private petEvents(person: string, kind: 'pet_left' | 'pet_alone_out', f: Fence, live: LiveRow[], home: Place, now: number, add: (ev: SmartEvent) => void): void {
    const base = { person, place_id: '', place: home.name } as const;
    if (f.state !== 'out') {
      this.alone.delete(person);
      if (kind === 'pet_alone_out' && f.state === 'unknown' && f.why === 'stale' && f.was_outside && f.last_ms !== null && now - f.last_ms <= this.cfg.pet.historyMs) {
        add({ ...base, kind: 'pet_unsure', episode: `stale-${f.last_ms}`, why: f.text.replace(/^can't tell, /, '') });
      }
      return;
    }
    if (kind === 'pet_left') {
      if (f.left_ms !== null && f.out_ms !== null && now - f.out_ms <= this.cfg.pet.leftWindowMs) add({ ...base, kind: 'pet_left', episode: `left-${f.left_ms}` });
      return;
    }
    if (f.left_ms === null) return;
    if (f.company.kind === 'with') { this.alone.delete(person); return; }
    const seen = this.alone.get(person);
    const since = seen && seen.left === f.left_ms ? seen.since : now;
    this.alone.set(person, { left: f.left_ms, since });
    if (now - since < this.cfg.pet.aloneDebounceMs) return;
    if (f.company.kind === 'alone') {
      const names = live.filter((x) => x.kind === 'person').map((x) => x.name.split(/\s+/)[0] ?? x.key);
      add({ ...base, kind: 'pet_alone_out', episode: `alone-${f.left_ms}`, with: names.join(' or ') });
    } else {
      add({ ...base, kind: 'pet_unsure', episode: `phones-${f.left_ms}`, why: f.company.why });
    }
  }

  /** History up to just before this stop, a day at a time (each under the track cap). */
  private visited(person: string, stop: StopSeg, fromMs: number, now: number): 'yes' | 'no' | 'unknown' {
    const until = stop.start_ms - 30 * MIN;
    let oldest = Infinity;
    for (let t = fromMs; t < until; t += 24 * HOUR) {
      const day = this.deps.people.track(person, t, Math.min(t + 24 * HOUR, until), 5000).track;
      if (visitedBefore(day, stop.lat, stop.lon, fromMs, this.cfg.newRadiusM, Infinity, now) === 'yes') return 'yes';
      if (day.length && day[0]!.ts < oldest) oldest = day[0]!.ts;
    }
    // No history reaching back far enough is not evidence of novelty.
    return oldest <= now - this.cfg.newMinHistoryMs ? 'no' : 'unknown';
  }

  private fired(e: SmartEvent, viewer: string): boolean {
    return this.db.prepare('SELECT 1 FROM smart_alert_fired WHERE person=? AND kind=? AND place_id=? AND episode=? AND viewer=?')
      .get(e.person, e.kind, e.place_id, e.episode, viewer) !== undefined;
  }

  private cooling(e: SmartEvent, viewer: string, now: number): boolean {
    const cd = this.cfg.cooldownMs[e.kind] ?? 0;
    if (cd <= 0) return false;
    const r = this.db.prepare('SELECT MAX(at_ms) AS at FROM smart_alert_fired WHERE person=? AND kind=? AND place_id=? AND viewer=?')
      .get(e.person, e.kind, e.place_id, viewer) as { at: number | null };
    return r.at !== null && now - r.at < cd;
  }

  private mark(e: SmartEvent, viewer: string, sent: boolean, now: number): void {
    this.db.prepare('INSERT OR IGNORE INTO smart_alert_fired (person,kind,place_id,episode,viewer,sent,at_ms) VALUES (?,?,?,?,?,?,?)')
      .run(e.person, e.kind, e.place_id, e.episode, viewer, sent ? 1 : 0, now);
  }

  private record(e: SmartLogEntry): SmartLogEntry {
    this.recent.unshift(e);
    this.recent.length = Math.min(this.recent.length, 30);
    return e;
  }

  private async dispatch(pc: { key: string; name: string; visible_to: string[] }, ev: SmartEvent, wanting: string[], now: number): Promise<SmartLogEntry | null> {
    const fresh = wanting.filter((v) => this.offers(v, ev.kind) && !this.fired(ev, v));
    if (fresh.length === 0) return null;
    const { send: allowed, skipped } = smartRecipients(pc.visible_to, this.deps.viewers(), fresh, this.deps.quietOf, this.minuteOfDay(now));
    const send: string[] = [];
    for (const v of allowed) {
      if (this.cooling(ev, v, now)) { skipped.push({ user: v, why: 'cooldown' }); this.counts.cooldown += 1; continue; }
      send.push(v);
    }
    // Quiet hours: handled (not saved up for later), so marked. A DEFERRED kind (low battery) is
    // not marked: the next tick after quiet hours says it if it is still true on a fresh reading.
    if (DEFER_KINDS.has(ev.kind)) {
      const held = skipped.filter((s) => s.why === 'quiet_hours');
      if (held.length && send.length === 0) { this.counts.deferred += held.length; return null; }
    } else {
      for (const s of skipped) if (s.why === 'quiet_hours') { this.mark(ev, s.user, false, now); this.counts.quiet_hours += 1; }
    }
    for (const v of send) this.mark(ev, v, true, now);
    return this.deliver(pc, ev, send, skipped, now);
  }

  /** Back online: to whoever was told this person's phone went quiet, once the phone reports again. */
  private async backOnline(pc: { key: string; name: string; visible_to: string[] }, obs: Observation, now: number): Promise<SmartLogEntry | null> {
    const owed = this.db.prepare("SELECT episode, viewer FROM smart_alert_fired WHERE person=? AND kind='quiet' AND sent=1").all(pc.key) as Array<{ episode: string; viewer: string }>;
    const byEpisode = new Map<string, string[]>();
    for (const r of owed) if (Number(r.episode) < obs.last_fix_ms) byEpisode.set(r.episode, [...(byEpisode.get(r.episode) ?? []), r.viewer]);
    let last: SmartLogEntry | null = null;
    for (const [episode, viewers] of byEpisode) {
      const ev: SmartEvent = { person: pc.key, kind: 'back', place_id: '', place: null, episode };
      // Settle the quiet episode whatever happens next, so it is never owed twice.
      this.db.prepare("UPDATE smart_alert_fired SET sent=2 WHERE person=? AND kind='quiet' AND episode=?").run(pc.key, episode);
      const still = viewers.filter((v) => this.db.prepare("SELECT 1 FROM smart_alert_on WHERE viewer=? AND person=? AND kind='quiet'").get(v, pc.key));
      const e = await this.dispatch(pc, ev, still, now);
      if (e) last = e;
    }
    return last;
  }

  private async deliver(pc: { key: string; name: string }, ev: SmartEvent, send: string[], skipped: Array<{ user: string; why: SmartSkip }>, now: number): Promise<SmartLogEntry> {
    const dry = this.deps.mode === 'dry-run';
    const pool = smartPool({ kind: ev.kind, place: ev.place, area: ev.area, tracker: ev.tracker, notCharging: ev.not_charging });
    const index = pickIndex(pool.list.length, this.lastLine.get(pool.key), this.deps.pick ?? randomPicker);
    this.lastLine.set(pool.key, index);
    const words = (self: boolean) => smartText({ kind: ev.kind, who: pc.name, place: ev.place, area: ev.area, min: ev.min, time: ev.time, pct: ev.pct, notCharging: ev.not_charging, tracker: ev.tracker, with: ev.with, why: ev.why }, index, self);
    const base = { at: now, person: pc.key, kind: ev.kind, place: ev.place, title: words(false).title, dry_run: dry, skipped };
    if (send.length === 0) return this.record({ ...base, to: [], errors: [] });
    const errors: string[] = [];
    for (const viewer of send) {
      const w = words(viewer === pc.key);
      if (dry) {
        this.counts.would_send += 1;
        this.deps.log(`smart-alerts DRY RUN: would push to ${viewer}: "${w.title}" (${w.body})`);
        continue;
      }
      const payload = { aps: { alert: { title: w.title, body: w.body }, sound: 'default', 'thread-id': `smart-${pc.key}` }, casa_url: 'casa://map' };
      const r = await this.deps.push.sendToUser(viewer, payload);
      this.counts.sent += r.sent;
      if (r.failed > 0) {
        this.counts.failed += r.failed;
        const msg = `${viewer}: ${r.errors.join('; ')}`.slice(0, 300);
        errors.push(msg);
        this.last_error = msg;
        this.deps.log(`smart-alerts: delivery FAILED for "${w.title}" → ${msg}`);
      } else {
        this.deps.log(`smart-alerts: sent "${w.title}" to ${viewer}`);
      }
    }
    return this.record({ ...base, to: send, errors });
  }

  stats(): Record<string, unknown> {
    return { mode: this.deps.mode, ...this.counts, last_error: this.last_error, recent: this.recent.slice(0, 10) };
  }
}
