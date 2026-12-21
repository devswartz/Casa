import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prettyModel, modelOption } from '../web/assets/session-sheet.js';

test('full model ids read as a person says them', () => {
  assert.equal(prettyModel('claude-sonnet-5-5'), 'Sonnet 5.5');
  assert.equal(prettyModel('sonnet-5-5'), 'Sonnet 5.5');
  assert.equal(prettyModel('claude-fable-5-2'), 'Fable 5.2');
  assert.equal(prettyModel('weird-thing'), 'weird-thing');
});

test('a full id selects its family alias when the runner offers it, never a clipped extra button', () => {
  const ms = [{ value: 'sonnet', label: 'Sonnet' }, { value: 'opus', label: 'Opus' }];
  assert.equal(modelOption(ms, 'claude-sonnet-5-5'), 'sonnet');
  assert.equal(modelOption(ms, 'opus'), 'opus');
  assert.equal(modelOption(ms, 'claude-fable-5-2'), 'claude-fable-5-2');
  assert.equal(modelOption(ms, ''), '');
});

import { modelPills, parseModel } from '../web/assets/session-sheet.js';

const TODAY = [
  { value: 'default', label: 'Default' },
  { value: 'claude-fable-5-2', label: 'Fable 5.2' }, { value: 'claude-fable-5-1', label: 'Fable 5.1' },
  { value: 'claude-opus-4-8', label: 'Opus 4.8' }, { value: 'claude-opus-4-7', label: 'Opus 4.7' }, { value: 'claude-opus-4-6', label: 'Opus 4.6' },
  { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6' }, { value: 'claude-sonnet-4-5', label: 'Sonnet 4.5' },
  { value: 'claude-haiku-4-5', label: 'Haiku 4.5' },
];

test('parseModel reads family and version from the id, else the label', () => {
  assert.deepEqual(parseModel({ value: 'claude-opus-4-8' }), { family: 'opus', ver: [4, 8], flavor: '' });
  assert.deepEqual(parseModel({ value: 'x1', label: 'Opus 4.10' }), { family: 'opus', ver: [4, 10], flavor: '' });
  assert.equal(parseModel({ value: 'opus' }).ver, null);
});

test('one pill per family, newest only (numeric compare: 4.10 > 4.9)', () => {
  const { pills } = modelPills(TODAY.filter((m) => m.value !== 'default'), '');
  assert.deepEqual(pills.map((p) => p[1]), ['Fable 5.2', 'Opus 4.8', 'Sonnet 4.6', 'Haiku 4.5']);
  const x = modelPills([{ value: 'claude-opus-4-9' }, { value: 'claude-opus-4-10' }], '');
  assert.deepEqual(x.pills, [['claude-opus-4-10', 'Opus 4.10']]);
});

test('an older current model stays as an extra pill marked current; aliases pass through', () => {
  const ms = TODAY.filter((m) => m.value !== 'default');
  const { pills, cur } = modelPills(ms, 'claude-opus-4-6');
  assert.equal(cur, 'claude-opus-4-6');
  assert.deepEqual(pills.at(-1), ['claude-opus-4-6', 'Opus 4.6 (current)']);
  assert.equal(pills.length, 5);
  const al = modelPills([{ value: 'sonnet', label: 'Sonnet' }, { value: 'opus', label: 'Opus' }], 'sonnet');
  assert.deepEqual(al.pills, [['sonnet', 'Sonnet'], ['opus', 'Opus']]);
});

// supportedModels() from the agent SDK 0.3.354 (bundled Claude Code 2.1.354), read 2026-12-21:
// the aliases now resolve to Opus 5.6 / Sonnet 5.6 and the previous versions stay as explicit ids.
const SDK_354 = [
  ['default', 'Default (recommended)'], ['opus', 'Opus 5.6'], ['claude-opus-5-5', 'Opus 5.5'], ['fable', 'Fable 5.2'],
  ['sonnet', 'Sonnet 5.6'], ['claude-sonnet-5-5', 'Sonnet 5.5'], ['haiku', 'Haiku 5.5'], ['claude-fable-5-1', 'Fable 5.1'],
  ['claude-haiku-4-5-20251001', 'Haiku 4.5'], ['claude-sonnet-5', 'Sonnet 5'], ['claude-opus-5', 'Opus 5'],
].map(([value, label]) => ({ value, label }));

test('5.6: ids read as "Opus 5.6", a 5.6 session selects the alias, and the alias (labelled 5.6) beats the 5.5 id', () => {
  assert.equal(prettyModel('claude-opus-5-6'), 'Opus 5.6');
  assert.equal(prettyModel('claude-sonnet-5-6'), 'Sonnet 5.6');
  assert.equal(modelOption(SDK_354, 'claude-opus-5-6'), 'opus');
  assert.equal(modelOption(SDK_354, 'claude-sonnet-5-6'), 'sonnet');
  const { pills, cur } = modelPills(SDK_354.filter((m) => m.value !== 'default'), 'claude-opus-5-6');
  assert.equal(cur, 'opus');
  assert.deepEqual(pills, [['opus', 'Opus 5.6'], ['fable', 'Fable 5.2'], ['sonnet', 'Sonnet 5.6'], ['haiku', 'Haiku 5.5']]);
  // A session still on 5.5 keeps an extra pill rather than silently showing 5.6.
  assert.deepEqual(modelPills(SDK_354, 'claude-opus-5-5').pills.at(-1), ['claude-opus-5-5', 'Opus 5.5 (current)']);
});
