/**
 * PURE RULES for two smart alerts that need more than one person's data:
 *
 *  - LOW BATTERY (A10): a phone or the dog's collar at or under a threshold,
 *    not charging, on a FRESH reading.
 *  - MILEY'S FENCE (B5): "left Home", and "left Home without Devon or Vida"
 *    (collar outside Home, no phone within ~75 m of her).
 *
 * The engine (src/smart-alerts.ts) owns opt-ins, quiet hours, dedupe and
 * delivery; nothing here sends or stores anything.
 *
 * NEVER ON BAD DATA, and the refusal is SAID, not silent. Every verdict that
 * cannot be made is `unknown` with a reason and a sentence ("collar last seen
 * 22 min ago") the UI and the "can't tell" push use. Unknown is never "out"
 * and never "safe" (a silent phone is the one reason never PUSHED, only shown):
 *  - a collar or phone fix older than the stale fuse, from the future, with no
 *    position, or coarser than `maxAccuracyM`: unknown;
 *  - a PAUSED person's phone: unknown (a paused phone is not "far away");
 *  - a collar within its own accuracy of the Home edge: not outside;
 *  - a phone whose distance to the collar is within the two fixes' combined
 *    error of the 75 m line: neither "with her" nor "far": unknown.
 */
import { COLLAR_POSITION_OLD_MS, COLLAR_SILENT_MS, FUTURE_TOLERANCE_MS, haversineM, type Place, type TrackPoint } from './people.js';

export { COLLAR_POSITION_OLD_MS, COLLAR_SILENT_MS };

const MIN = 60_000;
const HOUR = 3_600_000;
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** The slice of People.live() these rules read. */
export interface LiveRow {
  key: string;
  name: string;
  kind: 'person' | 'tracker';
  lat: number | null;
  lon: number | null;
  accuracy: number | null;
  last_ms: number | null;
  battery: number | null;
  /** When `battery` was read. Absent (tests, older rows): the fix time stands in. */
  battery_at?: number | null;
  battery_state: string | null;
  paused?: unknown;
  /** Collars: the device's own last report (People.live report_ms). */
  report_ms?: number | null;
}

export interface PetCfg {
  /** A fix older than this is not "now". */
  staleMs: number;
  /** A phone this close to the collar is with her. */
  withM: number;
  /** A fix coarser than this says nothing about a 75 m line. */
  maxAccuracyM: number;
  /** "Left Home" needs two outside fixes at least this far apart (debounce for GPS jumps). */
  minSpanMs: number;
  /** "Left Home" is a nudge for the first minutes; this bounds how long after the departure. */
  leftWindowMs: number;
  /** How far back the track is read to find the departure. */
  historyMs: number;
  /** "Without anybody" must hold this long before it is said (a phone lags a walk by a minute or two). */
  aloneDebounceMs: number;
}

export const PET_DEFAULTS: PetCfg = {
  staleMs: 45 * MIN,
  withM: 75,
  maxAccuracyM: 100,
  minSpanMs: MIN,
  leftWindowMs: 20 * MIN,
  historyMs: 6 * HOUR,
  aloneDebounceMs: 3 * MIN,
};

/** "22 min ago", "1 h 5 min ago". Whole minutes, never negative. */
export function ageText(ageMs: number): string {
  const m = Math.max(0, Math.round(ageMs / MIN));
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60); const r = m % 60;
  return r ? `${h} h ${r} min ago` : `${h} h ago`;
}

/** A row's fix is fresh enough to call "now". */
export function fresh(row: Pick<LiveRow, 'lat' | 'lon' | 'last_ms'>, now: number, staleMs: number): boolean {
  return finite(row.lat) && finite(row.lon) && finite(row.last_ms)
    && row.last_ms <= now + FUTURE_TOLERANCE_MS && now - row.last_ms <= staleMs;
}

/**
 * THE SILENT-COLLAR WATCHDOG. A collar (tracker row) whose device has not
 * reported for COLLAR_SILENT_MS (12 h: a power-saving collar idles 8-12 h)
 * is silent EVEN IF its last position was Home. Returns the time of its last
 * real report, which is also the episode key (a new report re-arms it), or
 * null when it is not silent / cannot be judged. A paused collar is nobody's
 * business; a missing or future-stamped time is unknown, never "silent".
 */
export function silentSince(row: Pick<LiveRow, 'kind' | 'last_ms' | 'paused'>, now: number): number | null {
  if (row.kind !== 'tracker' || row.paused || !finite(row.last_ms)) return null;
  if (row.last_ms > now + FUTURE_TOLERANCE_MS) return null;
  return now - row.last_ms > COLLAR_SILENT_MS ? row.last_ms : null;
}

