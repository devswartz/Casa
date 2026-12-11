/*
 * The Needs-you cards (web/assets/needs-view.js): the real text on each card,
 * the colour per meaning, nothing at all when nothing needs Devon, the answer
 * bodies posted for questions, plans and approvals (same as the chat card),
 * the badge, escaping, and the click wiring over a tiny fake DOM-free harness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { agoShort, answerBody, needsCount, needsHtml, needsReset, tabBadgeHtml } from '../web/assets/needs-view.js';

const NOW = 1_800_000_000_000;
const Q = { id: 'question:s1:r1', kind: 'question', sid: 's1', rid: 'r1', project: 'notivelo', title: 'Notivelo', at: NOW - 4 * 60_000, headline: 'Draft the CMD Line brief now?', body: 'Yes · Wait',
  ask: { tool: 'AskUserQuestion', input: { questions: [{ question: 'Draft the CMD Line brief now?', header: 'Brief', multiSelect: false, options: [{ label: 'Yes', description: 'go' }, { label: 'Wait' }] }] } } };
const P = { id: 'plan:s2:p1', kind: 'plan', sid: 's2', rid: 'p1', project: 'ha', title: 'Home Assistant', at: NOW - 60_000, headline: 'Ship the thing', body: 'build it', ask: { tool: 'ExitPlanMode', input: { plan: '# Ship the thing\n1. build it' } } };
const A = { id: 'approval:s3:b1', kind: 'approval', sid: 's3', rid: 'b1', project: 'x32', title: 'X32', at: NOW, headline: 'Wants to use Bash', body: 'npm run deploy', ask: { tool: 'Bash', input: { command: 'npm run deploy' } } };
const F = { id: 'fault:s4', kind: 'fault', sid: 's4', project: 'p', title: 'Petersen', at: NOW - 3_600_000, headline: 'Stopped by a fault', body: 'billing_guard: api key' };
const T = { id: 'team:s5', kind: 'team', sid: 's5', project: 'p', title: 'Home Assistant', at: NOW - 12 * 60_000, headline: 'Team finished', body: '1 worker: 1 done' };

test('nothing needs him: no section at all, no badge', () => {
  assert.equal(needsHtml([], NOW), '');
  assert.equal(needsHtml(undefined, NOW), '');
  assert.equal(needsCount({}), 0);
  assert.equal(tabBadgeHtml(0), '');
});

test('each card shows its real text, kind, project and age; colours by meaning', () => {
  needsReset();
  const html = needsHtml([Q, P, A, F, T], NOW);
  assert.match(html, /Needs you <b>5<\/b>/);
  assert.match(html, /Draft the CMD Line brief now\?/);
  assert.match(html, /Question · Notivelo/);
  assert.match(html, /<s>4m<\/s>/);
  assert.match(html, /npm run deploy/);
  assert.match(html, /class="cn bad"[^>]*data-id="fault:s4"/);
  assert.match(html, /class="cn done"[^>]*data-id="team:s5"/);
  assert.match(html, /class="cn wait"[^>]*data-id="question:s1:r1"/);
  // Approval: Allow/Deny right on the card. Question: Answer + Open chat. Fault/team: Open chat only.
  const card = (id) => html.split('<article').find((c) => c.includes(`data-id="${id}"`));
  assert.match(card(A.id), /data-act="allow"/);
  assert.match(card(Q.id), /data-act="toggle"[^>]*>Answer</);
  assert.doesNotMatch(card(F.id), /data-act="allow"|data-act="toggle"/);
  assert.match(card(F.id), /data-act="open"/);
});

test('a question has its options in a hidden inline form; opened cards come back open with their draft', () => {
  needsReset();
  assert.match(needsHtml([Q], NOW), /<form class="cn-form" data-kind="question" hidden>/);
  assert.match(needsHtml([Q], NOW), /name="q0" value="Yes"/);
});

test('answer bodies match the chat card: question answers by question text, skip, plan, approval', () => {
  assert.deepEqual(answerBody(Q, 'answer', { picked: [['Yes']], other: [''] }), { rid: 'r1', behavior: 'allow', answers: { 'Draft the CMD Line brief now?': 'Yes' } });
  assert.deepEqual(answerBody(Q, 'answer', { picked: [['Yes']], other: ['but tomorrow'] }).answers, { 'Draft the CMD Line brief now?': 'Yes, but tomorrow' });
  assert.deepEqual(answerBody(Q, 'answer', { picked: [[]], other: [''] }).answers, { 'Draft the CMD Line brief now?': '[No preference]' });
  assert.deepEqual(answerBody(Q, 'deny', {}), { rid: 'r1', behavior: 'deny', message: 'Devon skipped the question.' });
  assert.deepEqual(answerBody(P, 'allow', {}), { rid: 'p1', behavior: 'allow', then_mode: undefined });
  assert.equal(answerBody(P, 'allow-edits', {}).then_mode, 'acceptEdits');
  assert.deepEqual(answerBody(P, 'deny', { msg: ' fewer steps ' }), { rid: 'p1', behavior: 'deny', message: 'fewer steps' });
  assert.deepEqual(answerBody(A, 'deny', {}), { rid: 'b1', behavior: 'deny', message: undefined });
  assert.equal(answerBody(A, 'allow', {}).behavior, 'allow');
});

test('text from the model is escaped', () => {
  needsReset();
  const evil = { ...F, headline: '<img src=x onerror=alert(1)>', body: '"><script>x</script>', title: '<b>t</b>' };
  const html = needsHtml([evil], NOW);
  assert.doesNotMatch(html, /<img|<script|<b>t/);
});

test('badge and ages', () => {
  assert.equal(needsCount({ needs: [Q, P] }), 2);
  assert.match(tabBadgeHtml(2), />2</);
  assert.match(tabBadgeHtml(14), />9\+</);
  assert.equal(agoShort(NOW, NOW), 'now');
  assert.equal(agoShort(NOW - 90 * 60_000, NOW), '2h');
  assert.equal(agoShort(NOW - 3 * 86_400_000, NOW), '3d');
});

test('the stylesheet is linked, and every display rule has a [hidden] guard', () => {
  assert.match(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'), /claude-home\.css\?v=/);
  const css = readFileSync(new URL('../web/assets/claude-home.css', import.meta.url), 'utf8');
  for (const sel of ['.cn-acts', '.cn-form']) assert.match(css, new RegExp(`\\${sel}\\[hidden\\]\\{display:none\\}`));
});

// ---- sub-managers fold into their lead's card (2026-12-11) ----
{
  const { foldNeeds } = await import('../web/assets/needs-view.js');
  const crew = (total, done, stopped = 0) => ({ total, done, lost: 0, failed: 0, stopped });
  const lead = { id: 'team:L', kind: 'team', sid: 'L', runner: 'workpc', machine: 'W', project: 'Suite', title: 'Suite', at: NOW - 5000, headline: 'Team finished', body: '59 workers: 59 done', crew: crew(59, 59) };
  const sub = (k, n, d, st) => ({ id: `team:S${k}`, kind: 'team', sid: `S${k}`, runner: 'workpc', machine: 'W', project: `Suite P${k}`, title: `Suite P${k}`, at: NOW - k, headline: 'Team finished', body: '', crew: crew(n, d, st), lead: 'Suite', lead_sid: 'L' });
  const subQ = { ...Q, id: 'question:S9:r', sid: 'S9', project: 'Suite Documents', title: 'Suite Documents', lead: 'Suite', lead_sid: 'L' };

  test('sub-manager team cards merge into the lead card; counts add up; each part opens', () => {
    needsReset();
    const list = [lead, sub(1, 100, 100), sub(2, 80, 78, 2)];
    const out = foldNeeds(list, { on: true });
    assert.equal(out.length, 1);
    assert.equal(out[0].subs.length, 2);
    assert.equal(needsCount({ needs: list }, { on: true }), 1);
    const html = needsHtml(list, NOW, { on: true });
    assert.match(html, /\+ 2 sub-managers: 180 workers: 178 done · 2 stopped/);
    assert.match(html, /59 workers: 59 done/);
    assert.match(html, /data-act="open" data-sid="S2">Suite P2</);
  });

  test('no lead card yet: one is made on the lead session; questions stay, labelled Suite › Documents', () => {
    needsReset();
    const out = foldNeeds([sub(1, 5, 5), subQ], {});
    assert.equal(out.length, 2);
    const q = out.find((n) => n.kind === 'question');
    assert.equal(q.title, 'Suite › Suite Documents');
    const t = out.find((n) => n.kind === 'team');
    assert.equal(t.sid, 'L');
    assert.equal(t.subs.length, 1);
  });

  test('the flat toggle shows everything separately as before', () => {
    const list = [lead, sub(1, 5, 5), subQ];
    assert.equal(foldNeeds(list, { flat: true }).length, 3);
    assert.equal(needsCount({ needs: list }, { flat: true }), 3);
  });
}
