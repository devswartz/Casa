/**
 * TV control: a very simple remote for the living-room TV and the TV box, from
 * the phone (More -> TV). Contract and what the TV box must provide: docs/tv-control.md.
 *
 *  - ONE power action covers the TV and the TV box. "On" = TV on (Home Assistant
 *    script.tv_power_on_safe) -> TV to the box's input (internal, never in the UI)
 *    -> wake the box -> wait until the launcher answers. "Off" = box to sleep
 *    (only if config enables it) -> TV off. A tile tap (launch) first makes sure
 *    all that is done, as the SAME job, then opens the app/game.
 *  - It is ONE background job at a time (POST returns a job the phone polls);
 *    repeated taps join the running job instead of stacking.
 *  - Apps, games, home and the d-pad go to the TV box launcher
 *    (CASA_TV_LAUNCHER_URL / _TOKEN, the same box Play on TV uses).
 *  - Volume is an optional Home Assistant media_player (CASA_TV_VOLUME_ENTITY).
 *  - The two box steps are isolated hooks: boxWake() (Wake-on-LAN when
 *    tv.box_mac is configured, then waits for the launcher) and boxSleep()
 *    (POST /v1/sleep {now:true} when tv.box_sleep is on; 404/501 = skipped).
 *
 * HONESTY. HA saying "on" is not proof the TV shows the box's picture; a
 * finished job says "signal not confirmed" in its data. An unreachable launcher
 * or Home Assistant is an error with its reason and the step that failed,
 * never a silent success. casa NEVER calls tvbox-session-switch (it would end
 * the Moonlight/streaming session): see FORBIDDEN.
 */
import { createSocket } from 'node:dgram';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tvConfigFromEnv, type TvConfig } from './tv-play.js';

export interface TvControlConfig extends TvConfig {
  haOffScript: string;
  /** Where the last games list is kept across restarts ('' = memory only: demo, tests). */
  gamesFile: string;
  /** media_player entity for volume/mute. '' = volume is "not configured". */
  volumeEntity: string;
  /** Most key presses one /nav call may repeat. */
  maxRepeat: number;
  /** Key presses per person per minute (a repeat of N counts N). */
  navPerMin: number;
  /**
   * Key presses per person per 5 s (a repeat of N counts N). The launcher refuses
   * past 40 per 5 s TOTAL across every client, so one person stays well under.
   */
  navPer5s: number;
  /** TV box network card, "aa:bb:cc:dd:ee:ff". '' = no Wake-on-LAN (just wait for the launcher). */
  boxMac: string;
  /** Where the magic packet goes (the LAN's broadcast address). */
  boxBroadcast: string;
  /** The box's own LAN address, for a directed packet ('' = none). Default: the launcher URL's host when it is an IPv4 address. */
  boxIp: string;
  /**
   * The runner on the LAN that sends the magic packet for casa (its `wake` op).
   * casa runs on a Docker bridge, so its own broadcast never reaches the LAN.
   * '' = the waker of the first CASA_CLAUDE_WAKE entry (server.ts decides).
   */
  boxWaker: string;
  /** While waiting for a woken box, send another round of packets this often, ms. */
  boxWakeResendMs: number;
  /** Put the box to sleep on "Off" (POST /v1/sleep). Off until a supervised test says so. */
  boxSleep: boolean;
  /** How long to wait for the box's launcher after switching on, ms. */
  boxWakeWaitMs: number;
  /** Gap between /v1/health checks while the box wakes, ms (cheap: 1 s). */
  boxWakePollMs: number;
  /** One /v1/health check while waking gives up after this long, ms (a sleeping box would otherwise hold it for 10 s). */
  boxProbeMs: number;
  /** Each box request behind the page's status (status, games, health) gives up after this long, ms. */
  statusProbeMs: number;
  /** Gap between checks of the box's own TV handling (tv_wait) and of the TV going off, ms. */
  boxTvPollMs: number;
  /** After the launcher answers, how long the box gets to turn the TV on and pick its input itself, ms. */
  boxTvWaitMs: number;
  /** After "sleep now", how long the TV gets to read off before casa turns it off itself, ms. */
  boxOffWaitMs: number;
}

/** The `tv:` block of config/home.yaml (src/config.ts loadTv): box_mac, box_broadcast, box_sleep. */
export interface TvFileConfig { box_mac?: unknown; box_broadcast?: unknown; box_sleep?: unknown; box_ip?: unknown; box_waker?: unknown }

const MAC = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** The host of a URL when it is a literal IPv4 address, else ''. */
function hostIpv4(url: string): string {
  try { const h = new URL(url).hostname; return IPV4.test(h) ? h : ''; } catch { return ''; }
}

export function tvControlConfigFromEnv(e: NodeJS.ProcessEnv = process.env, file: TvFileConfig = {}): TvControlConfig {
  const n = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    ...tvConfigFromEnv(e),
    gamesFile: String(e.CASA_TV_GAMES_FILE ?? (e.CASA_DATA ? join(e.CASA_DATA, 'tv-games.json') : '')).trim(),
    haOffScript: (e.CASA_TV_HA_OFF_SCRIPT ?? 'script.tv_off').trim(),
    volumeEntity: (e.CASA_TV_VOLUME_ENTITY ?? '').trim(),
    maxRepeat: Math.max(1, n(e.CASA_TV_NAV_MAX_REPEAT, 10)),
    navPerMin: Math.max(1, n(e.CASA_TV_NAV_PER_MIN, 300)),
    navPer5s: Math.max(1, n(e.CASA_TV_NAV_PER_5S, 30)),
    boxMac: String(e.CASA_TV_BOX_MAC ?? file.box_mac ?? '').trim(),
    boxBroadcast: String(e.CASA_TV_BOX_BROADCAST ?? file.box_broadcast ?? '').trim() || '255.255.255.255',
    boxIp: String(e.CASA_TV_BOX_IP ?? file.box_ip ?? hostIpv4(tvConfigFromEnv(e).launcherUrl)).trim(),
    boxWaker: String(e.CASA_TV_BOX_WAKER ?? file.box_waker ?? '').trim(),
    boxWakeResendMs: Math.max(1, n(e.CASA_TV_BOX_WAKE_RESEND_MS, 10_000)),
    boxSleep: /^(1|true|yes|on)$/i.test(String(e.CASA_TV_BOX_SLEEP ?? file.box_sleep ?? '')),
    boxWakeWaitMs: n(e.CASA_TV_BOX_WAKE_WAIT_MS, 90_000),
    boxWakePollMs: Math.max(1, n(e.CASA_TV_BOX_WAKE_POLL_MS, 1_000)),
    boxProbeMs: Math.max(1, n(e.CASA_TV_BOX_PROBE_MS, 1_500)),
    statusProbeMs: Math.max(1, n(e.CASA_TV_STATUS_PROBE_MS, 2_000)),
    boxTvPollMs: Math.max(1, n(e.CASA_TV_BOX_TV_POLL_MS, 1_000)),
    boxTvWaitMs: n(e.CASA_TV_BOX_TV_WAIT_MS, 25_000),
    boxOffWaitMs: n(e.CASA_TV_BOX_OFF_WAIT_MS, 10_000),
  };
}

