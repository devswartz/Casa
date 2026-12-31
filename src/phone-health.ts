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

/**
 * TELL THE PERSON THEIR OWN PHONE WENT SILENT (2026-12-07; investigation
 * docs/investigations/devon-ha-tracker-unavailable-2026-12-07.md). Devon's
 * collector stopped for ~34 h and nobody was told: the evidence-based
 * "offline" alert above can never fire for a build that sends no heartbeat
 * ("unknown: app needs update", fail closed), and it only ever goes to the
 * OTHER people, never to the owner of the phone, who is the one who can fix it.
 *
 * This one is deliberately simpler: no probes, no evidence beyond silence.
 * After SELF_SILENT_MS without any contact from casa's collector, the person
 * gets ONE push ("Casa hasn't heard from your phone since 9:05 AM. Open
 * CasaHub to fix it."), then at most one reminder per selfRemindMs while the
 * same silence lasts. A phone parked at a saved place (held) is quiet by
 * design overnight (6-10 h measured, see HELD_MAX_MS in src/people.ts), so
 * while held it waits for the map's own held fuse (12 h): the moment the map
 * greys the person out is the moment they are told, never routinely at night.
 */
export const SELF_SILENT_MS = 3 * HOUR;

/*
 * KEEPING A PARKED PHONE CURRENT (Devon, 2026-12-11: "I can't have location
 * appearing as stale." / "It needs to keep up.").
 *
 * A phone held at a place sends nothing on its own: the collector throttles at
 * rest and only an exit geofence wakes it. Vida's phone sat at Wolffs for 14 h
 * with no new fix and (on a pre-1.0.2 build) no contact for 9 h overnight, and
 * the map called her stale while the phone was fine.
 *
 * So while someone is held, Casa ASKS instead of waiting: a KEEP-UP check-in
 * (the same silent push as the liveness probe) every KEEP_UP_MS. The answer is
 * a contact carrying the phone's health envelope, and a contact while held
 * from a phone whose own report says Always, precise, geofences up is a
 * CONFIRMATION: the place's exit geofence (or the armed departure circle) is
 * live and has not fired, so the person is still there. That time is kept as
 * `last_confirm_ms` and shown as "Still there at 9:40 AM".
 *
 * NOT EVIDENCE OF ANYTHING WHEN UNANSWERED. iOS may withhold background
 * pushes (budget, Low Power Mode), so a keep-up never counts towards
 * "offline": it is not `pending`. After KEEP_UP_UNANSWERED unanswered keep-ups
 * it stops until the phone is heard from again, leaving iOS's push budget to
 * the sparse scheduled probes, which still decide "offline" exactly as before.
 *
 * Power: every KEEP_UP_SAVING_MS instead when the last report said Low Power
 * Mode, background refresh off, or battery at/below KEEP_UP_LOW_BATTERY and
 * not charging. At most keepUpDayMax a day.
 *
 * What it can NOT do with the 1.0.2 app: bring new coordinates. The app's
 * check-in answer is an events-only batch (it re-arms the geofences, it does
 * not take a fix). The confirmation is the geofence's word, not a new fix;
 * a check-in that also captures one fix needs a native change (docs/heartbeat.md).
 */
export const KEEP_UP_MS = 20 * MIN;
export const KEEP_UP_SAVING_MS = 60 * MIN;
export const KEEP_UP_LOW_BATTERY = 20;
export const KEEP_UP_UNANSWERED = 2;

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
  /**
   * "Your phone has gone silent", told to the PERSON THEMSELF: after this
   * much silence from casa's own collector... (see `selfSilentDue`).
   */
  selfSilentMs: number;
  /** ...but while the last fix is held at a saved place / armed stop, not before this (the map's held fuse). */
  selfHeldMs: number;
  /** At most one reminder per this, per silence. */
  selfRemindMs: number;
  /** Keep-up check-in cadence while held (0 = off). See KEEP_UP_MS. */
  keepUpMs: number;
  /** ...while the phone is saving power (Low Power Mode, BAR off, low battery). */
  keepUpSavingMs: number;
  /** Keep-ups per person per rolling day. */
  keepUpDayMax: number;
  /** Battery % at or below which (not charging) the saving cadence applies. */
  keepUpLowBattery: number;
  /** Unanswered keep-ups after which they stop until the next contact. */
  keepUpUnanswered: number;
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
  selfSilentMs: SELF_SILENT_MS,
  selfHeldMs: 12 * HOUR,
  selfRemindMs: 24 * HOUR,
  keepUpMs: KEEP_UP_MS,
  keepUpSavingMs: KEEP_UP_SAVING_MS,
  keepUpDayMax: 80,
  keepUpLowBattery: KEEP_UP_LOW_BATTERY,
  keepUpUnanswered: KEEP_UP_UNANSWERED,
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
  /** Keep-up check-ins sent since the last contact (never evidence; see KEEP_UP_MS). */
  keep_pending: number;
  /** Newest keep-up sent. */
  last_keep_ms: number | null;
  /** Keep-ups in the rolling day, newest first (ms). */
  keep_day: number[];
  /**
   * Newest CONFIRMATION: a contact while held from a phone whose report does
   * not contradict the hold (Always, precise, geofences up). See KEEP_UP_MS.
   */
  last_confirm_ms: number | null;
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

