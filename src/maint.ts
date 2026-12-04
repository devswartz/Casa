/*
 * THE MAINTENANCE LAYER, Phase 0/1 core (docs/maintenance-layer.md).
 *
 * One ingest() for every path (HTTP, MQTT, in-process, legacy). Order is the
 * design's: the event is WRITTEN to data/maint.db first, then classified by
 * the kind registry (src/maint-kinds.ts) into a lane:
 *
 *   direct       push now through the existing APNs path (push.ts), one
 *                delivery row per person; a failure is retried (+30 s, +2 min,
 *                +10 min) and then becomes a `casa.push.failed` case, plus the
 *                break-glass channel for safety kinds. Never a quiet success.
 *   maintenance  grouped into ONE case per fingerprint (repeats count, a flap
 *                re-opens the same case, WAN collateral links to its parent).
 *   log          recorded, nothing else.
 *
 * tick() (every 15 s, no agent): settle timers, collateral grace, the LOCK
 * DEADLINE (§7.5: urgent push at 5 min house-empty/night, 15 min otherwise,
 * whatever the agent or kill switch is doing), heartbeat expectations (§8:
 * HA silent 15 min ⇒ urgent), delivery retries, the 07:30 morning summary and
 * retention.
 *
 * NOT BUILT HERE (later phases, by the doc's own boundaries): the agent wake
 * and runner `maint` profile (wake_at is recorded, nothing is woken), routines
 * and the action executor, holdDuring, Frigate image resolution, Devon's
 * approve/resolve/mute buttons. The tables for them exist (maint-store.ts).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { openMaintDb } from './maint-store.js';
import {
  type KindSpec, type Lane, type Severity, DEFAULTS, SEVERITIES, fingerprint, kindFamily, lookupKind,
  maxSev, recipientsFor, sevRank,
} from './maint-kinds.js';

export type MaintMode = 'live' | 'shadow' | 'off';
export type Via = 'http' | 'mqtt' | 'internal' | 'legacy';

export const LIMITS = {
  title: 80, body: 480, kind: 80, key: 120, entity: 120, source: 60, eventId: 120,
  payloadBytes: 4096, batch: 50, bodyBytes: 8192, ratePerMin: 120,
} as const;

/** Deadline windows (§7.5) and the rest of the clock. */
export const LOCK_DEADLINE_SHORT_MS = 5 * 60_000;
export const LOCK_DEADLINE_LONG_MS = 15 * 60_000;
export const COLLATERAL_GRACE_MS = 10 * 60_000;
export const RETRY_DELAYS_MS = [30_000, 120_000, 600_000];
export const FLAP_COUNT = 4;
export const FLAP_WINDOW_MS = 3_600_000;
export const HEARTBEAT_MISSES = 3;
export const URGENT_PER_CASE_MS = 6 * 3_600_000;
export const NORMAL_PER_DAY = 3;
export const TICK_MS = 15_000;

export interface MaintEvent {
  v: 1;
  event_id: string | null;
  source: string;
  kind: string;
  state: 'firing' | 'resolved' | 'info';
  severity: Severity;
  dedupe_key: string | null;
  entity: string | null;
  title: string;
  body: string | null;
  occurred_at: number | null;
  to: string[] | null;
  url: string | null;
  image: Record<string, unknown> | null;
  payload: string | null;
}

export interface IngestResult {
  event_id: string | null;
  id: number | null;
  lane: Lane | null;
  case_id?: number | null;
  outcome: string;
  detail?: string;
}

export interface PushLike {
  configured(): boolean;
  devicesFor(user: string): string[];
  sendToUser(user: string, payload: unknown): Promise<{ sent: number; failed: number; pruned: number; errors: string[] }>;
}

export interface MaintDeps {
  dataDir: string;
  push: PushLike;
  /** Household users (loadUsers()). */
  users: () => string[];
  /** Who maintenance escalations go to. Never anyone else (§7.2). */
  admin?: string;
  mode?: MaintMode;
  /** Per-kind direct-lane recipients (CASA_MAINT_RECIPIENTS). */
  recipients?: Record<string, string[]>;
  tz?: string;
  quietStart?: string;
  quietEnd?: string;
  /** Anyone in the household home right now? null = unknown (counts as NOT home, §7.5). */
  someoneHome?: () => boolean | null;
  /** HA companion app, kept as break-glass (Devon's decision 5). */
  breakGlass?: (title: string, body: string) => Promise<{ ok: boolean; detail: string }>;
  now?: () => number;
  log?: (m: string) => void;
}

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex');

