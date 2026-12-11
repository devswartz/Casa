/**
 * Play on TV: start a movie or episode on the living-room TV box's Jellyfin
 * client, then drive it from the phone (pause, seek, stop, volume).
 *
 * The flow, as agreed with the TV box project (docs/movies-tv-api.md "Play on TV"):
 *
 *  1. PREPARE  POST <launcher>/v1/play/prepare (bearer). 409 busy -> stop and
 *              say so, the TV is NOT touched. 200/202 {state: ready|starting}
 *              -> go on. Jellyfin already running is never relaunched.
 *              Done first so a running game is never interrupted, not even by
 *              the TV switching input.
 *  2. TV ON    HA script.tv_power_on_safe, then ~8 s later
 *              script.tv_select_input {source: "HDMI 2"}. HA's TV state is not
 *              trusted as proof; the scripts verify and fail loudly themselves.
 *  3. WAIT     poll Jellyfin /Sessions for the TV's device (DeviceName
 *              "tvbox", SupportsRemoteControl) up to ~30 s.
 *  4. PLAY     POST /Sessions/{id}/Playing?playCommand=PlayNow&itemIds=…
 *              &startPositionTicks=… (the rest of the season queued after an
 *              episode). A SERIES plays the person's own next episode: the
 *              one they are partway through, else their next up.
 *  5. CHECK    poll the TV's session until it reports the item playing (up to
 *              ~45 s: a sleeping media drive takes a while). Jellyfin answers
 *              PlayNow 204 even when the TV then can't play the file, so this
 *              is the only proof; no proof is a failure that says so.
 *
 * It is an async JOB (~25 s): the phone POSTs, gets a job id, and polls; the
 * job carries on if the phone sleeps. Every failure ends the job with a code
 * and a reason a person can act on. Nothing fails silently.
 *
 * PER PERSON. The TV plays under the Jellyfin user signed in ON THE TV (one
 * account, Devon's), not as the person who pressed the button: Jellyfin has no
 * way to play on another client as a different user. So casa:
 *   - starts from the pressing person's OWN resume point, and
 *   - when the TV's user is not that person, watches the TV session while it
 *     plays casa's queue and writes the position (or "watched") back into the
 *     person's own Jellyfin user when it moves on or stops.
 * The TV's own user still gets the play in its history too: that part cannot
 * be avoided without a second sign-in on the TV, and status says so.
 */
import { Media, MediaError, type Item, type JfSession, type JfStream, type JfMediaSource } from './movies.js';

export interface TvConfig {
  /** e.g. http://192.168.12.112:8765. Empty = Play on TV is off. */
  launcherUrl: string;
  launcherToken: string;
  /** What people call it. */
  name: string;
  /** Jellyfin DeviceName of the TV's client. */
  jellyfinDevice: string;
  haUrl: string;
  haToken: string;
  /** '' skips the step. */
  haPowerScript: string;
  haInputScript: string;
  haInput: string;
  /** media_player whose state says whether the TV is on ('' = state is not read). */
  haTvEntity: string;
  /** Settle time after the TV reports on, before switching input (only when casa just turned it on). */
  inputDelayMs: number;
  sessionTimeoutMs: number;
  /** How long the TV may take to report the item playing after PlayNow. */
  startTimeoutMs: number;
  pollMs: number;
}

const trim = (s: string | undefined) => (s ?? '').trim().replace(/\/+$/, '');
const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

export function tvConfigFromEnv(e: NodeJS.ProcessEnv = process.env): TvConfig {
  return {
    launcherUrl: trim(e.CASA_TV_LAUNCHER_URL),
    launcherToken: (e.CASA_TV_LAUNCHER_TOKEN ?? '').trim(),
    name: (e.CASA_TV_NAME ?? '').trim() || 'Living Room TV',
    jellyfinDevice: (e.CASA_TV_JELLYFIN_DEVICE ?? '').trim() || 'tvbox',
    haUrl: trim(e.CASA_HA_URL),
    haToken: e.CASA_HA_TOKEN ?? '',
    haPowerScript: (e.CASA_TV_HA_POWER_SCRIPT ?? 'script.tv_power_on_safe').trim(),
    haInputScript: (e.CASA_TV_HA_INPUT_SCRIPT ?? 'script.tv_select_input').trim(),
    haInput: (e.CASA_TV_HA_INPUT ?? '').trim() || 'HDMI 2',
    haTvEntity: (e.CASA_TV_HA_ENTITY ?? e.CASA_TV_VOLUME_ENTITY ?? '').trim() || 'media_player.living_room_living_room_tv',
    inputDelayMs: num(e.CASA_TV_INPUT_DELAY_MS, 8_000),
    sessionTimeoutMs: num(e.CASA_TV_SESSION_TIMEOUT_MS, 45_000),
    startTimeoutMs: num(e.CASA_TV_START_TIMEOUT_MS, 45_000),
    pollMs: num(e.CASA_TV_POLL_MS, 1_500),
  };
}