/** Never called, by anyone, for any reason. */
export const FORBIDDEN = /session[-_]?switch/i;

export const NAV_KEYS = ['up', 'down', 'left', 'right', 'ok', 'back', 'home', 'menu', 'play_pause'] as const; // the page uses up/down/left/right/ok/back/home
export type NavKey = (typeof NAV_KEYS)[number];
export type VolumeAction = 'up' | 'down' | 'mute';
export const VOLUME_ACTIONS: VolumeAction[] = ['up', 'down', 'mute'];
const NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
export const TEXT_MAX = 200;
const ICON_MAX_BYTES = 512 * 1024;
const ICON_TTL_MS = 600_000;
const GAMES_TTL_MS = 60_000;
/** A status read that found the box silent is trusted this long by a wake (skip the first probe, send packets at once), ms. */
const SILENT_FRESH_MS = 120_000;

export type TvControlCode =
  | 'not_configured' | 'not_found' | 'bad_request' | 'rate_limited' | 'busy'
  | 'launcher_unreachable' | 'launcher_refused' | 'launcher_busy' | 'launcher_unavailable' | 'launcher_rate_limited' | 'launcher_rejected' | 'endpoint_missing' | 'launcher_error'
  | 'ha_unreachable' | 'ha_error' | 'box_not_waking';

export class TvControlError extends Error {
  /** Seconds the box asked us to wait (429 Retry-After), when it said. */
  retryAfterS?: number;
  constructor(public code: TvControlCode, public reason: string) { super(reason); }
}

export type PowerKind = 'on' | 'off' | 'launch';
/** The step a job is on. */
export type PowerStep = 'box_sleep' | 'tv_off' | 'tv_on' | 'tv_input' | 'box_wake' | 'tv_wait' | 'open' | 'done' | 'failed';

/** What a launch job opens once the TV and the box are up. */
export interface LaunchTarget { tile?: string; game?: string; label?: string }

export interface PowerJob {
  id: string;
  kind: PowerKind;
  by: string;
  state: 'running' | 'done' | 'failed';
  step: PowerStep;
  /** The steps this job will run, in order, with the words the page shows. */
  steps: Array<{ key: PowerStep; label: string }>;
  /** What to show right now. */
  message: string;
  /** Plain notes about steps that were skipped ("TV box sleep isn't set up"). */
  notes: string[];
  /** The app/game a launch job opens at the end. */
  target: LaunchTarget | null;
  error: { code: TvControlCode; reason: string; step: PowerStep } | null;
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

/** `icon` is casa's own proxied URL (/api/v1/tv/games/<id>/icon) when the box has one, else null. */
export interface Game { id: string; title: string; icon?: string | null }

/** What the box is doing, from /v1/status. Unknown fields (an older box) are null. */
export interface Activity { kind: 'launcher' | 'app' | 'game' | null; id: string | null; ready: boolean | null }

export interface TvControlStatus {
  name: string;
  configured: Capabilities;
  /** The launcher answered /v1/status. */
  launcher: { ok: boolean; error: string | null; status: Record<string, unknown> | null };
  /** One plain line for "Now", or null when nothing is known. */
  now: string | null;
  activity: Activity;
  games: Game[];
  games_error: string | null;
  power: PowerJob | null;
  /** The TV, as Home Assistant reads it. 'unknown' = HA not set up or not answering. */
  tv: 'on' | 'off' | 'unknown';
  /** The TV box: awake = the launcher answers and does not say it sleeps. */
  box: { awake: boolean; sleeping: boolean | null };
  /** The one state the power button shows: 'on' when the TV is on, else 'off'. */
  power_state: 'on' | 'off';
  /** The two quiet status rows under the power button (plain facts; the page words them). */
  display: StatusDisplay;
}

/** A row's dot: ok = green, off = grey, working = amber, bad = red (always with a reason in words). */
export type Dot = 'ok' | 'off' | 'working' | 'bad';
export interface StatusDisplay {
  /** null = this casa has no TV power control: no row. */
  tv: { dot: Dot; word: string; reason: string | null; seen_at: number | null } | null;
  /** null = no TV box configured: no row. */
  box: { dot: Dot; word: string; reason: string | null; seen_at: number | null } | null;
  /** 'Jellyfin: <title>' or 'Playing <game>', only while the box is awake. */
  playing: string | null;
  /** Whole minutes until auto-sleep, only when it is really going to happen. */
  sleeps_in_min: number | null;
}
/** A status older than this is not shown as live. */
export const STATUS_STALE_MS = 120_000;

type Fetch = typeof fetch;
type Sleep = (ms: number) => Promise<void>;
/** One magic-packet datagram's destination. */
export interface WolTarget { to: string; port: number }
/**
 * Sends magic packets from casa itself, one per target; resolves to how many
 * went out. Injectable so tests never touch the network. NOTE: from casa's
 * Docker bridge only the DIRECTED packet (the box's own address) reaches the
 * LAN; the broadcast stops at the host. That is why the waker relay exists.
 */
export type Wol = (mac: string, targets: WolTarget[]) => Promise<number>;
/**
 * Asks a runner on the LAN to send the magic packet (its `wake` op: the
 * broadcast, 255.255.255.255 and the box's address, UDP 9 and 7). Resolves to
 * which runner sent it and how many datagrams; rejects with the reason it could not.
 */
export type WolRelay = (a: { mac: string; broadcast: string; ip: string }, waker: string) => Promise<{ by: string; sent: number }>;
/** Rounds of packets sent when a wake starts: at +0, +1 s, +2 s (then one every boxWakeResendMs). */
export const WOL_BURST = 3;
export const WOL_BURST_GAP_MS = 1_000;

/** The magic packet: 6 x 0xFF, then the MAC 16 times. */
export function magicPacket(mac: string): Buffer {
  if (!MAC.test(mac)) throw new Error(`"${mac}" is not a MAC address (aa:bb:cc:dd:ee:ff)`);
  const m = Buffer.from(mac.replace(/[:-]/g, ''), 'hex');
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => m)]);
}

const sendWol: Wol = async (mac, targets) => {
  const pkt = magicPacket(mac);
  const sock = createSocket('udp4');
  try {
    await new Promise<void>((res, rej) => { sock.once('error', rej); sock.bind(0, () => { try { sock.setBroadcast(true); res(); } catch (e) { rej(e); } }); });
    let sent = 0;
    // One failing destination (e.g. no route) does not stop the others.
    for (const t of targets) { if (await new Promise<boolean>((res) => sock.send(pkt, t.port, t.to, (e) => res(!e)))) sent++; }
    return sent;
  } finally { try { sock.close(); } catch { /* already closed */ } }
};

let seq = 0;

export class TvControl {
  readonly jobs = new Map<string, PowerJob>();
  private navHits = new Map<string, Array<[number, number]>>();
  private textHits = new Map<string, number[]>();
  private volHits = new Map<string, number[]>();
  private lastGames: Game[] = [];
  private gameIds: { ids: Set<string>; at: number } | null = null;
  private icons = new Map<string, { at: number; type: string; body: Buffer }>();
  /** Job promises, for tests. */
  readonly running = new Map<string, Promise<void>>();

