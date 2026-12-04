/**
 * LIVE ACTIVITIES: "Vida · ~12 min · 38 mph" on the viewer's Lock Screen and
 * Dynamic Island (map-review B1), and "On my way" (B3), its deliberate twin.
 *
 * Two ways an episode starts, one way it is drawn:
 *
 *   HEADING HOME (B1)  the viewer opted in for that person (`live_optin`), the
 *                      person is away, and the arriving-soon test in
 *                      src/smart-alerts.ts (`etaTo`), RELAXED to "heading
 *                      home" (HEADING_HOME below), says yes on two different
 *                      newest fixes. Once per away stretch per viewer.
 *   ON MY WAY (B3)     the person taps it (web Map, Siri/Shortcuts, iOS). It
 *                      starts at once on every partner's phone who may see
 *                      them, toward Home or toward one of those partners.
 *
 * Either way casa sends an APNs `liveactivity` push-to-start (iOS 17.2+) to
 * every push-to-start token the viewer's phones registered, then `update`
 * pushes to the per-activity tokens the phone reports back, then `end`.
 *
 * ENDS on arrival (inside Home's radius, or within ARRIVE_M of the partner),
 * after 2 h, on a pause, or when the person stops sharing.
 *
 * FAIL VISIBLY, NEVER EXTRAPOLATE. Each update carries the time of the fix
 * its numbers came from and an APNs `stale-date`. When no fresh fix has
 * arrived for `staleMs`, casa sends phase `stale` with NO eta and NO speed,
 * and the activity reads "no update since 6:02". The ETA is always drawn with
 * "~": it is straight-line distance × a road factor over recent speed, not
 * routing.
 *
 * Per-person rules are the Map's: the viewer's role opens the `people`
 * surface and the person's `visible_to` lists it, checked at start AND at
 * every update (a role change mid-trip ends the episode).
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { haversineM, type PersonLive, type Place, type TrackPoint } from './people.js';
import { ETA_DEFAULTS, etaTo, homeOf, type EtaOpts } from './smart-alerts.js';
import { firstName, type GlanceEta } from './glance.js';

/** "Heading home": the arriving-soon test with the bar lowered. */
export const HEADING_HOME: EtaOpts = {
  ...ETA_DEFAULTS,
  // A city drive bends: most, not nearly all, of the path closes on Home.
  minClosingRatio: 0.5,
  // Home may lie a few km off the current road's line.
  maxCrossTrackM: 3000,
  // ~10 mph average: stop-and-go still counts as a drive.
  minSpeedMps: 4.5,
};

/** Within this of the partner is "arrived" for an on-my-way to a person. */
export const ARRIVE_M = 150;

export interface LiveCfg {
  /** No fresh fix for this long: phase `stale`, numbers withdrawn. */
  staleMs: number;
  /** An episode ends on its own after this. */
  maxMs: number;
  /** Routine updates are at most this often per episode (APNs budget). */
  minUpdateMs: number;
  /** How long an ended activity stays on the Lock Screen. */
  dismissMs: number;
}

export const LIVE_DEFAULTS: LiveCfg = { staleMs: 5 * 60_000, maxMs: 2 * 3_600_000, minUpdateMs: 30_000, dismissMs: 15 * 60_000 };

/** The ContentState the iOS ActivityAttributes decodes. Keep in step with ios/Shared/CasaTripAttributes.swift. */
export interface LiveState {
  phase: 'driving' | 'stale' | 'arrived' | 'ended';
  eta_min: number | null;
  speed_mph: number | null;
  dist_mi: number | null;
  /** The newest fix the numbers came from (ms). */
  updated_ms: number | null;
  /** For an ended activity: arrived | timeout | stopped | paused | superseded | not_allowed. */
  reason?: string;
}

export interface LiveViewer { user: string; role: string; surfaceAllowed: boolean }

export interface LivePushResult { status: number; body: string }

