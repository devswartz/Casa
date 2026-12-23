import { connect, constants } from 'node:http2';
import { SignJWT, importPKCS8 } from 'jose';
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { env } from './config.js';

/**
 * APNs sender. Implemented and wired, but it cannot be exercised until the
 * native shell exists: there is no device token without an installed app, and
 * no bundle id / team id until the app is registered in the developer account.
 */
export class Push {
  private db: Database.Database;
  private tokenCache: { jwt: string; exp: number } | null = null;

  constructor(dataDir: string) {
    this.db = new Database(join(dataDir, 'casa.db'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        token      TEXT PRIMARY KEY,
        user       TEXT NOT NULL,
        platform   TEXT NOT NULL DEFAULT 'ios',
        name       TEXT,
        created_at TEXT NOT NULL,
        last_seen  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_prefs (
        user      TEXT PRIMARY KEY,
        chat_done INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  configured(): boolean {
    return env.apnsKey !== '' && env.apnsKeyId !== '' && env.apnsTeamId !== '' && env.apnsTopic !== '';
  }

  register(user: string, token: string, name?: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO devices (token, user, platform, name, created_at, last_seen)
         VALUES (?, ?, 'ios', ?, ?, ?)
         ON CONFLICT(token) DO UPDATE SET user=excluded.user, name=excluded.name, last_seen=excluded.last_seen`,
      )
      .run(token, user, name ?? null, now, now);
  }

  /** "Also notify when a chat finishes" (src/claude-push-policy.ts); default OFF. */
  chatDonePref(user: string): boolean {
    return (this.db.prepare('SELECT chat_done FROM push_prefs WHERE user = ?').get(user) as { chat_done: number } | undefined)?.chat_done === 1;
  }

  setChatDonePref(user: string, on: boolean): void {
    this.db.prepare('INSERT INTO push_prefs (user, chat_done) VALUES (?, ?) ON CONFLICT(user) DO UPDATE SET chat_done=excluded.chat_done').run(user, on ? 1 : 0);
  }

  devicesFor(user: string): string[] {
    return this.db
      /* A reinstall or new build mints a new token; APNs keeps delivering to
         the old one, so one phone would ring once per token. A token is
         superseded when the same user+name registered a newer one after this
         token last checked in (the app re-registers on every launch). A token with
         no device name is never superseded: nothing says it is the same phone. */
      .prepare(`SELECT d.token FROM devices d WHERE d.user = ?
                AND NOT EXISTS (SELECT 1 FROM devices n WHERE n.user = d.user
                  AND d.name IS NOT NULL AND d.name <> '' AND n.name = d.name AND n.token <> d.token
                  AND n.created_at > d.last_seen)`)
      .all(user)
      .map((r) => (r as { token: string }).token);
  }

  /** Drop a token APNs says is dead (BadDeviceToken / Unregistered). */
  forget(token: string): boolean {
    return this.db.prepare('DELETE FROM devices WHERE token = ?').run(token).changes > 0;
  }

  /**
   * One payload to every device `user` has registered, with the same rules
   * the Claude hub's pushAll() applies: a token APNs calls dead (400
   * BadDeviceToken / 410) is pruned, anything else is a FAILURE the caller
   * must surface. A user with no registered device is a failure too, not a
   * quiet success: "nothing was sent" must never read as "sent".
   */
  async sendToUser(
    user: string, payload: unknown,
    opts: { pushType?: 'alert' | 'background'; priority?: 5 | 10 } = {},
  ): Promise<{ sent: number; failed: number; pruned: number; errors: string[] }> {
    const out = { sent: 0, failed: 0, pruned: 0, errors: [] as string[] };
    if (!this.configured()) { out.failed = 1; out.errors.push('APNs is not configured'); return out; }
    const tokens = this.devicesFor(user);
    if (tokens.length === 0) { out.failed = 1; out.errors.push(`no device registered for ${user} (open the casa app once with notifications allowed)`); return out; }
    /* In PARALLEL (2026-12-07): one at a time cost ~1 s per token, so the
       sixth of six devices heard ~5 s after the first. Each token's result is
       still tallied on its own; the order of the tallies does not matter. */
    const results = await Promise.all(tokens.map(async (token) => {
      try { return { token, r: await this.send(token, payload, opts) }; } catch (err) { return { token, err: err as Error }; }
    }));
    for (const { token, r, err } of results as Array<{ token: string; r?: { status: number; body: string }; err?: Error }>) {
      if (err || !r) { out.failed += 1; out.errors.push((err?.message ?? 'no response').slice(0, 160)); continue; }
      if (r.status < 400) { out.sent += 1; continue; }
      let reason = '';
      try { reason = String((JSON.parse(r.body) as { reason?: unknown }).reason ?? ''); } catch { /* not JSON */ }
      if ((r.status === 400 && reason === 'BadDeviceToken') || r.status === 410) {
        this.forget(token);
        out.pruned += 1;
      } else {
        out.failed += 1;
        out.errors.push(`APNs ${r.status} for token ${token.slice(0, 8)}…: ${r.body.slice(0, 120)}`);
      }
    }
    // Every token was dead: that is nothing delivered, and it says so.
    if (out.sent === 0 && out.failed === 0) { out.failed = 1; out.errors.push(`every device token for ${user} was dead and has been removed; open the casa app to register again`); }
    return out;
  }

  private async providerToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.tokenCache && this.tokenCache.exp > now + 60) return this.tokenCache.jwt;
    const key = await importPKCS8(env.apnsKey.replace(/\\n/g, '\n'), 'ES256');
    const jwt = await new SignJWT({ iss: env.apnsTeamId, iat: now })
      .setProtectedHeader({ alg: 'ES256', kid: env.apnsKeyId })
      .sign(key);
    this.tokenCache = { jwt, exp: now + 3000 };
    return jwt;
  }

  /**
   * One Live Activity push (start / update / end) to a push-to-start or
   * per-activity token. APNs wants its own push type and the topic
   * `<bundle id>.push-type.liveactivity`; the same .p8 key signs it.
   */
  async sendLive(token: string, payload: unknown, priority: 5 | 10): Promise<{ status: number; body: string }> {
    return this.send(token, payload, { pushType: 'liveactivity', topic: liveActivityTopic(env.apnsTopic), priority });
  }

  /** Send one notification. `payload` is the full APS dictionary. */
  async send(
    deviceToken: string, payload: unknown,
    opts: { pushType?: 'alert' | 'liveactivity' | 'background'; topic?: string; priority?: 5 | 10 } = {},
  ): Promise<{ status: number; body: string }> {
    if (!this.configured()) throw new Error('APNs is not configured');
    const jwt = await this.providerToken();
    const host = env.apnsSandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
    const client = connect(host);
    try {
      return await new Promise((resolve, reject) => {
        // A failed connection (DNS, refused, reset) is an 'error' on the SESSION;
        // with no listener it is uncaught and takes the whole server down.
        client.on('error', reject);
        const req = client.request({
          [constants.HTTP2_HEADER_METHOD]: 'POST',
          [constants.HTTP2_HEADER_PATH]: `/3/device/${deviceToken}`,
          authorization: `bearer ${jwt}`,
          ...apnsHeaders(env.apnsTopic, opts),
          'content-type': 'application/json',
        });
        let body = '';
        let status = 0;
        req.on('response', (h) => {
          status = Number(h[constants.HTTP2_HEADER_STATUS] ?? 0);
        });
        req.setEncoding('utf8');
        req.on('data', (c) => (body += c));
        req.on('end', () => resolve({ status, body }));
        req.on('error', reject);
        req.end(JSON.stringify(payload));
      });
    } finally {
      client.close();
    }
  }
}

/** `com.devswartz.casa` → `com.devswartz.casa.push-type.liveactivity`. */
export function liveActivityTopic(topic: string): string {
  return `${topic}.push-type.liveactivity`;
}

/** The APNs headers for one send. Pure, so the push type and topic are tested. */
export function apnsHeaders(topic: string, opts: { pushType?: 'alert' | 'liveactivity' | 'background'; topic?: string; priority?: 5 | 10 } = {}): Record<string, string> {
  const h: Record<string, string> = {
    'apns-topic': opts.topic ?? topic,
    'apns-push-type': opts.pushType ?? 'alert',
  };
  if (opts.priority) h['apns-priority'] = String(opts.priority);
  return h;
}
