/**
 * Server-side sessions, so the browser never holds a credential.
 *
 * The first design kept the OIDC id_token in `sessionStorage` and sent it as a
 * bearer. That has two faults, one annoying and one serious:
 *
 *   - `sessionStorage` dies with the tab, and the id_token lives 60 minutes,
 *     so every visit meant another passkey. The app was unusable for the thing
 *     a home app is for — glancing at it.
 *   - A bearer token readable by JavaScript is readable by any script that
 *     ever gets into the page. This app can unlock a front door.
 *
 * So the code exchange happens on the server and the browser gets an opaque
 * `casa_sid` cookie: httpOnly (no JS can read it), Secure, SameSite=Lax (not
 * sent on a cross-site POST, which is the CSRF defence), 30 days.
 *
 * Bearer auth stays supported alongside it — the iOS shell, the verification
 * script and dev tokens all use it, and the two paths produce the same
 * Principal.
 *
 * **`auth_time` still means what it meant.** A session records when the
 * passkey ceremony actually happened; it does not refresh on use. So a
 * fortnight-old session still cannot open a lock without `/auth/login?stepup=1`
 * running a fresh ceremony — the long session buys convenience for reads, and
 * changes nothing about physical security.
 */
import Database from 'better-sqlite3';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import type { Principal } from './auth.js';

const DAY = 86_400;
export const SESSION_TTL_SEC = 30 * DAY;
/** The sign-in handshake is short: state + PKCE verifier, nothing else. */
export const FLOW_TTL_SEC = 15 * 60;

export interface SessionRow {
  id: string;
  sub: string;
  user: string;
  role: string;
  auth_time: number;
  created: number;
  last_seen: number;
  expires: number;
  device: string | null;
}

const now = () => Math.floor(Date.now() / 1000);

export class Sessions {
  private db: Database.Database;

  constructor(dataDir: string) {
    this.db = new Database(join(dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id         TEXT    PRIMARY KEY,
        sub        TEXT    NOT NULL,
        user       TEXT    NOT NULL,
        role       TEXT    NOT NULL,
        auth_time  INTEGER NOT NULL,
        created    INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL,
        expires    INTEGER NOT NULL,
        device     TEXT
      );
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user);

      -- The in-flight authorization request. Keeping the PKCE verifier here
      -- rather than in a cookie means the browser carries only an opaque id,
      -- and an abandoned sign-in expires on its own.
      CREATE TABLE IF NOT EXISTS auth_flows (
        id       TEXT    PRIMARY KEY,
        state    TEXT    NOT NULL,
        verifier TEXT    NOT NULL,
        next     TEXT    NOT NULL,
        stepup   INTEGER NOT NULL,
        expires  INTEGER NOT NULL
      );
    `);
    this.sweep();
    // Hourly is plenty: expiry is enforced on read, this only reclaims rows.
    setInterval(() => this.sweep(), 3600_000).unref();
  }

  private sweep(): void {
    const t = now();
    this.db.prepare('DELETE FROM sessions WHERE expires < ?').run(t);
    this.db.prepare('DELETE FROM auth_flows WHERE expires < ?').run(t);
  }

  // --------------------------------------------------------------- flows ---

  startFlow(state: string, verifier: string, next: string, stepup: boolean): string {
    const id = randomBytes(18).toString('base64url');
    this.db.prepare(
      'INSERT INTO auth_flows (id,state,verifier,next,stepup,expires) VALUES (?,?,?,?,?,?)',
    ).run(id, state, verifier, next, stepup ? 1 : 0, now() + FLOW_TTL_SEC);
    return id;
  }

  /** One-shot: a flow is consumed whether or not it turns out to be valid. */
  takeFlow(id: string): { state: string; verifier: string; next: string; stepup: boolean } | null {
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM auth_flows WHERE id = ?').get(id) as
      { state: string; verifier: string; next: string; stepup: number; expires: number } | undefined;
    this.db.prepare('DELETE FROM auth_flows WHERE id = ?').run(id);
    if (!row || row.expires < now()) return null;
    return { state: row.state, verifier: row.verifier, next: row.next, stepup: row.stepup === 1 };
  }

  // ------------------------------------------------------------ sessions ---

  create(p: Principal, authTime: number): string {
    const id = randomBytes(32).toString('base64url');
    const t = now();
    this.db.prepare(
      `INSERT INTO sessions (id,sub,user,role,auth_time,created,last_seen,expires,device)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(id, p.sub, p.user, p.role, authTime, t, t, t + SESSION_TTL_SEC, p.device);
    return id;
  }

  get(id: string): SessionRow | null {
    if (!id || id.length < 20) return null;
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    if (!row) return null;
    if (row.expires < now()) { this.destroy(id); return null; }
    return row;
  }

  /** Sliding expiry, written at most once a minute so a poll is not a write. */
  touch(id: string): void {
    const t = now();
    this.db.prepare(
      'UPDATE sessions SET last_seen = ?, expires = ? WHERE id = ? AND last_seen < ?',
    ).run(t, t + SESSION_TTL_SEC, id, t - 60);
  }

  /** A fresh ceremony on an existing session: the step-up clock restarts. */
  refreshAuthTime(id: string, authTime: number): void {
    this.db.prepare('UPDATE sessions SET auth_time = ? WHERE id = ?').run(authTime, id);
  }

  destroy(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  /** Revocation: everything this person has signed in on, everywhere. */
  destroyAllFor(user: string): number {
    return this.db.prepare('DELETE FROM sessions WHERE user = ?').run(user).changes;
  }

  listFor(user: string): SessionRow[] {
    return this.db.prepare(
      'SELECT * FROM sessions WHERE user = ? ORDER BY last_seen DESC',
    ).all(user) as SessionRow[];
  }
}

// ---------------------------------------------------------------- cookies ---

export const SID = 'casa_sid';
export const FLOW = 'casa_flow';

export function readCookie(header: unknown, name: string): string {
  if (typeof header !== 'string') return '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

/**
 * `Secure` is unconditional: the app is served over HTTPS through the tunnel,
 * and a cookie that would travel in clear text is not one worth having. Local
 * http testing therefore has to use the bearer path, which is what the
 * verification script already does.
 */
export function setCookie(name: string, value: string, maxAgeSec: number): string {
  const bits = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  return bits.join('; ');
}

export const clearCookie = (name: string): string =>
  `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

/** Constant-time compare for the OIDC `state`, which is a secret of sorts. */
export function sameState(a: string, b: string): boolean {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
