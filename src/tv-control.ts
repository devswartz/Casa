/**
 * TV control: a quick remote for the living-room TV and the TV box, from the
 * phone (More -> TV). Contract and what the TV box must provide: docs/tv-control.md.
 *
 *  - TV power and input are Home Assistant scripts (script.tv_power_on_safe,
 *    then ~8 s later script.tv_select_input "HDMI 2"; script.tv_off). They take
 *    long, so they run as ONE background job at a time (POST returns a job the
 *    phone polls); repeated taps join the running job instead of stacking.
 *  - Apps, games, home and the d-pad go to the TV box launcher
 *    (CASA_TV_LAUNCHER_URL / _TOKEN, the same box Play on TV uses).
 *  - Volume is an optional Home Assistant media_player (CASA_TV_VOLUME_ENTITY).
 *
 * HONESTY. HA saying "on, HDMI 2" is not proof the TV shows the box's picture;
 * a finished job says "sent, signal not confirmed". An unreachable launcher or
 * Home Assistant is an error with its reason, never a silent success or an
 * empty list. casa NEVER calls tvbox-session-switch (it would end the
 * Moonlight/streaming session): see FORBIDDEN.
 */
import { tvConfigFromEnv, type TvConfig } from './tv-play.js';

export interface TvControlConfig extends TvConfig {
  haOffScript: string;
  /** media_player entity for volume/mute. '' = volume is "not configured". */
  volumeEntity: string;
  /** Most key presses one /nav call may repeat. */
  maxRepeat: number;
  /** Key presses per person per minute (a repeat of N counts N). */
  navPerMin: number;
}

export function tvControlConfigFromEnv(e: NodeJS.ProcessEnv = process.env): TvControlConfig {
  const n = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    ...tvConfigFromEnv(e),
    haOffScript: (e.CASA_TV_HA_OFF_SCRIPT ?? 'script.tv_off').trim(),
    volumeEntity: (e.CASA_TV_VOLUME_ENTITY ?? '').trim(),
    maxRepeat: Math.max(1, n(e.CASA_TV_NAV_MAX_REPEAT, 10)),
    navPerMin: Math.max(1, n(e.CASA_TV_NAV_PER_MIN, 300)),
  };
}

/** Never called, by anyone, for any reason. */
export const FORBIDDEN = /session[-_]?switch/i;

export const NAV_KEYS = ['up', 'down', 'left', 'right', 'ok', 'back', 'home', 'menu', 'play_pause'] as const;
export type NavKey = (typeof NAV_KEYS)[number];
export type VolumeAction = 'up' | 'down' | 'mute';
export const VOLUME_ACTIONS: VolumeAction[] = ['up', 'down', 'mute'];
const NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
export const TEXT_MAX = 200;

export type TvControlCode =
  | 'not_configured' | 'bad_request' | 'rate_limited' | 'busy'
  | 'launcher_unreachable' | 'launcher_refused' | 'launcher_busy' | 'launcher_unavailable' | 'endpoint_missing' | 'launcher_error'
  | 'ha_unreachable' | 'ha_error';

export class TvControlError extends Error {
  constructor(public code: TvControlCode, public reason: string) { super(reason); }
}

export type PowerKind = 'on' | 'off' | 'input';
export type PowerStep = 'turning_on' | 'waiting' | 'selecting_input' | 'turning_off' | 'done' | 'failed';

export interface PowerJob {
  id: string;
  kind: PowerKind;
  by: string;
  state: 'running' | 'done' | 'failed';
  step: PowerStep;
  /** What to show right now. */
  message: string;
  error: { code: TvControlCode; reason: string } | null;
  /** HA reported the commands as sent; casa cannot see the TV's picture. */
  signal_confirmed: false;
  created: number;
  updated: number;
}

export interface Capabilities {
  launcher: boolean;
  power: boolean;
  input: boolean;
  volume: boolean;
  nav: boolean;
  text: boolean;
}

