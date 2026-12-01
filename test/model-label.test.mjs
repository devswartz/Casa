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