export const TICKS = 10_000_000;
/** Most items one PlayNow carries (the rest of a season is rarely more). */
export const MAX_QUEUE = 50;

// ---------------------------------------------------------------- jobs ---

export type TvStep = 'preparing' | 'tv_on' | 'starting_jellyfin' | 'sending' | 'playing' | 'failed';
export type TvErrorCode =
  | 'not_configured' | 'endpoint_missing' | 'launcher_unreachable' | 'launcher_refused' | 'launcher_error'
  | 'busy' | 'tv_on_failed' | 'tv_input_failed' | 'no_session' | 'jellyfin_error' | 'no_media_user' | 'not_found'
  | 'nothing_to_play' | 'play_refused' | 'not_started' | 'not_yours' | 'unsupported';

export interface TvJob {
  id: string;
  user: string;
  item_id: string;
  item_name: string;
  state: 'running' | 'done' | 'failed';
  step: TvStep;
  /** What to show the person right now. */
  message: string;
  error: { code: TvErrorCode; reason: string } | null;
  /** Non-fatal things worth saying (e.g. casa can't switch the TV on). */
  warnings: string[];
  /** True once casa has switched the TV on for this job (so a later failure can say it is on). */
  tv_turned_on: boolean;
  queued: number;
  start_sec: number;
  created: number;
  updated: number;
}

export class TvError extends Error {
  constructor(public code: TvErrorCode, public reason: string) { super(reason); }
}

/** Build PlayNow's item list: the item, then (for an episode) the rest of its season. */
export function playQueue(item: Pick<Item, 'id' | 'type' | 'season'>, seasonEpisodes: Array<Pick<Item, 'id' | 'season' | 'episode'>>): string[] {
  if (item.type !== 'Episode') return [item.id];
  const i = seasonEpisodes.findIndex((e) => e.id === item.id);
  if (i < 0) return [item.id];
  const rest = seasonEpisodes.slice(i).filter((e) => e.season === item.season);
  return rest.slice(0, MAX_QUEUE).map((e) => e.id);
}

export interface StreamPick { mediaSourceId: string; audioIndex: number; subtitleIndex: number }

const isEnglish = (l?: string) => /^en(g|glish)?$/i.test((l ?? '').trim());
const isCommentary = (s: JfStream) => /commentary|director|actor/i.test(`${s.Title ?? ''} ${s.DisplayTitle ?? ''}`);
const mainRank = (s: JfStream) => (/truehd|ac-?3|eac3/i.test(s.Codec ?? '') ? 1 : 0);

/**
 * Choose the audio track and subtitles for Play on TV, so Jellyfin's "first
 * track with the default flag" (sometimes Russian) is never what plays.
 * English first, commentary tracks skipped, then the main track (5.1 AC3 /
 * TrueHD, most channels, default flag as tiebreak, then file order). No
 * English track: the default (else first) track. Subtitles: none (-1) unless
 * the audio isn't English and an English subtitle exists. The source played is
 * the first (Jellyfin's own choice with no MediaSourceId). Null = nothing to pick.
 */
export function pickStreams(sources: JfMediaSource[]): StreamPick | null {
  const src = sources.find((m) => (m.MediaStreams ?? []).some((s) => s.Type === 'Audio'));
  if (!src) return null;
  const audio = (src.MediaStreams ?? []).filter((s) => s.Type === 'Audio');
  const plain = audio.filter((s) => !isCommentary(s));
  const pool = plain.length ? plain : audio;
  const eng = pool.filter((s) => isEnglish(s.Language));
  const best = (xs: JfStream[]) => [...xs].sort((a, b) =>
    mainRank(b) - mainRank(a) || (b.Channels ?? 0) - (a.Channels ?? 0) || Number(!!b.IsDefault) - Number(!!a.IsDefault) || a.Index - b.Index)[0];
  const chosen: JfStream = eng.length
    ? best(eng)!
    : pool.find((s) => s.Index === src.DefaultAudioStreamIndex) ?? pool.find((s) => s.IsDefault) ?? pool[0]!;
  let subtitleIndex = -1;
  if (!isEnglish(chosen.Language)) {
    const subs = (src.MediaStreams ?? []).filter((s) => s.Type === 'Subtitle' && isEnglish(s.Language));
    const sub = subs.find((s) => !s.IsForced && !/commentary|sdh|forced/i.test(s.Title ?? '')) ?? subs.find((s) => !s.IsForced) ?? subs[0];
    if (sub) subtitleIndex = sub.Index;
  }
  return { mediaSourceId: src.Id, audioIndex: chosen.Index, subtitleIndex };
}

/** Where to start, in ticks: the person's own resume point unless they asked for the beginning. */
export function startTicks(positionSec: number | null | undefined, fromStart: boolean): number {
  if (fromStart || !positionSec || positionSec <= 0) return 0;
  return Math.round(positionSec * TICKS);
}

