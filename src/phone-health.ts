/**
 * PHONE HEALTH: telling "resting normally" from "actually disconnected".
 *
 * A parked phone arms a departure geofence and goes silent, by design, for
 * battery. So "last update 3 h ago" alone cannot say whether the phone is
 * resting or whether location was turned off / the phone died. This module
 * decides that from EVIDENCE, and only from evidence. Full design:
 * docs/heartbeat.md.
 *
 * THREE INPUTS:
 *  1. HEALTH WITH EVERY CONTACT. New builds put `heartbeat`, authorization,
 *     precise, Low Power Mode, background refresh, battery, the armed
 *     geofence and the app version on every ingest batch's `device`
 *     envelope (src/collector.ts). The newest is persisted here, so a restart
 *     keeps it.
 *  2. A SPARSE LIVENESS PROBE. Only when a phone has been silent for hours:
 *     a silent APNs push (push type `background`, priority 5) that a new
 *     build answers with a `checkin` event. Backs off (3 h, 3 h, 6 h, 12 h
 *     while resting; 1 h, 1 h, 2 h… when not held), at most PROBE_DAY_MAX a
 *     day, never while paused, never to an old build (it cannot answer).
 *     Plus an on-demand probe when someone opens the Map, which does NOT
 *     count towards "offline" (iOS may throttle it; that is not evidence).
 *  3. THE STORE: last contact (`People.lastContact`), last fix, and whether
 *     silence is vouched for (`presence().held`).
 *
 * USER-FACING THERE ARE ONLY TWO LOOKS (Devon, 2026-12-04): normal, or
 * offline with one plain line ("Vida's phone is offline since 3:12 PM" /
 * "Vida's location is turned off"). Every technical state, cause and probe
 * result stays in `health()` (GET /api/v1/health) and the log.
 *
 * FAIL CLOSED. "Offline" needs one of:
 *  - the phone's own last report says location permission is not Always;
 *  - OFFLINE_PROBES scheduled probes sent since the last contact, the newest
 *    at least ANSWER_GRACE_MS old, and none answered (any contact counts).
 * An old build, APNs not configured, or no registered device can never be
 * declared offline by probes: it reads as normal here, and `health()` says
 * why ("unknown: app needs update", "probe not possible: …").
 */
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DeviceEnvelope } from './collector.js';
import { inQuiet, type AlertMode, type Quiet, type Viewer } from './place-alerts.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

export interface PhoneHealthCfg {
  /** A fix newer than this is live: nothing to judge. The house's stale fuse. */
  staleMs: number;
  /** First probe after this much silence while held (resting). */
  restProbeMs: number;
  /** First probe after this much silence while NOT held. */
  looseProbeMs: number;
  /** Backoff cap between scheduled probes. */
  probeMaxGapMs: number;
  /** A probe younger than this has not had its chance to be answered. */
  answerGraceMs: number;
  /** Unanswered scheduled probes needed before "offline". */
  offlineProbes: number;
  /** Probes (scheduled + on demand) per person per rolling day. */
  probeDayMax: number;
  /** On demand: only after this much silence, and this long since the last probe. */
  demandSilenceMs: number;
  demandGapMs: number;
}

export const PHONE_HEALTH_DEFAULTS: PhoneHealthCfg = {
  staleMs: 45 * MIN,
  restProbeMs: 3 * HOUR,
  looseProbeMs: 1 * HOUR,
  probeMaxGapMs: 12 * HOUR,
  answerGraceMs: 10 * MIN,
  offlineProbes: 2,
  probeDayMax: 10,
  demandSilenceMs: 30 * MIN,
  demandGapMs: 30 * MIN,
};

/** What the server keeps of the last health report. No coordinates. */
export interface HealthReport {
  at_ms: number;
  heartbeat: number | null;
  app_version: string | null;
  authorization: string | null;
  precise: boolean | null;
  low_power: boolean | null;
  background_refresh: string | null;
  battery_level: number | null;
  battery_state: string | null;
  departure: boolean | null;
  departure_radius: number | null;
  departure_armed_ms: number | null;
  geofences: boolean | null;
  /** First report (of an unbroken run) whose authorization was not Always. */
  auth_bad_since_ms?: number | null;
}

export interface ProbeState {
  /** Scheduled probes sent since the last contact. */
  pending: number;
  /** Newest scheduled probe sent since the last contact. */
  last_sched_ms: number | null;
  /** Newest probe of any kind. */
  last_sent_ms: number | null;
  last_ref: string | null;
  last_answer_ms: number | null;
  last_checkin_ms: number | null;
  last_error: string | null;
  /** Sends in the rolling day, newest first (ms). */
  day: number[];
}

