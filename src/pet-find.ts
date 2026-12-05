/**
 * FIND MILEY NOW (B4): turn on the Tractive collar's live-tracking mode for a
 * few minutes, and its buzzer and LED, through Home Assistant's `tractive`
 * integration switches.
 *
 * Entities (verified read-only on VM101, 2026-12-04; names are config because
 * a re-pair of the collar renames them): switch.tracker_myxphexp_live_tracking,
 * switch.tracker_myxphexp_buzzer, switch.tracker_myxphexp_led. Env:
 * CASA_TRACTIVE_LIVE_ENTITY / _BUZZER_ENTITY / _LED_ENTITY, CASA_TRACTIVE_PET.
 *
 * FAILS VISIBLY. Every refusal comes back with its reason:
 *   "Couldn't start live mode: Home Assistant answered 400: …"
 * An unset entity is "not configured" (said by status() and by the call), never a
 * silent no-op. A switch casa turned on is turned OFF again by a timer that
 * survives a restart (sqlite); if HA refuses the switch-off the failure stays on
 * status() (`off_error`) and the timer retries every tick until it works. casa
 * never assumes an HA call worked beyond HA's own answer: `entity` on status()
 * is HA's current state of the switch, so a collar that has not switched yet
 * reads "asked, not confirmed".
 *
 * LIVE POINTS: while live mode is open People keeps every fix (People.boost), and
 * status() carries the collar's points since it started. The Map already redraws
 * on each stored fix (nudge), so the dot moves as points arrive.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { COLLAR_POSITION_OLD_MS, COLLAR_SILENT_MS } from './people.js';

export const FIND_THINGS = ['live', 'buzzer', 'led'] as const;
export type FindThing = (typeof FIND_THINGS)[number];

const MIN = 60_000;
/** Default and maximum run time per switch. Live tracking drains the collar: capped at 10 min. */
export const FIND_LIMITS: Record<FindThing, { dfltMs: number; maxMs: number }> = {
  live: { dfltMs: 5 * MIN, maxMs: 10 * MIN },
  buzzer: { dfltMs: MIN, maxMs: 2 * MIN },
  led: { dfltMs: 10 * MIN, maxMs: 10 * MIN },
};
const WORDS: Record<FindThing, string> = { live: 'live mode', buzzer: 'the buzzer', led: 'the light' };

export interface FindCfg { pet: string; live: string; buzzer: string; led: string }