/** The TV's Jellyfin session, if the app is running and controllable. */
export function findTvSession(sessions: JfSession[], device: string): JfSession | null {
  const want = device.toLowerCase();
  const hits = sessions.filter((s) => (s.DeviceName ?? '').toLowerCase() === want && s.SupportsRemoteControl);
  hits.sort((a, b) => String(b.LastActivityDate ?? '').localeCompare(String(a.LastActivityDate ?? '')));
  return hits[0] ?? null;
}

export type TvAction = 'playpause' | 'pause' | 'unpause' | 'stop' | 'seek' | 'seek_to' | 'next' | 'previous' | 'volume_up' | 'volume_down' | 'mute' | 'set_volume' | 'set_audio' | 'set_subtitle';
export const TV_ACTIONS: TvAction[] = ['playpause', 'pause', 'unpause', 'stop', 'seek', 'seek_to', 'next', 'previous', 'volume_up', 'volume_down', 'mute', 'set_volume', 'set_audio', 'set_subtitle'];

/** What an action needs besides its name: seconds (seek: relative, seek_to: absolute), or a value (volume 0-100, a stream index; -1 = subtitles off). */
export interface TvArgs { seconds?: number; value?: number }

export interface TvTrack { index: number; label: string }

/** Seconds without a word from the TV's Jellyfin before casa says it may be off. */
export const TV_QUIET_SEC = 180;

export interface TvStatus {
  enabled: boolean;
  name: string;
  /** null = Jellyfin is not open on the TV (normal on the launcher's home screen). */
  session: null | {
    now_playing: null | { id: string; name: string; series_name: string | null; series_id: string | null; season: number | null; episode: number | null; runtime_sec: number | null };
    position_sec: number | null;
    paused: boolean;
    muted: boolean;
    volume: number | null;
    can_seek: boolean;
    can_volume: boolean;
    can_set_volume: boolean;
    can_mute: boolean;
    can_audio: boolean;
    can_subtitles: boolean;
    /** The TV client's own name for itself (Jellyfin DeviceName). */
    device: string;
    audio: TvTrack[];
    subtitles: TvTrack[];
    audio_index: number | null;
    /** -1 = off */
    subtitle_index: number | null;
    /** More than one item is queued (an episode's season), so Next/Previous mean something. */
    has_queue: boolean;
    /** Seconds since Jellyfin last heard from the TV; null = unknown. */
    quiet_sec: number | null;
    /** quiet_sec is past TV_QUIET_SEC: the TV may have been switched off. */
    unresponsive: boolean;
    /** Someone else's playback: nothing about it is shown or controllable. */
    other: boolean;
    /** True when the TV is signed in as this person, so Jellyfin keeps their history itself. */
    your_account: boolean;
  };
  /** Said whenever the TV is not signed in as this person. */
  note: string | null;
  /** With no Jellyfin session: does Home Assistant say the TV is on? null = can't tell. */
  tv_on?: boolean | null;
  /** Set when Jellyfin could not be asked; the button stays, pressing it reports the failure. */
  error?: string;
}

type Fetch = typeof fetch;
type Sleep = (ms: number) => Promise<void>;

interface Watch {
  user: string;
  ids: Set<string>;
  last: { itemId: string; ticks: number } | null;
}

let seq = 0;

export class TvPlay {
  private jobs = new Map<string, TvJob>();
  private starts = new Map<string, number[]>();
  private controls = new Map<string, number[]>();
  private watch: Watch | null = null;
  /** Who last started something on the TV through casa, and what (the TV's own account is Devon's, so Vida's playback needs this to be hers to control). */
  private starter: { user: string; ids: Set<string> } | null = null;
  private streamCache = new Map<string, { audio: TvTrack[]; subtitles: TvTrack[] }>();
  private timer: NodeJS.Timeout | null = null;
  /** Job promises, for tests. */
  readonly running = new Map<string, Promise<void>>();

  constructor(
    public cfg: TvConfig,
    private media: Media,
    private f: Fetch = (...a) => fetch(...a),
    private sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    private now: () => number = Date.now,
    /** Interval for the per-person resume watcher; 0 = only explicit tick(). */
    private watchMs = 15_000,
  ) {}

  enabled(): boolean { return this.cfg.launcherUrl !== '' && this.cfg.launcherToken !== '' && this.media.jellyfinEnabled() && !this.media.sample; }

  // ------------------------------------------------------- start a play ---

  /** Rate limit: 6 starts per person per 10 minutes. */
  private allowStart(user: string): boolean {
    const t = this.now();
    const xs = (this.starts.get(user) ?? []).filter((x) => t - x < 600_000);
    if (xs.length >= 6) { this.starts.set(user, xs); return false; }
    xs.push(t);
    this.starts.set(user, xs);
    return true;
  }

  /** 120 remote presses per person per minute: a stuck button, not a person. */
  allowControl(user: string): boolean {
    const t = this.now();
    const xs = (this.controls.get(user) ?? []).filter((x) => t - x < 60_000);
    if (xs.length >= 120) { this.controls.set(user, xs); return false; }
    xs.push(t);
    this.controls.set(user, xs);
    return true;
  }

  job(user: string, id: string): TvJob | null {
    const j = this.jobs.get(id);
    return j && j.user === user ? j : null;
  }