/** Does this report leave the hold vouched for? Always, precise, geofences up. Null fields (unknown) do not contradict. */
export function reportVouches(h: HealthReport | null): boolean {
  if (!h || h.heartbeat === null) return false;
  if (h.authorization !== null && !ALWAYS.has(h.authorization)) return false;
  return h.precise !== false && h.geofences !== false;
}

/** Is the phone saving power by its last report? (Keep-ups then slow down.) */
export function savingPower(h: HealthReport | null, cfg: PhoneHealthCfg): boolean {
  if (!h) return false;
  if (h.low_power === true) return true;
  if (h.background_refresh != null && h.background_refresh !== 'available') return true;
  const charging = h.battery_state === 'charging' || h.battery_state === 'full';
  return h.battery_level !== null && h.battery_level <= cfg.keepUpLowBattery && !charging;
}

/**
 * Pure: is a KEEP-UP check-in due now? Only for a held person on a build that
 * answers, whose last report vouches for the hold, with no fresh fix, when the
 * newest confirmation (or fix) is older than the cadence and no probe of any
 * kind went out within it. Stops after `keepUpUnanswered` unanswered keep-ups
 * until the phone is heard from (they are not evidence; see KEEP_UP_MS).
 */
export function keepUpDue(i: JudgeInput, held: boolean): boolean {
  const { cfg, probe: p, now } = i;
  if (cfg.keepUpMs <= 0 || !held) return false;
  if (!i.casa || i.paused || i.probe_blocked) return false;
  if (!reportVouches(i.health)) return false;
  if (p.pending > 0) return false; // the sparse probe owns a silence it is already judging
  if (p.keep_pending >= cfg.keepUpUnanswered) return false;
  if (p.keep_day.filter((t) => now - t < 24 * HOUR).length >= cfg.keepUpDayMax) return false;
  const gap = savingPower(i.health, cfg) ? Math.max(cfg.keepUpMs, cfg.keepUpSavingMs) : cfg.keepUpMs;
  const known = Math.max(p.last_confirm_ms ?? -Infinity, i.last_fix_ms ?? -Infinity);
  if (Number.isFinite(known) && now - known < gap) return false;
  if (p.last_sent_ms !== null && now - p.last_sent_ms < gap) return false;
  return true;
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
  /** Users never told any of this, whatever their switches say (env.phoneAlertsNever). */
  never?: ReadonlySet<string>;
  quietOf: (viewer: string) => Quiet | null;
  log: (m: string) => void;
  now?: () => number;
}

/**
 * Pure: is the "your phone is silent" push owed now? `told` is the last time
 * it was sent for THIS silence (same last contact), or null.
 */
export function selfSilentDue(i: {
  now: number; casa: boolean; paused: boolean; held: boolean;
  last_contact_ms: number | null; last_fix_ms: number | null; told_ms: number | null; cfg: PhoneHealthCfg;
}): boolean {
  if (!i.casa || i.paused) return false;
  const heard = Math.max(i.last_contact_ms ?? -Infinity, i.last_fix_ms ?? -Infinity);
  if (!Number.isFinite(heard)) return false; // never set up: nothing went silent
  const silence = i.now - heard;
  const need = i.held ? Math.max(i.cfg.selfSilentMs, i.cfg.selfHeldMs) : i.cfg.selfSilentMs;
  if (silence <= need) return false;
  return i.told_ms === null || i.now - i.told_ms >= i.cfg.selfRemindMs;
}

const firstName = (n: string) => String(n ?? '').trim().split(/\s+/)[0] || String(n ?? '');