export interface LiveDeps {
  dataDir: string;
  people: {
    list(): Array<{ key: string; name: string; visible_to: string[] }>;
    live(): PersonLive[];
    track(key: string, fromMs: number, toMs: number, max: number): { track: TrackPoint[]; truncated: boolean };
    places(): Place[];
    isPaused(person: string): boolean;
  };
  viewers: () => LiveViewer[];
  /** One APNs liveactivity push. Absent/unconfigured: nothing is sent and the result says so. */
  push: { configured(): boolean; sendLive(token: string, payload: unknown, priority: 5 | 10): Promise<LivePushResult> };
  log: (m: string) => void;
  now?: () => number;
  cfg?: Partial<LiveCfg>;
}

export interface EpisodeRow {
  id: number;
  subject: string;
  viewer: string;
  kind: 'home' | 'omw';
  dest_kind: 'place' | 'person';
  dest_id: string;
  trip: string;
  started_ms: number;
  ended_ms: number | null;
  end_reason: string | null;
  last_push_ms: number | null;
  last_state: string | null;
  start_sent: number;
  start_error: string | null;
}

export interface SendSummary { sent: number; failed: number; pruned: number; errors: string[] }

const MPS_TO_MPH = 2.236936;

export class LiveActivities {
  private db: Database.Database;
  private readonly cfg: LiveCfg;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Hysteresis: subject → the newest fix that first said "heading home", per away stretch. */
  private approach = new Map<string, { trip: string; fix: number }>();
  private busy = new Set<string>();
  readonly counts = { started: 0, updates: 0, ended: 0, failed: 0, pruned: 0 };
  last_error: string | null = null;