  constructor(
    public cfg: TvControlConfig,
    private f: Fetch = (...a) => fetch(...a),
    private sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    private now: () => number = Date.now,
    private wol: Wol = sendWol,
    private relay: WolRelay | null = null,
  ) {
    for (const s of [cfg.haPowerScript, cfg.haInputScript, cfg.haOffScript]) {
      if (FORBIDDEN.test(s)) throw new Error(`TV control must never call ${s}`);
    }
    if (cfg.boxMac !== '' && !MAC.test(cfg.boxMac)) throw new Error(`tv.box_mac "${cfg.boxMac}" is not a MAC address (aa:bb:cc:dd:ee:ff)`);
    if (cfg.boxIp !== '' && !IPV4.test(cfg.boxIp)) throw new Error(`tv.box_ip "${cfg.boxIp}" is not an IPv4 address`);
    this.lastGames = this.loadGames();
  }

  /** The games list from the last time the box answered (data/tv-games.json); a bad file is logged and ignored. */
  private loadGames(): Game[] {
    const file = this.cfg.gamesFile;
    if (!file) return [];
    let raw: string;
    try { raw = readFileSync(file, 'utf8'); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`tv: cannot read stored games list ${file}: ${(e as Error).message}; showing Jellyfin only until the box answers`);
      return [];
    }
    try {
      const v = JSON.parse(raw);
      if (!Array.isArray(v)) throw new Error('not a list');
      return v.map((g: any) => {
        if (!g || typeof g.id !== 'string' || !NAME.test(g.id) || typeof g.title !== 'string' || !(g.icon == null || typeof g.icon === 'string')) throw new Error('bad entry');
        return { id: g.id, title: g.title, icon: g.icon ?? null };
      });
    } catch (e) {
      console.warn(`tv: stored games list ${file} is unreadable (${(e as Error).message}); ignoring it, showing Jellyfin only until the box answers`);
      return [];
    }
  }
  private saveGames(games: Game[]): void {
    const file = this.cfg.gamesFile;
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(games));
      renameSync(tmp, file);
    } catch (e) { console.warn(`tv: could not store the games list at ${file}: ${(e as Error).message}`); }
  }

  /** The LAN runner that sends the magic packet (server.ts wires it once the Claude hub exists). */
  setWakeRelay(relay: WolRelay | null): void { this.relay = relay; }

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

  private async launcher(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 10_000): Promise<Record<string, any>> {
    if (!this.capabilities().launcher) throw this.fail('not_configured', 'The TV box is not set up on this casa (CASA_TV_LAUNCHER_URL / CASA_TV_LAUNCHER_TOKEN).');
    let res: Response;
    try {
      res = await this.f(`${this.cfg.launcherUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.cfg.launcherToken}`, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      const why = err.name === 'TimeoutError' ? `no answer in ${Math.round(timeoutMs / 1000)} s` : err.cause?.code ?? err.message;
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
    const e = this.refusal(path, res.status, said, res.headers.get('retry-after'));
    if (e) throw e;
    if (!res.ok) throw this.fail('launcher_error', `The TV box answered HTTP ${res.status}${said ? `: ${said}` : ''}.`);
    return json;
  }

  /**
   * The launcher's refusals as plain sentences. `said` (the box's own words) is
   * kept off the page: it is jargon. 501 and 404 mean an OLD box; 503 means a
   * current box that cannot do it right now.
   */
  private refusal(path: string, status: number, said: string, retryAfter: string | null): TvControlError | null {
    const text = path === '/v1/text';
    const nav = path === '/v1/nav';
    if (status === 400) return this.fail('launcher_rejected', nav ? "The TV box didn't accept that key." : "The TV box didn't accept that.");
    if (status === 409) return this.fail('launcher_busy', text ? 'Open an app and focus a text field first.' : "The TV box can't do that on this screen.");
    if (status === 429) {
      const e = this.fail('launcher_rate_limited', 'Too fast: easing off.');
      const s = Number(retryAfter);
      if (Number.isFinite(s) && s > 0) e.retryAfterS = Math.min(30, s);
      return e;
    }
    if (status === 501) return this.fail('endpoint_missing', `The TV box does not support this yet (${path} is not implemented).`);
    if (status === 503) {
      return this.fail('launcher_unavailable', text ? "Typing isn't available on the TV box right now."
        : nav ? 'The TV box has no input device.' : `The TV box is not ready${said ? `: ${said}` : ''}.`);
    }
    return null;
  }

  /** Validate what to open: exactly one of tile or game, a plain name. */
  private target(t: { tile?: unknown; game?: unknown }): LaunchTarget {
    const tile = t.tile, game = t.game;
    if ((tile === undefined) === (game === undefined)) throw this.fail('bad_request', 'Send either tile or game.');
    const v = String(tile ?? game);
    if (!NAME.test(v)) throw this.fail('bad_request', 'That name is not valid.');
    return tile !== undefined ? { tile: v } : { game: v };
  }

  private launchBody(t: LaunchTarget): Record<string, string> { return t.tile !== undefined ? { tile: t.tile } : { game: t.game! }; }

  /** Open an app or game on the box RIGHT NOW (no power checks). */
  async launch(target: { tile?: unknown; game?: unknown }): Promise<Record<string, any>> {
    return this.launcher('POST', '/v1/launch', this.launchBody(this.target(target)));
  }

  /**
   * A tile tap. Checks the TV and the box; if both are up it opens the app at
   * once (`{ready:true}`), otherwise it starts, or joins, the one power-on job
   * that finishes by opening the app (`{job}`). Power not set up on this casa
   * = just launch, as before.
   */
  async open(user: string, t: { tile?: unknown; game?: unknown }, label?: unknown): Promise<{ job: PowerJob; reused: boolean } | { ready: true; result: Record<string, any> }> {
    const target = this.target(t);
    if (typeof label === 'string' && label.trim()) target.label = label.trim().slice(0, 60);
    if (this.runningJob()) return this.startJob(user, 'launch', target);
    if (!this.capabilities().power) return { ready: true, result: await this.launcher('POST', '/v1/launch', this.launchBody(target)) };
    const [tv, box] = await Promise.all([this.tvState(), this.boxState()]);
    if (tv === 'on' && box.awake) return { ready: true, result: await this.launcher('POST', '/v1/launch', this.launchBody(target)) };
    return this.startJob(user, 'launch', target);
  }

  /**
   * A game's icon, fetched with the bearer (the page cannot hold it). The id must
   * be in the box's own games list (so nothing a caller types ever reaches a
   * path), only /v1/games/<id>/icon is fetched, images only, capped in size.
   */
  async gameIcon(id: unknown): Promise<{ type: string; body: Buffer }> {
    if (typeof id !== 'string' || !NAME.test(id)) throw this.fail('bad_request', 'That game id is not valid.');
    if (!this.capabilities().launcher) throw this.fail('not_configured', 'The TV box is not set up on this casa (CASA_TV_LAUNCHER_URL / CASA_TV_LAUNCHER_TOKEN).');
    const t = this.now();
    const hit = this.icons.get(id);
    if (hit && t - hit.at < ICON_TTL_MS) return hit;
    if (!this.gameIds || t - this.gameIds.at > GAMES_TTL_MS || !this.gameIds.ids.has(id)) {
      const gm = await this.launcher('GET', '/v1/games');
      const list = Array.isArray(gm) ? gm : Array.isArray(gm.games) ? gm.games : [];
      this.gameIds = { ids: new Set(list.filter((g: any) => g && typeof g.id === 'string').map((g: any) => g.id as string)), at: t };
    }
    if (!this.gameIds.ids.has(id)) throw new TvControlError('not_found', 'No such game on the TV box.');
    let res: Response;
    try {
      res = await this.f(`${this.cfg.launcherUrl}/v1/games/${encodeURIComponent(id)}/icon`, {
        headers: { Authorization: `Bearer ${this.cfg.launcherToken}` }, redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw this.fail('launcher_unreachable', `TV box not reachable: ${(e as Error & { cause?: { code?: string } }).cause?.code ?? (e as Error).message}.`);
    }
    if (res.status === 404) throw new TvControlError('not_found', 'That game has no icon.');
    if (!res.ok) throw this.fail('launcher_error', `The TV box answered HTTP ${res.status} for the icon.`);
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (!/^image\/(png|jpeg|webp|gif)$/.test(type)) throw this.fail('launcher_error', 'The TV box sent an icon that is not an image.');
    if (Number(res.headers.get('content-length') ?? 0) > ICON_MAX_BYTES) throw this.fail('launcher_error', 'The TV box sent an icon that is too large.');
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > ICON_MAX_BYTES) throw this.fail('launcher_error', 'The TV box sent an icon that is too large.');
    if (this.icons.size > 64) this.icons.clear();
    const v = { at: t, type, body };
    this.icons.set(id, v);
    return v;
  }

  async home(): Promise<Record<string, any>> { return this.launcher('POST', '/v1/home'); }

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

  /** Per person per 5 s and per minute, weighted by repeat (N presses count N). */
  private allowNav(user: string, weight: number): void {
    const t = this.now();
    const xs = (this.navHits.get(user) ?? []).filter(([at]) => t - at < 60_000);
    this.navHits.set(user, xs);
    const sum = (ms: number) => xs.reduce((a, [at, w]) => a + (t - at < ms ? w : 0), 0);
    if (sum(5_000) + weight > this.cfg.navPer5s || sum(60_000) + weight > this.cfg.navPerMin) {
      throw this.fail('rate_limited', 'Too fast: easing off.');
    }
    xs.push([t, weight]);
  }
  private hit(map: Map<string, number[]>, user: string, perMin: number, what: string): void {
    const t = this.now();
    const xs = (map.get(user) ?? []).filter((x) => t - x < 60_000);
    if (xs.length >= perMin) { map.set(user, xs); throw this.fail('rate_limited', `${what.charAt(0).toUpperCase()}${what.slice(1)}; slow down for a moment.`); }
    xs.push(t);
    map.set(user, xs);
  }

  // -------------------------------------------------------------- status ---

  /** One status read at a time: callers that arrive while it runs share it (phones poll every 10 s). */
  private statusRun: Promise<TvControlStatus> | null = null;
  /** When the box last failed to answer a status read (ms), cleared when it answers: a wake soon after sends its packets at once. */
  private boxSilentAt: number | null = null;

  /**
   * The page's whole state. Home Assistant, the box's status, its games and its
   * health are asked at the same time, each capped at a few seconds (a sleeping
   * box is EHOSTUNREACH after ~3 s or never answers), so the page never waits on
   * one after another. An awake box answers in milliseconds.
   */
  status(): Promise<TvControlStatus> {
    if (!this.statusRun) this.statusRun = this.readStatus().finally(() => { this.statusRun = null; });
    return this.statusRun;
  }

  private async readStatus(): Promise<TvControlStatus> {
    const configured = this.capabilities();
    const out: TvControlStatus = {
      name: this.cfg.name, configured,
      launcher: { ok: false, error: null, status: null }, now: null, activity: { kind: null, id: null, ready: null }, games: [], games_error: null, power: this.latest(),
      tv: 'unknown', box: { awake: false, sleeping: null }, power_state: 'off',
      display: { tv: null, box: null, playing: null, sleeps_in_min: null },
    };
    const tvP = this.tvState();
    if (!configured.launcher) {
      out.tv = await tvP;
      out.power_state = out.tv === 'on' ? 'on' : 'off';
      out.launcher.error = 'The TV box is not set up on this casa (CASA_TV_LAUNCHER_URL / CASA_TV_LAUNCHER_TOKEN).';
      out.display = this.displayOf(out);
      return out;
    }
    const ms = this.cfg.statusProbeMs;
    // Health goes out with the others (not after status failed): it decides awake, so a box that is up never reads as asleep.
    const [tv, st, gm, hl] = await Promise.allSettled([tvP, this.launcher('GET', '/v1/status', undefined, ms),
      this.launcher('GET', '/v1/games', undefined, ms), this.launcher('GET', '/v1/health', undefined, Math.min(ms, this.cfg.boxProbeMs))]);
    out.tv = tv.status === 'fulfilled' ? tv.value : 'unknown';
    out.power_state = out.tv === 'on' ? 'on' : 'off';
    if (st.status === 'fulfilled') { out.launcher = { ok: true, error: null, status: st.value }; out.activity = activityOf(st.value); out.box = boxOf(st.value); }
    else {
      out.launcher.error = (st.reason as Error).message;
      if (hl.status === 'fulfilled') out.box = { awake: true, sleeping: null };
    }
    this.boxSilentAt = out.launcher.ok || out.box.awake ? null : this.now();
    if (gm.status === 'fulfilled') {
      const list = Array.isArray(gm.value) ? gm.value : Array.isArray(gm.value.games) ? gm.value.games : null;
      if (list) {
        out.games = list.filter((g: any) => g && typeof g.id === 'string' && NAME.test(g.id)).map((g: any) => ({
          id: g.id, title: String(g.title ?? g.name ?? g.id),
          icon: typeof g.icon_url === 'string' || typeof g.icon === 'string' ? `/api/v1/tv/games/${encodeURIComponent(g.id)}/icon` : null,
        }));
        this.gameIds = { ids: new Set(out.games.map((g) => g.id)), at: this.now() };
        this.lastGames = out.games;
        this.saveGames(out.games);
      } else out.games_error = 'The TV box sent a games list casa could not read.';
    } else if (!out.launcher.ok && this.lastGames.length) {
      // A sleeping box has no list: show the last one so a tile tap can still wake it.
      out.games = this.lastGames;
    } else out.games_error = (gm.reason as Error).message;
    if (st.status === 'fulfilled') out.now = nowLine(st.value, out.games);
    out.display = this.displayOf(out);
    return out;
  }

  /** The last time the box answered, and whether it had said it was about to sleep. */
  private boxSeen: { at: number; sleepy: boolean } | null = null;

  /** The two status rows. Never shows an old answer as live: past STATUS_STALE_MS it is "not responding" with "Last seen". */
  private displayOf(out: TvControlStatus): StatusDisplay {
    const cap = out.configured, now = this.now();
    const d: StatusDisplay = { tv: null, box: null, playing: null, sleeps_in_min: null };
    if (cap.power) {
      d.tv = out.tv === 'on' ? { dot: 'ok', word: 'On', reason: null, seen_at: now }
        : out.tv === 'off' ? { dot: 'off', word: 'Off', reason: null, seen_at: now }
        : { dot: 'bad', word: 'Not responding', reason: this.cfg.haTvEntity === '' ? "casa doesn't know which TV to ask" : "Home Assistant didn't answer", seen_at: null };
    }
    if (!cap.launcher) return d;
    const st = out.launcher.status as Record<string, any> | null;
    const job = this.runningJob();
    const waking = job?.step === 'box_wake' || job?.step === 'open';
    if (out.launcher.ok && st) {
      const ts = typeof st.ts === 'number' && Number.isFinite(st.ts) ? Math.round(st.ts * 1000) : now;
      this.boxSeen = { at: ts, sleepy: false };
      const sl = st.sleep && typeof st.sleep === 'object' ? st.sleep : null;
      if (sl && (sl.decision === 'SUSPEND' || sl.last_action?.action === 'suspend')) this.boxSeen.sleepy = true;
      if (now - ts > STATUS_STALE_MS) {
        d.box = { dot: 'bad', word: 'Not responding', reason: "the TV box's last report is old", seen_at: ts };
        return d;
      }
      if (out.box.sleeping === true) d.box = { dot: 'off', word: 'Asleep', reason: null, seen_at: ts };
      else if (st.ready === false) d.box = { dot: 'working', word: 'Waking…', reason: null, seen_at: ts };
      else {
        d.box = { dot: 'ok', word: 'Awake', reason: null, seen_at: ts };
        d.playing = playingLine(st, out.games);
        const left = sl && sl.mode === 'suspend' && sl.enabled !== false && sl.kill_switch !== true && typeof sl.next_sleep_in === 'number' && sl.next_sleep_in >= 0 ? sl.next_sleep_in : null;
        if (left !== null) d.sleeps_in_min = Math.max(1, Math.ceil(left / 60));
      }
      return d;
    }
    if (out.box.awake) {
      d.box = { dot: 'ok', word: 'Awake', reason: `its status didn't come through (${(out.launcher.error ?? '').replace(/\.$/, '')})`, seen_at: now };
      return d;
    }
    const seen = this.boxSeen?.at ?? null;
    const why = (out.launcher.error ?? "the TV box didn't answer").replace(/\.$/, '');
    if (waking) d.box = { dot: 'working', word: 'Waking…', reason: null, seen_at: seen };
    // Asleep when it said it was about to suspend, or when the TV reads off: the box
    // sleeps with the TV (its own auto-sleep or Off), and casa's memory of the last
    // answer is gone after a restart. A dead box shows up at the next wake (box_wake
    // fails with the reason); a silent box while the TV is on is a fault (red).
    else if (this.boxSeen?.sleepy || out.tv === 'off') d.box = { dot: 'off', word: 'Asleep', reason: null, seen_at: seen };
    else d.box = { dot: 'bad', word: 'Not responding', reason: why, seen_at: seen };
    return d;
  }

  // --------------------------------------------------------- power jobs ---

  /** The TV as Home Assistant reads it. Never throws: unknown is a state. */
  async tvState(): Promise<'on' | 'off' | 'unknown'> { return (await this.tvInfo()).state; }

  /** The TV and, when Home Assistant says, the input it shows ('' = not said). Never throws. */
  async tvInfo(): Promise<{ state: 'on' | 'off' | 'unknown'; source: string }> {
    if (!this.capabilities().power || this.cfg.haTvEntity === '') return { state: 'unknown', source: '' };
    try {
      const cur = await (await this.ha(`/api/states/${encodeURIComponent(this.cfg.haTvEntity)}`, { method: 'GET' }, 'TV state')).json() as any;
      const v = String(cur?.state ?? '');
      const src = cur?.attributes?.source;
      return {
        state: v === 'on' || v === 'playing' || v === 'idle' || v === 'paused' ? 'on' : v === 'off' || v === 'standby' ? 'off' : 'unknown',
        source: typeof src === 'string' ? src.trim() : '',
      };
    } catch { return { state: 'unknown', source: '' }; }
  }

  /** What the box last did to the TV (/v1/status sleep.tv, else GET /v1/sleep). null = the box says nothing. */
  async boxTvRecord(): Promise<{ last_action: string; ok: boolean; at: number; input_selected: boolean } | null> {
    let rec: any = null;
    try { const st = await this.launcher('GET', '/v1/status'); rec = st?.sleep?.tv ?? null; } catch { return null; }
    if (!rec) { try { const sl = await this.launcher('GET', '/v1/sleep'); rec = sl?.tv ?? sl?.sleep?.tv ?? null; } catch { /* an old box */ } }
    if (!rec || typeof rec !== 'object') return null;
    let ts = Number(rec.ts);
    if (!Number.isFinite(ts) && typeof rec.ts_iso === 'string') ts = Date.parse(rec.ts_iso) / 1000;
    if (!Number.isFinite(ts)) return null;
    return { last_action: String(rec.last_action ?? ''), ok: rec.ok === true, at: ts > 1e12 ? ts : ts * 1000, input_selected: rec.input_selected === true || rec.input_selected === 'HDMI 2' };
  }

  /**
   * Is the TV box up? Liveness is GET /v1/health (tiny, always answers when the
   * box runs); /v1/status only adds detail: a box that says it is asleep or not
   * ready yet is not awake, but a status that fails while health answers does
   * NOT make an up box read as asleep. A box with no /v1/health (404) falls back
   * to /v1/status alone. Never throws.
   */
  async boxState(timeoutMs = 10_000): Promise<{ awake: boolean; sleeping: boolean | null }> {
    if (!this.capabilities().launcher) return { awake: false, sleeping: null };
    try { await this.launcher('GET', '/v1/health', undefined, timeoutMs); }
    catch (e) {
      if (!(e instanceof TvControlError && e.code === 'endpoint_missing')) return { awake: false, sleeping: null };
      try { return boxOf(await this.launcher('GET', '/v1/status', undefined, timeoutMs)); } catch { return { awake: false, sleeping: null }; }
    }
    try { return boxOf(await this.launcher('GET', '/v1/status', undefined, timeoutMs)); } catch { return { awake: true, sleeping: null }; }
  }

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

  private plan(kind: PowerKind, target: LaunchTarget | null): PowerJob['steps'] {
    if (kind === 'off') {
      return [
        ...(this.cfg.boxSleep && this.capabilities().launcher ? [{ key: 'box_sleep' as const, label: 'Putting the TV box to sleep' }] : []),
        { key: 'tv_off', label: this.cfg.boxSleep && this.capabilities().launcher ? 'Making sure the TV is off' : 'Turning the TV off' },
      ];
    }
    // The box is primary: it turns the TV on and picks its input itself. casa's own TV steps are added only if it did not.
    const box = this.capabilities().launcher;
    return [
      ...(box ? [{ key: 'box_wake' as const, label: 'Waking the TV box' }, { key: 'tv_wait' as const, label: 'Waiting for the TV' }]
        : [{ key: 'tv_on' as const, label: 'Turning the TV on' }, { key: 'tv_input' as const, label: 'Switching the TV to the box' }]),
      ...(target ? [{ key: 'open' as const, label: `Opening ${target.label ?? 'it'}` }] : []),
    ];
  }

  /**
   * Start (or join) a power job. ONE job at a time. Another tap that wants the
   * TV on joins the running job (a tile tap hands it the app to open at the
   * end); "off" while it is switching on, or the reverse, is refused as busy.
   */
  startJob(user: string, kind: PowerKind, target: LaunchTarget | null = null): { job: PowerJob; reused: boolean } {
    const cap = this.capabilities();
    if (!cap.power) throw this.fail('not_configured', 'TV power is not set up on this casa (Home Assistant URL/token or the TV scripts are missing).');
    if (kind === 'launch' && !target) throw this.fail('bad_request', 'Send either tile or game.');
    const busy = this.runningJob();
    if (busy) {
      if ((busy.kind === 'off') !== (kind === 'off')) {
        throw this.fail('busy', `The TV is still ${busy.kind === 'off' ? 'switching off' : 'switching on'}; wait for it to finish.`);
      }
      if (kind === 'launch' && target && busy.kind !== 'off' && busy.step !== 'open') {
        busy.target = target;
        if (!busy.steps.some((s) => s.key === 'open')) busy.steps.push({ key: 'open', label: `Opening ${target.label ?? 'it'}` });
        else busy.steps = busy.steps.map((s) => (s.key === 'open' ? { ...s, label: `Opening ${target.label ?? 'it'}` } : s));
      }
      return { job: busy, reused: true };
    }
    const t = this.now();
    for (const [id, j] of this.jobs) if (j.state !== 'running' && t - j.updated > 3_600_000) this.jobs.delete(id);
    const steps = this.plan(kind, kind === 'launch' ? target : null);
    const job: PowerJob = {
      id: `pw${t.toString(36)}${(++seq).toString(36)}`, kind, by: user, state: 'running',
      step: steps[0]!.key, steps, message: '', notes: [], target: kind === 'launch' ? target : null,
      error: null, signal_confirmed: false, created: t, updated: t,
    };
    job.message = this.stepText(job, job.step);
    this.jobs.set(job.id, job);
    const p = this.runJob(job).finally(() => this.running.delete(job.id));
    this.running.set(job.id, p);
    return { job, reused: false };
  }

  private stepText(job: PowerJob, step: PowerStep): string {
    const label = job.steps.find((s) => s.key === step)?.label;
    return label ? `${label}…` : '';
  }
  private set(job: PowerJob, step: PowerStep, message?: string): void { job.step = step; job.message = message ?? this.stepText(job, step); job.updated = this.now(); }
  private note(job: PowerJob, text: string): void { job.notes.push(this.scrub(text)); job.updated = this.now(); }

  private async runJob(job: PowerJob): Promise<void> {
    try {
      if (job.kind === 'off') { await this.runOff(job); return; }
      // On, or on-then-open. The TV's power-on and the box's wake start together at the tap; the box
      // turns the TV's input itself once it is up, and casa steps in only if it did not.
      if (job.steps.some((s) => s.key === 'box_wake')) {
        const t0 = this.now();
        const tvPower = this.startTvPowerOn(job, t0);
        this.set(job, 'box_wake');
        const woke = await this.boxWake(job, t0);
        this.set(job, 'tv_wait');
        await this.waitForBoxTv(job, woke, t0, await tvPower);
      } else {
        await this.casaTvOn(job, true, true);
      }
      // A tap that joined while this ran may have added the app to open.
      if (job.target) {
        this.set(job, 'open', `Opening ${job.target.label ?? 'it'}…`);
        await this.launcher('POST', '/v1/launch', this.launchBody(job.target));
      }
      job.state = 'done';
      this.set(job, 'done', job.target ? `${job.target.label ?? 'It'} is open.` : 'The TV and the TV box are on.');
    } catch (e) {
      job.state = 'failed';
      const code = e instanceof TvControlError ? e.code : 'ha_error';
      job.error = { code, reason: this.scrub((e as Error).message), step: job.step };
      this.set(job, 'failed', job.error.reason);
    }
  }

  /** "3.4 s", from milliseconds. */
  private secs(ms: number): string { return `${(Math.max(0, ms) / 1000).toFixed(1)} s`; }

  /**
   * TV POWER-ON, in parallel with the box wake (Devon, 2026-12-13): at the tap
   * casa sends the TV's power-on through Home Assistant while the wake packets
   * go out, instead of waiting for the box to do it ~12 s later. Skipped when
   * HA already reads the TV as on. NEVER touches the input (the box selects
   * HDMI 2 itself ~10 s after it resumes; the handshake wants the TV's power-on
   * first, then the box's input). Never awaited by the wake; a failure is a
   * note, not a job failure (the later check decides). Resolves to when the
   * power-on was sent (null: not sent).
   */
  private async startTvPowerOn(job: PowerJob, t0: number): Promise<number | null> {
    if (!this.capabilities().power) return null;
    try {
      if ((await this.tvInfo()).state === 'on') { this.note(job, 'The TV was already on, so casa sent no power-on.'); return null; }
      const sentAt = this.now();
      this.note(job, `TV power-on sent ${this.secs(sentAt - t0)} after the tap.`);
      await this.haScript(this.cfg.haPowerScript, {}, "Couldn't turn on the TV");
      return sentAt;
    } catch (e) {
      this.note(job, `The TV's power-on from casa failed (${(e as Error).message}); the box will be given the chance to do it.`);
      return null;
    }
  }

  /**
   * BOX WAKE (isolated hook). If the box already answers it is awake: nothing
   * to do. Otherwise, with tv.box_mac configured, send Wake-on-LAN: round 0 at
   * once, rounds at +1 s and +2 s, then one every boxWakeResendMs, and probe
   * /v1/health every boxWakePollMs (1 s, each probe capped at boxProbeMs so a
   * sleeping box cannot hold the loop) for up to boxWakeWaitMs. Packets stop the
   * moment health answers. A round is (1) the LAN waker runner's packets
   * (broadcast, 255.255.255.255 and the box's address, UDP 9 and 7): the only
   * broadcast that really reaches the LAN, since casa sits on a Docker bridge
   * whose host keeps subnet broadcasts to itself (2026-12-13: tcpdump saw casa's
   * packets on the bridge and never on eth0); and (2) casa's own directed
   * packet to the box's address UDP 9 (it leaves the host, but needs the box
   * still in its ARP cache; with no address, the broadcast on UDP 9, which only
   * helps on a host-network install). Rounds are started, not awaited, so a slow
   * relay cannot delay probing. Resolves to when the wake began (null if the box
   * was already awake); never answering fails the job with "TV box didn't wake".
   * The job's notes say how long it took and how many packets went out.
   */
  private async boxWake(job: PowerJob, t0: number): Promise<number | null> {
    const mac = this.cfg.boxMac, bc = this.cfg.boxBroadcast, ip = this.cfg.boxIp;
    // The page read the box as silent a moment ago: send the first packets now, not after a probe that will time out
    // (a magic packet to an awake box does nothing). Otherwise ask first, so an awake box gets none.
    const silent = mac !== '' && this.boxSilentAt !== null && this.now() - this.boxSilentAt < SILENT_FRESH_MS;
    if (!silent && (await this.boxState(this.cfg.boxProbeMs)).awake) return null;
    const startedAt = this.now();
    const sent = { rounds: 0, casa: 0, lan: 0, by: '' };
    const problems = new Set<string>();
    const round = async () => {
      sent.rounds++;
      const targets: WolTarget[] = [{ to: ip || bc, port: 9 }];
      const own = this.wol(mac, targets).then((n) => { sent.casa += n; }, (e) => { problems.add(`casa couldn't send its own wake packets (${(e as Error).message}).`); });
      const lan = !this.relay
        ? (problems.add('No runner on the LAN is set to send wake packets for casa, so only casa\'s own went out, and its broadcast cannot leave casa\'s server.'), Promise.resolve())
        : this.relay({ mac, broadcast: bc, ip }, this.cfg.boxWaker).then((r) => { sent.lan += r.sent; sent.by = r.by; }, (e) => { problems.add(`The wake packets from the LAN couldn't be sent: ${(e as Error).message}.`); });
      await Promise.all([own, lan]);
    };
    const total = () => sent.casa + sent.lan;
    const tally = () => `${total()} wake packet${total() === 1 ? '' : 's'} in ${sent.rounds} round${sent.rounds === 1 ? '' : 's'}`
      + ` (${sent.lan > 0 ? `${sent.lan} from ${sent.by} on the LAN` : 'none from the LAN runner'}, ${sent.casa} from casa)`;
    const flushed = new Set<string>();
    const flush = () => { for (const p of problems) if (!flushed.has(p)) { flushed.add(p); this.note(job, p); } };
    if (mac === '') this.note(job, 'No wake address is set for the TV box, so casa is waiting for it to wake by itself.');
    let lastRound = startedAt - this.cfg.boxWakeResendMs;
    const due = (): boolean => {
      if (mac === '') return false;
      const el = this.now() - startedAt;
      if (sent.rounds < WOL_BURST) return el >= sent.rounds * WOL_BURST_GAP_MS;
      return this.now() - lastRound >= this.cfg.boxWakeResendMs;
    };
    const fire = () => { lastRound = this.now(); void round(); };
    if (mac !== '') fire(); // round 0 at once; the probe below is the first one after it
    for (let first = true; ; first = false) {
      const tick = this.now();
      if ((await this.boxState(this.cfg.boxProbeMs)).awake) {
        // Answering the very first probe, a moment after the packets, means it was up all along (a resume takes seconds).
        if (silent && first) { this.boxSilentAt = null; return null; }
        flush();
        const after = this.now() - t0;
        this.note(job, `TV box awake after ${this.secs(after)} from the tap${mac !== '' ? ` (${this.secs(this.now() - startedAt)} after the first wake packet; ${tally()})` : ''}.`);
        return startedAt;
      }
      if (this.now() - startedAt >= this.cfg.boxWakeWaitMs) break;
      if (due()) fire(); // the packet can be missed while the box is still shutting down
      flush();
      await this.sleep(Math.max(1, this.cfg.boxWakePollMs - (this.now() - tick)));
    }
    flush();
    if (mac !== '') this.note(job, `${tally()}; the TV box never answered.`);
    throw this.fail('box_not_waking', `The TV box didn't wake (no answer in ${Math.round(this.cfg.boxWakeWaitMs / 1000)} s${mac !== '' ? ` after ${total()} wake packets` : ''}). Check it is plugged in, then try again.`);
  }

  /**
   * BOX SLEEP (isolated hook), only when tv.box_sleep is on: POST /v1/sleep
   * {now:true}. A box without it (404/501) or one that does not answer is
   * skipped with a note: the TV still goes off.
   */
  private async boxSleep(job: PowerJob): Promise<boolean> {
    try {
      await this.launcher('POST', '/v1/sleep', { now: true });
      return true;
    } catch (e) {
      if (e instanceof TvControlError && e.code === 'endpoint_missing') this.note(job, "The TV box can't be put to sleep yet, so it was left on.");
      else if (e instanceof TvControlError && e.code === 'launcher_unreachable') this.note(job, "The TV box didn't answer, so it wasn't put to sleep.");
      else throw e;
      return false;
    }
  }

  /** OFF. The box turns the TV off as it goes to sleep; casa checks the TV really reads off and does it itself if not. */
  private async runOff(job: PowerJob): Promise<void> {
    let boxDid = false;
    if (job.steps.some((s) => s.key === 'box_sleep')) { this.set(job, 'box_sleep'); boxDid = await this.boxSleep(job); }
    this.set(job, 'tv_off');
    if (boxDid) {
      const polls = Math.ceil(this.cfg.boxOffWaitMs / this.cfg.boxTvPollMs) + 1;
      for (let i = 0; i < polls; i++) {
        await this.sleep(i === 0 ? Math.min(1_000, this.cfg.boxTvPollMs) : this.cfg.boxTvPollMs);
        if ((await this.tvState()) === 'off') { job.state = 'done'; this.set(job, 'done', 'The TV and the TV box are off.'); return; }
      }
      this.note(job, "The TV box didn't turn the TV off; Casa did.");
      this.set(job, 'tv_off', 'Turning the TV off myself…');
    }
    await this.haScript(this.cfg.haOffScript, {}, "Couldn't turn the TV off");
    let seen = await this.tvState();
    for (let i = 0; i < 3 && seen === 'on'; i++) { await this.sleep(2_000); seen = await this.tvState(); }
    if (seen === 'on') throw this.fail('ha_error', 'The TV still shows as on after turning it off. Try again.');
    if (seen === 'unknown') this.note(job, "casa couldn't check that the TV went off.");
    job.state = 'done';
    this.set(job, 'done', seen === 'off' ? 'The TV is off.' : 'The TV was told to turn off.');
  }

  /** Put a step in the job's list before "open" (once). */
  private addStep(job: PowerJob, key: PowerStep, label: string): void {
    if (job.steps.some((s) => s.key === key)) return;
    const at = job.steps.findIndex((s) => s.key === 'open');
    job.steps.splice(at < 0 ? job.steps.length : at, 0, { key, label });
  }

  /**
   * Wait (up to boxTvWaitMs, checking every boxTvPollMs) for the box's own TV
   * handling after it woke: the TV on and its input the box's, from Home
   * Assistant or from the box's own TV record (ok, and newer than the wake).
   * Then, only if it is still not so, casa does it; the input is never sent
   * before this point (the box is up by now). A box that was already awake never
   * turns the TV on by itself, so there is nothing to wait for. `powerSentAt` is
   * when casa's parallel power-on went out (null: none), so a casa-powered TV is
   * not powered a second time. The notes get "picture ready after N s from the tap".
   */
  private async waitForBoxTv(job: PowerJob, wokeAt: number | null, t0: number, powerSentAt: number | null): Promise<void> {
    const polls = Math.ceil(this.cfg.boxTvWaitMs / this.cfg.boxTvPollMs);
    let tvOn = false, inputOk = false;
    for (let i = 0; i <= (wokeAt === null ? 0 : polls); i++) {
      if (i > 0) await this.sleep(this.cfg.boxTvPollMs);
      const info = await this.tvInfo();
      const rec = wokeAt === null ? null : await this.boxTvRecord();
      const fresh = !!rec && rec.ok && rec.at >= wokeAt! && (rec.last_action === 'on' || rec.last_action === 'input');
      tvOn = info.state === 'on' || (info.state === 'unknown' && fresh);
      // HA's word (it can lag the TV by a poll) or the box's own fresh record (read off the TV at once) is enough.
      inputOk = sameInput(info.source, this.cfg.haInput) || (fresh && (rec!.last_action === 'input' || rec!.input_selected));
      if (tvOn && inputOk) {
        if (wokeAt !== null) this.note(job, `Picture ready after ${this.secs(this.now() - t0)} from the tap (TV on, input confirmed).`);
        return;
      }
    }
    await this.casaTvOn(job, !tvOn, !inputOk, wokeAt !== null, wokeAt === null ? powerSentAt !== null : false);
    this.note(job, `Picture ready after ${this.secs(this.now() - t0)} from the tap (casa finished the TV itself).`);
  }

  /** casa's own TV power / input, the fallback (and the only way when there is no box). */
  private async casaTvOn(job: PowerJob, power: boolean, input: boolean, boxTried = false, powerSent = false): Promise<void> {
    if (!boxTried) {
      // No box to do it (or it was already awake): look at the TV ourselves.
      const info = await this.tvInfo();
      power = info.state !== 'on' && !powerSent;
      input = !(info.state === 'on' && sameInput(info.source, this.cfg.haInput));
    }
    if (boxTried) this.note(job, power ? "The TV box didn't turn the TV on; Casa did." : "The TV box didn't switch the TV to its input; Casa did.");
    if (power) {
      this.addStep(job, 'tv_on', 'Turning the TV on myself');
      this.set(job, 'tv_on', boxTried ? 'Turning the TV on myself…' : undefined);
      await this.haScript(this.cfg.haPowerScript, {}, "Couldn't turn on the TV");
      if (this.cfg.inputDelayMs > 0) await this.sleep(this.cfg.inputDelayMs);
    }
    if (input) {
      // casa's parallel power-on went out a moment ago: give the TV the same pause before the input.
      if (!power && powerSent && this.cfg.inputDelayMs > 0) await this.sleep(this.cfg.inputDelayMs);
      this.addStep(job, 'tv_input', 'Switching the TV to the box');
      this.set(job, 'tv_input');
      if (this.cfg.haInputScript === '' || !this.capabilities().input) this.note(job, "The TV's input isn't set up: pick the TV box on the TV yourself.");
      else await this.haScript(this.cfg.haInputScript, { source: this.cfg.haInput }, "Couldn't switch the TV to the TV box");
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

/**
 * Is the box up, from /v1/status. Tolerant of the launcher's sleep block (not
 * all boxes have it yet): `sleep.sleeping` / `sleep.asleep` true, or a state of
 * "sleeping"/"asleep", means asleep; no block means unknown (null).
 */
export function boxOf(st: Record<string, any>): { awake: boolean; sleeping: boolean | null } {
  const sl = st.sleep && typeof st.sleep === 'object' ? st.sleep : null;
  const sleeping = sl ? (sl.sleeping === true || sl.asleep === true || /^(sleeping|asleep)$/i.test(String(sl.state ?? ''))) : null;
  return { awake: sleeping !== true && st.ready !== false, sleeping };
}

/** What the box says it is doing (/v1/status: activity, activity_kind, ready). */
export function activityOf(s: Record<string, any>): Activity {
  const a = typeof s.activity === 'string' ? s.activity : null;
  let kind: Activity['kind'] = s.activity_kind === 'launcher' || s.activity_kind === 'app' || s.activity_kind === 'game' ? s.activity_kind : null;
  if (!kind && a) kind = a === 'launcher' ? 'launcher' : a.startsWith('game:') ? 'game' : null;
  const id = a && a !== 'launcher' ? a.replace(/^game:/, '') : null;
  return { kind, id: kind === 'launcher' ? null : id, ready: typeof s.ready === 'boolean' ? s.ready : null };
}

/** "Jellyfin: <title>" while Jellyfin plays or is paused, "Playing <game>" for a game; else null. */
/**
 * Is the TV's input (as Home Assistant names it) the one casa wants? Roku names
 * its inputs with a no-break space ('HDMI\u00a02'), so spaces of any kind and
 * case are ignored. '' (HA does not say) is never a match.
 */
export function sameInput(a: string, b: string): boolean {
  const norm = (x: string) => x.replace(/[\s\u00a0\u2007\u202f]+/g, ' ').trim().toLowerCase();
  return norm(a) !== '' && norm(a) === norm(b);
}

export function playingLine(s: Record<string, any>, games: Game[] = []): string | null {
  const a = activityOf(s);
  if (a.kind === 'game' && a.id) return `Playing ${games.find((g) => g.id === a.id)?.title ?? humanize(a.id)}`;
  const p = s.player && typeof s.player === 'object' ? s.player : null;
  if (a.kind === 'app' && a.id === 'jellyfin' && p && p.available === true && typeof p.title === 'string' && p.title.trim() && (p.status === 'playing' || p.status === 'paused')) {
    return `Jellyfin: ${p.title.trim()}${p.status === 'paused' ? ' (paused)' : ''}`;
  }
  return null;
}

const humanize = (id: string) => id.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** One plain "Now" line: 'Playing Slice', 'Jellyfin', 'Home screen', 'TV box starting…'. */
export function nowLine(s: Record<string, any>, games: Game[] = []): string | null {
  const a = activityOf(s);
  if (a.ready === false) return 'TV box starting…';
  if (a.kind === 'game' && a.id) return `Playing ${games.find((g) => g.id === a.id)?.title ?? humanize(a.id)}`;
  if (a.kind === 'app' && a.id) return a.id === 'jellyfin' ? 'Jellyfin' : humanize(a.id);
  if (a.kind === 'launcher') return 'Home screen';
  // An older box: only `activity` (a string or an object) and the jellyfin/camera flags.
  const act = s.activity;
  if (act && typeof act === 'object') {
    const label = act.title ?? act.name ?? act.id ?? act.kind;
    if (label) return humanize(String(label));
  }
  if (typeof act === 'string' && act && act !== 'idle') return humanize(act);
  if (s.jellyfin === true || (s.jellyfin && typeof s.jellyfin === 'object' && s.jellyfin.running !== false && Object.keys(s.jellyfin).length)) return 'Jellyfin';
  if (s.camera === true) return 'Camera';
  return typeof act === 'string' ? 'Home screen' : null;
}