export class PhoneHealth {
  private db: Database.Database;
  readonly cfg: PhoneHealthCfg;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sending = new Set<string>();
  readonly counts = { probes_sent: 0, probes_failed: 0, probes_answered: 0, keepups_sent: 0, keepups_answered: 0, alerts_sent: 0, alerts_would_send: 0, alerts_failed: 0, alerts_deferred: 0, back_sent: 0, self_sent: 0 };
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
      -- "Casa hasn't heard from your phone", told to the person themself.
      -- One row per person: the silence (last contact ms) it was told for,
      -- and when it was last told. A new contact makes a new silence.
      CREATE TABLE IF NOT EXISTS phone_silent_told (
        person TEXT PRIMARY KEY, silence_ms INTEGER NOT NULL, told_ms INTEGER NOT NULL
      );
    `);
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private clock = (ms: number): string =>
    new Intl.DateTimeFormat('en-US', { timeZone: this.deps.tz, hour: 'numeric', minute: '2-digit' }).format(new Date(ms));

  /** "9:05 AM" today, "yesterday at 9:05 AM", "Saturday at 9:05 AM", "Nov 28 at 9:05 AM". */
  sinceWord(ms: number, now = this.now()): string {
    const day = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: this.deps.tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
    const days = Math.round((Date.parse(day(now)) - Date.parse(day(ms))) / (24 * HOUR));
    const t = this.clock(ms);
    if (days <= 0) return t;
    if (days === 1) return `yesterday at ${t}`;
    const fmt: Intl.DateTimeFormatOptions = days < 7 ? { timeZone: this.deps.tz, weekday: 'long' } : { timeZone: this.deps.tz, month: 'short', day: 'numeric' };
    return `${new Intl.DateTimeFormat('en-US', fmt).format(new Date(ms))} at ${t}`;
  }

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
    const blank: ProbeState = { pending: 0, last_sched_ms: null, last_sent_ms: null, last_ref: null, last_answer_ms: null, last_checkin_ms: null, last_error: null, day: [],
      keep_pending: 0, last_keep_ms: null, keep_day: [], last_confirm_ms: null };
    if (!r) return blank;
    try { return { ...blank, ...(JSON.parse(r.state) as Partial<ProbeState>) }; } catch { return blank; }
  }

  private saveProbe(person: string, p: ProbeState): void {
    const now = this.now();
    p.day = p.day.filter((t) => now - t < 24 * HOUR).slice(0, 50);
    p.keep_day = p.keep_day.filter((t) => now - t < 24 * HOUR).slice(0, 200);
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
      let dirty = false;
      if (p.pending > 0 || checkins.length > 0 || p.keep_pending > 0) {
        if (p.last_sent_ms !== null) { p.last_answer_ms = nowMs; this.counts.probes_answered += p.pending > 0 ? 1 : 0; }
        if (checkins.length > 0) p.last_checkin_ms = nowMs;
        if (p.keep_pending > 0) this.counts.keepups_answered += 1;
        p.pending = 0;
        p.last_sched_ms = null;
        p.keep_pending = 0;
        dirty = true;
      }
      /* CONFIRMATION: heard from while held, and the phone's own newest report
         says the geofence that would break the hold is live. Read AFTER the
         batch's points and events are stored (routes.ts), so an exit edge or a
         new fix in the same batch has already ended the hold. */
      if (this.confirms(person)) { p.last_confirm_ms = nowMs; dirty = true; }
      if (dirty) this.saveProbe(person, p);
    } catch (err) {
      this.deps.log(`phone-health: contact for ${person} not recorded: ${(err as Error).message}`);
    }
  }

  /** Would a contact right now confirm `person` still at their held place? */
  private confirms(person: string): boolean {
    const pc = this.deps.people.list().find((x) => x.key === person);
    if (!pc || pc.collector !== 'casa') return false;
    try { if (this.deps.people.isPaused(person)) return false; } catch { return false; }
    const pr = this.deps.people.presence(person, 'casa:ios');
    return pr?.held === true && reportVouches(this.healthOf(person));
  }

  /**
   * The newest confirmation for `person` (epoch ms), or null. Only while the
   * hold still stands: once the phone reports leaving, an old confirmation
   * says nothing. People.one() reads this (setConfirmSource) for
   * `confirmed_ms`.
   */
  confirmedAt(person: string): number | null {
    try {
      const c = this.probeOf(person).last_confirm_ms;
      if (c === null) return null;
      const pr = this.deps.people.presence(person, 'casa:ios');
      if (!pr?.held || c < pr.fix_ts) return null;
      return Math.min(c, this.now());
    } catch { return null; }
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
  private async sendProbe(person: string, scheduled: boolean, keep = false): Promise<boolean> {
    if (this.sending.has(person)) return false;
    this.sending.add(person);
    try {
      const ref = (keep ? 'k-' : '') + randomUUID().slice(0, 12);
      const payload = { aps: { 'content-available': 1 }, casa: { kind: 'checkin', ref } };
      const res = await this.deps.push.sendToUser(person, payload, { pushType: 'background', priority: 5 });
      const now = this.now();
      const p = this.probeOf(person);
      if (keep) p.keep_day.unshift(now); else p.day.unshift(now);
      if (res.sent > 0) {
        p.last_sent_ms = now; p.last_ref = ref; p.last_error = null;
        if (scheduled) { p.pending += 1; p.last_sched_ms = now; }
        if (keep) { p.keep_pending += 1; p.last_keep_ms = now; this.counts.keepups_sent += 1; }
        else this.counts.probes_sent += 1;
        this.deps.log(`phone-health: ${keep ? 'keep-up' : scheduled ? 'scheduled' : 'on-demand'} probe to ${person} (pending ${p.pending}${keep ? `, keep-up ${p.keep_pending}` : ''})`);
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
  /** May this user be told about phones at all? False beats every switch, and hides them. */
  mayTell(viewer: string): boolean { return !this.deps.never?.has(viewer); }

  /** The one gate every push here passes: the offline alert, its "back online" and the person's own. */
  alertOn(viewer: string, person: string): boolean {
    if (!this.mayTell(viewer)) return false;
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

  /**
   * "Casa hasn't heard from your phone since …", to the person themself (see
   * SELF_SILENT_MS). Honours their own switch for themself (phone_offline_pref
   * viewer = person, default on), quiet hours (deferred, not dropped) and the
   * alert mode. Settles the moment the phone is heard from.
   */
  private async selfSilent(pc: { key: string }, i: JudgeInput): Promise<void> {
    if (this.deps.mode === 'off') return;
    const heard = Math.max(i.last_contact_ms ?? -Infinity, i.last_fix_ms ?? -Infinity);
    const row = this.db.prepare('SELECT silence_ms, told_ms FROM phone_silent_told WHERE person=?').get(pc.key) as { silence_ms: number; told_ms: number } | undefined;
    const told = row && row.silence_ms === heard ? row.told_ms : null;
    if (!selfSilentDue({ ...i, told_ms: told })) return;
    if (!this.alertOn(pc.key, pc.key)) return;
    if (inQuiet(this.deps.quietOf(pc.key), this.minuteOfDay(i.now))) { this.counts.alerts_deferred += 1; return; }
    // Marked before the send: a failing APNs must not turn into a push a minute.
    this.db.prepare('INSERT INTO phone_silent_told (person,silence_ms,told_ms) VALUES (?,?,?) ON CONFLICT(person) DO UPDATE SET silence_ms=excluded.silence_ms, told_ms=excluded.told_ms')
      .run(pc.key, heard, i.now);
    const title = `Casa hasn't heard from your phone since ${this.sinceWord(heard, i.now)}. Open CasaHub to fix it.`;
    if (this.deps.mode === 'dry-run') {
      this.counts.alerts_would_send += 1;
      this.deps.log(`phone-health DRY RUN: would push to ${pc.key}: "${title}"`);
      return;
    }
    const payload = { aps: { alert: { title }, sound: 'default', 'thread-id': `phone-self-${pc.key}` }, casa: { kind: 'phone_silent' }, casa_url: 'casa://map' };
    const r = await this.deps.push.sendToUser(pc.key, payload);
    if (r.sent > 0) { this.counts.self_sent += 1; this.deps.log(`phone-health: told ${pc.key} their phone is silent: "${title}"`); }
    else {
      this.counts.alerts_failed += 1;
      this.last_error = `${pc.key} (self): ${r.errors.join('; ') || 'no push device'}`.slice(0, 300);
      this.deps.log(`phone-health: silent-phone push to ${pc.key} FAILED: ${this.last_error}`);
    }
  }

  /** When the person was last told their own phone is silent (this silence), for health(). */
  private selfTold(person: string, heard: number | null): number | null {
    const row = this.db.prepare('SELECT silence_ms, told_ms FROM phone_silent_told WHERE person=?').get(person) as { silence_ms: number; told_ms: number } | undefined;
    return row && heard !== null && row.silence_ms === heard ? row.told_ms : null;
  }

  // ------------------------------------------------------------- loop ---
  async tick(): Promise<void> {
    for (const pc of this.deps.people.list()) {
      try {
        let i = this.input(pc.key);
        if (!i || !i.casa) continue;
        if (probeDue(i, i.held)) { await this.sendProbe(pc.key, true); i = this.input(pc.key)!; }
        else if (keepUpDue(i, i.held)) { await this.sendProbe(pc.key, false, true); i = this.input(pc.key)!; }
        await this.alerts(pc, judge(i), i.now);
        await this.selfSilent(pc, i);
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
        held: i.held, self_told_ms: this.selfTold(pc.key, Math.max(i.last_contact_ms ?? -Infinity, i.last_fix_ms ?? -Infinity)),
        last_checkin_ms: i.probe.last_checkin_ms, confirmed_ms: this.confirmedAt(pc.key),
        keep_up_due: keepUpDue(i, i.held), saving_power: savingPower(i.health, this.cfg),
        probe: { ...i.probe, day: i.probe.day.length, keep_day: i.probe.keep_day.length },
        health: i.health,
      };
    });
    return { mode: this.deps.mode, apns: this.deps.push.configured(), cfg: this.cfg, ...this.counts, last_error: this.last_error, people };
  }
}