  constructor(private readonly deps: LiveDeps) {
    this.cfg = { ...LIVE_DEFAULTS, ...(deps.cfg ?? {}) };
    this.db = new Database(join(deps.dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      -- The viewer's opt-in: "show a Live Activity when <person> heads home". Absent = off.
      CREATE TABLE IF NOT EXISTS live_optin (
        viewer TEXT NOT NULL, person TEXT NOT NULL, updated_ms INTEGER NOT NULL,
        PRIMARY KEY (viewer, person)
      );
      -- Push-to-start tokens, one per phone (Activity.pushToStartTokenUpdates).
      CREATE TABLE IF NOT EXISTS live_start_tokens (
        token TEXT PRIMARY KEY, user TEXT NOT NULL, device TEXT, updated_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS live_episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subject TEXT NOT NULL, viewer TEXT NOT NULL,
        kind TEXT NOT NULL, dest_kind TEXT NOT NULL, dest_id TEXT NOT NULL,
        trip TEXT NOT NULL, started_ms INTEGER NOT NULL,
        ended_ms INTEGER, end_reason TEXT,
        last_push_ms INTEGER, last_state TEXT,
        start_sent INTEGER NOT NULL DEFAULT 0, start_error TEXT
      );
      CREATE INDEX IF NOT EXISTS live_episodes_open ON live_episodes (subject, ended_ms);
      -- Per-activity update tokens (Activity.pushTokenUpdates), reported by the phone.
      CREATE TABLE IF NOT EXISTS live_update_tokens (
        episode INTEGER NOT NULL, token TEXT NOT NULL, user TEXT NOT NULL, updated_ms INTEGER NOT NULL,
        PRIMARY KEY (episode, token)
      );
    `);
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  // ------------------------------------------------------------ opt-in ---
  optins(viewer: string): string[] {
    return (this.db.prepare('SELECT person FROM live_optin WHERE viewer=? ORDER BY person').all(viewer) as Array<{ person: string }>).map((r) => r.person);
  }

  setOptin(viewer: string, person: string, on: boolean): void {
    if (on) this.db.prepare('INSERT INTO live_optin (viewer,person,updated_ms) VALUES (?,?,?) ON CONFLICT(viewer,person) DO UPDATE SET updated_ms=excluded.updated_ms').run(viewer, person, this.now());
    else this.db.prepare('DELETE FROM live_optin WHERE viewer=? AND person=?').run(viewer, person);
  }

  // ------------------------------------------------------------ tokens ---
  registerStartToken(user: string, token: string, device: string | null): void {
    this.db.prepare(`INSERT INTO live_start_tokens (token,user,device,updated_ms) VALUES (?,?,?,?)
      ON CONFLICT(token) DO UPDATE SET user=excluded.user, device=excluded.device, updated_ms=excluded.updated_ms`).run(token, user, device, this.now());
  }

  startTokens(user: string): string[] {
    return (this.db.prepare('SELECT token FROM live_start_tokens WHERE user=?').all(user) as Array<{ token: string }>).map((r) => r.token);
  }

  /** An activity's update token. Only the episode's own viewer may attach one. */
  registerUpdateToken(user: string, episode: number, token: string): 'ok' | 'not_found' | 'ended' {
    const e = this.episode(episode);
    if (!e || e.viewer !== user) return 'not_found';
    if (e.ended_ms != null) return 'ended';
    this.db.prepare(`INSERT INTO live_update_tokens (episode,token,user,updated_ms) VALUES (?,?,?,?)
      ON CONFLICT(episode,token) DO UPDATE SET updated_ms=excluded.updated_ms`).run(episode, token, user, this.now());
    return 'ok';
  }

  private updateTokens(episode: number): string[] {
    return (this.db.prepare('SELECT token FROM live_update_tokens WHERE episode=?').all(episode) as Array<{ token: string }>).map((r) => r.token);
  }

  // ---------------------------------------------------------- episodes ---
  episode(id: number): EpisodeRow | null {
    return (this.db.prepare('SELECT * FROM live_episodes WHERE id=?').get(id) as EpisodeRow | undefined) ?? null;
  }

  open(filter: { subject?: string; viewer?: string } = {}): EpisodeRow[] {
    const all = this.db.prepare('SELECT * FROM live_episodes WHERE ended_ms IS NULL ORDER BY id').all() as EpisodeRow[];
    return all.filter((e) => (filter.subject == null || e.subject === filter.subject) && (filter.viewer == null || e.viewer === filter.viewer));
  }

  /** May `viewer` see `subject` on the Map right now? The Map's rule, verbatim. */
  maySee(viewer: string, subject: string): boolean {
    const v = this.deps.viewers().find((x) => x.user === viewer);
    const pc = this.deps.people.list().find((p) => p.key === subject);
    return !!v && !!pc && v.surfaceAllowed && pc.visible_to.includes(v.role);
  }

  /** The partners who would see `subject`'s on-my-way: users who may see them, minus themself. */
  partnersOf(subject: string): string[] {
    const people = new Set(this.deps.people.list().map((p) => p.key));
    return this.deps.viewers().filter((v) => v.user !== subject && people.has(v.user) && this.maySee(v.user, subject)).map((v) => v.user);
  }

  private row(key: string): PersonLive | null { return this.deps.people.live().find((x) => x.key === key) ?? null; }

  private nameOf(key: string): string { return firstName(this.deps.people.list().find((p) => p.key === key)?.name ?? key); }

  /** Where an episode is going, as a place-shaped target, or null when it cannot be known now. */
  private target(e: Pick<EpisodeRow, 'dest_kind' | 'dest_id'>): Pick<Place, 'lat' | 'lon' | 'radius_m'> | null {
    if (e.dest_kind === 'place') {
      const p = this.deps.people.places().find((x) => x.id === e.dest_id);
      return p ? { lat: p.lat, lon: p.lon, radius_m: p.radius_m } : null;
    }
    const r = this.row(e.dest_id);
    if (!r || r.lat == null || r.lon == null || r.stale || r.paused) return null;
    return { lat: r.lat, lon: r.lon, radius_m: ARRIVE_M };
  }

  private destLabel(e: Pick<EpisodeRow, 'dest_kind' | 'dest_id'>): string {
    if (e.dest_kind === 'place') return this.deps.people.places().find((x) => x.id === e.dest_id)?.name ?? 'Home';
    return this.nameOf(e.dest_id);
  }

  /** The numbers for one episode now. Pure apart from reading the stores. */
  stateFor(e: Pick<EpisodeRow, 'subject' | 'dest_kind' | 'dest_id'>, now = this.now()): LiveState {
    const r = this.row(e.subject);
    const fixes = this.deps.people.track(e.subject, now - HEADING_HOME.windowMs, now + 60_000, 500).track;
    const newest = fixes.reduce<TrackPoint | null>((a, p) => (!a || p.ts > a.ts ? p : a), null);
    const lastMs = newest?.ts ?? r?.last_ms ?? null;
    if (lastMs == null || now - lastMs > this.cfg.staleMs) {
      return { phase: 'stale', eta_min: null, speed_mph: null, dist_mi: null, updated_ms: lastMs };
    }
    const t = this.target(e);
    if (!t || !newest) return { phase: 'driving', eta_min: null, speed_mph: null, dist_mi: null, updated_ms: lastMs };
    const edge = Math.max(0, haversineM(newest.lat, newest.lon, t.lat, t.lon) - t.radius_m);
    if (edge <= 0) return { phase: 'arrived', eta_min: 0, speed_mph: null, dist_mi: 0, updated_ms: lastMs };
    const res = etaTo(fixes, t, now, HEADING_HOME);
    const dist_mi = Math.round((edge / 1609.344) * 10) / 10;
    if (!res.ok) return { phase: 'driving', eta_min: null, speed_mph: null, dist_mi, updated_ms: lastMs };
    return {
      phase: 'driving', eta_min: Math.max(1, Math.round(res.eta_ms / 60_000)),
      speed_mph: Math.round(res.speed_mps * MPS_TO_MPH), dist_mi, updated_ms: res.newest_ms,
    };
  }

  /** For the glance and Siri: the subject's open ETA as a viewer would see it, or an inferred heading-home. */
  glanceEta(viewer: string, subject: string, now = this.now()): GlanceEta | null {
    const ep = this.open({ subject }).find((e) => e.kind === 'omw' && e.viewer === viewer) ?? this.open({ subject }).find((e) => e.kind === 'omw');
    if (ep) {
      const s = this.stateFor(ep, now);
      if (s.phase !== 'driving' || s.updated_ms == null) return null;
      return { eta_min: s.eta_min, speed_mph: s.speed_mph, updated_ms: s.updated_ms, to: this.destLabel(ep), shared: true };
    }
    const home = homeOf(this.deps.people.places());
    if (!home) return null;
    const r = this.row(subject);
    if (!r || r.state === 'home' || r.paused) return null;
    const res = etaTo(this.deps.people.track(subject, now - HEADING_HOME.windowMs, now + 60_000, 500).track, home, now, HEADING_HOME);
    if (!res.ok) return null;
    return { eta_min: Math.max(1, Math.round(res.eta_ms / 60_000)), speed_mph: Math.round(res.speed_mps * MPS_TO_MPH), updated_ms: res.newest_ms, to: home.name, shared: false };
  }

  // ------------------------------------------------------------- loop ---
  start(tickMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.db.close();
  }

  /** The clock alone moves things: staleness and the 2 h limit need no new fix. */
  async tick(): Promise<void> {
    const subjects = new Set([...this.open().map((e) => e.subject), ...this.optedSubjects()]);
    for (const s of subjects) await this.observe(s);
  }

  private optedSubjects(): string[] {
    return (this.db.prepare('SELECT DISTINCT person FROM live_optin').all() as Array<{ person: string }>).map((r) => r.person);
  }

  /** Evaluate one subject now. Safe on every stored point. */
  async observe(subject: string): Promise<void> {
    if (this.busy.has(subject)) return;
    this.busy.add(subject);
    try {
      const now = this.now();
      let paused = true;
      try { paused = this.deps.people.isPaused(subject); } catch { /* cannot tell: treat as paused */ }
      for (const e of this.open({ subject })) {
        if (paused) { await this.end(e, 'paused', null); continue; }
        if (!this.maySee(e.viewer, subject)) { await this.end(e, 'not_allowed', null); continue; }
        if (now - e.started_ms >= this.cfg.maxMs) { await this.end(e, 'timeout', null); continue; }
        const s = this.stateFor(e, now);
        if (s.phase === 'arrived') { await this.end(e, 'arrived', s); continue; }
        await this.update(e, s, now);
      }
      if (!paused) await this.maybeStartHeadingHome(subject, now);
    } finally {
      this.busy.delete(subject);
    }
  }

  private async maybeStartHeadingHome(subject: string, now: number): Promise<void> {
    const viewers = (this.db.prepare('SELECT viewer FROM live_optin WHERE person=?').all(subject) as Array<{ viewer: string }>).map((r) => r.viewer)
      .filter((v) => v !== subject && this.maySee(v, subject));
    if (viewers.length === 0) return;
    const r = this.row(subject);
    const home = homeOf(this.deps.people.places());
    if (!r || !home || r.state === 'home' || r.stale) { this.approach.delete(subject); return; }
    const trip = `home:${r.since_ms ?? 0}`;
    const res = etaTo(this.deps.people.track(subject, now - HEADING_HOME.windowMs, now + 60_000, 500).track, home, now, HEADING_HOME);
    if (!res.ok) { this.approach.delete(subject); return; }
    // The same verdict on two different newest fixes, same away stretch.
    const seen = this.approach.get(subject);
    if (!seen || seen.trip !== trip) { this.approach.set(subject, { trip, fix: res.newest_ms }); return; }
    if (seen.fix === res.newest_ms) return;
    const open = this.open({ subject });
    for (const viewer of viewers) {
      if (open.some((e) => e.viewer === viewer)) continue;
      const had = this.db.prepare('SELECT 1 FROM live_episodes WHERE subject=? AND viewer=? AND trip=? LIMIT 1').get(subject, viewer, trip);
      if (had) continue;
      await this.begin({ subject, viewer, kind: 'home', dest_kind: 'place', dest_id: home.id, trip }, now);
    }
  }

  // --------------------------------------------------------- on my way ---
  /**
   * Start sharing `subject`'s ETA to Home (`to` = 'home') or to a partner
   * (`to` = their key), with every partner who may see `subject`. Returns
   * per-partner results so the button can say exactly who will not see it.
   */
  async omwStart(subject: string, to: string): Promise<{ ok: true; to: string; partners: Array<{ user: string; ok: boolean; reason: string | null; episode: number }> } | { ok: false; status: number; error: string; reason: string }> {
    const now = this.now();
    if (!this.deps.people.list().some((p) => p.key === subject)) return { ok: false, status: 404, error: 'not_a_person', reason: 'You are not on the Map.' };
    if (this.deps.people.isPaused(subject)) return { ok: false, status: 409, error: 'paused', reason: 'Your location sharing is paused. Resume it first.' };
    const partners = this.partnersOf(subject);
    if (partners.length === 0) return { ok: false, status: 409, error: 'no_partner', reason: 'Nobody can see you on the Map to share with.' };
    let dest: { dest_kind: 'place' | 'person'; dest_id: string };
    if (to === 'home') {
      const home = homeOf(this.deps.people.places());
      if (!home) return { ok: false, status: 409, error: 'no_home', reason: 'Casa has no Home place saved.' };
      dest = { dest_kind: 'place', dest_id: home.id };
    } else {
      // To a partner: they must be one of the people sharing it, and you must be able to see them.
      if (!partners.includes(to) || !this.maySee(subject, to)) return { ok: false, status: 404, error: 'not_found', reason: 'not found' };
      const r = this.row(to);
      if (!r || r.lat == null || r.stale || r.paused) return { ok: false, status: 409, error: 'no_target', reason: `Casa has no fresh location for ${this.nameOf(to)}, so it cannot work out an ETA to them.` };
      dest = { dest_kind: 'person', dest_id: to };
    }
    const r = this.row(subject);
    if (!r || r.last_ms == null || now - r.last_ms > this.cfg.staleMs) {
      return { ok: false, status: 409, error: 'stale', reason: 'Casa has no fresh location from your phone. Open CasaHub so it can report, then try again.' };
    }
    const trip = `omw:${now}`;
    const out: Array<{ user: string; ok: boolean; reason: string | null; episode: number }> = [];
    for (const viewer of partners) {
      for (const e of this.open({ subject }).filter((x) => x.viewer === viewer)) await this.end(e, 'superseded', null);
      const ep = await this.begin({ subject, viewer, kind: 'omw', ...dest, trip }, now);
      out.push({ user: viewer, ok: ep.start_sent > 0, reason: ep.start_error, episode: ep.id });
    }
    return { ok: true, to: this.destLabel(dest), partners: out };
  }

  async omwStop(subject: string): Promise<number> {
    const open = this.open({ subject }).filter((e) => e.kind === 'omw');
    for (const e of open) await this.end(e, 'stopped', null);
    return open.length;
  }

  // ------------------------------------------------------------ APNs ----
  private async begin(e: Omit<EpisodeRow, 'id' | 'started_ms' | 'ended_ms' | 'end_reason' | 'last_push_ms' | 'last_state' | 'start_sent' | 'start_error'>, now: number): Promise<EpisodeRow> {
    const id = Number(this.db.prepare(`INSERT INTO live_episodes (subject,viewer,kind,dest_kind,dest_id,trip,started_ms) VALUES (?,?,?,?,?,?,?)`)
      .run(e.subject, e.viewer, e.kind, e.dest_kind, e.dest_id, e.trip, now).lastInsertRowid);
    const s = this.stateFor(e, now);
    const name = this.nameOf(e.subject);
    const to = this.destLabel(e);
    const payload = {
      aps: {
        timestamp: Math.floor(now / 1000),
        event: 'start',
        'content-state': s,
        'attributes-type': 'CasaTripAttributes',
        attributes: { episode: id, subject: e.subject, name, to, shared: e.kind === 'omw' },
        alert: { title: e.kind === 'omw' ? `${name} is on the way to ${to}` : `${name} is heading home`, body: s.eta_min != null ? `~${s.eta_min} min` : 'Live on your Lock Screen' },
        'stale-date': Math.floor(((s.updated_ms ?? now) + this.cfg.staleMs) / 1000),
        'relevance-score': 100,
      },
    };
    const tokens = this.startTokens(e.viewer);
    let res: SendSummary;
    if (!this.deps.push.configured()) res = { sent: 0, failed: 1, pruned: 0, errors: ['APNs is not configured'] };
    else if (tokens.length === 0) res = { sent: 0, failed: 1, pruned: 0, errors: [`no Live Activity token from ${e.viewer}'s phone (needs CasaHub 1.0.2 on iOS 17.2 or later, opened once)`] };
    else res = await this.sendAll(tokens, payload, 10, (t) => { this.db.prepare('DELETE FROM live_start_tokens WHERE token=?').run(t); });
    const err = res.sent > 0 ? null : res.errors.join('; ') || 'not delivered';
    this.db.prepare('UPDATE live_episodes SET start_sent=?, start_error=?, last_push_ms=?, last_state=? WHERE id=?').run(res.sent, err, now, JSON.stringify(s), id);
    if (res.sent > 0) this.counts.started += 1;
    else { this.counts.failed += 1; this.last_error = err; this.deps.log(`live: start ${e.kind} ${e.subject}→${e.viewer} not delivered: ${err}`); }
    return this.episode(id)!;
  }

  private async update(e: EpisodeRow, s: LiveState, now: number): Promise<void> {
    const prev = e.last_state ? (JSON.parse(e.last_state) as LiveState) : null;
    const same = prev && prev.phase === s.phase && prev.eta_min === s.eta_min && prev.speed_mph === s.speed_mph && prev.dist_mi === s.dist_mi;
    if (same) return;
    // Entering `stale` is told at once; routine number changes are rate-limited.
    const urgent = !prev || prev.phase !== s.phase;
    if (!urgent && e.last_push_ms != null && now - e.last_push_ms < this.cfg.minUpdateMs) return;
    const tokens = this.updateTokens(e.id);
    this.db.prepare('UPDATE live_episodes SET last_push_ms=?, last_state=? WHERE id=?').run(now, JSON.stringify(s), e.id);
    if (tokens.length === 0) return; // the phone has not reported its activity token yet
    const payload = {
      aps: {
        timestamp: Math.floor(now / 1000), event: 'update', 'content-state': s,
        'stale-date': Math.floor(((s.updated_ms ?? now) + this.cfg.staleMs) / 1000),
      },
    };
    const res = await this.sendAll(tokens, payload, urgent ? 10 : 5, (t) => { this.db.prepare('DELETE FROM live_update_tokens WHERE token=?').run(t); });
    this.counts.updates += res.sent;
    if (res.failed) { this.counts.failed += res.failed; this.last_error = res.errors.join('; '); }
  }

  async end(e: EpisodeRow, reason: string, s: LiveState | null): Promise<void> {
    const now = this.now();
    const prev = e.last_state ? (JSON.parse(e.last_state) as LiveState) : null;
    const final: LiveState = s ?? { phase: 'ended', eta_min: null, speed_mph: null, dist_mi: null, updated_ms: prev?.updated_ms ?? null };
    final.phase = reason === 'arrived' ? 'arrived' : 'ended';
    final.reason = reason;
    this.db.prepare('UPDATE live_episodes SET ended_ms=?, end_reason=?, last_state=? WHERE id=? AND ended_ms IS NULL').run(now, reason, JSON.stringify(final), e.id);
    this.counts.ended += 1;
    const tokens = this.updateTokens(e.id);
    if (tokens.length > 0) {
      const payload = { aps: { timestamp: Math.floor(now / 1000), event: 'end', 'content-state': final, 'dismissal-date': Math.floor((now + this.cfg.dismissMs) / 1000) } };
      const res = await this.sendAll(tokens, payload, 10, () => {});
      if (res.failed) { this.counts.failed += res.failed; this.last_error = res.errors.join('; '); }
    }
    this.db.prepare('DELETE FROM live_update_tokens WHERE episode=?').run(e.id);
  }

  private async sendAll(tokens: string[], payload: unknown, priority: 5 | 10, prune: (t: string) => void): Promise<SendSummary> {
    const out: SendSummary = { sent: 0, failed: 0, pruned: 0, errors: [] };
    if (!this.deps.push.configured()) { out.failed = tokens.length || 1; out.errors.push('APNs is not configured'); return out; }
    for (const t of tokens) {
      try {
        const r = await this.deps.push.sendLive(t, payload, priority);
        if (r.status < 400) { out.sent += 1; continue; }
        let reason = '';
        try { reason = String((JSON.parse(r.body) as { reason?: unknown }).reason ?? ''); } catch { /* not JSON */ }
        if ((r.status === 400 && reason === 'BadDeviceToken') || r.status === 410) { prune(t); out.pruned += 1; this.counts.pruned += 1; continue; }
        out.failed += 1; out.errors.push(`APNs ${r.status} for token ${t.slice(0, 8)}…: ${r.body.slice(0, 120)}`);
      } catch (err) {
        out.failed += 1; out.errors.push((err as Error).message.slice(0, 160));
      }
    }
    if (out.sent === 0 && out.failed === 0 && out.pruned > 0) { out.failed = 1; out.errors.push('every Live Activity token was dead and has been removed; open CasaHub to register again'); }
    return out;
  }

  stats(): Record<string, unknown> {
    return { ...this.counts, open: this.open().length, last_error: this.last_error };
  }
}
