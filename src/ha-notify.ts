import Database from 'better-sqlite3';
import { createHash, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Audit } from './audit.js';

/*
 * HOME ASSISTANT -> CASA PUSH. `POST /api/v1/notify/ha`.
 *
 * Devon wants home alerts (a lock gone `unavailable`, a lock that would not
 * unlock on arrival) on his phone through casa's APNs path, not the HA app.
 * HA calls this from a `rest_command`. Contract and HA snippet: docs/ha-notify.md.
 *
 * THE CREDENTIAL, AND HOW LITTLE IT OPENS
 *   · one static bearer, env CASA_HA_NOTIFY_TOKEN (/opt/casa/.env only).
 *     Unset or shorter than 24 chars => the endpoint is DISABLED and says so
 *     (503), never "open".
 *   · it is NOT a Principal. src/server.ts's preHandler skips normal auth for
 *     exactly `POST /api/v1/notify/ha` (a positive match on method AND path,
 *     like devicecreds.ts) and this file does its own check; on every other
 *     URL the token is just a malformed bearer and gets a 401. It carries no
 *     role, no step-up, no session: the worst a leak can do is send a bounded
 *     number of pushes to household phones (rate limit below).
 *   · compared as sha256 digests with timingSafeEqual; never logged, never
 *     put in the audit row, never echoed.
 *
 * POLICY (documented decisions)
 *   · NOT subject to src/claude-push-policy.ts (that governs Claude sessions).
 *   · NOT subject to place-alert quiet hours: these are home-safety alerts and
 *     urgent or not they are delivered. `urgent` only raises the APNs
 *     interruption level to time-sensitive.
 *   · dedupe per (key, person): a successful send within `cooldown_s`
 *     (default 600, max 86400) answers {sent:0, deduped:true}. A FAILED send
 *     does not start a cooldown, so a retry goes through.
 *   · overall rate limit: 30 attempts per rolling hour => 429.
 *   · fails visibly: no device => 409, APNs unconfigured => 503, every APNs
 *     attempt failed => 502. Never {sent:0} with a 200 unless deduped.
 */

export const NOTIFY_PATH = '/api/v1/notify/ha';
export const MIN_TOKEN_LEN = 24;
export const TITLE_MAX = 80;
export const BODY_MAX = 240;
export const KEY_MAX = 120;
export const SOURCE_MAX = 40;
export const DEFAULT_COOLDOWN_S = 600;
export const MAX_COOLDOWN_S = 86_400;
export const RATE_PER_HOUR = 30;
export const BODY_LIMIT_BYTES = 4096;
export const DEFAULT_URL = 'casa://alerts';

const sha256 = (s: string): Buffer => createHash('sha256').update(s).digest();

/** Constant-time compare of the presented bearer against the configured token. */
export function tokenMatches(presented: string, configured: string): boolean {
  if (!presented || !configured) return false;
  return timingSafeEqual(sha256(presented), sha256(configured));
}

