/*
 * Lost workers (Notivelo on the Work PC, 2026-12-07/08: 21 workers left
 * "lost" across three runner crashes, two of them had already reported done,
 * and resuming some failed at once with "its Claude Code session stopped
 * (fault)").
 *   1) lost workers never count as active (the team cap);
 *   2) a stored final report wins over working/lost at load, and repairs old state files;
 *   3) a resume that cannot open the old session falls back to a fresh one on the same branch;
 *   4) the sweep: every lost worker's manager hears once, over 24 h = "needs your decision".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Team, LOST_AUTO_MAX_AGE_MS } from '../src/team.mjs';
import { fakeSdk, fakeZ } from './fake-sdk.mjs';
import { git, makeRepo } from './git-repo.mjs';

const until = async (p, ms = 4000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const H = 3_600_000;

function setup({ wt = {} } = {}) {
  const { base, repo } = makeRepo();
  const wtPath = join(base, 'wt-w1');
  git(repo, 'worktree', 'add', '-q', '-b', 'casa/w1', wtPath);
  const statePath = join(mkdtempSync(join(tmpdir(), 'casa-lost-')), 'team-state.json');
  const launched = [];
  const emitted = [];
  const spawns = [];
  let now = Date.now();
  const mk = (o = {}) => new Team({
    sdk: fakeSdk(), z: fakeZ, wt, statePath, casaFeatures: () => ['team1'],
    launch: (n, content, x) => { launched.push({ sid: n.sid, text: content[0].text, resume: x.resume }); },
    live: () => null, sendDurable: (f) => spawns.push(f), emit: (sid, e) => emitted.push({ sid, ...e }),
    now: () => now, wakeDebounceMs: 1, ...o,
  });
  const mgr = { sid: 'mgr', parent: null, root: 'mgr', depth: 0, role: 'manager', project: 'p', state: 'working', scope: [''], cwd: base, usage: { units: 0 } };
  const w = (sid, x) => ({
    sid, parent: 'mgr', root: 'mgr', depth: 1, role: 'worker', project: 'p', title: `task ${sid}`, task: `do ${sid}`, cwd: wtPath, worktree: wtPath, branch: 'casa/w1',
    repo, target: 'main', base: 'main', scope: [''], budget: { minutes: 600, units: 4_000_000 }, usage: { units: 0 }, started: now - 10 * 60_000, lastTs: now - 60_000, state: 'working', ...x,
  });
  const write = (nodes) => writeFileSync(statePath, JSON.stringify({ v: 1, nodes }));
  return { base, repo, wtPath, statePath, launched, emitted, spawns, mk, mgr, w, write, tick: (ms) => { now += ms; }, get now() { return now; } };
}

const mgrText = (s) => s.launched.filter((l) => l.sid === 'mgr').map((l) => l.text).join('\n');

test('a manager an older runner saved with its RESOLVED model goes back to the alias, once; a choice saved since is kept', () => {
  const s = setup();
  const models = () => { const t = s.mk(); const m = ['mgr', 'm2', 'm3', 'w1'].map((x) => t.get(x).model); t.saveSync(); t.stopAll(); return m; };
  const m = (sid, model) => ({ ...s.mgr, sid, root: sid, model });
  s.write([m('mgr', 'claude-opus-5-5'), m('m2', 'claude-sonnet-5-5[1m]'), m('m3', null), s.w('w1', { state: 'done', model: 'claude-opus-5-5' })]);
  assert.deepEqual(models(), ['opus', 'sonnet[1m]', null, 'claude-opus-5-5'], 'a worker\'s model was always the choice');
  const t = s.mk();
  t.setModel(t.get('mgr'), 'claude-opus-5-5');
  t.saveSync(); t.stopAll();
  assert.equal(models()[0], 'claude-opus-5-5', 'a deliberate pin survives restarts');
});

test('lost 1: lost workers never count as active, so they do not hold the team cap', () => {
  const s = setup();
  const nodes = [s.mgr, ...Array.from({ length: 21 }, (_, i) => s.w(`l${i}`, { state: 'lost' })), s.w('run', { state: 'working' })];
  s.write(nodes);
  const t = s.mk();
  t.get('run').state = 'working';   // load() saw a restart; it runs again in this process
  assert.equal(t.activeInTree('mgr').length, 1, 'only the running worker');
  const list = t.managerTools(t.get('mgr')).find((x) => x.name === 'list_workers');
  return list.handler({ detail: true }).then((r) => {
    const d = JSON.parse(r.content[0].text);
    assert.equal(d.caps.active, 1);
    t.stopAll();
  });
});

test('lost 2: a worker that reported before the crash stays done (and an old state file that saved it lost is repaired); the manager and casa hear it once', async () => {
  const s = setup();
  const rep = { status: 'done', summary: 'all merged-ready', at: s.now - 47 * H };
  s.write([
    s.mgr,
    s.w('ba07d384', { state: 'working', report: rep }),                  // reported, crashed before its turn end
    s.w('8fa2b580', { state: 'lost', report: { ...rep, status: 'blocked' }, detail: 'the runner restarted while this was running', lostNotified: s.now - H }),   // an older runner saved it lost
    s.w('syn', { state: 'lost', report: { status: 'done', summary: 'x', synthetic: true } }),   // a stand-in report does not count
    s.w('plain', { state: 'working' }),
  ]);
  const t = s.mk();
  assert.equal(t.get('ba07d384').state, 'done');
  assert.equal(t.get('ba07d384').restartLost, undefined, 'not up for resuming');
  assert.equal(t.get('8fa2b580').state, 'blocked');
  assert.equal(t.get('syn').state, 'lost');
  assert.equal(t.get('plain').state, 'lost');
  const r = await t.resumeLost();
  assert.deepEqual(r.filter((x) => x.reported).map((x) => [x.sid, x.reported]), [['ba07d384', 'done'], ['8fa2b580', 'blocked']]);
  assert.ok(!s.launched.some((l) => l.sid === 'ba07d384' || l.sid === '8fa2b580'), 'a finished worker is never relaunched');
  const ev = s.emitted.filter((e) => e.k === 'team' && e.sid === 'ba07d384');
  assert.equal(ev.at(-1).state, 'done');
  assert.equal(ev.at(-1).report.summary, 'all merged-ready');
  await until(() => s.launched.some((l) => l.sid === 'mgr'));
  assert.match(mgrText(s), /- ba07d384 \(task ba07d384\) reported done before the runner restarted/);
  assert.match(mgrText(s), /- 8fa2b580 \(task 8fa2b580\) reported blocked before the runner restarted/);
  // Persisted: the next start says nothing more about them.
  t.save();
  await until(() => !t.saving);
  t.stopAll();
  const t2 = s.mk();
  assert.equal(t2.get('ba07d384').state, 'done');
  assert.deepEqual((await t2.resumeLost()).filter((x) => x.reported), []);
  t2.stopAll();
});

test('lost 3: a resume whose old session cannot be opened continues in a FRESH session on the same branch, briefed; the manager is told; the old id still reaches it', async () => {
  const s = setup({ wt: { ahead: async () => ['abc1234 add parser', 'def5678 tests'], dirtyAll: async () => ['src/a.mjs'], changed: async () => ['src/a.mjs'] } });
  s.write([s.mgr, s.w('98115a55', { state: 'lost', report: null, lastText: 'half way through the parser', detail: 'the runner restarted while this was running', lostNotified: s.now })]);
  const t = s.mk();
  const tools = t.managerTools(t.get('mgr'));
  const msg = tools.find((x) => x.name === 'message_worker');
  const r = JSON.parse((await msg.handler({ id: '98115a55', text: 'please carry on' })).content[0].text);
  assert.equal(r.resumed, true);
  assert.deepEqual(s.launched.at(-1), { sid: '98115a55', text: '[team] From your manager: please carry on', resume: true });
  // The CLI could not open the conversation: preflight found no process.
  t.sessionEnded('98115a55', 'fault', { fault: { code: 'preflight_failed', detail: "could not read Claude Code's account state: No conversation found" } });
  await until(() => t.get('98115a55').continuedAs);
  const old = t.get('98115a55');
  const nu = t.get(old.continuedAs);
  assert.equal(old.state, 'stopped');
  assert.match(old.detail, /could not be resumed \(fault: preflight_failed: .*No conversation found\); continued in a fresh session/);
  assert.equal(old.worktree, null, 'the worktree is the new worker\'s now');
  assert.equal(nu.state, 'working');
  assert.equal(nu.continues, '98115a55');
  assert.equal(nu.branch, 'casa/w1');
  assert.equal(nu.worktree, s.wtPath);
  assert.equal(nu.parent, 'mgr');
  const fresh = s.launched.find((l) => l.sid === nu.sid);
  assert.equal(fresh.sid, nu.sid);
  assert.equal(fresh.resume, false);
  assert.match(fresh.text, /^\[fresh session\] You are continuing a casa worker's task in a NEW Claude Code session/);
  assert.match(fresh.text, /abc1234 add parser\n {2}def5678 tests/);
  assert.match(fresh.text, /Uncommitted files in the worktree \(1\): src\/a\.mjs/);
  assert.match(fresh.text, /Its last message: half way through the parser/);
  assert.match(fresh.text, /The message it was being resumed with: \[team\] From your manager: please carry on/);
  assert.match(fresh.text, /The original task:\ndo 98115a55$/);
  assert.equal(s.spawns.at(-1).type, 'spawn');
  assert.equal(s.spawns.at(-1).sid, nu.sid);
  await until(() => /RESUMED IN A FRESH SESSION/.test(mgrText(s)));
  assert.match(mgrText(s), new RegExp(`98115a55 its old session could not be resumed \\(fault: preflight_failed: .*\\), so it continues as ${nu.sid.slice(0, 8)}`));
  // The old id reaches the new worker.
  const g = JSON.parse((await tools.find((x) => x.name === 'get_result').handler({ id: '98115a55' })).content[0].text);
  assert.equal(g.id, nu.sid.slice(0, 8));
  t.stopAll();
});

test('lost 3: a billing fault on resume is final (no fresh session), and its reason is visible to the manager; a resume that already spoke fails normally', async () => {
  const s = setup();
  s.write([s.mgr, s.w('aff210ff', { state: 'lost' }), s.w('spoke', { state: 'lost' })]);
  const t = s.mk();
  const msg = t.managerTools(t.get('mgr')).find((x) => x.name === 'message_worker');
  await msg.handler({ id: 'aff210ff', text: 'go' });
  t.sessionEnded('aff210ff', 'fault', { fault: { code: 'api_key_in_use', detail: 'Claude Code reports apiKeySource=ANTHROPIC_API_KEY' } });
  assert.equal(t.get('aff210ff').state, 'failed');
  assert.match(t.get('aff210ff').detail, /its session stopped \(fault: api_key_in_use: Claude Code reports apiKeySource=ANTHROPIC_API_KEY\)/);
  assert.equal(t.get('aff210ff').continuedAs, undefined);
  // The manager's next tool call carries the news (its inbox rides tool results).
  const r2 = JSON.parse((await msg.handler({ id: 'spoke', text: 'go' })).content[0].text);
  assert.match(r2.updates[0].text, /^failed: its Claude Code session stopped \(fault: api_key_in_use: /);
  t.observe(t.get('spoke'), { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'on it' }] } });
  t.sessionEnded('spoke', 'error', { detail: 'boom' });
  assert.equal(t.get('spoke').state, 'failed');
  assert.match(t.get('spoke').detail, /\(error: boom\)/);
  await until(() => /spoke/.test(mgrText(s)));
  assert.match(mgrText(s), /- spoke \(task spoke\) failed: its Claude Code session stopped \(error: boom\)/);
  assert.equal(s.spawns.length, 0);
  t.stopAll();
});

test('lost 4: the sweep tells each manager ONCE about every lost worker, with age and reason; over 24 h is "needs your decision", newer ones follow the auto-resume rules', async () => {
  const s = setup();
  // Lost by an older runner (no restartLost, never told), at various ages.
  s.write([
    s.mgr,
    s.w('old1', { state: 'lost', detail: 'the runner restarted while this was running', lastTs: s.now - 47 * H }),
    s.w('new1', { state: 'lost', detail: 'the runner restarted while this was running', lastTs: s.now - 2 * H }),
    s.w('told', { state: 'lost', detail: 'the runner restarted while this was running', lastTs: s.now - 2 * H, lostNotified: s.now - H }),
    s.w('crash', { state: 'working', lastTs: s.now - 30 * H }),   // lost by THIS restart, but idle for 30 h
  ]);
  const t = s.mk();
  const r = await t.resumeLost();
  const by = Object.fromEntries(r.map((x) => [x.sid, x]));
  assert.equal(by.new1.resumed, true, 'newer than 24 h: the usual rules, and they allow it');
  assert.equal(by.old1.resumed, false);
  assert.equal(by.old1.decision, true);
  assert.match(by.old1.why, /lost 47h00m ago \(over 24 h\).*needs your decision/);
  assert.equal(by.crash.decision, true);
  assert.equal(by.told, undefined, 'already told: not again');
  assert.ok(!s.launched.some((l) => ['old1', 'crash', 'told'].includes(l.sid)));
  assert.match(t.get('old1').detail, /^the runner restarted while this was running; not resumed: it was lost 47h00m ago/);
  // casa hears the state (the phone stops showing them as working).
  assert.ok(s.emitted.some((e) => e.sid === 'old1' && e.k === 'team' && e.state === 'lost'));
  await until(() => s.launched.some((l) => l.sid === 'mgr'));
  const m = s.launched.filter((l) => l.sid === 'mgr');
  assert.equal(m.length, 1, 'one [team] message');
  assert.match(m[0].text, /- old1 \(task old1\) LOST: .*NOT resumed \(last active 47h00m ago\): it was lost 47h00m ago \(over 24 h\)/);
  assert.match(m[0].text, /- new1 \(task new1\) the runner restarted while it was working; resumed automatically/);
  // The list (casa's "List lost workers").
  const list = t.lostList();
  assert.deepEqual(list.map((x) => x.id).sort(), ['crash', 'old1', 'told']);
  assert.match(list.find((x) => x.id === 'old1').auto_resume, /^no: lost over 24 h ago/);
  assert.ok(list.find((x) => x.id === 'old1').notified);
  assert.deepEqual(t.lostList('other'), []);
  // Persisted: the next start does not tell anyone again.
  t.get('new1').state = 'done';   // (it finished; otherwise this restart would lose it anew)
  t.save();
  await until(() => !t.saving);
  t.stopAll();
  s.launched.length = 0;
  const t2 = s.mk();
  assert.deepEqual(await t2.resumeLost(), []);
  assert.equal(s.launched.length, 0);
  // Devon's Resume on one of them.
  assert.deepEqual(t2.resumeLostByDevon('old1'), { resumed: true, sid: 'old1' });
  assert.equal(t2.get('old1').state, 'working');
  assert.match(s.launched.find((l) => l.sid === 'old1').text, /\(Devon resumed you from casa\.\)$/);
  assert.throws(() => t2.resumeLostByDevon('old1'), /is working, not lost/);
  t2.stopAll();
});

test('lost 4: LOST_AUTO_MAX_AGE_MS is 24 h', () => assert.equal(LOST_AUTO_MAX_AGE_MS, 24 * H));
