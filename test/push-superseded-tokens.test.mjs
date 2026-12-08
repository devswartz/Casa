// One phone, several tokens (reinstalls / new builds): only the newest rings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Push } from '../dist/push.js';

test('devicesFor skips tokens superseded by a newer registration of the same device name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'push-'));
  const push = new Push(dir);
  const db = new Database(join(dir, 'casa.db'));
  const ins = db.prepare('INSERT INTO devices (token,user,name,created_at,last_seen) VALUES (?,?,?,?,?)');
  ins.run('old1', 'devon', 'iPhone', '2026-12-03T00:00:00Z', '2026-12-05T14:00:00Z');
  ins.run('old2', 'devon', 'iPhone', '2026-12-05T15:00:00Z', '2026-12-07T13:54:00Z');
  ins.run('new', 'devon', 'iPhone', '2026-12-07T13:57:00Z', '2026-12-08T20:44:00Z');
  ins.run('pad', 'devon', 'iPad', '2026-12-02T00:00:00Z', '2026-12-07T21:31:00Z');
  ins.run('vida', 'vida', 'iPhone', '2026-12-03T00:00:00Z', '2026-12-08T20:40:00Z');
  assert.deepEqual(push.devicesFor('devon').sort(), ['new', 'pad']);
  assert.deepEqual(push.devicesFor('vida'), ['vida']);
});
