/**
 * MILEY'S FULL TRACK, FROM THE TRACTIVE CLOUD (2026-12-09).
 *
 * Home Assistant's `tractive` integration only ever holds the collar's LATEST
 * position. Its push channel delivers that roughly every ten minutes, while the
 * collar itself takes a GPS fix about every 150 s whenever it is out of the
 * power-saving zone. So a short drive can fall entirely between two HA
 * updates. On 2026-12-08 the 7.5-minute drive home from Wolffs (03:33 to
 * 03:40 UTC) reached casa as one fix at Wolffs and the next at Home. The
 * Tractive cloud had four fixes for that drive, and 18 for the hour where HA
 * had 5.
 *
 * This poller asks the cloud for the collar's position history
 * (`tracker/<id>/positions`, the endpoint the Tractive app draws its trail
 * from). It fetches from just before the newest point it already stored up to
 * now, and feeds every fix through `People.ingest()` with its REAL fix time
 * and source `tractive:cloud`. That is the same single write path every other
 * source uses. So the throttle, pause rule, place resolution and
 * out-of-order handling all apply, and `UNIQUE(person, ts, source)` makes the
 * overlap between polls free.
 *
 * FAILS VISIBLY. Unconfigured (no credentials) is `configured: false` on
 * `/api/v1/health`, never a silent no-op that looks like it ran. Every failed
 * poll keeps its reason (`last_error`, `last_error_ms`) and is logged. A
 * failure never stores anything and never touches the HA-sourced points: the
 * collar keeps its HA track exactly as before.
 *
 * The credentials are the Tractive account's login (the same one HA's
 * integration uses). They live only in /opt/casa/.env and are never logged,
 * returned or put in an error message.
 */

const API = 'https://graph.tractive.com/4/';
/** The public client id the Tractive web app and aiotractive send. */
const CLIENT_ID = '625e533dc3c3b41c28a669f0';
export const TRACTIVE_SOURCE = 'tractive:cloud';
const MIN = 60_000;
/** Each poll re-reads this much before the newest stored cloud fix. The cloud
 *  can receive a fix late, after the collar uploads a batch. */
export const OVERLAP_MS = 20 * MIN;
/** Never ask for more than this much history at once (and on the first run). */
export const MAX_LOOKBACK_MS = 24 * 60 * MIN;
const TIMEOUT_MS = 15_000;

export interface TractiveCfg {
  email: string;
  password: string;
  /** The tracker id, e.g. `MYXPHEXP`. */
  tracker: string;
  /** casa's key for the pet whose collar this is. */
  pet: string;
  /** Poll gap while the collar is out (not power saving). Default 2 min. */
  activeMs?: number;
  /** Poll gap while it is home / power saving. Default 10 min. */
  idleMs?: number;
  /** @deprecated old single interval; used as idleMs when idleMs is unset. */
  intervalMs?: number;
}

/** Backoff after a 429 / 5xx: 10, 20, 40, then capped at 60 min. */
export const BACKOFF_BASE_MS = 10 * MIN;
export const BACKOFF_CAP_MS = 60 * MIN;
export const MIN_INTERVAL_MS = MIN;

/** One fix as the positions endpoint returns it. */
interface RawFix {
  time?: unknown;
  latlong?: unknown;
  pos_uncertainty?: unknown;
  speed?: unknown;
  course?: unknown;
}

export interface CloudFix { ts_ms: number; lat: number; lon: number; accuracy: number | null; speed: number | null; course: number | null }

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface TractiveDeps {
  cfg: TractiveCfg;
  people: {
    ingest(p: { person: string; ts_ms: number; lat: number; lon: number; accuracy?: number | null; speed?: number | null; course?: number | null; source: string }): { stored: boolean; reason?: string };
    presence(person: string, source?: string): { fix_ts: number } | null;
    live?(): Array<{ key: string; power_saving?: boolean }>;
  };
  log: (m: string) => void;
  fetch?: Fetch;
  now?: () => number;
}

const fin = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * The tracker id from a Tractive `device_tracker` entity id:
 * `device_tracker.tracker_myxphexp` is tracker `MYXPHEXP`. Null for anything else.
 */