/** Technical state, for /api/v1/health and logs only. */
export type ConnState =
  | 'n/a'          // not on casa's own collector (Home Assistant path)
  | 'paused'
  | 'live'         // fresh fix
  | 'resting'      // silent, but vouched for (held) and nothing says otherwise
  | 'quiet'        // silent, not yet evidence of anything
  | 'unknown'      // silent and the build cannot answer probes / probes impossible
  | 'location_off' // the phone said its permission is not Always
  | 'offline';     // probes unanswered

export interface Judgement {
  state: ConnState;
  /** Shown to people: only for location_off / offline. */
  offline: boolean;
  /** When the offline condition dates from (last contact, or the report). */
  since_ms: number | null;
  /** Technical reasons, worst first. Never shown on the Map. */
  reasons: string[];
  needs_update: boolean;
}

const ALWAYS = new Set(['always', 'authorizedAlways']);

export interface JudgeInput {
  now: number;
  casa: boolean;
  paused: boolean;
  last_fix_ms: number | null;
  last_contact_ms: number | null;
  held: boolean;
  health: HealthReport | null;
  probe: ProbeState;
  /** Why a probe cannot be sent right now, or null when it can. */
  probe_blocked: string | null;
  cfg: PhoneHealthCfg;
}

/** Pure. The one place the state is decided. */
export function judge(i: JudgeInput): Judgement {
  const r: string[] = [];
  const h = i.health;
  const needsUpdate = h === null || h.heartbeat === null;
  if (!i.casa) return { state: 'n/a', offline: false, since_ms: null, reasons: [], needs_update: false };
  if (i.paused) return { state: 'paused', offline: false, since_ms: null, reasons: [], needs_update: needsUpdate };

  // Technical notes from the latest report: never accusations on their own.
  if (h) {
    if (h.precise === false) r.push('precise location is off (iOS does not deliver geofences without it)');
    if (h.geofences === false) r.push('the geofence monitor is stood down');
    if (h.low_power === true) r.push('Low Power Mode is on (silent probes may be withheld)');
    if (h.background_refresh != null && h.background_refresh !== 'available') r.push(`background app refresh is ${h.background_refresh}`);
    if (h.departure === false) r.push('no departure geofence armed at the last report');
  }
  if (needsUpdate) r.push('unknown: app needs update (this build sends no health and cannot answer probes)');
  if (i.probe_blocked) r.push(`probe not possible: ${i.probe_blocked}`);

  const authBad = h !== null && h.authorization !== null && !ALWAYS.has(h.authorization);
  if (authBad) r.unshift(`location permission is ${h!.authorization}`);

  // A fresh fix is a fresh fix, whatever else is true (While Using with the app open).
  const fresh = i.last_fix_ms !== null && i.now - i.last_fix_ms <= i.cfg.staleMs;
  if (fresh) return { state: 'live', offline: false, since_ms: null, reasons: r, needs_update: needsUpdate };

  // Evidence 1: the phone itself said location is not Always.
  if (authBad) {
    return { state: 'location_off', offline: true, since_ms: h!.auth_bad_since_ms ?? h!.at_ms,
      reasons: r, needs_update: needsUpdate };
  }

  // Evidence 2: scheduled probes went unanswered (any contact since resets them).
  // Low Power Mode or Background App Refresh off at the last report: iOS may
  // withhold silent pushes, so an unanswered probe is weaker evidence. Two
  // more are needed (about a day while resting) rather than never deciding:
  // a dying phone is very often in Low Power Mode.
  const p = i.probe;
  const suppressed = h !== null && (h.low_power === true
    || (h.background_refresh != null && h.background_refresh !== 'available'));
  const need = i.cfg.offlineProbes + (suppressed ? 2 : 0);
  // (A newer probe past the Nth must not reopen the grace: once the Nth has
  // had its chance, it stays offline until the phone is heard from.)
  if (!needsUpdate && (p.pending > need || (p.pending === need
    && p.last_sched_ms !== null && i.now - p.last_sched_ms >= i.cfg.answerGraceMs))) {
    return { state: 'offline', offline: true, since_ms: i.last_contact_ms ?? i.last_fix_ms,
      reasons: [`${p.pending} check-in probes unanswered`, ...r], needs_update: false };
  }

  if (needsUpdate) return { state: 'unknown', offline: false, since_ms: null, reasons: r, needs_update: true };
  if (i.held) return { state: 'resting', offline: false, since_ms: null, reasons: r, needs_update: false };
  return { state: 'quiet', offline: false, since_ms: null, reasons: r, needs_update: false };
}

