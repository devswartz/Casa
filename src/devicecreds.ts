import Database from 'better-sqlite3';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { env } from './config.js';
import type { Principal } from './auth.js';

/*
 * THE COLLECTOR'S CREDENTIAL, AND THE ONE DOOR IT OPENS.
 *
 * casa's own iOS collector needs to post location fixes from a background
 * launch, with the phone locked and no webview alive. The obvious credential
 * — the `casa_sid` session cookie out of `WKHTTPCookieStore` — was rejected
 * deliberately and must not be reintroduced: on 2026-11-27 `lock.*` and
 * `cover.outside_garage_door` came off the step-up list, so an admin's
 * session cookie can now UNLOCK THE FRONT DOOR AND OPEN THE GARAGE with one
 * `POST /api/v1/action`. A thing that reports coordinates has no business
 * holding that, and `nsurlsessiond`'s on-disk record of a pending background
 * request is the last place it should be written down.
 *
 * So the collector gets its own credential, and the whole point of this file
 * is how little it can do:
 *
 *   · it is minted inside an authenticated session, for that session's user,
 *     and the binding is stored SERVER-SIDE (`device_creds.user`). The
 *     identity is never in the request — the ingest route goes on ignoring
 *     any `person` field in the body.
 *   · it is stored HASHED. The plaintext is returned once, at mint, and
 *     cannot be recovered from this table afterwards.
 *   · it carries `stepUpAt: null`, so it can never satisfy a step-up, and a
 *     role (`DEVICE_ROLE`) that appears in no policy, so every surface and
 *     every entity check denies it even if it somehow reached one.
 *   · it is refused every URL but a handful of exact ones (location
 *     ingest, and since 1.0.2 the widget/Siri glance, note replies and Live
 *     Activity tokens), by allowlist, at the edge — see `ALLOWED` below.
 *
 * If it leaks, the blast radius is "fabricate location points for one
 * person, and read the coarse glance that person already sees", which is
 * repairable by deleting that source's rows and re-deriving. That bound is the design, not a side effect, and widening the
 * allowlist below widens it.
 */

/** Credential wire format: `casa1.<id>.<secret>`. */
export const CRED_PREFIX = 'casa1.';

/** The only scope that exists. A second one needs its own argument. */
export const DEVICE_SCOPE = 'ingest:location';

/**
 * The role a device principal carries.
 *
 * Deliberately a name no policy defines: `canSurface()` and `canRead()` both
 * answer "unknown role" for it, so a device credential that somehow got past
 * the allowlist below would still read nothing and write nothing. Belt and
 * braces, in that order.
 */
export const DEVICE_ROLE = 'device';

/**
 * THE ALLOWLIST. Method and path, matched exactly.
 *
 * Positive match on method AND path, never a prefix test: a prefix test
 * admits `/api/v1/ingest/location/../people`, and while Fastify normalises a
 * URL before routing, the credential's bound must not depend on that. The one
 * entry with a parameter (`:id`) is a whole-string regex whose parameter is
 * digits only, so it cannot carry a `/` or a `..`.
 *
 * WHAT EACH ENTRY ADDS TO THE BLAST RADIUS (2026-12-04, iOS bundle for 1.0.2:
 * widgets, Live Activities, Siri, notification actions). Each is something a
 * native surface does with no webview alive, which is the only reason it is
 * here and not behind the session cookie:
 *
 *   POST /api/v1/ingest/location      fabricate location points for one person.
 *   GET  /api/v1/people/glance        READ the coarse glance (name, place,
 *                                     since, battery, heading-home ETA) of the
 *                                     people this credential's USER may already
 *                                     see on the Map. No coordinates. Widgets
 *                                     and Siri.
 *   POST /api/v1/messages/<n>/reply   send a heart / "I'm okay" back to a note
 *                                     addressed to this user. The note's own
 *                                     rules (Messages.check) still apply.
 *   POST /api/v1/live/tokens          register this phone's Live Activity
 *                                     tokens (push-to-start, per-activity).
 *   POST|DELETE /api/v1/live/omw      start / stop sharing MY OWN "on my way".
 *
 * Still refused: every door, every camera, every setting, the stream, /me.
 */
type Allowed = { method: string; path: string; re?: RegExp };
const ALLOWED: ReadonlyArray<Allowed> = [
  { method: 'POST', path: '/api/v1/ingest/location' },
  { method: 'GET', path: '/api/v1/people/glance' },
  { method: 'POST', path: '/api/v1/messages/:id/reply', re: /^\/api\/v1\/messages\/[1-9][0-9]{0,15}\/reply$/ },
  { method: 'POST', path: '/api/v1/live/tokens' },
  { method: 'POST', path: '/api/v1/live/omw' },
  { method: 'DELETE', path: '/api/v1/live/omw' },
];

/** The paths a device credential may reach, for the self-tests to count. */
export const DEVICE_ALLOWED = ALLOWED;