export interface FindDeps {
  dataDir: string;
  cfg: FindCfg;
  ha: {
    connected: boolean;
    states: Map<string, { state: string }>;
    callService(domain: string, service: string, data: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
  };
  people: {
    track(key: string, fromMs: number, toMs: number, max: number): { track: Array<{ ts: number; lat: number; lon: number; accuracy: number | null }>; truncated: boolean };
    boost?(person: string, untilMs: number): void;
    /** People.live(): the collar's battery and real last-report time for the card. */
    live?(): Array<{ key: string; battery: number | null; battery_state: string | null; last_ms: number | null; report_ms?: number | null; power_saving?: boolean; paused?: unknown }>;
  };
  log: (m: string) => void;
  now?: () => number;
}

export type FindResult =
  | { ok: true; status: FindStatus }
  | { ok: false; http: number; error: string; status: FindStatus };

export interface FindSwitch { on: boolean; since_ms: number | null; until_ms: number | null; off_error: string | null; entity: string | null }
export interface FindStatus {
  configured: boolean;
  /** Which things have an entity configured. */
  can: Record<FindThing, boolean>;
  /** Names of the env vars still unset, when not (fully) configured. */
  missing: string[];
  message: string | null;
  pet: string;
  live: FindSwitch; buzzer: FindSwitch; led: FindSwitch;
  points: Array<{ ts: number; lat: number; lon: number; accuracy: number | null }>;
  last_point_ms: number | null;
  /**
   * The collar itself: battery and when the DEVICE last reported (never Casa's
   * own re-store). `state`: ok (reported within COLLAR_POSITION_OLD_MS), old
   * (position is old), silent (nothing for COLLAR_SILENT_MS), unknown (no
   * reading at all). The card words it; null when this server has no row.
   */
  collar: { state: 'ok' | 'old' | 'silent' | 'unknown'; power_saving: boolean; report_ms: number | null; battery: number | null; charging: boolean } | null;
}

const ENV: Record<FindThing, string> = { live: 'CASA_TRACTIVE_LIVE_ENTITY', buzzer: 'CASA_TRACTIVE_BUZZER_ENTITY', led: 'CASA_TRACTIVE_LED_ENTITY' };
const ENTITY_RE = /^switch\.[a-z0-9_]+$/;

/** What HA said, in a sentence. */
function haReason(status: number, body: unknown): string {
  const m = body && typeof body === 'object' ? (body as { message?: unknown }).message : null;
  return `Home Assistant answered ${status}${typeof m === 'string' && m ? `: ${m.slice(0, 160)}` : ''}`;
}

export class PetFind {
  private db: Database.Database;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  constructor(private readonly deps: FindDeps) {
    this.db = new Database(join(deps.dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS pet_find (
      thing TEXT PRIMARY KEY, started_ms INTEGER NOT NULL, off_at_ms INTEGER NOT NULL, off_error TEXT
    );`);
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }
  private entityOf(t: FindThing): string { return this.deps.cfg[t]; }
  get pet(): string { return this.deps.cfg.pet; }

  start(tickMs = 10_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, tickMs);
    this.timer.unref?.();
    // A restart inside a live window: keep the boost until it ends.
    this.applyBoost();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; this.db.close(); }

  private row(t: FindThing): { started_ms: number; off_at_ms: number; off_error: string | null } | undefined {
    return this.db.prepare('SELECT started_ms,off_at_ms,off_error FROM pet_find WHERE thing=?').get(t) as { started_ms: number; off_at_ms: number; off_error: string | null } | undefined;
  }

  private applyBoost(): void {
    const r = this.row('live');
    this.deps.people.boost?.(this.pet, r ? r.off_at_ms : 0);
  }

  private sw(t: FindThing): FindSwitch {
    const r = this.row(t);
    const e = this.entityOf(t);
    return { on: !!r, since_ms: r?.started_ms ?? null, until_ms: r?.off_at_ms ?? null, off_error: r?.off_error ?? null, entity: e ? (this.deps.ha.states.get(e)?.state ?? null) : null };
  }

  status(): FindStatus {
    const can = { live: !!this.entityOf('live'), buzzer: !!this.entityOf('buzzer'), led: !!this.entityOf('led') };
    const missing = FIND_THINGS.filter((t) => !can[t]).map((t) => ENV[t]);
    const live = this.sw('live');
    const now = this.now();
    let points: FindStatus['points'] = [];
    if (live.on && live.since_ms !== null) {
      try { points = this.deps.people.track(this.pet, live.since_ms - 5 * MIN, now + 60_000, 400).track; } catch (err) { this.deps.log(`pet-find: track failed: ${(err as Error).message}`); }
    }
    return {
      configured: can.live, can, missing,
      message: can.live ? null : `Find ${this.pet[0]!.toUpperCase()}${this.pet.slice(1)} is not configured on this server (${ENV.live} is not set)`,
      pet: this.pet, live, buzzer: this.sw('buzzer'), led: this.sw('led'),
      points, last_point_ms: points.length ? points[points.length - 1]!.ts : null,
      collar: this.collar(now),
    };
  }

  private first(): string { return this.pet[0]!.toUpperCase() + this.pet.slice(1); }

  /** The pet is Home and its collar is in the power-saving zone (People.live().power_saving). */
  private savingPower(): boolean {
    try { return this.deps.people.live?.().find((r) => r.key === this.pet)?.power_saving === true; } catch { return false; }
  }

  private collar(now: number): FindStatus['collar'] {
    let row;
    try { row = this.deps.people.live?.().find((r) => r.key === this.pet); } catch (err) { this.deps.log(`pet-find: live failed: ${(err as Error).message}`); }
    if (!row) return null;
    const t = typeof row.last_ms === 'number' && Number.isFinite(row.last_ms) ? row.last_ms : null;
    const age = t === null ? null : Math.max(0, now - t);
    const power_saving = row.power_saving === true;
    const state = age === null ? 'unknown' : age > COLLAR_SILENT_MS ? 'silent' : age > COLLAR_POSITION_OLD_MS && !power_saving ? 'old' : 'ok';
    return { state, power_saving, report_ms: t, battery: typeof row.battery === 'number' && Number.isFinite(row.battery) ? Math.round(row.battery) : null, charging: (row.battery_state ?? '').toLowerCase() === 'charging' };
  }

  private refuse(http: number, error: string): FindResult { return { ok: false, http, error, status: this.status() }; }

  /** Why HA cannot be asked about this entity right now, or null. */
  private unready(entity: string): string | null {
    if (!ENTITY_RE.test(entity)) return `${entity} is not a switch entity`;
    if (!this.deps.ha.connected) return 'Home Assistant is not connected';
    const s = this.deps.ha.states.get(entity);
    if (!s) return `Home Assistant has no ${entity}`;
    if (s.state === 'unavailable') {
      if (this.savingPower()) return `${this.first()} is at Home and her collar is saving power, so live mode and the buzzer aren't available until she leaves Home`;
      return 'the collar is unavailable in Home Assistant';
    }
    return null;
  }

  private async call(entity: string, on: boolean): Promise<string | null> {
    try {
      const r = await this.deps.ha.callService('switch', on ? 'turn_on' : 'turn_off', { entity_id: entity });
      return r.status >= 200 && r.status < 300 ? null : haReason(r.status, r.body);
    } catch (err) {
      return `Home Assistant did not answer (${(err as Error).message})`;
    }
  }

  /** Turn a thing on for `minutes` (capped), arming its switch-off. */
  async turnOn(t: FindThing, minutes?: number): Promise<FindResult> {
    const label = t === 'live' ? "Couldn't start live mode" : `Couldn't turn on ${WORDS[t]}`;
    const entity = this.entityOf(t);
    if (!entity) return this.refuse(503, `Not configured: ${ENV[t]} is not set on the server`);
    const lim = FIND_LIMITS[t];
    let ms = lim.dfltMs;
    if (minutes !== undefined) {
      if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0 || minutes * MIN > lim.maxMs) {
        return this.refuse(400, `minutes must be more than 0 and at most ${lim.maxMs / MIN}`);
      }
      ms = Math.round(minutes * MIN);
    }
    const why = this.unready(entity);
    if (why) return this.refuse(502, `${label}: ${why}`);
    const failed = await this.call(entity, true);
    if (failed) return this.refuse(502, `${label}: ${failed}`);
    const now = this.now();
    this.db.prepare(`INSERT INTO pet_find (thing,started_ms,off_at_ms,off_error) VALUES (?,?,?,NULL)
      ON CONFLICT(thing) DO UPDATE SET started_ms=excluded.started_ms, off_at_ms=excluded.off_at_ms, off_error=NULL`).run(t, now, now + ms);
    if (t === 'live') this.applyBoost();
    this.deps.log(`pet-find: ${t} on for ${Math.round(ms / MIN)} min`);
    return { ok: true, status: this.status() };
  }

  /** Turn a thing off now. A refusal keeps the timer so it is retried. */
  async turnOff(t: FindThing): Promise<FindResult> {
    const entity = this.entityOf(t);
    if (!entity) return this.refuse(503, `Not configured: ${ENV[t]} is not set on the server`);
    const failed = await this.call(entity, false);
    if (failed) {
      this.db.prepare('UPDATE pet_find SET off_error=? WHERE thing=?').run(failed, t);
      this.deps.log(`pet-find: ${t} switch-off FAILED: ${failed}`);
      return this.refuse(502, `Couldn't turn off ${WORDS[t]}: ${failed}`);
    }
    this.db.prepare('DELETE FROM pet_find WHERE thing=?').run(t);
    if (t === 'live') this.applyBoost();
    this.deps.log(`pet-find: ${t} off`);
    return { ok: true, status: this.status() };
  }

  /** Switch off whatever is due. Failures stay on status() and are retried. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = this.now();
      for (const t of FIND_THINGS) {
        const r = this.row(t);
        if (r && r.off_at_ms <= now) await this.turnOff(t);
      }
    } finally { this.busy = false; }
  }
}