/** How long a collar's reading counts as "now" for each alert: a phone 45 min, an idle collar its silent threshold. */
export function staleFor(row: Pick<LiveRow, 'kind'>, phoneStaleMs: number): number {
  return row.kind === 'tracker' ? COLLAR_SILENT_MS : phoneStaleMs;
}

// ------------------------------------------------------------ battery ---

/**
 * How old a PHONE's battery reading may be and still count for the low-battery
 * alert (fire or re-arm). Older: no decision either way. The collar keeps its
 * own rule (`staleFor`, unchanged); the browser dims at 30 min and says
 * "last known" at 3 h (web/assets/map-view.js).
 */
export const PHONE_BATTERY_FRESH_MS = 2 * HOUR;

/** The reading itself is recent enough: a phone's by its own stamp, a collar's by the fix rule alone. */
function battFresh(row: LiveRow, now: number): boolean {
  if (row.kind === 'tracker') return true;
  const t = row.battery_at === undefined ? row.last_ms : row.battery_at;
  return finite(t) && t <= now + FUTURE_TOLERANCE_MS && now - t <= PHONE_BATTERY_FRESH_MS;
}

export const REARM_PCT = 30;
export const LOW_BATT_VALUES = ['10', '15', '20'];

export type BattResult =
  | { ok: true; pct: number; notCharging: boolean }
  | { ok: false; why: 'paused' | 'stale' | 'no_reading' | 'charging' | 'above' };

/**
 * Is this phone or collar low on a fresh reading and not charging? Pure.
 * `notCharging` is true only when the state is KNOWN to be discharging; a
 * phone that does not report it gets the wording that makes no claim.
 */
export function batteryLow(row: LiveRow, threshold: number, now: number, staleMs: number): BattResult {
  if (row.paused) return { ok: false, why: 'paused' };
  if (!fresh(row, now, staleMs) || !battFresh(row, now)) return { ok: false, why: 'stale' };
  if (!finite(row.battery) || row.battery < 0 || row.battery > 100) return { ok: false, why: 'no_reading' };
  const st = (row.battery_state ?? '').toLowerCase();
  if (st === 'charging' || st === 'full') return { ok: false, why: 'charging' };
  if (row.battery > threshold) return { ok: false, why: 'above' };
  return { ok: true, pct: Math.round(row.battery), notCharging: st === 'discharging' || st === 'not charging' || st === 'not_charging' };
}

/** A reading that ends a discharge cycle: charging, or well back up. Fresh only. */
export function rearms(row: LiveRow, now: number, staleMs: number): boolean {
  if (row.paused || !fresh(row, now, staleMs) || !battFresh(row, now) || !finite(row.battery)) return false;
  const st = (row.battery_state ?? '').toLowerCase();
  return st === 'charging' || st === 'full' || row.battery >= REARM_PCT;
}

// -------------------------------------------------------------- fence ---

export type Side = 'inside' | 'outside' | 'boundary' | 'bad';

/** Which side of Home's edge a fix is on, allowing for its own error. */
export function sideOfHome(p: { lat: number; lon: number; accuracy: number | null }, home: Pick<Place, 'lat' | 'lon' | 'radius_m'>, maxAcc: number): Side {
  if (!finite(p.accuracy) || p.accuracy > maxAcc || p.accuracy < 0) return 'bad';
  const d = haversineM(p.lat, p.lon, home.lat, home.lon);
  if (d + p.accuracy <= home.radius_m) return 'inside';
  if (d - p.accuracy > home.radius_m) return 'outside';
  return 'boundary';
}

export type Company =
  | { kind: 'with'; who: string[] }
  | { kind: 'alone' }
  /** `why` is what the UI says. `push` is what may be pushed: null when a silent phone is all there is to say. */
  | { kind: 'unknown'; why: string; push: string | null };