/**
 * May a scoped (device) principal reach this request at all?
 *
 * The query string is dropped — a credential's reach must not depend on what
 * somebody appended — and nothing else about the path is rewritten, so an
 * unnormalised path simply fails to match.
 */
export function deviceMayReach(method: string, url: string): boolean {
  const path = String(url ?? '').split('?')[0]!.split('#')[0]!;
  const m = String(method ?? '').toUpperCase();
  return ALLOWED.some((a) => a.method === m && (a.re ? a.re.test(path) : a.path === path));
}

/** True when this principal is scoped and must be refused this request. */
export function denyScoped(p: Principal | undefined, method: string, url: string): boolean {
  if (!p || !p.scopes || p.scopes.length === 0) return false;
  if (!p.scopes.includes(DEVICE_SCOPE)) return true;
  return !deviceMayReach(method, url);
}

export interface DeviceCredRow {
  id: string;
  user: string;
  scope: string;
  name: string | null;
  apns_token: string | null;
  created: string;
  last_seen: string | null;
  expires: number;
  revoked_at: string | null;
}

/** What a device credential resolves to. Never a session, never step-up-able. */
export function devicePrincipal(c: DeviceCredRow): Principal {
  return {
    sub: `device:${c.id}`,
    user: c.user,
    role: DEVICE_ROLE,
    device: c.name,
    // Null, always. A collector must never be able to satisfy a step-up, and
    // there is no ceremony behind a bearer that lives in a Keychain.
    stepUpAt: null,
    amr: [],
    via: 'device',
    scopes: c.scope.split(' ').filter((s) => s !== ''),
  };
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Split a credential into its two halves, or null if it is not one. */
export function parseCredential(raw: string): { id: string; secret: string } | null {
  if (typeof raw !== 'string' || !raw.startsWith(CRED_PREFIX)) return null;
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  const [, id, secret] = parts as [string, string, string];
  if (!/^[0-9a-f]{16}$/.test(id) || secret.length < 20) return null;
  return { id, secret };
}

export class DeviceCreds {
  private db: Database.Database;

  constructor(dataDir: string) {
    this.db = new Database(join(dataDir, 'casa.db'));
    /*
     * Its own table, not a column on `devices`.
     *
     * `push.devices` is keyed by the APNs token, and Apple rotates that. A
     * credential whose primary key can change under it is a credential that
     * dies silently, so the APNs token lives here as a nullable ATTRIBUTE —
     * enough to revoke both halves of one phone in one action.
     */
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_creds (
        id         TEXT PRIMARY KEY,
        user       TEXT NOT NULL,
        scope      TEXT NOT NULL,
        hash       TEXT NOT NULL,
        name       TEXT,
        apns_token TEXT,
        created    TEXT NOT NULL,
        last_seen  TEXT,
        expires    INTEGER NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS device_creds_user ON device_creds (user, revoked_at);
    `);
  }

  /**
   * Mint one, and return the plaintext ONCE.
   *
   * Idempotent per phone rather than cumulative: minting for a name or an
   * APNs token this user has already enrolled revokes the row it replaces.
   * `registerDevice()` runs on every foreground, so anything else would grow
   * a row per launch forever.
   */
  mint(
    { user, name = null, apnsToken = null, scope = DEVICE_SCOPE }:
    { user: string; name?: string | null; apnsToken?: string | null; scope?: string },
    nowMs = Date.now(),
  ): { id: string; secret: string; expires: number } {
    const id = randomBytes(8).toString('hex');
    const secret = randomBytes(32).toString('base64url');
    const now = new Date(nowMs).toISOString();
    const expires = nowMs + env.deviceCredDays * 86_400_000;

    this.db.transaction(() => {
      // The phone this is replacing, by either identity it might be known by.
      this.db.prepare(
        `UPDATE device_creds SET revoked_at=?
          WHERE user=? AND revoked_at IS NULL
            AND ((? IS NOT NULL AND name=?) OR (? IS NOT NULL AND apns_token=?))`,
      ).run(now, user, name, name, apnsToken, apnsToken);
      /*
       * The cap is enforced by revoking the OLDEST, not by refusing: a phone
       * that cannot mint is a collector that stops, and it would stop on the
       * strength of rows nothing is using. Reaching the cap at all means
       * something is misbehaving, which is what the row count is for.
       */
      const live = this.db.prepare(
        'SELECT id FROM device_creds WHERE user=? AND revoked_at IS NULL ORDER BY created ASC',
      ).all(user) as Array<{ id: string }>;
      for (const row of live.slice(0, Math.max(0, live.length - (env.deviceCredMax - 1)))) {
        this.db.prepare('UPDATE device_creds SET revoked_at=? WHERE id=?').run(now, row.id);
      }
      this.db.prepare(
        `INSERT INTO device_creds (id,user,scope,hash,name,apns_token,created,last_seen,expires,revoked_at)
         VALUES (?,?,?,?,?,?,?,NULL,?,NULL)`,
      ).run(id, user, scope, sha256(secret), name, apnsToken, now, expires);
    })();

    return { id, secret: `${CRED_PREFIX}${id}.${secret}`, expires };
  }

  /**
   * Resolve a bearer into the row that minted it, or null.
   *
   * The hash comparison is constant-time, like `sameState` is for the OIDC
   * state: both operands are fixed-length hex digests, so a length check
   * cannot leak anything either.
   *
   * A successful resolve slides `expires` and stamps `last_seen` — a phone
   * that reports at all keeps itself enrolled, and one that has not reported
   * for a year has to be re-minted from a session.
   */
  resolve(raw: string, nowMs = Date.now()): DeviceCredRow | null {
    const parsed = parseCredential(raw);
    if (!parsed) return null;
    const row = this.db.prepare('SELECT * FROM device_creds WHERE id=?').get(parsed.id) as
      (DeviceCredRow & { hash: string }) | undefined;
    if (!row) return null;
    const want = Buffer.from(row.hash, 'hex');
    const got = Buffer.from(sha256(parsed.secret), 'hex');
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    if (row.revoked_at !== null) return null;
    if (row.expires <= nowMs) return null;
    const now = new Date(nowMs).toISOString();
    const expires = nowMs + env.deviceCredDays * 86_400_000;
    this.db.prepare('UPDATE device_creds SET last_seen=?, expires=? WHERE id=?')
      .run(now, expires, row.id);
    const { hash: _hash, ...rest } = row;
    return { ...rest, last_seen: now, expires };
  }

  /**
   * WHY a bearer did not resolve, for the audit line (2026-12-07: two ingest
   * 401s on Devon's phone were recorded as "anonymous / device credential
   * rejected", so nobody could tell whose phone or which credential). The id
   * is not a secret (GET /api/v1/devices lists it); the secret never appears.
   * Read-only: never stamps last_seen. Call it only after resolve() failed.
   */
  explain(raw: string, nowMs = Date.now()): { id: string | null; user: string | null; why: string } {
    const parsed = parseCredential(raw);
    if (!parsed) return { id: null, user: null, why: 'malformed' };
    const row = this.db.prepare('SELECT user, hash, revoked_at, expires FROM device_creds WHERE id=?').get(parsed.id) as
      { user: string; hash: string; revoked_at: string | null; expires: number } | undefined;
    if (!row) return { id: parsed.id, user: null, why: 'unknown credential' };
    const want = Buffer.from(row.hash, 'hex');
    const got = Buffer.from(sha256(parsed.secret), 'hex');
    if (want.length !== got.length || !timingSafeEqual(want, got)) return { id: parsed.id, user: null, why: 'wrong secret' };
    if (row.revoked_at !== null) return { id: parsed.id, user: row.user, why: `revoked ${row.revoked_at}` };
    if (row.expires <= nowMs) return { id: parsed.id, user: row.user, why: 'expired' };
    return { id: parsed.id, user: row.user, why: 'valid' };
  }

  /** A user's live credentials. The hash never leaves this file. */
  list(user: string): DeviceCredRow[] {
    return (this.db.prepare(
      `SELECT id,user,scope,name,apns_token,created,last_seen,expires,revoked_at
         FROM device_creds WHERE user=? AND revoked_at IS NULL ORDER BY created DESC`,
    ).all(user) as DeviceCredRow[]);
  }

  /** Revoke one, for one user. Returns false when it was not theirs. */
  revoke(id: string, user: string, nowMs = Date.now()): boolean {
    const r = this.db.prepare(
      'UPDATE device_creds SET revoked_at=? WHERE id=? AND user=? AND revoked_at IS NULL',
    ).run(new Date(nowMs).toISOString(), id, user);
    return r.changes > 0;
  }

  /**
   * Revoke everything this user holds.
   *
   * This is what switching a member back to `collector: ha` has to call:
   * "no new credential is issued" is not the same as "the phone has stopped
   * being able to post", and the second one is what switching off means.
   */
  revokeAllFor(user: string, nowMs = Date.now()): number {
    const r = this.db.prepare(
      'UPDATE device_creds SET revoked_at=? WHERE user=? AND revoked_at IS NULL',
    ).run(new Date(nowMs).toISOString(), user);
    return r.changes;
  }
}

/**
 * The role a principal ACTS WITH on the few routes a device credential may
 * reach besides ingest (the glance, note replies, Live Activity tokens).
 *
 * A device principal carries DEVICE_ROLE, which no policy defines, and that
 * stays true everywhere else. On these routes the question is "what may this
 * credential's USER see", which is their own role, looked up server-side from
 * the user the credential was minted for — never from the request. A user who
 * no longer exists acts with no role at all (null), which every caller treats
 * as "refuse".
 */
export function actingRole(p: Principal, roleOf: (user: string) => string | null): string | null {
  if (p.via === 'device') return roleOf(p.user);
  return p.role;
}