/** `CASA_EVENT_TOKENS="source=sha256hex,source=sha256hex"`: only hashes on the box. */
export function parseEventTokens(raw: string | undefined): { tokens: Map<string, string>; problems: string[] } {
  const tokens = new Map<string, string>();
  const problems: string[] = [];
  for (const part of (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^([a-z0-9][a-z0-9_.:\-]{0,59})=([0-9a-f]{64})$/i.exec(part);
    if (!m) { problems.push(`CASA_EVENT_TOKENS: cannot read the entry for "${part.split('=')[0]}" (want source=<64 hex sha256>)`); continue; }
    tokens.set(m[1]!, m[2]!.toLowerCase());
  }
  return { tokens, problems };
}

/** The source a presented bearer belongs to, or null. Constant-time per entry. */
export function sourceForToken(presented: string, tokens: Map<string, string>): string | null {
  if (!presented || presented.length < 24) return null;
  const h = Buffer.from(sha256hex(presented), 'hex');
  let hit: string | null = null;
  for (const [src, hex] of tokens) {
    if (timingSafeEqual(h, Buffer.from(hex, 'hex')) && hit === null) hit = src;
  }
  return hit;
}

/** A token for `ct105-cron` may speak as `ct105-cron` or `ct105-cron:<job>`. */
export const sourceAllowed = (tokenSource: string, bodySource: string) =>
  bodySource === tokenSource || bodySource.startsWith(tokenSource + ':');

function urlAllowed(u: string): boolean {
  if (/[\u0000-\u001f\u007f]/.test(u) || u.length > 300) return false;
  if (/^casa:\/\/[A-Za-z0-9/_\-.?=&%#]*$/.test(u)) return true;
  return /^\/(?![/\\])[A-Za-z0-9/_\-.?=&%#]*$/.test(u);
}

/**
 * §2.1 validation. Over-long strings are REJECTED, never truncated.
 * `forcedSource` (MQTT: 'ha') overrides whatever the body says.
 */
export function parseEvent(b: unknown, defaultSource: string | null, forcedSource?: string): MaintEvent | Error {
  if (b === null || typeof b !== 'object' || Array.isArray(b)) return new Error('event must be a JSON object');
  const o = b as Record<string, unknown>;
  if (o.v !== undefined && o.v !== 1) return new Error('v must be 1');
  const str = (k: string, max: number, required = false): string | null | Error => {
    const v = o[k];
    if (v === undefined || v === null || v === '') return required ? new Error(`${k} is required`) : null;
    if (typeof v !== 'string') return new Error(`${k} must be a string`);
    if (v.length > max) return new Error(`${k} is longer than ${max} characters`);
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v)) return new Error(`${k} contains control characters`);
    return v;
  };
  const kind = str('kind', LIMITS.kind, true);
  const title = str('title', LIMITS.title, true);
  const body = str('body', LIMITS.body);
  const eid = str('event_id', LIMITS.eventId);
  const dk = str('dedupe_key', LIMITS.key);
  const ent = str('entity', LIMITS.entity);
  const src = str('source', LIMITS.source);
  const url = str('url', 300);
  const occ = str('occurred_at', 40);
  for (const v of [kind, title, body, eid, dk, ent, src, url, occ]) if (v instanceof Error) return v;
  if (!/^[a-z0-9_]+(\.[a-z0-9_\-]+)*$/.test(kind as string)) return new Error('kind must be dotted lowercase words (e.g. net.wan.down)');
  const source = forcedSource ?? (src as string | null) ?? defaultSource;
  if (!source) return new Error('source is required');
  if (!/^[a-z0-9][a-z0-9_.:\-]*$/i.test(source)) return new Error('source has characters outside [a-z0-9_.:-]');
  const state = o.state ?? (kind === 'heartbeat' ? 'info' : 'firing');
  if (state !== 'firing' && state !== 'resolved' && state !== 'info') return new Error('state must be firing, resolved or info');
  const severity = o.severity ?? (kind === 'heartbeat' ? 'debug' : 'warn');
  if (typeof severity !== 'string' || !SEVERITIES.includes(severity as Severity)) return new Error(`severity must be one of ${SEVERITIES.join(', ')}`);
  let occurred: number | null = null;
  if (occ !== null) {
    occurred = Date.parse(occ as string);
    if (!Number.isFinite(occurred)) return new Error('occurred_at must be an ISO-8601 time');
  }
  let to: string[] | null = null;
  if (o.to !== undefined && o.to !== null) {
    const t = typeof o.to === 'string' ? [o.to] : o.to;
    if (!Array.isArray(t) || t.length > 10 || !t.every((x) => typeof x === 'string' && /^[a-z0-9_\-]{1,40}$/i.test(x))) return new Error('to must be a list of user names');
    to = t as string[];
  }
  if (url !== null && !urlAllowed(url as string)) return new Error('url must be casa://… or a relative path starting with a single /');
  let image: Record<string, unknown> | null = null;
  if (o.image !== undefined && o.image !== null) {
    if (typeof o.image !== 'object' || Array.isArray(o.image)) return new Error('image must be an object');
    image = o.image as Record<string, unknown>;
    if (JSON.stringify(image).length > 300) return new Error('image is too large');
  }
  let payload: string | null = null;
  if (o.payload !== undefined && o.payload !== null) {
    if (typeof o.payload !== 'object') return new Error('payload must be a JSON object or array');
    payload = JSON.stringify(o.payload);
    if (Buffer.byteLength(payload) > LIMITS.payloadBytes) return new Error(`payload is larger than ${LIMITS.payloadBytes} bytes`);
    if (payload === '{}' || payload === '[]') payload = null;
  }
  return {
    v: 1, event_id: eid as string | null, source, kind: kind as string, state, severity: severity as Severity,
    dedupe_key: dk as string | null, entity: ent as string | null, title: title as string, body: body as string | null,
    occurred_at: occurred, to, url: url as string | null, image, payload,
  };
}

interface CaseRow {
  id: number; fingerprint: string; kind: string; dedupe_key: string | null; title: string; state: string;
  severity: string; opened_at: number; last_event_at: number; resolved_at: number | null; settle_until: number | null;
  wake_at: number | null; deadline_at: number | null; deadline_fired_at: number | null; deadline_set_at: number | null;
  event_count: number; fire_count: number; parent_case_id: number | null; resolution: string | null;
}

/** Minutes since local midnight in `tz`. */
export function localMinutes(ms: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(ms);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return h * 60 + m;
}
const localDate = (ms: number, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(ms);
const hm = (s: string) => { const [h, m] = s.split(':').map(Number); return (h ?? 0) * 60 + (m || 0); };
/** In [start, end) across midnight. */
export const inWindow = (mins: number, start: number, end: number) => (start <= end ? mins >= start && mins < end : mins >= start || mins < end);

export class Maint {
  readonly db: Database.Database;
  readonly mode: MaintMode;
  private now: () => number;
  private log: (m: string) => void;
  private tz: string;
  private admin: string;
  private rate = new Map<string, number[]>();
  private floodNoted = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  lastTickMs: number | null = null;
  lastTickError: string | null = null;
  private mqttRejected: { ts: number; reason: string }[] = [];
  /** APNs payloads of failed deliveries, for the retry (rebuilt from the row after a restart). */
  private retryPayload = new Map<number, unknown>();
  private lastRetention = 0;

  constructor(private deps: MaintDeps) {
    this.db = openMaintDb(deps.dataDir);
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
    this.mode = deps.mode ?? 'shadow';
    this.tz = deps.tz ?? 'America/Chicago';
    this.admin = deps.admin ?? 'devon';
    // HA's heartbeat (§8): every 5 min over MQTT. Alarms only once HA has been
    // heard from at all, so nothing fires before the HA automation exists.
    this.db.prepare('INSERT OR IGNORE INTO maint_sources (source, expect_every_s) VALUES (?, ?)').run('ha', 300);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
    this.timer.unref?.();
    this.log(`maint: started, mode ${this.mode}`);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  close(): void { this.stop(); this.db.close(); }

  spec(kind: string): KindSpec { return lookupKind(kind).spec; }

  /* ------------------------------------------------------------ ingest --- */

  /** Per-source rate limit (§2.2). In-process events are never limited. */
  rateLimited(source: string): boolean {
    const t = this.now();
    const arr = (this.rate.get(source) ?? []).filter((x) => x > t - 60_000);
    if (arr.length >= LIMITS.ratePerMin) {
      this.rate.set(source, arr);
      // One flood event per source per 10 min: it opens ONE case and repeats group into it.
      if ((this.floodNoted.get(source) ?? 0) < t - 600_000) {
        this.floodNoted.set(source, t);
        void this.ingest({ v: 1, event_id: null, source: 'casa', kind: 'ingest.flood', state: 'firing', severity: 'error',
          dedupe_key: source, entity: null, title: `Event flood from ${source}`.slice(0, 80),
          body: `more than ${LIMITS.ratePerMin} events a minute; further events are refused with 429`, occurred_at: null,
          to: null, url: null, image: null, payload: null }, 'internal');
      }
      return true;
    }
    arr.push(t);
    this.rate.set(source, arr);
    return false;
  }

  /** MQTT `casa/ingest/ha`: source is forced to `ha`. No reply exists on MQTT, so a bad message is counted on the health block. */
  async ingestMqtt(payload: Buffer | string): Promise<IngestResult | null> {
    let o: unknown;
    try { o = JSON.parse(String(payload)); } catch { this.noteMqttReject('not JSON'); return null; }
    if (Buffer.byteLength(String(payload)) > LIMITS.bodyBytes) { this.noteMqttReject(`larger than ${LIMITS.bodyBytes} bytes`); return null; }
    const ev = parseEvent(o, 'ha', 'ha');
    if (ev instanceof Error) { this.noteMqttReject(ev.message); return null; }
    if (this.rateLimited('ha')) { this.noteMqttReject('rate limited'); return null; }
    return this.ingest(ev, 'mqtt');
  }

  private noteMqttReject(reason: string): void {
    this.mqttRejected.push({ ts: this.now(), reason });
    if (this.mqttRejected.length > 50) this.mqttRejected.shift();
    this.log(`maint: rejected an MQTT ingest message: ${reason}`);
  }

  /** In-process events from Casa itself. */
  internal(kind: string, state: MaintEvent['state'], severity: Severity, title: string, body: string | null, dedupeKey: string | null): Promise<IngestResult> {
    return this.ingest({ v: 1, event_id: null, source: 'casa', kind, state, severity, dedupe_key: dedupeKey, entity: null,
      title: title.slice(0, LIMITS.title), body: body ? body.slice(0, LIMITS.body) : null, occurred_at: null, to: null,
      url: null, image: null, payload: null }, 'internal');
  }

  async ingest(ev: MaintEvent, via: Via): Promise<IngestResult> {
    const now = this.now();
    if (ev.kind === 'heartbeat') return this.heartbeat(ev, now);
    if (ev.event_id) {
      const dup = this.db.prepare('SELECT id, lane, case_id FROM maint_events WHERE source = ? AND event_id = ?').get(ev.source, ev.event_id) as
        { id: number; lane: Lane; case_id: number | null } | undefined;
      if (dup) return { event_id: ev.event_id, id: dup.id, lane: dup.lane, case_id: dup.case_id, outcome: 'duplicate' };
    }
    const spec = this.spec(ev.kind);
    const lane: Lane = spec.safety ? 'direct' : spec.lane;
    const severity = spec.severityFloor ? maxSev(ev.severity, spec.severityFloor) : ev.severity;
    const occurred = ev.occurred_at ?? now;
    const suspect = ev.occurred_at !== null && (occurred < now - 86_400_000 || occurred > now + 300_000) ? 1 : 0;
    const fp = fingerprint(ev.kind, ev.dedupe_key, ev.entity);
    // 1. WRITE, before anything else happens.
    let id: number;
    try {
      id = Number(this.db.prepare(`INSERT INTO maint_events (event_id, received_at, occurred_at, clock_suspect, source, via, kind, state,
          severity, lane, fingerprint, dedupe_key, entity, title, body, payload, outcome)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'received')`)
        .run(ev.event_id, now, occurred, suspect, ev.source, via, ev.kind, ev.state, severity, lane, fp, ev.dedupe_key,
          ev.entity, ev.title, ev.body, ev.payload).lastInsertRowid);
    } catch (e) {
      // A concurrent duplicate lost the race to the unique index.
      if (ev.event_id && /UNIQUE/.test(String((e as Error).message))) {
        const dup = this.db.prepare('SELECT id, lane, case_id FROM maint_events WHERE source = ? AND event_id = ?').get(ev.source, ev.event_id) as
          { id: number; lane: Lane; case_id: number | null };
        return { event_id: ev.event_id, id: dup.id, lane: dup.lane, case_id: dup.case_id, outcome: 'duplicate' };
      }
      throw e;
    }
    const set = (outcome: string, caseId: number | null = null) =>
      this.db.prepare('UPDATE maint_events SET outcome = ?, case_id = COALESCE(?, case_id) WHERE id = ?').run(outcome, caseId, id);
    const res: IngestResult = { event_id: ev.event_id, id, lane, outcome: 'logged' };

    if (lane === 'log') { set('logged'); return res; }

    if (lane === 'maintenance' || spec.alsoCase) {
      const c = this.caseFor(ev, spec, fp, severity, now);
      res.case_id = c.caseId;
      if (lane === 'maintenance') { res.outcome = c.outcome; set(c.outcome, c.caseId); }
      else set('received', c.caseId);
      if (c.followUp) await this.lockFollowUp(c.followUp);
      if (c.passthrough && this.mode === 'off') {
        // Kill switch OFF is a passthrough, never silence (§6.5): one normal push per case.
        await this.escalate(c.caseId!, 'normal', ev.title, ev.body ?? 'Maintenance is off; this is the passthrough push.', 'rule:passthrough');
      }
      if (lane === 'maintenance') return res;
    }

    // Direct lane.
    if (suspect) {
      set('logged');
      return { ...res, outcome: 'logged', detail: 'occurred_at is more than 24 h old or 5 min in the future: not pushed (bad data)' };
    }
    if (ev.state !== 'firing' && ev.state !== 'info') { set('logged'); return { ...res, outcome: 'logged', detail: 'direct lane pushes only firing/info events' }; }
    const d = await this.deliverDirect(id, ev, spec, fp, now);
    set(d.outcome);
    return { ...res, outcome: d.outcome, detail: d.detail };
  }

  private heartbeat(ev: MaintEvent, now: number): IngestResult {
    let expect: number | null = null;
    if (ev.payload) {
      try {
        const p = JSON.parse(ev.payload) as { expect_every_s?: unknown };
        if (typeof p.expect_every_s === 'number' && Number.isInteger(p.expect_every_s) && p.expect_every_s >= 60 && p.expect_every_s <= 7 * 86_400) expect = p.expect_every_s;
      } catch { /* parseEvent produced it */ }
    }
    this.db.prepare(`INSERT INTO maint_sources (source, expect_every_s, last_seen, last_detail) VALUES (?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET last_seen = excluded.last_seen, last_detail = excluded.last_detail,
        expect_every_s = COALESCE(?, maint_sources.expect_every_s)`)
      .run(ev.source, expect, now, ev.body, expect);
    const row = this.db.prepare('SELECT alarm_case_id FROM maint_sources WHERE source = ?').get(ev.source) as { alarm_case_id: number | null };
    if (row.alarm_case_id) {
      const c = this.db.prepare('SELECT kind, dedupe_key, state FROM maint_cases WHERE id = ?').get(row.alarm_case_id) as { kind: string; dedupe_key: string | null; state: string } | undefined;
      this.db.prepare('UPDATE maint_sources SET alarm_case_id = NULL WHERE source = ?').run(ev.source);
      if (c && c.state !== 'resolved') void this.internal(c.kind, 'resolved', 'info', `${ev.source} checked in again`, null, c.dedupe_key);
    }
    return { event_id: ev.event_id, id: null, lane: null, outcome: 'heartbeat' };
  }

  /* ------------------------------------------------------------- cases --- */

  private lockDeadlineMs(now: number): number {
    const night = inWindow(localMinutes(now, this.tz), 22 * 60, 7 * 60);
    const home = this.deps.someoneHome?.() ?? null;
    return night || home !== true ? LOCK_DEADLINE_SHORT_MS : LOCK_DEADLINE_LONG_MS;
  }

  private liveCase(fp: string): CaseRow | undefined {
    return this.db.prepare("SELECT * FROM maint_cases WHERE fingerprint = ? AND state != 'resolved' ORDER BY id DESC LIMIT 1").get(fp) as CaseRow | undefined;
  }

  isFlapping(c: { id: number; fire_count: number }): boolean {
    if (c.fire_count < FLAP_COUNT) return false;
    const n = (this.db.prepare("SELECT COUNT(*) n FROM maint_events WHERE case_id = ? AND state = 'firing' AND outcome IN ('new_case','reopened','refired','collateral') AND received_at >= ?")
      .get(c.id, this.now() - FLAP_WINDOW_MS) as { n: number }).n;
    return n >= FLAP_COUNT;
  }

  private caseFor(ev: MaintEvent, spec: KindSpec, fp: string, severity: Severity, now: number):
    { caseId: number | null; outcome: string; followUp?: number; passthrough?: boolean } {
    const live = this.liveCase(fp);
    const firing = ev.state === 'firing' || (ev.state === 'info' && sevRank(severity) >= sevRank('error'));
    if (ev.state === 'resolved') {
      if (!live) return { caseId: null, outcome: 'logged' };
      this.db.prepare('UPDATE maint_cases SET event_count = event_count + 1, last_event_at = ? WHERE id = ?').run(now, live.id);
      if (live.state !== 'settling') {
        this.db.prepare("UPDATE maint_cases SET state = 'settling', settle_until = ? WHERE id = ?").run(now + (spec.settleS ?? DEFAULTS.settleS) * 1000, live.id);
        return { caseId: live.id, outcome: 'grouped', followUp: live.deadline_fired_at ? live.id : undefined };
      }
      return { caseId: live.id, outcome: 'grouped' };
    }
    if (!firing) {
      // An info below error is a fact for the log; it joins a live case if there is one.
      if (live) this.db.prepare('UPDATE maint_cases SET event_count = event_count + 1, last_event_at = ? WHERE id = ?').run(now, live.id);
      return { caseId: live?.id ?? null, outcome: 'logged' };
    }
    if (live) {
      if (live.state === 'settling') {
        // A flap: back to open, same case, fire_count++. wake_at is never moved earlier by a re-fire.
        this.db.prepare(`UPDATE maint_cases SET state = 'open', settle_until = NULL, fire_count = fire_count + 1, event_count = event_count + 1,
          last_event_at = ?, severity = ? WHERE id = ?`).run(now, maxSev(live.severity, severity), live.id);
        return { caseId: live.id, outcome: 'refired' };
      }
      this.db.prepare('UPDATE maint_cases SET event_count = event_count + 1, last_event_at = ?, severity = ? WHERE id = ?')
        .run(now, maxSev(live.severity, severity), live.id);
      return { caseId: live.id, outcome: 'grouped' };
    }
    const deadline = spec.deadline === 'lock';
    const reopenMs = (spec.reopenS ?? DEFAULTS.reopenS) * 1000;
    const closed = this.db.prepare("SELECT * FROM maint_cases WHERE fingerprint = ? AND state = 'resolved' AND resolved_at >= ? ORDER BY id DESC LIMIT 1")
      .get(fp, now - reopenMs) as CaseRow | undefined;
    const parent = this.conditionParent(spec, now);
    const wakeAt = parent ? null : now + (spec.wakeAfterS ?? DEFAULTS.wakeAfterS) * 1000;
    const base = ev.occurred_at !== null && ev.occurred_at <= now && ev.occurred_at > now - 86_400_000 ? ev.occurred_at : now;
    const dl = deadline ? base + this.lockDeadlineMs(now) : null;
    if (closed) {
      this.db.prepare(`UPDATE maint_cases SET state = 'open', resolved_at = NULL, resolution = NULL, settle_until = NULL,
          fire_count = fire_count + 1, event_count = event_count + 1, last_event_at = ?, severity = ?, wake_at = ?, parent_case_id = ?,
          deadline_at = ?, deadline_fired_at = NULL, deadline_set_at = ? WHERE id = ?`)
        .run(now, maxSev(closed.severity, severity), wakeAt, parent, dl, deadline ? base : null, closed.id);
      return { caseId: closed.id, outcome: 'reopened', passthrough: !parent && sevRank(severity) >= sevRank('error') };
    }
    const caseId = Number(this.db.prepare(`INSERT INTO maint_cases (fingerprint, kind, dedupe_key, title, state, severity, opened_at, last_event_at,
        wake_at, deadline_at, deadline_set_at, parent_case_id) VALUES (?,?,?,?, 'open', ?,?,?,?,?,?,?)`)
      .run(fp, ev.kind, ev.dedupe_key ?? ev.entity, ev.title, severity, now, now, wakeAt, dl, deadline ? base : null, parent).lastInsertRowid);
    return { caseId, outcome: parent ? 'collateral' : 'new_case', passthrough: !parent && sevRank(severity) >= sevRank('error') };
  }

  /** A live (or resolved < 10 min) case of a condition this kind is collateral of. */
  private conditionParent(spec: KindSpec, now: number): number | null {
    for (const cond of spec.collateralOf ?? []) {
      const fam = kindFamily(cond);
      const row = this.db.prepare(`SELECT id FROM maint_cases WHERE (kind = ? OR kind LIKE ? ) AND parent_case_id IS NULL
          AND (state != 'resolved' OR resolved_at >= ?) ORDER BY id DESC LIMIT 1`)
        .get(cond, `${fam}.%`, now - COLLATERAL_GRACE_MS) as { id: number } | undefined;
      if (row) return row.id;
    }
    return null;
  }

  /* ------------------------------------------------------ direct lane --- */

  private apns(title: string, body: string | null, opts: { urgent?: boolean; thread: string; url: string; kind?: string; caseId?: number }): unknown {
    const aps: Record<string, unknown> = { alert: { title, body: body ?? '' }, sound: 'default', 'thread-id': opts.thread.slice(0, 64) };
    if (opts.urgent) aps['interruption-level'] = 'time-sensitive';
    const p: Record<string, unknown> = { aps, casa_url: opts.url };
    if (opts.kind) p.casa_kind = opts.kind;
    if (opts.caseId) p.casa_case = opts.caseId;
    return p;
  }

  private async deliverDirect(eventRow: number, ev: MaintEvent, spec: KindSpec, fp: string, now: number): Promise<{ outcome: string; detail?: string }> {
    const users = new Set(this.deps.users());
    const allowed = recipientsFor(ev.kind, this.deps.recipients ?? {}).filter((u) => users.has(u));
    const wanted = ev.to ?? allowed;
    const people = wanted.filter((u) => allowed.includes(u));
    const dropped = wanted.filter((u) => !allowed.includes(u));
    const notes: string[] = [];
    if (dropped.length) notes.push(`not a recipient of ${ev.kind}: ${dropped.join(', ')}`);
    if (!people.length) return { outcome: 'logged', detail: [...notes, 'no recipients for this kind'].join('; ') };
    const cooldown = (spec.cooldownS ?? DEFAULTS.cooldownS) * 1000;
    const payload = this.apns(ev.title, ev.body, { urgent: spec.urgent, thread: kindFamily(ev.kind), url: ev.url ?? 'casa://alerts', kind: ev.kind });
    let sent = 0; let deduped = 0;
    for (const person of people) {
      const prev = this.db.prepare(`SELECT d.ts FROM maint_deliveries d JOIN maint_events e ON e.id = d.event_id
          WHERE e.fingerprint = ? AND d.person = ? AND d.outcome = 'sent' AND d.ts > ? AND d.event_id != ? LIMIT 1`)
        .get(fp, person, now - cooldown, eventRow);
      if (prev && cooldown > 0) {
        this.db.prepare("INSERT INTO maint_deliveries (ts, event_id, person, outcome) VALUES (?,?,?, 'deduped')").run(now, eventRow, person);
        deduped++;
        continue;
      }
      const r = await this.sendOnce({ eventRow, person, attempt: 1, payload, title: ev.title, safety: !!spec.safety });
      if (r.sent) sent++; else notes.push(`${person}: ${r.detail}`);
    }
    if (sent) return { outcome: 'pushed', detail: notes.join('; ') || undefined };
    if (deduped === people.length) return { outcome: 'deduped', detail: notes.join('; ') || undefined };
    return { outcome: 'push_failed', detail: `${notes.join('; ')} (Casa retries at +30 s, +2 min, +10 min)` };
  }

  /**
   * One delivery attempt to one person, for a direct event or an escalation.
   * No device is its own outcome (and a case); anything else that fails gets
   * the next retry slot. Returns whether a device accepted it.
   */
  private async sendOnce(a: { eventRow?: number; escId?: number; person: string; attempt: number; payload: unknown; title: string; safety: boolean }):
    Promise<{ sent: boolean; detail: string }> {
    const now = this.now();
    const ins = (outcome: string, sent: number, detail: string | null, next: number | null) => Number(this.db.prepare(
      'INSERT INTO maint_deliveries (ts, event_id, escalation_id, person, attempt, outcome, sent, detail, next_retry_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(now, a.eventRow ?? null, a.escId ?? null, a.person, a.attempt, outcome, sent, detail, next).lastInsertRowid);
    if (this.deps.push.configured() && this.deps.push.devicesFor(a.person).length === 0) {
      const detail = `no push device registered for ${a.person}`;
      ins('no_devices', 0, detail, null);
      await this.internal('casa.push.no_devices', 'firing', 'error', `No push device for ${a.person}`, `could not deliver: ${a.title}`, a.person);
      if (a.safety) await this.breakGlassFor(a, `Casa could not deliver: ${a.title}`);
      return { sent: false, detail };
    }
    let r: { sent: number; failed: number; errors: string[] };
    try { r = await this.deps.push.sendToUser(a.person, a.payload); }
    catch (e) { r = { sent: 0, failed: 1, errors: [String((e as Error).message ?? e)] }; }
    if (r.sent > 0) {
      ins('sent', r.sent, r.failed ? `${r.failed} device(s) failed` : null, null);
      return { sent: true, detail: 'sent' };
    }
    const detail = (r.errors.join('; ') || 'no device accepted the push').slice(0, 300);
    const delay = RETRY_DELAYS_MS[a.attempt - 1];
    const id = ins('failed', 0, detail, delay !== undefined ? now + delay : null);
    if (delay !== undefined) this.retryPayload.set(id, a.payload);
    else await this.gaveUp(a, detail);
    return { sent: false, detail };
  }

  /** Every retry failed: a maintenance case, and break-glass when it mattered. */
  private async gaveUp(a: { eventRow?: number; escId?: number; person: string; title: string; safety: boolean }, detail: string): Promise<void> {
    this.log(`maint: push to ${a.person} failed after ${RETRY_DELAYS_MS.length + 1} attempts: ${a.title}: ${detail}`);
    await this.internal('casa.push.failed', 'firing', 'error', `Push to ${a.person} failing`, `${a.title}: ${detail}`, a.person);
    if (a.safety) await this.breakGlassFor(a, `Casa could not deliver: ${a.title}`);
  }

  private async breakGlassFor(a: { eventRow?: number; escId?: number; person: string }, text: string): Promise<void> {
    const now = this.now();
    if (!this.deps.breakGlass) {
      this.db.prepare("INSERT INTO maint_deliveries (ts, event_id, escalation_id, person, outcome, detail) VALUES (?,?,?,?, 'failed', ?)")
        .run(now, a.eventRow ?? null, a.escId ?? null, 'break-glass', 'no break-glass channel configured (CASA_BREAKGLASS_SERVICE)');
      return;
    }
    let r: { ok: boolean; detail: string };
    try { r = await this.deps.breakGlass('Casa', text.slice(0, 200)); } catch (e) { r = { ok: false, detail: String((e as Error).message ?? e) }; }
    this.db.prepare('INSERT INTO maint_deliveries (ts, event_id, escalation_id, person, outcome, sent, detail) VALUES (?,?,?,?,?,?,?)')
      .run(now, a.eventRow ?? null, a.escId ?? null, 'break-glass', r.ok ? 'fallback_sent' : 'failed', r.ok ? 1 : 0, r.detail.slice(0, 300));
  }

  /* ------------------------------------------------------- escalation --- */

  inQuiet(now: number): boolean {
    return inWindow(localMinutes(now, this.tz), hm(this.deps.quietStart ?? '22:00'), hm(this.deps.quietEnd ?? '07:30'));
  }

  /**
   * §7.1. Maintenance escalations go to the admin ONLY (never Vida).
   * urgent: ignores quiet hours, 1 per case per 6 h (the lock deadline and
   * its follow-up ignore that cap too). normal: deferred in quiet hours to the
   * morning summary, 1 per case per day, ≤3 a day, the rest fold into the summary.
   */
  async escalate(caseId: number | null, level: 'urgent' | 'normal', title: string, body: string, by: string,
    opts: { ignoreCaps?: boolean; ignoreQuiet?: boolean; ask?: string } = {}): Promise<{ id: number; outcome: string }> {
    const now = this.now();
    const to = this.admin;
    const rec = (outcome: string, detail: string | null = null) => Number(this.db.prepare(
      'INSERT INTO maint_escalations (ts, case_id, by, level, to_user, title, body, ask, outcome, push_detail) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(now, caseId, by, level, to, title.slice(0, 120), body.slice(0, 500), opts.ask ?? null, outcome, detail).lastInsertRowid);
    if (!opts.ignoreCaps && caseId !== null) {
      const win = level === 'urgent' ? URGENT_PER_CASE_MS : 86_400_000;
      const prior = this.db.prepare("SELECT 1 FROM maint_escalations WHERE case_id = ? AND level = ? AND ts > ? AND outcome IN ('sent','failed','deferred_quiet') LIMIT 1")
        .get(caseId, level, now - win);
      if (prior) return { id: rec('capped', 'already escalated for this case'), outcome: 'capped' };
    }
    if (level === 'normal' && !opts.ignoreQuiet && this.inQuiet(now)) return { id: rec('deferred_quiet'), outcome: 'deferred_quiet' };
    if (level === 'normal' && !opts.ignoreCaps) {
      const n = (this.db.prepare("SELECT COUNT(*) n FROM maint_escalations WHERE level = 'normal' AND outcome IN ('sent','failed') AND ts > ?").get(now - 86_400_000) as { n: number }).n;
      if (n >= NORMAL_PER_DAY) return { id: rec('capped', `more than ${NORMAL_PER_DAY} today; in the morning summary`), outcome: 'capped' };
    }
    const id = rec('sending');
    const payload = this.apns(title, body, { urgent: level === 'urgent', thread: 'maintenance', url: caseId ? `casa://lab/maintenance/case/${caseId}` : 'casa://lab/maintenance', caseId: caseId ?? undefined });
    const r = await this.sendOnce({ escId: id, person: to, attempt: 1, payload, title, safety: level === 'urgent' });
    this.db.prepare('UPDATE maint_escalations SET outcome = ?, push_detail = ? WHERE id = ?').run(r.sent ? 'sent' : 'failed', r.sent ? null : r.detail, id);
    return { id, outcome: r.sent ? 'sent' : 'failed' };
  }

  private async lockFollowUp(caseId: number): Promise<void> {
    const told = this.db.prepare("SELECT 1 FROM maint_escalations WHERE case_id = ? AND by = 'rule:lock_deadline' AND outcome = 'sent' LIMIT 1").get(caseId);
    const done = this.db.prepare("SELECT 1 FROM maint_escalations WHERE case_id = ? AND by = 'rule:lock_followup' LIMIT 1").get(caseId);
    if (!told || done) return;
    const c = this.db.prepare('SELECT title FROM maint_cases WHERE id = ?').get(caseId) as { title: string };
    await this.escalate(caseId, 'normal', `${c.title}: fixed`, 'Back to normal. No action needed.', 'rule:lock_followup', { ignoreCaps: true, ignoreQuiet: true });
  }

  /* -------------------------------------------------------------- tick --- */

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      this.settle(now);
      this.collateralGrace(now);
      await this.deadlines(now);
      await this.heartbeats(now);
      await this.retries(now);
      await this.morningSummary(now);
      if (now - this.lastRetention > 3_600_000) {
        this.lastRetention = now;
        this.db.prepare('DELETE FROM maint_events WHERE received_at < ? AND case_id IS NULL').run(now - 180 * 86_400_000);
        this.db.prepare('DELETE FROM maint_deliveries WHERE ts < ?').run(now - 90 * 86_400_000);
      }
      this.lastTickMs = now;
      this.lastTickError = null;
    } catch (e) {
      this.lastTickError = String((e as Error).message ?? e);
      this.log(`maint: tick failed: ${this.lastTickError}`);
    } finally {
      this.ticking = false;
    }
  }

  private settle(now: number): void {
    const due = this.db.prepare("SELECT * FROM maint_cases WHERE state = 'settling' AND settle_until <= ?").all(now) as CaseRow[];
    for (const c of due) {
      let resolution = c.resolution ?? 'self_healed';
      if (c.parent_case_id) {
        const p = this.db.prepare('SELECT state, resolved_at FROM maint_cases WHERE id = ?').get(c.parent_case_id) as { state: string; resolved_at: number | null } | undefined;
        if (p && (p.state !== 'resolved' || (p.resolved_at !== null && now - p.resolved_at <= COLLATERAL_GRACE_MS))) resolution = 'collateral';
      }
      this.db.prepare("UPDATE maint_cases SET state = 'resolved', resolved_at = ?, settle_until = NULL, resolution = ? WHERE id = ?").run(now, resolution, c.id);
    }
  }

  /** A child still firing 10 min after its parent resolved was not just collateral: it gets its own wake_at. */
  private collateralGrace(now: number): void {
    this.db.prepare(`UPDATE maint_cases SET wake_at = ? WHERE wake_at IS NULL AND state NOT IN ('settling','resolved') AND parent_case_id IN
        (SELECT id FROM maint_cases WHERE state = 'resolved' AND resolved_at <= ?)`).run(now, now - COLLATERAL_GRACE_MS);
  }

  /** §7.5. Runs whatever the mode, the agent or the case's links are doing. */
  private async deadlines(now: number): Promise<void> {
    const live = this.db.prepare("SELECT * FROM maint_cases WHERE deadline_at IS NOT NULL AND deadline_fired_at IS NULL AND state NOT IN ('settling','resolved')").all() as CaseRow[];
    for (const c of live) {
      // Situation changed (house emptied, night began): only ever EARLIER.
      if (c.deadline_set_at !== null) {
        const shorter = c.deadline_set_at + this.lockDeadlineMs(now);
        if (shorter < c.deadline_at!) {
          this.db.prepare('UPDATE maint_cases SET deadline_at = ? WHERE id = ?').run(shorter, c.id);
          c.deadline_at = shorter;
        }
      }
      if (c.deadline_at! > now) continue;
      this.db.prepare('UPDATE maint_cases SET deadline_fired_at = ? WHERE id = ?').run(now, c.id);
      const at = new Intl.DateTimeFormat('en-GB', { timeZone: this.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(c.deadline_set_at ?? c.opened_at);
      const body = `Not fixed since ${at} (${c.event_count} event${c.event_count === 1 ? '' : 's'}). Check the door.`;
      await this.escalate(c.id, 'urgent', c.title, body, 'rule:lock_deadline', { ignoreCaps: true, ignoreQuiet: true, ask: 'Check the lock in person or in the app.' });
    }
  }

  /** §8. Only sources that have been heard from at least once can go missing. */
  private async heartbeats(now: number): Promise<void> {
    const rows = this.db.prepare('SELECT * FROM maint_sources WHERE expect_every_s IS NOT NULL AND last_seen IS NOT NULL AND alarm_case_id IS NULL').all() as
      { source: string; expect_every_s: number; last_seen: number }[];
    for (const s of rows) {
      if (now - s.last_seen <= HEARTBEAT_MISSES * s.expect_every_s * 1000) continue;
      const since = new Intl.DateTimeFormat('en-GB', { timeZone: this.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(s.last_seen);
      const ha = s.source === 'ha';
      const kind = ha ? 'ha.heartbeat_missing' : `cron.${s.source.split(':').pop()!.toLowerCase().replace(/[^a-z0-9_]/g, '_')}.silent`;
      const title = ha ? `HA hasn't checked in since ${since}` : `${s.source} silent since ${since}`;
      const body = ha ? 'Door/person alerts from Home Assistant may be silent.' : `expected every ${Math.round(s.expect_every_s / 60)} min`;
      const r = await this.internal(kind, 'firing', ha ? 'critical' : 'warn', title, body, s.source);
      this.db.prepare('UPDATE maint_sources SET alarm_case_id = ? WHERE source = ?').run(r.case_id ?? null, s.source);
      await this.escalate(r.case_id ?? null, ha ? 'urgent' : 'normal', title, body, 'rule:heartbeat');
    }
  }

  private async retries(now: number): Promise<void> {
    const due = this.db.prepare('SELECT * FROM maint_deliveries WHERE next_retry_at IS NOT NULL AND next_retry_at <= ? ORDER BY id').all(now) as
      { id: number; event_id: number | null; escalation_id: number | null; person: string; attempt: number }[];
    for (const d of due) {
      this.db.prepare('UPDATE maint_deliveries SET next_retry_at = NULL WHERE id = ?').run(d.id);
      let payload = this.retryPayload.get(d.id);
      this.retryPayload.delete(d.id);
      let title = '';
      let safety = false;
      if (d.escalation_id) {
        const e = this.db.prepare('SELECT * FROM maint_escalations WHERE id = ?').get(d.escalation_id) as { case_id: number | null; level: string; title: string; body: string; by: string; outcome: string };
        if (e.case_id) {
          const c = this.db.prepare('SELECT state FROM maint_cases WHERE id = ?').get(e.case_id) as { state: string };
          // A stale "lock offline" must not land after the lock is back (§7.5).
          if (c.state === 'settling' || c.state === 'resolved') {
            this.db.prepare("INSERT INTO maint_deliveries (ts, escalation_id, person, attempt, outcome, detail) VALUES (?,?,?,?, 'superseded', 'case settled before the retry')")
              .run(now, d.escalation_id, d.person, d.attempt + 1);
            this.db.prepare("UPDATE maint_escalations SET outcome = 'superseded' WHERE id = ?").run(d.escalation_id);
            continue;
          }
        }
        title = e.title;
        safety = e.level === 'urgent';
        payload ??= this.apns(e.title, e.body, { urgent: e.level === 'urgent', thread: 'maintenance', url: e.case_id ? `casa://lab/maintenance/case/${e.case_id}` : 'casa://lab/maintenance' });
        const r = await this.sendOnce({ escId: d.escalation_id, person: d.person, attempt: d.attempt + 1, payload, title, safety });
        if (r.sent) this.db.prepare("UPDATE maint_escalations SET outcome = 'sent', push_detail = ? WHERE id = ?").run(`sent on attempt ${d.attempt + 1}`, d.escalation_id);
      } else if (d.event_id) {
        const ev = this.db.prepare('SELECT * FROM maint_events WHERE id = ?').get(d.event_id) as { kind: string; title: string; body: string | null };
        const spec = this.spec(ev.kind);
        title = ev.title;
        safety = !!spec.safety;
        payload ??= this.apns(ev.title, ev.body, { urgent: spec.urgent, thread: kindFamily(ev.kind), url: 'casa://alerts', kind: ev.kind });
        const r = await this.sendOnce({ eventRow: d.event_id, person: d.person, attempt: d.attempt + 1, payload, title, safety });
        if (r.sent) this.db.prepare("UPDATE maint_events SET outcome = 'pushed' WHERE id = ?").run(d.event_id);
      }
    }
  }

  /** At quiet_end, ONE push if anything was deferred or capped since the last summary; never when empty. */
  private async morningSummary(now: number): Promise<void> {
    const end = hm(this.deps.quietEnd ?? '07:30');
    const mins = localMinutes(now, this.tz);
    if (!inWindow(mins, end, (end + 120) % 1440)) return;
    const day = localDate(now, this.tz);
    const last = this.db.prepare("SELECT value FROM maint_settings WHERE key = 'last_summary'").get() as { value: string } | undefined;
    const [lastDay, lastTs] = (last?.value ?? '|0').split('|');
    if (lastDay === day) return;
    const items = this.db.prepare("SELECT title FROM maint_escalations WHERE outcome IN ('deferred_quiet','capped') AND by != 'rule:summary' AND ts > ? ORDER BY id")
      .all(Number(lastTs) || 0) as { title: string }[];
    this.db.prepare("INSERT INTO maint_settings (key, value) VALUES ('last_summary', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(`${day}|${now}`);
    if (!items.length) return;
    const n = items.length;
    await this.escalate(null, 'normal', `Maintenance: ${n} thing${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} you`,
      items.slice(0, 4).map((i) => i.title).join(' · ') + (n > 4 ? ` · and ${n - 4} more` : ''), 'rule:summary', { ignoreCaps: true, ignoreQuiet: true });
  }

  /* --------------------------------------------------------- legacy shim --- */

  /**
   * POST /api/v1/notify/ha keeps its own proven delivery (src/ha-notify.ts,
   * unchanged response shape and codes). Every call it handles is mirrored
   * here as a direct-lane event via 'legacy', so the one durable log holds it
   * and a failed legacy push becomes a `casa.push.failed` case.
   */
  recordLegacy(r: { key: string | null; person: string; title: string; body: string | null; source: string | null; urgent: boolean; outcome: string; sent: number; detail: string | null }): void {
    try {
      const now = this.now();
      const kind = 'legacy.ha_notify';
      const outcome = r.outcome === 'sent' ? 'pushed' : r.outcome === 'deduped' ? 'deduped' : 'push_failed';
      const id = Number(this.db.prepare(`INSERT INTO maint_events (received_at, occurred_at, source, via, kind, state, severity, lane, fingerprint,
          dedupe_key, title, body, payload, outcome) VALUES (?,?, 'ha', 'legacy', ?, 'firing', ?, 'direct', ?, ?, ?, ?, ?, ?)`)
        .run(now, now, kind, r.urgent ? 'error' : 'warn', fingerprint(kind, r.key), r.key, r.title.slice(0, 80), r.body,
          JSON.stringify({ urgent: r.urgent, source: r.source, legacy_outcome: r.outcome }), outcome).lastInsertRowid);
      this.db.prepare('INSERT INTO maint_deliveries (ts, event_id, person, outcome, sent, detail) VALUES (?,?,?,?,?,?)')
        .run(now, id, r.person, r.outcome === 'sent' ? 'sent' : r.outcome === 'deduped' ? 'deduped' : r.outcome === 'no_devices' ? 'no_devices' : 'failed', r.sent, r.detail);
      if (outcome === 'push_failed' && r.outcome !== 'rate_limited') {
        void this.internal(r.outcome === 'no_devices' ? 'casa.push.no_devices' : 'casa.push.failed', 'firing', 'error',
          `HA alert not delivered to ${r.person}`, `${r.title}: ${r.outcome}${r.detail ? ` (${r.detail})` : ''}`, r.person);
      }
    } catch (e) {
      this.log(`maint: could not mirror a legacy notify: ${(e as Error).message}`);
    }
  }

  /* ------------------------------------------------------------- reads --- */

  stats() {
    const now = this.now();
    const one = <T>(sql: string, ...a: unknown[]) => this.db.prepare(sql).get(...a) as T;
    let dbOk = true;
    try { one('SELECT 1'); } catch { dbOk = false; }
    const sources = (this.db.prepare('SELECT source, expect_every_s, last_seen FROM maint_sources ORDER BY source').all() as
      { source: string; expect_every_s: number | null; last_seen: number | null }[])
      .map((s) => ({ ...s, late: s.expect_every_s !== null && s.last_seen !== null && now - s.last_seen > HEARTBEAT_MISSES * s.expect_every_s * 1000 }));
    return {
      mode: this.mode,
      agent: 'not built (Phase 0/1)',
      tick_age_s: this.lastTickMs === null ? null : Math.round((now - this.lastTickMs) / 1000),
      tick_error: this.lastTickError,
      events_24h: one<{ n: number }>('SELECT COUNT(*) n FROM maint_events WHERE received_at > ?', now - 86_400_000).n,
      open_cases: one<{ n: number }>("SELECT COUNT(*) n FROM maint_cases WHERE state != 'resolved'").n,
      waiting_devon: one<{ n: number }>("SELECT COUNT(*) n FROM maint_cases WHERE state = 'waiting_devon'").n,
      wakes_24h: 0,
      sources,
      deliveries_failed_24h: one<{ n: number }>("SELECT COUNT(*) n FROM maint_deliveries WHERE ts > ? AND outcome IN ('failed','no_devices')", now - 86_400_000).n,
      mqtt_rejected_24h: this.mqttRejected.filter((r) => r.ts > now - 86_400_000).length,
      last_mqtt_reject: this.mqttRejected.at(-1) ?? null,
      db_ok: dbOk,
    };
  }

  overview(opts: { events?: number } = {}) {
    const cases = (this.db.prepare(`SELECT * FROM maint_cases WHERE state != 'resolved' OR resolved_at > ? ORDER BY (state = 'resolved'), last_event_at DESC LIMIT 100`)
      .all(this.now() - 7 * 86_400_000) as CaseRow[]).map((c) => ({ ...c, flapping: this.isFlapping(c) }));
    const events = this.db.prepare('SELECT id, received_at, occurred_at, clock_suspect, source, via, kind, state, severity, lane, dedupe_key, title, body, case_id, outcome FROM maint_events ORDER BY id DESC LIMIT ?')
      .all(Math.min(opts.events ?? 100, 500));
    const routines = this.db.prepare('SELECT id, name, status, runs_total, runs_ok, last_run_at, review_at FROM maint_routines ORDER BY name').all();
    const escalations = this.db.prepare('SELECT id, ts, case_id, by, level, title, body, outcome, push_detail FROM maint_escalations ORDER BY id DESC LIMIT 30').all();
    return { health: this.stats(), cases, events, routines, escalations };
  }

  caseDetail(id: number) {
    const c = this.db.prepare('SELECT * FROM maint_cases WHERE id = ?').get(id) as CaseRow | undefined;
    if (!c) return null;
    return {
      case: { ...c, flapping: this.isFlapping(c) },
      events: this.db.prepare('SELECT id, received_at, occurred_at, source, via, kind, state, severity, title, body, outcome FROM maint_events WHERE case_id = ? ORDER BY id DESC LIMIT 100').all(id),
      children: this.db.prepare('SELECT id, kind, title, state, resolution FROM maint_cases WHERE parent_case_id = ? ORDER BY id').all(id),
      escalations: this.db.prepare('SELECT id, ts, by, level, title, body, outcome, push_detail FROM maint_escalations WHERE case_id = ? ORDER BY id').all(id),
      deliveries: this.db.prepare('SELECT d.id, d.ts, d.person, d.attempt, d.outcome, d.detail FROM maint_deliveries d LEFT JOIN maint_escalations e ON e.id = d.escalation_id WHERE e.case_id = ? ORDER BY d.id').all(id),
    };
  }
}
