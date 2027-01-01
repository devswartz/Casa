// A fault is headed by what actually happened, not always "billing guard" (web/assets/team-view.js faultInfo).
import test from 'node:test';
import assert from 'node:assert/strict';
import { faultHtml, faultInfo, activityLine, BILLING_FAULTS, START_FAULTS, RETRY_FAULTS } from '../web/assets/team-view.js';
import { composerModel, homeVerdict, logHtml, sessionHeadHtml } from '../web/assets/claude-view.js';
import * as server from '../dist/claude-fault.js';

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
  assert.ok(box.includes(`<p>${DIR} was not found on that PC. Reconnect it, then send your message again.</p><details><summary>Technical details</summary><p>preflight_failed: working directory missing:`), box);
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

test('the web and the server hold the same fault codes, and classify alike', () => {
  assert.deepEqual([...BILLING_FAULTS], [...server.BILLING_FAULTS]);
  assert.deepEqual([...START_FAULTS], [...server.START_FAULTS]);
  assert.deepEqual([...RETRY_FAULTS], [...server.RETRY_FAULTS]);
  for (const f of [str(MISSING), str(OTHER), str(BILLING), 'not_init: x', 'something_new: x', '']) {
    const web = faultInfo(f); const srv = server.faultOf(f);
    assert.equal(web.kind, srv.kind === 'other' ? 'stopped' : srv.kind, f);
    assert.equal(web.retry, srv.retry, f);
  }
  for (const c of RETRY_FAULTS) assert.ok(START_FAULTS.has(c) && !BILLING_FAULTS.has(c), c);
});

test('the message box is open for a chat that could not start, and closed otherwise', () => {
  const box = (fault, o = {}) => composerModel({ online: true, status: 'fault', queue: true, fault, ...o });
  assert.equal(box(str(MISSING)).blocked, false);
  assert.equal(box(str(MISSING)).placeholder, 'Send your message again…');
  assert.equal(box(str(OTHER)).blocked, false);
  for (const f of [str(BILLING), 'permission_mode_mismatch: x', 'something_new: x', null]) assert.equal(box(f).blocked, true, String(f));
  assert.equal(box(str(MISSING), { lock: 'Watch only' }).blocked, true);
});

test('a worker page gives no advice to send a message', () => {
  const box = faultHtml(str(MISSING), { worker: true });
  assert.match(box, /was not found on that PC\.<\/p>/);
  assert.doesNotMatch(faultHtml(str(OTHER), { worker: true }), /Send your message/);
});

test('refusals and the phone push say what happened', () => {
  assert.equal(server.faultRefusal(str(BILLING)), 'this session was stopped by the billing guard; start a new one');
  assert.equal(server.faultRefusal(str(MISSING)), `${DIR} was not found: reconnect it, then send your message again`);
  assert.match(server.faultRefusal('not_init: x'), /could not start this session; start a new one/);
  assert.equal(server.faultPush('Engine', str(BILLING)).title, 'Claude session stopped (billing guard)');
  assert.deepEqual(server.faultPush('Engine', str(MISSING)), { title: 'Claude folder not found', body: `Engine — ${DIR} was not found. Reconnect it, then send your message again.` });
  assert.equal(server.faultPush('Engine', str(OTHER)).title, 'Claude session couldn’t start');
  assert.equal(server.faultPush('Engine', null).title, 'Claude session stopped');
});
