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

  devicesFor(user: string): string[] {
    return this.db
      .prepare('SELECT token FROM devices WHERE user = ?')
      .all(user)
      .map((r) => (r as { token: string }).token);
  }

  /** Drop a token APNs says is dead (BadDeviceToken / Unregistered). */
  forget(token: string): boolean {
    return this.db.prepare('DELETE FROM devices WHERE token = ?').run(token).changes > 0;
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

  /** Send one notification. `payload` is the full APS dictionary. */
  async send(deviceToken: string, payload: unknown): Promise<{ status: number; body: string }> {
    if (!this.configured()) throw new Error('APNs is not configured');
    const jwt = await this.providerToken();
    const host = env.apnsSandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
    const client = connect(host);
    try {
      return await new Promise((resolve, reject) => {
        const req = client.request({
          [constants.HTTP2_HEADER_METHOD]: 'POST',
          [constants.HTTP2_HEADER_PATH]: `/3/device/${deviceToken}`,
          authorization: `bearer ${jwt}`,
          'apns-topic': env.apnsTopic,
          'apns-push-type': 'alert',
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