export interface Game { id: string; title: string; icon?: string | null }

export interface TvControlStatus {
  name: string;
  configured: Capabilities;
  /** The launcher answered /v1/status. */
  launcher: { ok: boolean; error: string | null; status: Record<string, unknown> | null };
  /** One plain line for "Now", or null when nothing is known. */
  now: string | null;
  games: Game[];
  games_error: string | null;
  power: PowerJob | null;
}

type Fetch = typeof fetch;
type Sleep = (ms: number) => Promise<void>;

let seq = 0;

export class TvControl {
  readonly jobs = new Map<string, PowerJob>();
  private navHits = new Map<string, Array<[number, number]>>();
  private textHits = new Map<string, number[]>();
  private volHits = new Map<string, number[]>();
  /** Job promises, for tests. */
  readonly running = new Map<string, Promise<void>>();

  constructor(
    public cfg: TvControlConfig,
    private f: Fetch = (...a) => fetch(...a),
    private sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    private now: () => number = Date.now,
  ) {
    for (const s of [cfg.haPowerScript, cfg.haInputScript, cfg.haOffScript]) {
      if (FORBIDDEN.test(s)) throw new Error(`TV control must never call ${s}`);
    }
  }

  capabilities(): Capabilities {
    const launcher = this.cfg.launcherUrl !== '' && this.cfg.launcherToken !== '';
    const ha = this.cfg.haUrl !== '' && this.cfg.haToken !== '';
    return {
      launcher,
      power: ha && this.cfg.haPowerScript !== '' && this.cfg.haOffScript !== '',
      input: ha && this.cfg.haInputScript !== '',
      volume: ha && this.cfg.volumeEntity !== '',
      // Whether the box has /v1/nav yet is only known by asking: a press answers endpoint_missing.
      nav: launcher,
      text: launcher,
    };
  }

  /** Remove secrets from anything that might reach a reply, log or audit row. */
  private scrub(s: string): string {
    let out = s;
    for (const t of [this.cfg.launcherToken, this.cfg.haToken]) if (t.length >= 4) out = out.split(t).join('***');
    return out;
  }
  private fail(code: TvControlCode, reason: string): TvControlError { return new TvControlError(code, this.scrub(reason)); }

  // ------------------------------------------------------------ launcher ---

