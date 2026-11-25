import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type AuditSource = 'ui' | 'chat' | 'push-action' | 'shortcut' | 'test' | 'system';
export type AuditDecision = 'allow' | 'deny' | 'stepup-required';

export interface AuditEntry {
  user: string;
  role: string;
  device?: string | null;
  source: AuditSource;
  method: string;
  target?: string | null;
  params?: unknown;
  decision: AuditDecision;
  reason?: string | null;
  upstream_status?: number | null;
  ms?: number | null;
  thread_id?: string | null;
}

export class Audit {
  private db: Database.Database;
  private insert: Database.Statement;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new Database(join(dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        ts              TEXT    NOT NULL,
        user            TEXT    NOT NULL,
        role            TEXT    NOT NULL,
        device          TEXT,
        source          TEXT    NOT NULL,
        method          TEXT    NOT NULL,
        target          TEXT,
        params          TEXT,
        decision        TEXT    NOT NULL,
        reason          TEXT,
        upstream_status INTEGER,
        ms              INTEGER,
        thread_id       TEXT
      );
      CREATE INDEX IF NOT EXISTS audit_ts_idx   ON audit (ts DESC);
      CREATE INDEX IF NOT EXISTS audit_user_idx ON audit (user, ts DESC);
      CREATE INDEX IF NOT EXISTS audit_dec_idx  ON audit (decision, ts DESC);

      -- Append-only, enforced by the database rather than by convention.
      CREATE TRIGGER IF NOT EXISTS audit_no_update
        BEFORE UPDATE ON audit
        BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_no_delete
        BEFORE DELETE ON audit
        BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
    `);
    this.insert = this.db.prepare(`
      INSERT INTO audit (ts, user, role, device, source, method, target, params,
                         decision, reason, upstream_status, ms, thread_id)
      VALUES (@ts, @user, @role, @device, @source, @method, @target, @params,
              @decision, @reason, @upstream_status, @ms, @thread_id)
    `);
  }

  log(entry: AuditEntry): void {
    this.insert.run({
      ts: new Date().toISOString(),
      user: entry.user,
      role: entry.role,
      device: entry.device ?? null,
      source: entry.source,
      method: entry.method,
      target: entry.target ?? null,
      params: entry.params === undefined ? null : JSON.stringify(entry.params),
      decision: entry.decision,
      reason: entry.reason ?? null,
      upstream_status: entry.upstream_status ?? null,
      ms: entry.ms ?? null,
      thread_id: entry.thread_id ?? null,
    });
  }

  recent(opts: { limit?: number; user?: string; decision?: AuditDecision } = {}): unknown[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000);
    const where: string[] = [];
    const params: Record<string, unknown> = { limit };
    if (opts.user) {
      where.push('user = @user');
      params.user = opts.user;
    }
    if (opts.decision) {
      where.push('decision = @decision');
      params.decision = opts.decision;
    }
    const sql = `SELECT * FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY id DESC LIMIT @limit`;
    return this.db.prepare(sql).all(params);
  }

  close(): void {
    this.db.close();
  }
}