  /** A running job, anyone's: one TV, one start at a time. */
  private runningJob(): TvJob | null {
    for (const j of this.jobs.values()) if (j.state === 'running') return j;
    return null;
  }

  /**
   * Start a job. Returns it at once; the work goes on in the background.
   * Throws TvError for what is wrong before any step runs.
   */
  start(user: string, itemId: string, opts: { fromStart?: boolean } = {}): { job: TvJob; reused: boolean } {
    if (!this.enabled()) throw new TvError('not_configured', 'Play on TV is not set up on this casa (CASA_TV_LAUNCHER_URL / CASA_TV_LAUNCHER_TOKEN).');
    this.media.person(user); // unmapped person: MediaError 403, before anything
    const busy = this.runningJob();
    if (busy) {
      if (busy.user === user) return { job: busy, reused: true };
      throw new TvError('busy', `The TV is already being started by ${busy.user}.`);
    }
    if (!this.allowStart(user)) throw new TvError('busy', 'Too many Play on TV requests; wait a few minutes.');
    this.prune();
    const t = this.now();
    const job: TvJob = {
      id: `tv${t.toString(36)}${(++seq).toString(36)}`,
      user, item_id: itemId, item_name: '', state: 'running', step: 'preparing',
      message: 'Getting the TV box ready…', error: null, warnings: [], tv_turned_on: false, queued: 0, start_sec: 0, created: t, updated: t,
    };
    this.jobs.set(job.id, job);
    const p = this.run(job, Boolean(opts.fromStart)).finally(() => this.running.delete(job.id));
    this.running.set(job.id, p);
    return { job, reused: false };
  }

  private prune(): void {
    const t = this.now();
    for (const [id, j] of this.jobs) if (j.state !== 'running' && t - j.updated > 3_600_000) this.jobs.delete(id);
    while (this.jobs.size > 50) this.jobs.delete(this.jobs.keys().next().value!);
  }

  private set(job: TvJob, step: TvStep, message: string): void {
    job.step = step; job.message = message; job.updated = this.now();
  }

  private async run(job: TvJob, fromStart: boolean): Promise<void> {
    try {
      // What to play, as THIS person: their resume point, their season.
      let item = await this.media.itemDetail(job.user, job.item_id);
      if (item.type === 'Series') {
        const next = await this.media.seriesNext(job.user, item.id);
        if (!next) throw new TvError('nothing_to_play', `You've watched every episode of ${item.name}. Pick an episode to watch again.`);
        item = await this.media.itemDetail(job.user, next.id);
      }
      if (item.type !== 'Movie' && item.type !== 'Episode' && item.type !== 'Video') {
        throw new TvError('not_found', `${item.name} isn't something the TV can play (it's a ${item.type}); pick a movie, a show or an episode.`);
      }
      job.item_name = item.type === 'Episode' && item.series_name ? `${item.series_name} · ${item.name}` : item.name;
      let ids = [item.id];
      if (item.type === 'Episode' && item.series_id) {
        ids = playQueue(item, await this.media.episodes(job.user, item.series_id));
      }
      const ticks = startTicks(item.position_sec, fromStart);
      job.queued = ids.length - 1;
      job.start_sec = Math.round(ticks / TICKS);

      // 1. prepare (decides busy before the TV is touched)
      const prep = await this.prepare();

      // 2. TV on + input (while Jellyfin starts on the box)
      this.set(job, 'tv_on', 'Turning on the TV…');
      await this.tvOn(job);

      // 3. wait for the TV's Jellyfin
      this.set(job, 'starting_jellyfin', prep === 'ready' ? 'Connecting to Jellyfin on the TV…' : 'Opening Jellyfin…');
      const session = await this.waitForSession(job);

      // 4. play
      this.set(job, 'sending', `Sending to the ${this.cfg.name}…`);
      // Something casa started before is being replaced: save that person's place first.
      if (this.watch) {
        this.observe(session);
        await this.flushWatch().catch((e) => console.warn(`casa: tv resume write failed: ${(e as Error).message}`));
      }
      // Pick the audio/subtitles ourselves; if they can't be read, play as before (and say so in the log).
      let pick: StreamPick | null = null;
      try {
        pick = pickStreams(await this.media.mediaSources(job.user, ids[0]!));
        if (!pick) console.warn(`casa: tv play ${ids[0]}: no audio streams listed, playing with Jellyfin's default`);
      } catch (e) {
        console.warn(`casa: tv play ${ids[0]}: couldn't read the streams (${(e as Error).message}), playing with Jellyfin's default`);
      }
      try {
        await this.media.sessionPlay(session.Id, ids, ticks, pick ?? undefined);
      } catch (e) {
        if (e instanceof MediaError && e.code === 'upstream_error') {
          throw new TvError('play_refused', `Jellyfin wouldn't send it to the TV (${e.reason}).`);
        }
        throw e;
      }
      this.beginWatch(job.user, ids, session);
      this.starter = { user: job.user, ids: new Set(ids) };

      // 5. proof: the TV says it is playing one of ours
      this.set(job, 'sending', 'Waiting for the TV to start playing…');
      await this.waitForPlaying(new Set(ids));
      job.state = 'done';
      this.set(job, 'playing', `Playing on ${this.cfg.name}`);
    } catch (e) {
      job.state = 'failed';
      job.error = toTvError(e);
      // The TV is left on (they are about to watch): say so, so nobody wonders.
      if (job.tv_turned_on && ['no_session', 'play_refused', 'not_started', 'jellyfin_error'].includes(job.error.code)) {
        job.error.reason += ' The TV is on.';
      }
      this.set(job, 'failed', job.error.reason);
    }
  }

