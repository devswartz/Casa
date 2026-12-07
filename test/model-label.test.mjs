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