export function trackerIdOf(entity: string | null | undefined): string | null {
  const m = /^device_tracker\.tracker_([a-z0-9]+)$/.exec(entity ?? '');
  return m ? m[1]!.toUpperCase() : null;
}

/**
 * The positions endpoint's body (`format=json_segments`: a list of segments,
 * each a list of fixes) as plain fixes, oldest first. A fix with no usable
 * time or coordinate is skipped, as is 0,0 (what a null coordinate becomes).
 * A negative uncertainty is treated as unknown, never as a perfect fix.
 */
export function parsePositions(body: unknown): CloudFix[] {
  const out: CloudFix[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (!v || typeof v !== 'object') return;
    const f = v as RawFix;
    const t = fin(f.time);
    const ll = Array.isArray(f.latlong) ? f.latlong : null;
    const lat = ll ? fin(ll[0]) : null;
    const lon = ll ? fin(ll[1]) : null;
    if (t === null || lat === null || lon === null) return;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return;
    const acc = fin(f.pos_uncertainty);
    out.push({
      ts_ms: Math.round(t * 1000), lat, lon,
      accuracy: acc !== null && acc >= 0 ? acc : null,
      speed: fin(f.speed), course: fin(f.course),
    });
  };
  walk(body);
  out.sort((a, b) => a.ts_ms - b.ts_ms);
  return out;
}

export interface TractiveStatus {
  configured: boolean;
  tracker: string | null;
  last_ok_ms: number | null;
  last_error: string | null;
  last_error_ms: number | null;
  /** From the last successful poll: fixes the cloud returned, and how many were new rows. */
  last_fetched: number;
  last_stored: number;
  stored_total: number;
  /** Which interval is in force: `active` (out, 2 min) or `idle` (home / power saving, 10 min). */
  mode: 'active' | 'idle';
  /** Consecutive 429/5xx answers; 0 when healthy. While > 0 the gap is the backoff, not the interval. */
  backoff: number;
  /** Gap until the next poll, ms, and the wall-clock time it is due (null when not scheduled). */
  next_poll_ms: number | null;
  next_poll_at: number | null;
}

/** A thrown Tractive failure that says whether the cloud asked us to slow down. */
class TractiveHttpError extends Error {
  constructor(msg: string, readonly status: number) { super(msg); }
}

export class TractiveHistory {
  private readonly fetch: Fetch;
  private readonly now: () => number;
  private token: { value: string; user: string; expires_ms: number } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private running = false;
  private st: TractiveStatus;

  constructor(private readonly deps: TractiveDeps) {
    this.fetch = deps.fetch ?? (globalThis.fetch as unknown as Fetch);
    this.now = deps.now ?? Date.now;
    this.st = {
      configured: this.configured(), tracker: deps.cfg.tracker || null,
      last_ok_ms: null, last_error: null, last_error_ms: null,
      last_fetched: 0, last_stored: 0, stored_total: 0,
      mode: 'idle', backoff: 0, next_poll_ms: null, next_poll_at: null,
    };
  }

  configured(): boolean {
    const c = this.deps.cfg;
    return c.email !== '' && c.password !== '' && c.tracker !== '' && c.pet !== '';
  }

  status(): TractiveStatus { return { ...this.st }; }

  /**
   * Out (not power saving, or no reading to say otherwise is NOT assumed):
   * poll fast. Home / power saving, or the pet is unknown to People: slow.
   * Unknown never speeds the poll up, so bad data cannot burn rate limit.
   */
  mode(): 'active' | 'idle' {
    try {
      const row = this.deps.people.live?.().find((r) => r.key === this.deps.cfg.pet);
      return row && row.power_saving !== true ? 'active' : 'idle';
    } catch { return 'idle'; }
  }