/** `casa://…` or a same-origin relative path (`/x`, never `//host` or `\`). */
export function urlAllowed(u: string): boolean {
  if (/[\u0000-\u001f\u007f]/.test(u) || u.length > 300) return false;
  if (/^casa:\/\/[A-Za-z0-9/_\-.?=&%#]*$/.test(u)) return true;
  return /^\/(?![/\\])[A-Za-z0-9/_\-.?=&%#]*$/.test(u);
}

export interface NotifyDeps {
  dataDir: string;
  audit: Audit;
  /** The configured token ('' = unset). A function so tests can vary it. */
  token: () => string;
  /** Household users who may be targeted (loadUsers()). */
  users: () => string[];
  defaultTo: string;
  push: {
    configured(): boolean;
    devicesFor(user: string): string[];
    sendToUser(user: string, payload: unknown): Promise<{ sent: number; failed: number; pruned: number; errors: string[] }>;
  };
  now?: () => number;
  /**
   * Every outcome this route records, mirrored into the maintenance layer's
   * durable log (src/maint.ts recordLegacy). Optional; never changes the answer.
   */
  onRecord?: (r: { key: string | null; person: string; title: string; body: string | null; source: string | null; urgent: boolean; outcome: string; sent: number; detail: string | null }) => void;
}

export class HaNotify {
  private db: Database.Database;
  private lastDenyAudit = 0;
  private now: () => number;

  constructor(private deps: NotifyDeps) {
    this.now = deps.now ?? Date.now;
    this.db = new Database(join(deps.dataDir, 'casa.db'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ha_notify_log (
        id      INTEGER PRIMARY KEY AUTOINCREMENT,
        ts      INTEGER NOT NULL,
        key     TEXT,
        person  TEXT NOT NULL,
        title   TEXT NOT NULL,
        source  TEXT,
        urgent  INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL,
        sent    INTEGER NOT NULL DEFAULT 0,
        detail  TEXT
      );
      CREATE INDEX IF NOT EXISTS ha_notify_log_ts ON ha_notify_log (ts);
    `);
  }

  /** Why the endpoint is off, or null when it is on. */
  disabledReason(): string | null {
    const t = this.deps.token();
    if (t === '') return 'CASA_HA_NOTIFY_TOKEN is not set on this server';
    if (t.length < MIN_TOKEN_LEN) return `CASA_HA_NOTIFY_TOKEN is shorter than ${MIN_TOKEN_LEN} characters`;
    return null;
  }

  /** For /api/v1/health: counts and last send/failure. Never the token. */
  stats() {
    const since = this.now() - 86_400_000;
    const n = (o: string) => (this.db.prepare('SELECT COUNT(*) c FROM ha_notify_log WHERE ts >= ? AND outcome = ?').get(since, o) as { c: number }).c;
    const last = (where: string) =>
      this.db.prepare(`SELECT ts, key, person, outcome, detail FROM ha_notify_log WHERE ${where} ORDER BY id DESC LIMIT 1`).get() as
        { ts: number; key: string | null; person: string; outcome: string; detail: string | null } | undefined;
    const s = last("outcome = 'sent'");
    const f = last("outcome NOT IN ('sent','deduped')");
    return {
      enabled: this.disabledReason() === null,
      disabled_reason: this.disabledReason(),
      sent_24h: n('sent'),
      deduped_24h: n('deduped'),
      failed_24h: (this.db.prepare("SELECT COUNT(*) c FROM ha_notify_log WHERE ts >= ? AND outcome NOT IN ('sent','deduped')").get(since) as { c: number }).c,
      last_sent_ms: s?.ts ?? null,
      last_sent_key: s?.key ?? null,
      last_failure: f ? { ts: f.ts, outcome: f.outcome, detail: f.detail } : null,
    };
  }

  private record(r: { key: string | null; person: string; title: string; body?: string | null; source: string | null; urgent: boolean; outcome: string; sent?: number; detail?: string | null }): void {
    try {
      this.deps.onRecord?.({ key: r.key, person: r.person, title: r.title, body: r.body ?? null, source: r.source, urgent: r.urgent, outcome: r.outcome, sent: r.sent ?? 0, detail: r.detail ?? null });
    } catch { /* the mirror never changes this route's answer */ }
    this.db.prepare('INSERT INTO ha_notify_log (ts, key, person, title, source, urgent, outcome, sent, detail) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(this.now(), r.key, r.person, r.title, r.source, r.urgent ? 1 : 0, r.outcome, r.sent ?? 0, r.detail ?? null);
    // Keep the table bounded: the health view reads 24 h, nothing needs a week.
    if (Math.random() < 0.02) this.db.prepare('DELETE FROM ha_notify_log WHERE ts < ?').run(this.now() - 7 * 86_400_000);
  }

  private audited(outcome: 'allow' | 'deny', reason: string | null, params: unknown): void {
    this.deps.audit.log({
      user: 'home-assistant', role: 'ha-notify', source: 'system', method: `POST ${NOTIFY_PATH}`,
      params, decision: outcome, reason,
    });
  }

  register(app: FastifyInstance): void {
    app.post(NOTIFY_PATH, { bodyLimit: BODY_LIMIT_BYTES }, async (req, reply) => {
      const off = this.disabledReason();
      if (off) return reply.code(503).send({ error: 'disabled', reason: off });
      const h = req.headers['authorization'];
      const presented = typeof h === 'string' && /^bearer /i.test(h) ? h.slice(7).trim() : '';
      if (!tokenMatches(presented, this.deps.token())) {
        // One audit row a minute: a hammered endpoint must not flood the log.
        if (this.now() - this.lastDenyAudit > 60_000) {
          this.lastDenyAudit = this.now();
          this.audited('deny', presented ? 'bad token' : 'missing bearer token', null);
        }
        req.log.warn('ha-notify: auth rejected');
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const bad = (reason: string) => {
        this.audited('deny', `invalid: ${reason}`, null);
        return reply.code(400).send({ error: 'invalid', reason });
      };
      const b = req.body;
      if (b === null || typeof b !== 'object' || Array.isArray(b)) return bad('body must be a JSON object');
      const o = b as Record<string, unknown>;
      const str = (k: string, max: number, required = false): string | null | Error => {
        const v = o[k];
        if (v === undefined || v === null || v === '') return required ? new Error(`${k} is required`) : null;
        if (typeof v !== 'string') return new Error(`${k} must be a string`);
        if (v.length > max) return new Error(`${k} is longer than ${max} characters`);
        return v;
      };
      const title = str('title', TITLE_MAX, true);
      const body = str('body', BODY_MAX);
      const key = str('key', KEY_MAX);
      const source = str('source', SOURCE_MAX);
      const toRaw = str('to', 60);
      const urlRaw = str('url', 300);
      for (const v of [title, body, key, source, toRaw, urlRaw]) if (v instanceof Error) return bad(v.message);
      if (o.urgent !== undefined && typeof o.urgent !== 'boolean') return bad('urgent must be true or false');
      const urgent = o.urgent === true;
      let cooldown = DEFAULT_COOLDOWN_S;
      if (o.cooldown_s !== undefined) {
        const c = o.cooldown_s;
        if (typeof c !== 'number' || !Number.isInteger(c) || c < 0 || c > MAX_COOLDOWN_S) return bad(`cooldown_s must be an integer 0..${MAX_COOLDOWN_S}`);
        cooldown = c;
      }
      if (urlRaw !== null && !urlAllowed(urlRaw as string)) return bad('url must be casa://… or a relative path starting with a single /');
      const person = (toRaw as string | null) ?? this.deps.defaultTo;
      if (!this.deps.users().includes(person)) return bad(`unknown person: ${person}`);
      const t = title as string;
      const rec = { key: key as string | null, person, title: t, body: body as string | null, source: source as string | null, urgent };
      const params = { title: t, key: rec.key, to: person, urgent, source: rec.source };

      const now = this.now();
      const attempts = (this.db.prepare("SELECT COUNT(*) c FROM ha_notify_log WHERE ts >= ? AND outcome NOT IN ('deduped')").get(now - 3_600_000) as { c: number }).c;
      if (attempts >= RATE_PER_HOUR) {
        this.record({ ...rec, outcome: 'rate_limited', detail: `${RATE_PER_HOUR}/hour` });
        this.audited('deny', 'rate limited', params);
        return reply.code(429).send({ error: 'rate_limited', reason: `more than ${RATE_PER_HOUR} notifications in the last hour` });
      }
      if (rec.key && cooldown > 0) {
        const prev = this.db.prepare("SELECT ts FROM ha_notify_log WHERE key = ? AND person = ? AND outcome = 'sent' AND ts > ? ORDER BY id DESC LIMIT 1")
          .get(rec.key, person, now - cooldown * 1000) as { ts: number } | undefined;
        if (prev) {
          this.record({ ...rec, outcome: 'deduped' });
          this.audited('allow', 'deduped', params);
          return { sent: 0, deduped: true, next_allowed_ms: prev.ts + cooldown * 1000 };
        }
      }
      const fail = (code: number, error: string, reason: string) => {
        this.record({ ...rec, outcome: error, detail: reason.slice(0, 200) });
        this.audited('deny', `${error}: ${reason}`.slice(0, 240), params);
        return reply.code(code).send({ error, reason });
      };
      if (!this.deps.push.configured()) return fail(503, 'push_unconfigured', 'APNs is not configured on this server');
      if (this.deps.push.devicesFor(person).length === 0) return fail(409, 'no_devices', `no push device registered for ${person} (open the casa app once with notifications allowed)`);

      const aps: Record<string, unknown> = { alert: { title: t, body: (body as string | null) ?? '' }, sound: 'default' };
      if (rec.key) aps['thread-id'] = `ha-${rec.key}`.slice(0, 64);
      if (urgent) aps['interruption-level'] = 'time-sensitive';
      const payload = { aps, casa_url: (urlRaw as string | null) ?? DEFAULT_URL };
      const r = await this.deps.push.sendToUser(person, payload);
      if (r.sent === 0) return fail(502, 'push_failed', r.errors.join('; ') || 'no device accepted the push');
      this.record({ ...rec, outcome: 'sent', sent: r.sent, detail: r.failed ? `${r.failed} device(s) failed` : null });
      this.audited('allow', null, params);
      return { sent: r.sent, deduped: false, failed: r.failed };
    });
  }
}
