/*
 * The overview's session list (ClaudeStore.list/listTrunc, archivedList):
 * every top-level row is always served; only workers are capped.
 * Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeStore } from '../dist/claude.js';

const uid = (n) => `${String(n).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
const base = { runner: 'ct105', account: 'personal', machine: 'T', project: 'proj', cwd: '/p', status: 'done', mode: 'default', model: null, owner: 'devon',
  fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0 };

test('old managers survive a flood of newer workers; workers are capped and the cut is counted', () => {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-cap-')));
  const NOW = 1e12;
  let n = 0;
  // 5 old managers (quiet for days) ...
  const mgrs = [];
  for (let i = 0; i < 5; i++) {
    const id = uid(++n); mgrs.push(id);
    store.create({ ...base, id, title: `m${i}`, role: 'manager', created_at: 1, last_activity: NOW - 1e9 - i, root_id: id, depth: 0 });
  }
  // ... and 2 busy managers with 150 and 120 fresh workers each.
  const busy = [];
  for (let i = 0; i < 2; i++) {
    const id = uid(++n); busy.push(id);
    store.create({ ...base, id, title: `b${i}`, role: 'manager', created_at: 1, last_activity: NOW, root_id: id, depth: 0 });
    for (let w = 0; w < (i ? 120 : 150); w++) { const wid = uid(++n); store.create({ ...base, id: wid, title: `w${wid}`, role: 'worker', parent_id: id, root_id: id, depth: 1, created_at: 2, last_activity: NOW - w - i * 1000 }); }
  }
  // an older manager with a few workers: all of them must come back (under the per-manager cap)
  const small = uid(++n);
  store.create({ ...base, id: small, title: 'small', role: 'manager', created_at: 1, last_activity: NOW - 2e9, root_id: small, depth: 0 });
  for (let w = 0; w < 4; w++) store.create({ ...base, id: uid(++n), title: 'sw', role: 'worker', parent_id: small, root_id: small, depth: 1, created_at: 2, last_activity: NOW - 2e9 - w });
  // a standalone chat
  const chat = uid(++n);
  store.create({ ...base, id: chat, title: 'chat', role: null, created_at: 1, last_activity: NOW - 3e9 });

  const total = n;
  assert.ok(total > 200);
  const { rows, truncated } = store.listTrunc();
  const ids = new Set(rows.map((r) => r.id));
  for (const m of [...mgrs, ...busy, small, chat]) assert.ok(ids.has(m), `top-level ${m} served`);
  assert.equal(rows.filter((r) => r.parent_id === small).length, 4, 'small team whole');
  assert.ok(rows.filter((r) => r.parent_id === busy[0]).length <= 40, 'per-manager cap');
  assert.ok(rows.filter((r) => r.parent_id).length <= 300, 'global worker cap');
  assert.ok(rows.length < total);
  assert.equal(truncated, total - rows.length);
  assert.ok(truncated > 0);
  // newest first, and the kept workers of a manager are its newest
  const kept = rows.filter((r) => r.parent_id === busy[0]);
  assert.equal(Math.min(...kept.map((r) => NOW - r.last_activity)), 0);
  // nothing cut: truncated is 0
  const small2 = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-cap-')));
  small2.create({ ...base, id: uid(1), title: 'x', role: 'manager', created_at: 1, last_activity: 1, root_id: uid(1), depth: 0 });
  assert.deepEqual([small2.listTrunc().rows.length, small2.listTrunc().truncated], [1, 0]);
  assert.equal(store.list().length, rows.length);
});

test('archivedList returns every archived top-level row (no 200 cut)', () => {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-cap-')));
  for (let i = 1; i <= 250; i++) store.create({ ...base, id: uid(i), title: `a${i}`, role: 'manager', archived: 1, created_at: 1, last_activity: i, root_id: uid(i), depth: 0 });
  assert.equal(store.archivedList().length, 250);
});