/**
 * Pure: is a scheduled probe due now? Silence counts from the last contact;
 * the gap after each unanswered probe doubles from the second one, capped.
 */
export function probeDue(i: JudgeInput, held: boolean): boolean {
  const { cfg, probe: p, now } = i;
  if (!i.casa || i.paused || i.probe_blocked) return false;
  if (i.health === null || i.health.heartbeat === null) return false;
  if (i.health.authorization !== null && !ALWAYS.has(i.health.authorization)) return false; // already known
  if (i.last_fix_ms !== null && now - i.last_fix_ms <= cfg.staleMs) return false;
  const base = held ? cfg.restProbeMs : cfg.looseProbeMs;
  const heard = Math.max(i.last_contact_ms ?? -Infinity, i.last_fix_ms ?? -Infinity);
  if (!Number.isFinite(heard)) return false;
  if (p.day.filter((t) => now - t < 24 * HOUR).length >= cfg.probeDayMax) return false;
  if (p.pending === 0) return now - heard >= base;
  const gap = Math.min(cfg.probeMaxGapMs, base * 2 ** Math.max(0, p.pending - 1));
  return p.last_sched_ms !== null && now - p.last_sched_ms >= gap;
}

/** The one plain line, or null. `clock` → "3:12 PM". */
export function offlineLine(first: string, j: Judgement, clock: (ms: number) => string): string | null {
  if (!j.offline) return null;
  if (j.state === 'location_off') return `${first}'s location is turned off`;
  return j.since_ms !== null ? `${first}'s phone is offline since ${clock(j.since_ms)}` : `${first}'s phone is offline`;
}

/** What the Map / glance get. Nothing technical. */
export interface Connection { offline: boolean; line: string | null; since_ms: number | null }

export interface PhoneHealthDeps {
  dataDir: string;
  tz: string;
  mode: AlertMode;
  cfg?: Partial<PhoneHealthCfg>;
  people: {
    list(): Array<{ key: string; name: string; visible_to: string[]; collector?: 'ha' | 'casa' | null }>;
    isPaused(person: string): boolean;
    lastContact(person: string): number | null;
    presence(person: string, source?: string): { fix_ts: number; held: boolean } | null;
  };
  push: {
    configured(): boolean;
    devicesFor(user: string): string[];
    sendToUser(user: string, payload: unknown, opts?: { pushType?: 'alert' | 'background'; priority?: 5 | 10 }): Promise<{ sent: number; failed: number; pruned: number; errors: string[] }>;
  };
  viewers: () => Viewer[];
  quietOf: (viewer: string) => Quiet | null;
  log: (m: string) => void;
  now?: () => number;
}

const firstName = (n: string) => String(n ?? '').trim().split(/\s+/)[0] || String(n ?? '');

export class PhoneHealth {
  private db: Database.Database;
  readonly cfg: PhoneHealthCfg;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sending = new Set<string>();
  readonly counts = { probes_sent: 0, probes_failed: 0, probes_answered: 0, alerts_sent: 0, alerts_would_send: 0, alerts_failed: 0, alerts_deferred: 0, back_sent: 0 };
  last_error: string | null = null;