  private launcherHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.cfg.launcherToken}`, 'Content-Type': 'application/json' };
  }

  /** POST /v1/play/prepare. Returns 'ready' | 'starting'; throws TvError otherwise. */
  async prepare(): Promise<'ready' | 'starting'> {
    const body = await this.launcher('/v1/play/prepare');
    return body.state === 'ready' ? 'ready' : 'starting';
  }

  private async launcher(path: string): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.f(`${this.cfg.launcherUrl}${path}`, { method: 'POST', headers: this.launcherHeaders(), body: '{}', signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      const why = err.name === 'TimeoutError' ? 'no answer in 15s' : err.cause?.code ?? err.message;
      throw new TvError('launcher_unreachable', `Couldn't reach the TV box (${why}). Is it switched on?`);
    }
    const text = await res.text().catch(() => '');
    let body: Record<string, unknown> = {};
    try { body = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
    const said = String(body.reason ?? body.error ?? '').slice(0, 200);
    if (res.status === 409) throw new TvError('busy', `The TV box is busy${said ? ` (${said})` : ' (a game is running)'}. Close it on the TV first.`);
    if (res.status === 401 || res.status === 403) throw new TvError('launcher_refused', `The TV box refused casa's token (HTTP ${res.status}).`);
    if (res.status === 404 && (said === '' || /^no route/i.test(said))) {
      throw new TvError('endpoint_missing', `The TV box doesn't have the Play on TV endpoint yet (${path} answered 404).`);
    }
    if (!res.ok) throw new TvError('launcher_error', `The TV box couldn't start Jellyfin (HTTP ${res.status}${said ? `: ${said}` : ''}).`);
    return body;
  }

  /** HA's idea of the TV: true on, false off/unavailable/unknown, null = not readable (not configured, HA down). */
  private async tvIsOn(): Promise<boolean | null> {
    if (!this.cfg.haTvEntity) return null;
    try {
      const res = await this.f(`${this.cfg.haUrl}/api/states/${encodeURIComponent(this.cfg.haTvEntity)}`, {
        headers: { Authorization: `Bearer ${this.cfg.haToken}` }, signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) return null;
      const st = String(((await res.json()) as { state?: string }).state ?? '');
      return !['off', 'unavailable', 'unknown', ''].includes(st);
    } catch { return null; }
  }

  /** Run an HA script; one retry after a short pause (a TV that was asleep on the network drops the first command). */
  private async haScriptRetry(entity: string, data: Record<string, unknown>, code: TvErrorCode, what: string): Promise<void> {
    try { await this.haScript(entity, data, code, what); } catch (e) {
      if (!(e instanceof TvError)) throw e;
      await this.sleep(3_000);
      await this.haScript(entity, data, code, what);
    }
  }

  /**
   * TV on + input. The scripts wait and verify for themselves; on top of them
   * casa reads the TV's real state (never trusting the first answer), retries a
   * failed script once, and only settles for as long as a cold start needs.
   */
  private async tvOn(job: TvJob): Promise<void> {
    if (this.cfg.haUrl === '' || this.cfg.haToken === '') {
      job.warnings.push("casa can't switch the TV on (no Home Assistant configured): turn it on and pick HDMI 2 yourself.");
      return;
    }
    let wasOn: boolean | null = null;
    if (this.cfg.haPowerScript) {
      wasOn = await this.tvIsOn();
      if (wasOn !== true) this.set(job, 'tv_on', 'Turning on the TV…');
      await this.haScriptRetry(this.cfg.haPowerScript, {}, 'tv_on_failed', "Couldn't turn on the TV");
      if (wasOn !== true) {
        job.tv_turned_on = wasOn === false;
        // Wait for the TV itself to say it is on (the script already waited; this is the check).
        const until = this.now() + 20_000;
        for (;;) {
          const on = await this.tvIsOn();
          if (on !== false) break; // on, or unreadable: carry on as before
          if (this.now() >= until) throw new TvError('tv_on_failed', "Couldn't turn on the TV: it still reports off after the power command and the backup. Is it plugged in?");
          await this.sleep(this.cfg.pollMs);
        }
        if (this.cfg.inputDelayMs > 0) await this.sleep(this.cfg.inputDelayMs);
      }
    }
    if (this.cfg.haInputScript) {
      this.set(job, 'tv_on', `Switching the TV to ${this.cfg.haInput}…`);
      await this.haScriptRetry(this.cfg.haInputScript, { source: this.cfg.haInput }, 'tv_input_failed', `Couldn't switch the TV to ${this.cfg.haInput}`);
    }
  }

  private async haScript(entity: string, data: Record<string, unknown>, code: TvErrorCode, what: string): Promise<void> {
    const name = entity.replace(/^script\./, '');
    let res: Response;
    try {
      res = await this.f(`${this.cfg.haUrl}/api/services/script/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.cfg.haToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
        // the scripts wait for the TV themselves (up to ~35 s)
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      throw new TvError(code, `${what}: Home Assistant is unreachable (${err.name === 'TimeoutError' ? 'no answer in 60s' : err.cause?.code ?? err.message}).`);
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
      throw new TvError(code, `${what}: Home Assistant answered HTTP ${res.status}${body ? ` (${body})` : ''}.`);
    }
  }

  /**
   * Poll /Sessions until the TV's controllable session appears. Halfway, if
   * there is still none, ask the box to open Jellyfin again (idempotent: a
   * running Jellyfin is never relaunched), because a cold box or a TV that was
   * off can swallow the first launch.
   */
  private async waitForSession(job: TvJob): Promise<JfSession> {
    const t0 = this.now();
    const until = t0 + this.cfg.sessionTimeoutMs;
    let relaunched = false;
    for (;;) {
      const s = findTvSession(await this.media.sessions(), this.cfg.jellyfinDevice);
      if (s) return s;
      const t = this.now();
      if (t >= until) {
        throw new TvError('no_session', `The TV isn't ready: Jellyfin didn't open on it within ${Math.round(this.cfg.sessionTimeoutMs / 1000)} s. Open Jellyfin on the TV and try again.`);
      }
      if (!relaunched && t - t0 >= this.cfg.sessionTimeoutMs / 2) {
        relaunched = true;
        this.set(job, 'starting_jellyfin', 'Opening Jellyfin…');
        try { await this.prepare(); } catch (e) {
          if (e instanceof TvError && e.code === 'busy') throw e; // something else took the box meanwhile
          // otherwise keep waiting: the original launch may still land
        }
      }
      await this.sleep(this.cfg.pollMs);
    }
  }

  /** Poll until the TV's session reports one of `ids` playing; throws not_started after startTimeoutMs. */
  private async waitForPlaying(ids: Set<string>): Promise<void> {
    if (this.cfg.startTimeoutMs <= 0) return;
    const until = this.now() + this.cfg.startTimeoutMs;
    for (;;) {
      await this.sleep(this.cfg.pollMs);
      const s = await this.session().catch(() => null); // a Jellyfin blip: look again
      const np = s?.NowPlayingItem;
      if (np && ids.has(np.Id)) return;
      if (this.now() >= until) {
        throw new TvError('not_started', `The TV didn't start playing it within ${Math.round(this.cfg.startTimeoutMs / 1000)} s. It may not be able to play this file; look at the TV for its message.`);
      }
    }
  }

  // ----------------------------------------------------- status, remote ---

  async session(): Promise<JfSession | null> {
    return findTvSession(await this.media.sessions(), this.cfg.jellyfinDevice);
  }

  /** Is this TV session this person's to see and drive: their own account, or what they started through casa. */
  private owns(user: string, s: JfSession): boolean {
    if (norm(s.UserId) === this.media.person(user).jellyfinUserId) return true;
    const np = s.NowPlayingItem;
    if (!np) return true; // Jellyfin open with nothing playing: nothing to leak
    return this.starter?.user === user && this.starter.ids.has(np.Id);
  }

  /** The item's audio and subtitle tracks: from the session if it lists them, else read once from Jellyfin. */
  private async tracks(user: string, s: JfSession): Promise<{ audio: TvTrack[]; subtitles: TvTrack[] }> {
    const np = s.NowPlayingItem!;
    let streams = np.MediaStreams;
    if (!streams?.length) {
      const hit = this.streamCache.get(np.Id);
      if (hit) return hit;
      try { streams = (await this.media.mediaSources(user, np.Id))[0]?.MediaStreams ?? []; } catch { streams = []; }
    }
    const label = (x: JfStream, kind: string) => (x.DisplayTitle || x.Title || [x.Language, x.Codec].filter(Boolean).join(' ') || `${kind} ${x.Index}`).trim();
    const out = {
      audio: streams.filter((x) => x.Type === 'Audio').map((x) => ({ index: x.Index, label: label(x, 'Audio') })),
      subtitles: streams.filter((x) => x.Type === 'Subtitle').map((x) => ({ index: x.Index, label: label(x, 'Subtitles') })),
    };
    if (!np.MediaStreams?.length && (out.audio.length || out.subtitles.length)) {
      if (this.streamCache.size > 20) this.streamCache.clear();
      this.streamCache.set(np.Id, out);
    }
    return out;
  }

  async status(user: string): Promise<TvStatus> {
    if (!this.enabled()) return { enabled: false, name: this.cfg.name, session: null, note: null };
    const me = this.media.person(user).jellyfinUserId;
    let s: JfSession | null;
    try { s = await this.session(); } catch (e) {
      return { enabled: true, name: this.cfg.name, session: null, note: null, error: toTvError(e).reason };
    }
    if (!s) return { enabled: true, name: this.cfg.name, session: null, note: null, tv_on: await this.tvIsOn() };
    const mine = norm(s.UserId) === me;
    const owned = this.owns(user, s);
    const np = owned ? s.NowPlayingItem : undefined;
    const ps = s.PlayState ?? {};
    const cmds = s.SupportedCommands ?? [];
    const tr = np ? await this.tracks(user, s) : { audio: [], subtitles: [] };
    const last = s.LastActivityDate ? Date.parse(s.LastActivityDate) : NaN;
    const quiet = Number.isFinite(last) ? Math.max(0, Math.round((this.now() - last) / 1000)) : null;
    const queue = s.NowPlayingQueue?.length ?? 0;
    return {
      enabled: true,
      name: this.cfg.name,
      session: {
        now_playing: np ? {
          id: np.Id, name: np.Name ?? '', series_name: np.SeriesName ?? null, series_id: np.SeriesId ?? null,
          season: np.ParentIndexNumber ?? null, episode: np.IndexNumber ?? null,
          runtime_sec: np.RunTimeTicks ? Math.round(np.RunTimeTicks / TICKS) : null,
        } : null,
        position_sec: owned && ps.PositionTicks !== undefined ? Math.round(ps.PositionTicks / TICKS) : null,
        paused: owned && Boolean(ps.IsPaused),
        muted: Boolean(ps.IsMuted),
        volume: typeof ps.VolumeLevel === 'number' ? ps.VolumeLevel : null,
        can_seek: ps.CanSeek !== false,
        can_volume: cmds.includes('VolumeUp'),
        can_set_volume: cmds.includes('SetVolume'),
        can_mute: cmds.includes('ToggleMute') || cmds.includes('Mute'),
        can_audio: cmds.includes('SetAudioStreamIndex') && tr.audio.length > 1,
        can_subtitles: cmds.includes('SetSubtitleStreamIndex') && tr.subtitles.length > 0,
        device: s.DeviceName ?? this.cfg.jellyfinDevice,
        audio: tr.audio,
        subtitles: tr.subtitles,
        audio_index: typeof ps.AudioStreamIndex === 'number' ? ps.AudioStreamIndex : null,
        subtitle_index: typeof ps.SubtitleStreamIndex === 'number' ? ps.SubtitleStreamIndex : null,
        has_queue: queue > 1 || (np?.Type === 'Episode' && queue === 0),
        quiet_sec: quiet,
        unresponsive: quiet !== null && quiet > TV_QUIET_SEC,
        other: !owned,
        your_account: mine,
      },
      note: !mine && owned && np
        ? `The TV is signed in to Jellyfin as ${s.UserName ?? 'another account'}, so what you watch there also shows in that account. casa saves your place in your own account when you stop.`
        : null,
    };
  }

  /** One remote press. Throws TvError('no_session') when Jellyfin is not open on the TV. */
  async control(user: string, action: TvAction, args: number | TvArgs = {}): Promise<void> {
    const a: TvArgs = typeof args === 'number' ? { seconds: args } : args;
    this.media.person(user);
    const s = await this.session();
    if (!s) throw new TvError('no_session', "Nothing is open on the TV: Jellyfin isn't running there.");
    if (!this.owns(user, s)) throw new TvError('not_yours', 'Someone else is watching on the TV, so casa will not control it for you.');
    const cmds = s.SupportedCommands ?? [];
    const need = (c: string, what: string) => {
      if (!cmds.includes(c)) throw new TvError('unsupported', `The TV's Jellyfin can't ${what} from here.`);
    };
    const nowPlaying = () => {
      if (!s.NowPlayingItem) throw new TvError('no_session', 'Nothing is playing on the TV.');
      return s.NowPlayingItem;
    };
    switch (action) {
      case 'playpause': return this.media.sessionPlaystate(s.Id, 'PlayPause');
      case 'pause': return this.media.sessionPlaystate(s.Id, 'Pause');
      case 'unpause': return this.media.sessionPlaystate(s.Id, 'Unpause');
      case 'next': return this.media.sessionPlaystate(s.Id, 'NextTrack');
      case 'previous': return this.media.sessionPlaystate(s.Id, 'PreviousTrack');
      case 'seek': {
        const pos = s.PlayState?.PositionTicks;
        if (pos === undefined || !s.NowPlayingItem) throw new TvError('no_session', 'Nothing is playing on the TV.');
        const max = s.NowPlayingItem.RunTimeTicks ?? Number.MAX_SAFE_INTEGER;
        const to = Math.min(Math.max(0, pos + Math.round((a.seconds ?? 0) * TICKS)), max);
        return this.media.sessionPlaystate(s.Id, 'Seek', to);
      }
      case 'seek_to': {
        const np = nowPlaying();
        const max = np.RunTimeTicks ?? Number.MAX_SAFE_INTEGER;
        // Never to the very end: that is a Stop with extra steps.
        const to = Math.min(Math.max(0, Math.round((a.seconds ?? 0) * TICKS)), Math.max(0, max - 2 * TICKS));
        return this.media.sessionPlaystate(s.Id, 'Seek', to);
      }
      case 'stop':
        this.observe(s);
        await this.media.sessionPlaystate(s.Id, 'Stop');
        await this.flushWatch();
        return;
      case 'volume_up': return this.media.sessionCommand(s.Id, 'VolumeUp');
      case 'volume_down': return this.media.sessionCommand(s.Id, 'VolumeDown');
      case 'mute': return this.media.sessionCommand(s.Id, 'ToggleMute');
      case 'set_volume':
        need('SetVolume', 'set the volume level');
        return this.media.sessionCommandWith(s.Id, 'SetVolume', { Volume: String(Math.round(a.value ?? 0)) });
      case 'set_audio':
        need('SetAudioStreamIndex', 'change the audio track');
        nowPlaying();
        return this.media.sessionCommandWith(s.Id, 'SetAudioStreamIndex', { Index: String(Math.round(a.value ?? 0)) });
      case 'set_subtitle':
        need('SetSubtitleStreamIndex', 'change subtitles');
        nowPlaying();
        return this.media.sessionCommandWith(s.Id, 'SetSubtitleStreamIndex', { Index: String(Math.round(a.value ?? -1)) });
    }
  }

  /** Done watching: stop playback (saving the person's place), then close Jellyfin on the box. */
  async home(user: string): Promise<{ stopped: boolean }> {
    this.media.person(user);
    if (!this.enabled()) throw new TvError('not_configured', 'Play on TV is not set up on this casa.');
    let stopped = false;
    const s = await this.session().catch(() => null);
    if (s && !this.owns(user, s)) throw new TvError('not_yours', 'Someone else is watching on the TV, so casa will not stop it for you.');
    if (s?.NowPlayingItem) {
      this.observe(s);
      await this.media.sessionPlaystate(s.Id, 'Stop');
      stopped = true;
    }
    await this.flushWatch();
    await this.launcher('/v1/home');
    return { stopped };
  }

  // ------------------------------------------- per-person resume watcher ---

  private beginWatch(user: string, ids: string[], s: JfSession): void {
    this.stopTimer();
    // The TV signed in as this very person: Jellyfin keeps their place itself.
    if (norm(s.UserId) === this.media.person(user).jellyfinUserId) { this.watch = null; return; }
    this.watch = { user, ids: new Set(ids), last: null };
    if (this.watchMs > 0) {
      this.timer = setInterval(() => { void this.tick().catch(() => {}); }, this.watchMs);
      this.timer.unref?.();
    }
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Who is being watched for (tests, status). */
  watching(): { user: string; items: number; last: { itemId: string; ticks: number } | null } | null {
    return this.watch ? { user: this.watch.user, items: this.watch.ids.size, last: this.watch.last } : null;
  }

  /** Record what the TV is playing; an episode that moved on is written as watched. */
  private observe(s: JfSession | null): 'playing' | 'gone' {
    const w = this.watch;
    if (!w) return 'gone';
    const np = s?.NowPlayingItem;
    if (!np || !w.ids.has(np.Id)) return 'gone';
    if (w.last && w.last.itemId !== np.Id) {
      const prev = w.last.itemId;
      void this.media.writeResume(w.user, prev, 0, true).catch((e) => console.warn(`casa: tv resume write for ${w.user} failed: ${(e as Error).message}`));
    }
    w.last = { itemId: np.Id, ticks: s!.PlayState?.PositionTicks ?? w.last?.ticks ?? 0 };
    return 'playing';
  }

  /** Write the last seen position into the person's own account and stop watching. */
  private async flushWatch(): Promise<void> {
    const w = this.watch;
    this.watch = null;
    this.stopTimer();
    if (w?.last) await this.media.writeResume(w.user, w.last.itemId, w.last.ticks / TICKS);
  }

  /** One watcher pass (the timer calls it; tests call it directly). */
  async tick(): Promise<void> {
    if (!this.watch) return;
    let s: JfSession | null;
    try { s = await this.session(); } catch { return; } // Jellyfin blip: try again next tick
    if (this.observe(s) === 'gone') await this.flushWatch();
  }

  close(): void { this.stopTimer(); }
}

const norm = (id: string | undefined) => (id ?? '').replace(/-/g, '').toLowerCase();

export function toTvError(e: unknown): { code: TvErrorCode; reason: string } {
  if (e instanceof TvError) return { code: e.code, reason: e.reason };
  if (e instanceof MediaError) {
    if (e.code === 'no_media_user') return { code: 'no_media_user', reason: e.reason };
    if (e.code === 'not_found') return { code: 'not_found', reason: 'Jellyfin has no such item.' };
    return { code: 'jellyfin_error', reason: e.reason };
  }
  return { code: 'jellyfin_error', reason: (e as Error).message };
}
