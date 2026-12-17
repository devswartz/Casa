/*
 * The runner's capacity forecast alert -> ONE push to Devon per NEW alert id,
 * remembered across a casa restart (claude_notes). Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeHub, ClaudeStore, parseRunners, secretHash } from '../dist/claude.js';
import { forecastOf, forecastPush, untilWords } from '../dist/claude-forecast.js';
import { machineCardHtml } from '../web/assets/machines-view.js';

const NOW = Date.UTC(2026, 11, 16, 12);
const fc = (id, o = {}) => ({ warn: true, why: 'allowance', text: 'long runner text', alert: id ? { id, at: NOW, text: 't' } : null, runs_out_at: NOW + 3 * 86_400_000, relief: { name: 'personal', at: NOW + 4 * 86_400_000 }, remaining: 2, rate_per_day: 1.5, ...o });

function hubWith(dir) {
  const sent = [];
  const push = { configured: () => true, sendToUser: async (u, p) => { sent.push({ u, p }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } };
  const { entries } = parseRunners(`ct105:personal+work:${secretHash('r'.repeat(48))}`);
  const store = new ClaudeStore(dir);
  const hub = new ClaudeHub(store, entries, { push, audit: { log: () => {} }, log: () => {}, signingSecret: 's' });
  return { hub, sent, store };
}

test('forecastOf: checks the shape, absent or null alert is no alert', () => {
  assert.equal(forecastOf(null), null);
  assert.equal(forecastOf({ warn: true, alert: null }).alert, null);
  assert.equal(forecastOf({ warn: true, alert: { at: 1 } }).alert, null, 'no id, no alert');
  assert.equal(forecastOf(fc('capacity-1')).alert.id, 'capacity-1');
});

test('message is plain: when and which account', () => {
  const m = forecastPush(forecastOf(fc('a')), NOW);
  assert.equal(m.body, 'At this rate we run short in ~3 days (personal resets after). Slow down or expect limits.');
  assert.equal(untilWords(NOW + 5 * 3_600_000, NOW), 'in ~5 hours');
  assert.equal(untilWords(NOW - 1, NOW), 'now');
});

test('one push per NEW alert id; same id, null alert and a restart push nothing', async (t) => {
  // the hub reads the real clock; the fixture's dates are relative to NOW
  t.mock.method(Date, 'now', () => NOW);
  const dir = mkdtempSync(join(tmpdir(), 'casa-fc-'));
  let { hub, sent } = hubWith(dir);
  await hub.forecastPush('ct105', forecastOf(fc(null)));
  await hub.forecastPush('ct105', undefined);
  assert.equal(sent.length, 0);
  await hub.forecastPush('ct105', forecastOf(fc('capacity-1')));
  await hub.forecastPush('ct105', forecastOf(fc('capacity-1')));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].u, 'devon');
  assert.match(sent[0].p.aps.alert.body, /run short in ~3 days/);
  // casa restarts: same db, same id -> still quiet; a new id -> one more.
  ({ hub, sent } = hubWith(dir));
  await hub.forecastPush('ct105', forecastOf(fc('capacity-1')));
  assert.equal(sent.length, 0);
  await hub.forecastPush('ct105', forecastOf(fc('capacity-2')));
  assert.equal(sent.length, 1);
});

test('the machine card shows the forecast warning only when it warns', () => {
  const r = { id: 'ct105', online: true, accounts: [{ name: 'work' }, { name: 'personal' }], projects: [], forecast: { warn: true, text: 'we run dry in 3 d' } };
  assert.match(machineCardHtml(r, { sessions: [] }), /Usage forecast: we run dry in 3 d/);
  assert.doesNotMatch(machineCardHtml({ ...r, forecast: { warn: false, text: null } }, { sessions: [] }), /Usage forecast/);
});