  /** Gap to the next poll: the backoff if the cloud pushed back, else the interval for the current mode. */
  nextDelayMs(): number {
    const c = this.deps.cfg;
    if (this.st.backoff > 0) return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (this.st.backoff - 1));
    const idle = Math.max(MIN_INTERVAL_MS, c.idleMs ?? c.intervalMs ?? 10 * MIN);
    const active = Math.max(MIN_INTERVAL_MS, c.activeMs ?? 2 * MIN);
    return this.mode() === 'active' ? Math.min(active, idle) : idle;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.st = { ...this.st, mode: this.mode(), next_poll_ms: delay, next_poll_at: this.now() + delay };
    this.timer = setTimeout(() => { void this.poll(); }, delay);
    this.timer.unref();
  }

  start(): void {
    if (!this.configured()) {
      this.deps.log('tractive-history: not configured (CASA_TRACTIVE_EMAIL / _PASSWORD / tracker); the collar track is HA-only');
      return;
    }
    this.stopped = false;
    this.schedule(30_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async call(path: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<unknown> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const r = await this.fetch(API + path, { ...init, signal: ctl.signal });
      if (!r.ok) {
        if (r.status === 401 || r.status === 403) this.token = null;
        /* Only the status: a Tractive error body could echo the login. */
        throw new TractiveHttpError(`Tractive answered ${r.status} for ${path.split('?')[0]!.replace(/\/[A-Z0-9]{6,}\//, '/<tracker>/')}`, r.status);
      }
      return await r.json();
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw new Error('Tractive did not answer within 15 s');
      throw e;
    } finally {
      clearTimeout(t);
    }
  }

  private headers(): Record<string, string> {
    return {
      'x-tractive-client': CLIENT_ID,
      'content-type': 'application/json;charset=UTF-8',
      accept: 'application/json',
    };
  }

  private async auth(): Promise<{ value: string; user: string }> {
    if (this.token && this.token.expires_ms - this.now() > 60 * MIN) return this.token;
    const c = this.deps.cfg;
    const body = await this.call('auth/token', {
      method: 'POST', headers: this.headers(),
      body: JSON.stringify({ platform_email: c.email, platform_token: c.password, grant_type: 'tractive' }),
    }) as { access_token?: unknown; user_id?: unknown; expires_at?: unknown };
    if (typeof body?.access_token !== 'string' || typeof body.user_id !== 'string') {
      throw new Error('Tractive sign-in returned no token');
    }
    const exp = fin(body.expires_at);
    this.token = { value: body.access_token, user: body.user_id, expires_ms: exp !== null ? exp * 1000 : this.now() + 60 * MIN };
    return this.token;
  }

  /** One poll: fetch the window, ingest every fix. Never throws. */
  async poll(): Promise<TractiveStatus> {
    if (!this.configured() || this.running) return this.status();
    this.running = true;
    try {
      const c = this.deps.cfg;
      const now = this.now();
      const newest = this.deps.people.presence(c.pet, TRACTIVE_SOURCE)?.fix_ts ?? null;
      const from = Math.max(now - MAX_LOOKBACK_MS, newest !== null ? newest - OVERLAP_MS : -Infinity);
      const tok = await this.auth();
      const q = `time_from=${Math.floor(from / 1000)}&time_to=${Math.ceil(now / 1000)}&format=json_segments`;
      const body = await this.call(`tracker/${encodeURIComponent(c.tracker)}/positions?${q}`, {
        method: 'GET',
        headers: { ...this.headers(), authorization: `Bearer ${tok.value}`, 'x-tractive-user': tok.user },
      });
      const fixes = parsePositions(body);
      let stored = 0;
      for (const f of fixes) {
        const r = this.deps.people.ingest({ person: c.pet, ...f, source: TRACTIVE_SOURCE });
        if (r.stored) stored++;
      }
      this.st = {
        ...this.st, last_ok_ms: now, last_fetched: fixes.length, last_stored: stored,
        stored_total: this.st.stored_total + stored, backoff: 0,
      };
      if (stored) this.deps.log(`tractive-history: ${stored} new fix(es) of ${fixes.length} for ${c.pet}`);
    } catch (e) {
      const msg = (e as Error).message || String(e);
      const slow = e instanceof TractiveHttpError && (e.status === 429 || e.status >= 500);
      this.st = { ...this.st, last_error: msg, last_error_ms: this.now(), backoff: slow ? this.st.backoff + 1 : this.st.backoff };
      this.deps.log(`tractive-history: poll failed: ${msg}`);
    } finally {
      this.running = false;
      if (!this.stopped) this.schedule(this.nextDelayMs());
    }
    return this.status();
  }
}
