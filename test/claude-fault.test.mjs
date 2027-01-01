// A fault is headed by what actually happened, not always "billing guard" (web/assets/team-view.js faultInfo).
import test from 'node:test';
import assert from 'node:assert/strict';
import { faultHtml, faultInfo, activityLine } from '../web/assets/team-view.js';
import { homeVerdict, logHtml, sessionHeadHtml } from '../web/assets/claude-view.js';

const DIR = 'R:\\Drawing Automation\\engine';
const MISSING = { code: 'preflight_failed', detail: `working directory missing: ${DIR} does not exist, so Claude Code could not start in it (the SDK said: native binary exists but failed to launch) [code ENOENT; cwd ${DIR} is MISSING; no stderr]` };
const BILLING = { code: 'api_key_in_use', detail: 'init reports apiKeySource=ANTHROPIC_API_KEY' };
const OTHER = { code: 'preflight_failed', detail: "could not read Claude Code's account state: boom" };
const str = (f) => `${f.code}: ${f.detail}`;

/** All three places: the session header, the transcript line and the project row. */
function places(f) {
  const s = { id: 'x', runner: 'r', project: 'p', title: 't', status: 'fault', role: 'manager', fault: str(f) };
  return [sessionHeadHtml(s, { runners: [] }, true), logHtml([{ seq: 1, ts: 0, e: { k: 'fault', ...f } }]), activityLine(s)[0]];
}

test('billing-guard faults keep the billing heading', () => {
  for (const code of ['api_key_in_use', 'wrong_credential', 'third_party_provider', 'overage_in_use', 'account_mismatch']) {
    assert.equal(faultInfo(`${code}: x`).title, 'Stopped by the billing guard', code);
  }
  for (const html of places(BILLING)) assert.match(html, /Stopped by the billing guard/);
  assert.match(faultHtml(str(BILLING)), /apiKeySource=ANTHROPIC_API_KEY/);
});

test('a missing working directory says "Folder not found", names it, and folds the technical text away', () => {
  for (const html of places(MISSING)) {
    assert.match(html, /Folder not found/);
    assert.doesNotMatch(html, /billing/i);
  }
  const box = faultHtml(str(MISSING));
  assert.ok(box.includes(`<p>${DIR} was not found. Check its drive is connected on that PC.</p><details><summary>Technical details</summary><p>preflight_failed: working directory missing:`), box);
  assert.match(box, /the SDK said/);
});

test('other start failures and unknown codes get a neutral heading', () => {
  for (const code of ['preflight_failed', 'preflight_unreadable', 'not_init', 'permission_mode_mismatch', 'worktree_missing']) {
    assert.equal(faultInfo(`${code}: x`).title, 'Couldn\u2019t start', code);
  }
  for (const html of places(OTHER)) {
    assert.match(html, /Couldn\u2019t start/);
    assert.doesNotMatch(html, /billing|Folder not found/i);
  }
  assert.equal(faultInfo('something_new: x').title, 'Session stopped');
  assert.equal(faultInfo(null).title, 'Session stopped');
});

test('fault text is escaped, in the folder sentence and the raw details', () => {
  const box = faultHtml('preflight_failed: working directory missing: /tmp/<img src=x> does not exist, so Claude Code could not start in it');
  assert.doesNotMatch(box, /<img/);
  assert.match(box, /&lt;img/);
  assert.doesNotMatch(faultHtml('api_key_in_use: <script>'), /<script>/);
});

test('the home verdict names the billing guard only when every fault is one', () => {
  const R = { id: 'r', online: true };
  const s = (id, f) => ({ id, runner: 'r', project: id, status: 'fault', fault: str(f) });
  assert.deepEqual(homeVerdict({ runners: [R], sessions: [s('a', BILLING)] }), ['bad', '1 billing-guard fault']);
  assert.deepEqual(homeVerdict({ runners: [R], sessions: [s('a', MISSING)] }), ['bad', '1 fault']);
  assert.deepEqual(homeVerdict({ runners: [R], sessions: [s('a', BILLING), s('b', OTHER)] }), ['bad', '2 faults']);
});