/** Is anybody's phone with the collar? Pure; see the file header for every refusal. */
export function companyOf(collar: LiveRow, phones: readonly LiveRow[], now: number, cfg: PetCfg): Company {
  if (phones.length === 0) return { kind: 'unknown', why: 'no phones to compare', push: 'no phones to compare' };
  const near: string[] = [];
  let unknown: string | null = null;
  let push: string | null = null;
  let far = 0;
  const cant = (why: string) => { unknown ??= why; push ??= why; };
  for (const ph of phones) {
    const first = ph.name.split(/\s+/)[0] ?? ph.key;
    if (ph.paused) { cant(`${first} is not sharing location`); continue; }
    if (!fresh(ph, now, cfg.staleMs)) {
      unknown ??= finite(ph.last_ms) ? `${first}'s phone last seen ${ageText(now - ph.last_ms)}` : `no location for ${first}`;
      continue;
    }
    if (!finite(ph.accuracy) || ph.accuracy > cfg.maxAccuracyM) { cant(`${first}'s phone location is too rough`); continue; }
    const d = haversineM(ph.lat!, ph.lon!, collar.lat!, collar.lon!);
    const err = ph.accuracy + (collar.accuracy ?? 0);
    if (d <= cfg.withM) near.push(first);
    else if (d - err > cfg.withM) far += 1;
    else cant(`${first}'s phone is about as close as the readings can tell`);
  }
  if (near.length) return { kind: 'with', who: near };
  // Silent phones never set `push`: silence alone is shown, not pushed.
  if (unknown) return { kind: 'unknown', why: unknown, push };
  return far === phones.length ? { kind: 'alone' } : { kind: 'unknown', why: 'no phones to compare', push: 'no phones to compare' };
}

export type Fence =
  | { state: 'unknown'; why: 'no_fix' | 'paused' | 'stale' | 'imprecise' | 'no_home'; text: string; last_ms: number | null; was_outside: boolean }
  | { state: 'inside' }
  | { state: 'boundary' }
  | {
      state: 'out';
      /** The last fix inside Home before she went out, or null when the history does not show one. */
      left_ms: number | null;
      /** The first of the confirming outside fixes. */
      out_ms: number | null;
      company: Company;
    };

/**
 * Where the collar is against Home and who is with her. Pure.
 *
 * `track` is the collar's recent fixes (oldest first or not; sorted here).
 * "Left Home" is only claimed when the history shows a fix INSIDE Home,
 * followed by at least two outside fixes `minSpanMs` apart with the newest of
 * them fresh: one wild fix never fences a dog out.
 */
export function fenceOf(collar: LiveRow, track: readonly TrackPoint[], phones: readonly LiveRow[], home: Place | null, now: number, cfg: PetCfg = PET_DEFAULTS): Fence {
  if (!home) return { state: 'unknown', why: 'no_home', text: 'no Home place is set', last_ms: null, was_outside: false };
  if (collar.paused) return { state: 'unknown', why: 'paused', text: `${collar.name}'s location is paused`, last_ms: collar.last_ms, was_outside: false };
  if (!finite(collar.lat) || !finite(collar.lon) || !finite(collar.last_ms)) return { state: 'unknown', why: 'no_fix', text: `no collar location yet`, last_ms: null, was_outside: false };
  const lastSide = sideOfHome({ lat: collar.lat, lon: collar.lon, accuracy: collar.accuracy }, home, cfg.maxAccuracyM);
  if (!fresh(collar, now, cfg.staleMs)) {
    const age = collar.last_ms > now + FUTURE_TOLERANCE_MS ? 'with a bad clock' : ageText(now - collar.last_ms);
    return { state: 'unknown', why: 'stale', text: `collar last seen ${age}`, last_ms: collar.last_ms, was_outside: lastSide === 'outside' };
  }
  if (lastSide === 'bad') return { state: 'unknown', why: 'imprecise', text: 'the collar location is too rough to say', last_ms: collar.last_ms, was_outside: false };
  if (lastSide === 'inside') return { state: 'inside' };
  if (lastSide === 'boundary') return { state: 'boundary' };
  // Outside on the newest fix. Find the departure in the history.
  const pts = track
    .filter((p) => finite(p.ts) && finite(p.lat) && finite(p.lon) && p.ts <= collar.last_ms! && p.ts >= now - cfg.historyMs)
    .slice().sort((a, b) => a.ts - b.ts);
  const sides = pts.map((p) => sideOfHome(p, home, cfg.maxAccuracyM));
  let i = pts.length;
  while (i > 0 && sides[i - 1] === 'outside') i--;
  const run = pts.slice(i);
  const company = companyOf(collar, phones, now, cfg);
  const confirmed = run.length >= 2 && run[run.length - 1]!.ts - run[0]!.ts >= cfg.minSpanMs;
  const before = i > 0 && sides[i - 1] === 'inside' ? pts[i - 1]! : null;
  const out_ms = confirmed ? run[0]!.ts : null;
  const left_ms = confirmed && before && run[0]!.ts - before.ts <= cfg.staleMs ? before.ts : null;
  return { state: 'out', left_ms, out_ms, company };
}

/** The sentence for a fence that cannot be told, or null when it can. */
export function cantTell(f: Fence): string | null {
  if (f.state === 'unknown') return `can't tell, ${f.text}`;
  if (f.state === 'out' && f.company.kind === 'unknown') return `can't tell, ${f.company.why}`;
  return null;
}