  private async launcher(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Record<string, any>> {
    if (!this.capabilities().launcher) throw this.fail('not_configured', 'The TV box is not set up on this casa (CASA_TV_LAUNCHER_URL / CASA_TV_LAUNCHER_TOKEN).');
    let res: Response;
    try {
      res = await this.f(`${this.cfg.launcherUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.cfg.launcherToken}`, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      const why = err.name === 'TimeoutError' ? 'no answer in 10 s' : err.cause?.code ?? err.message;
      throw this.fail('launcher_unreachable', `TV box not reachable: ${why}. Is it switched on?`);
    }
    const text = await res.text().catch(() => '');
    let json: Record<string, any> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
    const said = String(json.reason ?? json.error ?? json.message ?? '').replace(/\s+/g, ' ').slice(0, 200);
    if (res.status === 401 || res.status === 403) throw this.fail('launcher_refused', `The TV box refused casa's token (HTTP ${res.status}).`);
    if (res.status === 404 && (said === '' || /^(no route|not found)/i.test(said))) {
      throw this.fail('endpoint_missing', `The TV box does not support this yet (${path} answered 404).`);
    }
    if (res.status === 409) throw this.fail('launcher_busy', `The TV box can't do that right now${said ? `: ${said}` : ''}.`);
    if (res.status === 503) throw this.fail('launcher_unavailable', `The TV box is not ready${said ? `: ${said}` : ''} (HTTP 503).`);
    if (!res.ok) throw this.fail('launcher_error', `The TV box answered HTTP ${res.status}${said ? `: ${said}` : ''}.`);
    return json;
  }

  async launch(target: { tile?: unknown; game?: unknown }): Promise<Record<string, any>> {
    const tile = target.tile, game = target.game;
    if ((tile === undefined) === (game === undefined)) throw this.fail('bad_request', 'Send either tile or game.');
    const v = String(tile ?? game);
    if (!NAME.test(v)) throw this.fail('bad_request', 'That name is not valid.');
    return this.launcher('POST', '/v1/launch', tile !== undefined ? { tile: v } : { game: v });
  }

  async home(): Promise<Record<string, any>> { return this.launcher('POST', '/v1/home'); }
  async camera(): Promise<Record<string, any>> { return this.launcher('POST', '/v1/camera'); }

  /** One d-pad/remote key, optionally repeated (a held arrow). */
  async nav(user: string, key: unknown, repeat?: unknown): Promise<Record<string, any>> {
    if (typeof key !== 'string' || !(NAV_KEYS as readonly string[]).includes(key)) throw this.fail('bad_request', `key is one of ${NAV_KEYS.join(', ')}.`);
    let n = 1;
    if (repeat !== undefined && repeat !== null) {
      n = Number(repeat);
      if (!Number.isInteger(n) || n < 1 || n > this.cfg.maxRepeat) throw this.fail('bad_request', `repeat is a whole number from 1 to ${this.cfg.maxRepeat}.`);
    }
    this.allowNav(user, n);
    return this.launcher('POST', '/v1/nav', n > 1 ? { key, repeat: n } : { key });
  }

  async text(user: string, text: unknown): Promise<Record<string, any>> {
    if (typeof text !== 'string' || text === '' || text.length > TEXT_MAX) throw this.fail('bad_request', `text is 1 to ${TEXT_MAX} characters.`);
    this.hit(this.textHits, user, 30, 'too much typing');
    return this.launcher('POST', '/v1/text', { text });
  }

  /** Per person per minute, weighted by repeat. */
  private allowNav(user: string, weight: number): void {
    const t = this.now();
    const xs = (this.navHits.get(user) ?? []).filter(([at]) => t - at < 60_000);
    const used = xs.reduce((a, [, w]) => a + w, 0);
    if (used + weight > this.cfg.navPerMin) { this.navHits.set(user, xs); throw this.fail('rate_limited', 'Too many remote presses; slow down for a moment.'); }
    xs.push([t, weight]);
    this.navHits.set(user, xs);
  }
  private hit(map: Map<string, number[]>, user: string, perMin: number, what: string): void {
    const t = this.now();
    const xs = (map.get(user) ?? []).filter((x) => t - x < 60_000);
    if (xs.length >= perMin) { map.set(user, xs); throw this.fail('rate_limited', `${what.charAt(0).toUpperCase()}${what.slice(1)}; slow down for a moment.`); }
    xs.push(t);
    map.set(user, xs);
  }

  // -------------------------------------------------------------- status ---

  async status(): Promise<TvControlStatus> {
    const configured = this.capabilities();
    const out: TvControlStatus = {
      name: this.cfg.name, configured,
      launcher: { ok: false, error: null, status: null }, now: null, games: [], games_error: null, power: this.latest(),
    };
    if (!configured.launcher) {
      out.launcher.error = 'The TV box is not set up on this casa (CASA_TV_LAUNCHER_URL / CASA_TV_LAUNCHER_TOKEN).';
      return out;
    }
    const [st, gm] = await Promise.allSettled([this.launcher('GET', '/v1/status'), this.launcher('GET', '/v1/games')]);
    if (st.status === 'fulfilled') { out.launcher = { ok: true, error: null, status: st.value }; out.now = nowLine(st.value); }
    else out.launcher.error = (st.reason as Error).message;
    if (gm.status === 'fulfilled') {
      const list = Array.isArray(gm.value) ? gm.value : Array.isArray(gm.value.games) ? gm.value.games : null;
      if (list) out.games = list.filter((g: any) => g && typeof g.id === 'string').map((g: any) => ({ id: g.id, title: String(g.title ?? g.name ?? g.id), icon: typeof g.icon === 'string' ? g.icon : null }));
      else out.games_error = 'The TV box sent a games list casa could not read.';
    } else out.games_error = (gm.reason as Error).message;
    return out;
  }

  // --------------------------------------------------------- power jobs ---

  job(id: string): PowerJob | null { return this.jobs.get(id) ?? null; }
  private latest(): PowerJob | null {
    let best: PowerJob | null = null;
    for (const j of this.jobs.values()) if (!best || j.updated >= best.updated) best = j;
    // A finished job is only news for a few minutes.
    return best && (best.state === 'running' || this.now() - best.updated < 300_000) ? best : null;
  }
  private runningJob(): PowerJob | null {
    for (const j of this.jobs.values()) if (j.state === 'running') return j;
    return null;
  }

  /**
   * Start (or join) a power/input job. The same action while one runs returns
   * that job (`reused`), a different one is refused with 'busy'.
   */
  startJob(user: string, kind: PowerKind, hdmi = 2): { job: PowerJob; reused: boolean } {
    const cap = this.capabilities();
    if (kind === 'input' ? !cap.input : !cap.power) {
      throw this.fail('not_configured', 'TV power is not set up on this casa (Home Assistant URL/token or the TV scripts are missing).');
    }
    const busy = this.runningJob();
    if (busy) {
      if (busy.kind === kind) return { job: busy, reused: true };
      throw this.fail('busy', `The TV is still ${busy.kind === 'off' ? 'switching off' : busy.kind === 'on' ? 'switching on' : 'changing input'}; wait for it to finish.`);
    }
    const t = this.now();
    for (const [id, j] of this.jobs) if (j.state !== 'running' && t - j.updated > 3_600_000) this.jobs.delete(id);
    const job: PowerJob = {
      id: `pw${t.toString(36)}${(++seq).toString(36)}`, kind, by: user, state: 'running',
      step: kind === 'off' ? 'turning_off' : kind === 'on' ? 'turning_on' : 'selecting_input',
      message: kind === 'off' ? 'Turning the TV off…' : kind === 'on' ? 'Turning the TV on…' : `Selecting HDMI ${hdmi}…`,
      error: null, signal_confirmed: false, created: t, updated: t,
    };
    this.jobs.set(job.id, job);
    const p = this.runJob(job, hdmi).finally(() => this.running.delete(job.id));
    this.running.set(job.id, p);
    return { job, reused: false };
  }

  private set(job: PowerJob, step: PowerStep, message: string): void { job.step = step; job.message = message; job.updated = this.now(); }
  private source(hdmi: number): string { return hdmi === 2 ? this.cfg.haInput : `HDMI ${hdmi}`; }

  private async runJob(job: PowerJob, hdmi: number): Promise<void> {
    try {
      if (job.kind === 'off') {
        await this.haScript(this.cfg.haOffScript, {}, "Couldn't turn the TV off");
        job.state = 'done';
        this.set(job, 'done', 'Off command sent. The TV may take a moment to switch off.');
      } else {
        if (job.kind === 'on') {
          await this.haScript(this.cfg.haPowerScript, {}, "Couldn't turn on the TV");
          this.set(job, 'waiting', 'TV is starting up…');
          if (this.cfg.inputDelayMs > 0) await this.sleep(this.cfg.inputDelayMs);
          if (this.cfg.haInputScript === '' || !this.capabilities().input) {
            job.state = 'done';
            this.set(job, 'done', 'On command sent. Pick the input on the TV yourself; signal not confirmed.');
            return;
          }
        }
        this.set(job, 'selecting_input', `Selecting HDMI ${hdmi}…`);
        await this.haScript(this.cfg.haInputScript, { source: this.source(hdmi) }, `Couldn't switch the TV to HDMI ${hdmi}`);
        job.state = 'done';
        this.set(job, 'done', `Sent: on, HDMI ${hdmi}. Signal not confirmed: check the picture on the TV.`);
      }
    } catch (e) {
      job.state = 'failed';
      job.error = { code: e instanceof TvControlError ? e.code : 'ha_error', reason: this.scrub((e as Error).message) };
      this.set(job, 'failed', job.error.reason);
    }
  }

  // ------------------------------------------------------ Home Assistant ---

  private async ha(path: string, init: RequestInit, what: string): Promise<Response> {
    if (FORBIDDEN.test(path)) throw new Error('refusing a forbidden TV call');
    let res: Response;
    try {
      res = await this.f(`${this.cfg.haUrl}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${this.cfg.haToken}`, 'Content-Type': 'application/json' },
        // the scripts wait for the TV themselves (up to ~35 s)
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      throw this.fail('ha_unreachable', `${what}: Home Assistant is unreachable (${err.name === 'TimeoutError' ? 'no answer in 60 s' : err.cause?.code ?? err.message}).`);
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
      throw this.fail('ha_error', `${what}: Home Assistant answered HTTP ${res.status}${body ? ` (${body})` : ''}.`);
    }
    return res;
  }

  private async haScript(entity: string, data: Record<string, unknown>, what: string): Promise<void> {
    const name = entity.replace(/^script\./, '');
    if (!NAME.test(name) || FORBIDDEN.test(name)) throw this.fail('bad_request', 'That script name is not allowed.');
    await this.ha(`/api/services/script/${encodeURIComponent(name)}`, { method: 'POST', body: JSON.stringify(data) }, what);
  }

  /** Volume up/down (a step) or mute (toggled from the entity's current state). */
  async volume(user: string, action: unknown): Promise<{ ok: true; action: VolumeAction; muted?: boolean }> {
    if (typeof action !== 'string' || !(VOLUME_ACTIONS as string[]).includes(action)) throw this.fail('bad_request', `action is one of ${VOLUME_ACTIONS.join(', ')}.`);
    if (!this.capabilities().volume) throw this.fail('not_configured', 'Volume is not configured (CASA_TV_VOLUME_ENTITY).');
    this.hit(this.volHits, user, 120, 'too many volume presses');
    const entity = this.cfg.volumeEntity;
    const [domain] = entity.split('.');
    if (domain !== 'media_player' || !NAME.test(entity)) throw this.fail('bad_request', 'CASA_TV_VOLUME_ENTITY must be a media_player entity.');
    const svc = (name: string, data: Record<string, unknown>) =>
      this.ha(`/api/services/media_player/${name}`, { method: 'POST', body: JSON.stringify({ entity_id: entity, ...data }) }, 'Volume');
    if (action === 'up') { await svc('volume_up', {}); return { ok: true, action: 'up' }; }
    if (action === 'down') { await svc('volume_down', {}); return { ok: true, action: 'down' }; }
    const cur = await (await this.ha(`/api/states/${encodeURIComponent(entity)}`, { method: 'GET' }, 'Volume')).json().catch(() => null) as any;
    const muted = !(cur?.attributes?.is_volume_muted === true);
    await svc('volume_mute', { is_volume_muted: muted });
    return { ok: true, action: 'mute', muted };
  }
}

/** "Now" line from whatever the launcher's /v1/status says (activity, jellyfin, camera). */
export function nowLine(s: Record<string, any>): string | null {
  const a = s.activity;
  if (typeof a === 'string' && a && a !== 'idle' && a !== 'launcher') return `Now: ${a.replace(/[_-]+/g, ' ')}`;
  if (a && typeof a === 'object') {
    const label = a.title ?? a.name ?? a.id ?? a.kind;
    if (label) return `Now: ${String(label).replace(/[_-]+/g, ' ')}`;
  }
  if (s.jellyfin === true || (s.jellyfin && typeof s.jellyfin === 'object' && s.jellyfin.running !== false && Object.keys(s.jellyfin).length)) return 'Now: Jellyfin';
  if (s.camera === true) return 'Now: camera';
  return typeof a === 'string' ? 'Home screen' : null;
}