  constructor(private readonly deps: PhoneHealthDeps) {
    this.cfg = { ...PHONE_HEALTH_DEFAULTS, ...(deps.cfg ?? {}) };
    this.db = new Database(join(deps.dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      -- The newest health report per person (docs/heartbeat.md). No coordinates.
      CREATE TABLE IF NOT EXISTS phone_health (
        person TEXT PRIMARY KEY, at_ms INTEGER NOT NULL, report TEXT NOT NULL
      );
      -- Probe bookkeeping per person. day = JSON array of send times.
      CREATE TABLE IF NOT EXISTS phone_probe (
        person TEXT PRIMARY KEY, state TEXT NOT NULL
      );
      -- The offline alert switch, per viewer per person. DEFAULT ON: a row is
      -- written only when a viewer turns it off (on = 0) or back on.
      CREATE TABLE IF NOT EXISTS phone_offline_pref (
        viewer TEXT NOT NULL, person TEXT NOT NULL, on_ INTEGER NOT NULL,
        PRIMARY KEY (viewer, person)
      );
      -- Once per episode (episode = last contact ms when it went offline).
      -- sent: 1 told, 2 settled (back told or not owed).
      CREATE TABLE IF NOT EXISTS phone_offline_fired (
        person TEXT NOT NULL, episode TEXT NOT NULL, viewer TEXT NOT NULL,
        sent INTEGER NOT NULL, at_ms INTEGER NOT NULL,
        PRIMARY KEY (person, episode, viewer)
      );
    `);
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private clock = (ms: number): string =>
    new Intl.DateTimeFormat('en-US', { timeZone: this.deps.tz, hour: 'numeric', minute: '2-digit' }).format(new Date(ms));

  private minuteOfDay(ms: number): number {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: this.deps.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
    return Number(parts.find((p) => p.type === 'hour')?.value ?? 0) * 60 + Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  }

  // ------------------------------------------------------------ store ---
  healthOf(person: string): HealthReport | null {
    const r = this.db.prepare('SELECT report FROM phone_health WHERE person=?').get(person) as { report: string } | undefined;
    if (!r) return null;
    try { return JSON.parse(r.report) as HealthReport; } catch { return null; }
  }

  probeOf(person: string): ProbeState {
    const r = this.db.prepare('SELECT state FROM phone_probe WHERE person=?').get(person) as { state: string } | undefined;
    const blank: ProbeState = { pending: 0, last_sched_ms: null, last_sent_ms: null, last_ref: null, last_answer_ms: null, last_checkin_ms: null, last_error: null, day: [] };
    if (!r) return blank;
    try { return { ...blank, ...(JSON.parse(r.state) as Partial<ProbeState>) }; } catch { return blank; }
  }

  private saveProbe(person: string, p: ProbeState): void {
    const now = this.now();
    p.day = p.day.filter((t) => now - t < 24 * HOUR).slice(0, 50);
    this.db.prepare('INSERT INTO phone_probe (person,state) VALUES (?,?) ON CONFLICT(person) DO UPDATE SET state=excluded.state')
      .run(person, JSON.stringify(p));
  }

  /**
   * The phone was heard from (called by the ingest route after the points).
   * Any contact answers every outstanding probe. A null envelope (the HA path,
   * or a batch without one) changes no health. Never throws.
   */
  noteContact(person: string, env: DeviceEnvelope | null, checkins: Array<{ ref: string | null }>, nowMs = this.now()): void {
    try {
      if (env) {
        const rep: HealthReport = {
          at_ms: nowMs, heartbeat: env.heartbeat, app_version: env.app_version,
          authorization: env.authorization, precise: env.precise, low_power: env.low_power,
          background_refresh: env.background_refresh, battery_level: env.battery_level,
          battery_state: env.battery_state, departure: env.departure,
          departure_radius: env.departure_radius, departure_armed_ms: env.departure_armed_ms,
          geofences: env.geofences,
        };
        const bad = (a: string | null) => a !== null && !ALWAYS.has(a);
        const prev = this.healthOf(person);
        rep.auth_bad_since_ms = !bad(rep.authorization) ? null
          : prev && bad(prev.authorization) ? (prev.auth_bad_since_ms ?? prev.at_ms) : nowMs;
        this.db.prepare('INSERT INTO phone_health (person,at_ms,report) VALUES (?,?,?) ON CONFLICT(person) DO UPDATE SET at_ms=excluded.at_ms, report=excluded.report')
          .run(person, nowMs, JSON.stringify(rep));
      }
      const p = this.probeOf(person);
      if (p.pending > 0 || checkins.length > 0) {
        if (p.last_sent_ms !== null) { p.last_answer_ms = nowMs; this.counts.probes_answered += p.pending > 0 ? 1 : 0; }
        if (checkins.length > 0) p.last_checkin_ms = nowMs;
        p.pending = 0;
        p.last_sched_ms = null;
        this.saveProbe(person, p);
      }
    } catch (err) {
      this.deps.log(`phone-health: contact for ${person} not recorded: ${(err as Error).message}`);
    }
  }

  // ---------------------------------------------------------- judging ---
  private probeBlocked(person: string): string | null {
    if (!this.deps.push.configured()) return 'APNs is not configured';
    if (this.deps.push.devicesFor(person).length === 0) return 'no push device registered';
    return null;
  }

  private input(person: string): JudgeInput | null {
    const pc = this.deps.people.list().find((p) => p.key === person);
    if (!pc) return null;
    const now = this.now();
    const casa = pc.collector === 'casa';
    let paused = false;
    try { paused = this.deps.people.isPaused(person); } catch { paused = true; }
    const pr = casa ? this.deps.people.presence(person, 'casa:ios') : null;
    return {
      now, casa, paused,
      last_fix_ms: pr?.fix_ts ?? null,
      last_contact_ms: casa ? this.deps.people.lastContact(person) : null,
      held: pr?.held === true,
      health: casa ? this.healthOf(person) : null,
      probe: this.probeOf(person),
      probe_blocked: casa ? this.probeBlocked(person) : null,
      cfg: this.cfg,
    };
  }

  judgement(person: string): Judgement | null {
    const i = this.input(person);
    return i ? judge(i) : null;
  }

  /** For the Map and the glance: normal, or one plain line. */
  connection(person: string): Connection {
    const pc = this.deps.people.list().find((p) => p.key === person);
    const j = this.judgement(person);
    if (!pc || !j || !j.offline) return { offline: false, line: null, since_ms: null };
    return { offline: true, line: offlineLine(firstName(pc.name), j, this.clock), since_ms: j.since_ms };
  }

  // ----------------------------------------------------------- probes ---
  private async sendProbe(person: string, scheduled: boolean): Promise<boolean> {
    if (this.sending.has(person)) return false;
    this.sending.add(person);
    try {
      const ref = randomUUID().slice(0, 12);
      const payload = { aps: { 'content-available': 1 }, casa: { kind: 'checkin', ref } };
      const res = await this.deps.push.sendToUser(person, payload, { pushType: 'background', priority: 5 });
      const now = this.now();
      const p = this.probeOf(person);
      p.day.unshift(now);
      if (res.sent > 0) {
        p.last_sent_ms = now; p.last_ref = ref; p.last_error = null;
        if (scheduled) { p.pending += 1; p.last_sched_ms = now; }
        this.counts.probes_sent += 1;
        this.deps.log(`phone-health: ${scheduled ? 'scheduled' : 'on-demand'} probe to ${person} (pending ${p.pending})`);
      } else {
        p.last_error = res.errors.join('; ').slice(0, 200) || 'not sent';
        this.counts.probes_failed += 1;
        this.last_error = `${person}: ${p.last_error}`;
        this.deps.log(`phone-health: probe to ${person} FAILED: ${p.last_error}`);
      }
      this.saveProbe(person, p);
      return res.sent > 0;
    } catch (err) {
      this.last_error = `${person}: ${(err as Error).message}`;
      this.deps.log(`phone-health: probe to ${person} FAILED: ${(err as Error).message}`);
      return false;
    } finally {
      this.sending.delete(person);
    }
  }

  /** Someone opened the Map. Cheap to call on every load; rarely sends. */
  async demand(person: string): Promise<boolean> {
    const i = this.input(person);
    if (!i || !i.casa || i.paused || i.probe_blocked) return false;
    if (i.health === null || i.health.heartbeat === null) return false;
    const heard = Math.max(i.last_contact_ms ?? -Infinity, i.last_fix_ms ?? -Infinity);
    if (!Number.isFinite(heard) || i.now - heard < this.cfg.demandSilenceMs) return false;
    if (i.probe.last_sent_ms !== null && i.now - i.probe.last_sent_ms < this.cfg.demandGapMs) return false;
    if (i.probe.day.filter((t) => i.now - t < 24 * HOUR).length >= this.cfg.probeDayMax) return false;
    return this.sendProbe(person, false);
  }

  // ----------------------------------------------------------- alerts ---
  alertOn(viewer: string, person: string): boolean {
    const r = this.db.prepare('SELECT on_ FROM phone_offline_pref WHERE viewer=? AND person=?').get(viewer, person) as { on_: number } | undefined;
    return r ? r.on_ === 1 : true;
  }

  setAlert(viewer: string, person: string, on: boolean): void {
    this.db.prepare('INSERT INTO phone_offline_pref (viewer,person,on_) VALUES (?,?,?) ON CONFLICT(viewer,person) DO UPDATE SET on_=excluded.on_')
      .run(viewer, person, on ? 1 : 0);
  }

  /** Who may be told about `person` and wants it (default on), never the person. */
  private audience(pc: { key: string; visible_to: string[] }): Viewer[] {
    return this.deps.viewers().filter((v) => v.user !== pc.key && v.surfaceAllowed
      && pc.visible_to.includes(v.role) && this.alertOn(v.user, pc.key));
  }

  private async push(viewer: string, title: string, pc: { key: string }): Promise<string | null> {
    if (this.deps.mode === 'dry-run') {
      this.counts.alerts_would_send += 1;
      this.deps.log(`phone-health DRY RUN: would push to ${viewer}: "${title}"`);
      return null;
    }
    const payload = { aps: { alert: { title }, sound: 'default', 'thread-id': `phone-${pc.key}` }, casa_url: 'casa://map' };
    const r = await this.deps.push.sendToUser(viewer, payload);
    if (r.failed > 0) {
      this.counts.alerts_failed += 1;
      const msg = `${viewer}: ${r.errors.join('; ')}`.slice(0, 300);
      this.last_error = msg;
      this.deps.log(`phone-health: alert FAILED "${title}" → ${msg}`);
      return msg;
    }
    this.deps.log(`phone-health: sent "${title}" to ${viewer}`);
    return null;
  }

  /** Offline alert (once per episode, deferred through quiet hours) and its "back online". */
  private async alerts(pc: { key: string; name: string; visible_to: string[] }, j: Judgement, now: number): Promise<void> {
    if (this.deps.mode === 'off') return;
    const first = firstName(pc.name);
    const owed = this.db.prepare('SELECT episode, viewer FROM phone_offline_fired WHERE person=? AND sent=1').all(pc.key) as Array<{ episode: string; viewer: string }>;
    if (!j.offline) {
      for (const o of owed) {
        this.db.prepare('UPDATE phone_offline_fired SET sent=2 WHERE person=? AND episode=? AND viewer=?').run(pc.key, o.episode, o.viewer);
        // Paused is not "back": settle silently.
        if (j.state === 'paused' || !this.alertOn(o.viewer, pc.key)) continue;
        if (await this.push(o.viewer, `${first}'s phone is back online`, pc) === null) this.counts.back_sent += 1;
      }
      return;
    }
    const episode = `${j.state === 'location_off' ? 'loc' : 'off'}-${j.since_ms ?? 0}`;
    const mod = this.minuteOfDay(now);
    const title = j.state === 'location_off'
      ? `${first}'s location is turned off.`
      : `${first}'s phone has gone offline${j.since_ms !== null ? ` (last seen ${this.clock(j.since_ms)})` : ''}.`;
    for (const v of this.audience(pc)) {
      const done = this.db.prepare('SELECT 1 FROM phone_offline_fired WHERE person=? AND episode=? AND viewer=?').get(pc.key, episode, v.user);
      if (done) continue;
      // Quiet hours DEFER: not marked, so it is told when they end if still true.
      if (inQuiet(this.deps.quietOf(v.user), mod)) { this.counts.alerts_deferred += 1; continue; }
      this.db.prepare('INSERT OR IGNORE INTO phone_offline_fired (person,episode,viewer,sent,at_ms) VALUES (?,?,?,1,?)').run(pc.key, episode, v.user, now);
      if (await this.push(v.user, title, pc) === null) this.counts.alerts_sent += 1;
    }
  }

