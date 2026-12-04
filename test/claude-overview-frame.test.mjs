/*
 * The phone socket's overview frame (src/claude.ts phoneOverviewFrame): rows
 * without their task/report text, everything else as GET /api/v1/claude has
 * it; the HTTP overview keeps the full rows; no phone, no frame built.
 * Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeHub, ClaudeStore, parseRunners, secretHash, phoneOverviewFrame } from '../dist/claude.js';

test('phoneOverviewFrame drops task and report and keeps every other field', () => {
  const big = 'x'.repeat(8000);
  const ov = {
    runners: [{ id: 'ct105' }], needs: [], generated: 1,
    sessions: [
      { id: 'a', title: 'Worker', status: 'done', parent_id: 'm', task: big, report: JSON.stringify({ status: 'done', summary: big }), last_activity: 2 },
      { id: 'm', title: 'Manager', status: 'idle', parent_id: null, task: null, report: null, last_activity: 1 },
    ],
  };
  const f = JSON.parse(phoneOverviewFrame(ov));
  assert.equal(f.type, 'overview');
  assert.deepEqual(f.runners, ov.runners);
  assert.equal(f.generated, 1);
  assert.equal(f.sessions.length, 2);
  for (const s of f.sessions) { assert.ok(!('task' in s)); assert.ok(!('report' in s)); }
  assert.deepEqual(f.sessions[0], { id: 'a', title: 'Worker', status: 'done', parent_id: 'm', last_activity: 2 });
  assert.ok(phoneOverviewFrame(ov).length < 400, 'the 16 KB of text stays off the socket');
  assert.equal(ov.sessions[0].task, big, 'the input is not mutated');
});

test('the phone gets the slim frame; GET-side overview() keeps task and report', async () => {
  const SECRET = 'r'.repeat(48);
  const dir = mkdtempSync(join(tmpdir(), 'casa-ovframe-'));
  const store = new ClaudeStore(dir);
  const { entries } = parseRunners(`ct105:personal:${secretHash(SECRET)}`);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's3cret' });
  const row = { id: '22222222-bbbb-4bbb-8bbb-222222222222' };
  store.create({ id: row.id, runner: 'ct105', account: 'personal', machine: 'HomeLab', project: 'proj', cwd: '/srv/proj', title: 'Fix the gate', status: 'idle', mode: 'default', model: null, owner: 'devon', created_at: 1, last_activity: 1, fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0 });
  store.update(row.id, { task: 'a long brief', report: JSON.stringify({ status: 'done', summary: 'did it' }) });
  const full = hub.overview().sessions.find((s) => s.id === row.id);
  assert.equal(full.task, 'a long brief');
  assert.match(full.report, /did it/);

  const sent = [];
  hub.attachPhone({ readyState: 1, on: () => {}, send: (s) => sent.push(JSON.parse(s)) }, { user: 'devon', role: 'admin' });
  hub.broadcastOverview();
  assert.equal(sent.length, 2, 'one on attach, one broadcast');
  for (const f of sent) {
    assert.equal(f.type, 'overview');
    const s = f.sessions.find((x) => x.id === row.id);
    assert.ok(s, 'the row is listed');
    assert.equal(s.title, full.title);
    assert.ok(!('task' in s) && !('report' in s));
  }
});

test('broadcastOverview builds nothing when no phone is connected', () => {
  const SECRET = 'r'.repeat(48);
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-ovframe-')));
  const { entries } = parseRunners(`ct105:personal:${secretHash(SECRET)}`);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's3cret' });
  let built = 0;
  const orig = hub.overview.bind(hub);
  hub.overview = () => { built++; return orig(); };
  hub.broadcastOverview();
  assert.equal(built, 0);
});