  // ------------------------------------------------------------- loop ---
  async tick(): Promise<void> {
    for (const pc of this.deps.people.list()) {
      try {
        let i = this.input(pc.key);
        if (!i || !i.casa) continue;
        if (probeDue(i, i.held)) { await this.sendProbe(pc.key, true); i = this.input(pc.key)!; }
        await this.alerts(pc, judge(i), i.now);
      } catch (err) {
        this.last_error = `${pc.key}: ${(err as Error).message}`;
        this.deps.log(`phone-health: tick for ${pc.key} failed: ${(err as Error).message}`);
      }
    }
    this.db.prepare('DELETE FROM phone_offline_fired WHERE sent=2 AND at_ms < ?').run(this.now() - 14 * 24 * HOUR);
  }

  start(tickMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.db.close();
  }

  /** Everything technical, for GET /api/v1/health and the Maintenance page. */
  health(): Record<string, unknown> {
    const people = this.deps.people.list().filter((p) => p.collector === 'casa').map((pc) => {
      const i = this.input(pc.key)!;
      const j = judge(i);
      return {
        person: pc.key, state: j.state, offline: j.offline, since_ms: j.since_ms, reasons: j.reasons,
        needs_update: j.needs_update, last_contact_ms: i.last_contact_ms, last_fix_ms: i.last_fix_ms,
        held: i.held, last_checkin_ms: i.probe.last_checkin_ms, probe: { ...i.probe, day: i.probe.day.length },
        health: i.health,
      };
    });
    return { mode: this.deps.mode, apns: this.deps.push.configured(), cfg: this.cfg, ...this.counts, last_error: this.last_error, people };
  }
}
