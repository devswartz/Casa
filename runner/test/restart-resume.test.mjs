/*
 * Work PC, 2026-12-08: the runner exited, came back 8 s later, and its eight
 * workers sat "lost" for 8 h; their manager was never told. Now a worker the
 * last process left mid-task is resumed once (own session, own worktree, a
 * message saying the runner restarted), or left lost with the reason, and its
 * manager hears either way in a "[team]" update.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAUSE_DETAIL, RESTART_RESUME_CAP, Team, UPDATE_RESUME_CAP, worktreeBranch } from '../src/team.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';
import { Runner } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { git, makeRepo } from './git-repo.mjs';

const until = async (p, ms = 4000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };

function setup() {
  const { base, repo } = makeRepo();
  const wtPath = join(base, 'wt-w1');
  git(repo, 'worktree', 'add', '-q', '-b', 'casa/w1', wtPath);
  const wtOther = join(base, 'wt-w5');
  git(repo, 'worktree', 'add', '-q', '-b', 'casa/other', wtOther);
  const wtThree = join(base, 'wt-w3');
  git(repo, 'worktree', 'add', '-q', '-b', 'casa/w1-b', wtThree);
  const wtBoom = join(base, 'wt-boom');
  git(repo, 'worktree', 'add', '-q', '-b', 'casa/boom', wtBoom);
  const statePath = join(mkdtempSync(join(tmpdir(), 'casa-restart-')), 'team-state.json');
  const launched = [];
  const emitted = [];
  let now = Date.now();
  const mk = () => new Team({
    sdk: fakeSdk(), z: fakeZ, wt: {}, statePath, casaFeatures: () => ['team1'],
    launch: (n, content, o) => { if (n.sid === 'boom') throw new Error('no transcript'); launched.push({ sid: n.sid, text: content[0].text, resume: o.resume }); },
    live: () => null, sendDurable: () => {}, emit: (sid, e) => emitted.push({ sid, ...e }),
    now: () => now, wakeDebounceMs: 1,
  });
  const w = (sid, x) => ({
    sid, parent: 'mgr', root: 'mgr', depth: 1, role: 'worker', title: `task ${sid}`, cwd: wtPath, worktree: wtPath, branch: 'casa/w1',
    budget: { minutes: 90, units: 4_000_000 }, usage: { units: 0 }, started: now - 10 * 60_000, state: 'working', ...x,
  });
  return { base, wtPath, wtOther, wtThree, wtBoom, statePath, launched, emitted, mk, w, tick: (ms) => { now += ms; }, get now() { return now; } };
}

test('restart: a mid-task worker is resumed once with a restart message; unsafe ones are not; the manager hears about all of them', async () => {
  const s = setup();
  const t = s.mk();
  t.nodes.set('mgr', { sid: 'mgr', parent: null, root: 'mgr', depth: 0, role: 'manager', state: 'working', scope: [''], cwd: s.base });
  t.nodes.set('w1', s.w('w1'));
  t.nodes.set('w2', s.w('w2', { state: 'asking', cwd: join(s.base, 'gone'), worktree: join(s.base, 'gone') }));
  t.nodes.set('w3', s.w('w3', { started: s.now - 91 * 60_000, cwd: s.wtThree, worktree: s.wtThree }));
  t.nodes.set('w4', s.w('w4', { state: 'done' }));
  t.nodes.set('w5', s.w('w5', { cwd: s.wtOther, worktree: s.wtOther }));
  t.nodes.set('boom', s.w('boom', { cwd: s.wtBoom, worktree: s.wtBoom, branch: 'casa/boom' }));
  t.save();
  await until(() => existsSync(s.statePath) && !t.saving);

  // The runner restarts.
  const t2 = s.mk();
  for (const sid of ['w1', 'w2', 'w3', 'w5', 'boom']) assert.equal(t2.get(sid).state, 'lost', sid);
  assert.equal(t2.get('w4').state, 'done');
  const r = await t2.resumeLost();
  assert.deepEqual(r.filter((x) => x.resumed).map((x) => x.sid).sort(), ['w1', 'w5']);
  const why = Object.fromEntries(r.filter((x) => !x.resumed).map((x) => [x.sid, x.why]));
  assert.match(why.w2, /working directory .*gone is missing/);
  assert.match(why.w3, /time budget \(90 min\) is used up/);
  assert.equal(why.w5, undefined, 'another branch inside its OWN worktree is no reason to refuse');
  assert.match(s.launched.find((l) => l.sid === 'w5').text, /You are on branch casa\/other \(your assigned branch was casa\/w1\); continue from there at [0-9a-f]{10}/);
  assert.match(why.boom, /the resume failed: no transcript/);

  // w1: its own session (resume), told why.
  const w1 = s.launched.filter((l) => l.sid === 'w1');
  assert.equal(w1.length, 1);
  assert.equal(w1[0].resume, true);
  assert.match(w1[0].text, /^\[runner restart\] The casa runner on this machine restarted .* continue your task/);
  assert.equal(t2.get('w1').state, 'working');
  assert.ok(t2.timers.get('w1'), 'its remaining time budget is armed again');
  assert.equal(t2.get('w2').state, 'lost');
  assert.match(t2.get('w2').detail, /not resumed: its working directory/);
  assert.equal(t2.get('boom').state, 'lost');

  // The manager: one "[team]" message listing every one of them.
  await until(() => s.launched.some((l) => l.sid === 'mgr'));
  const m = s.launched.find((l) => l.sid === 'mgr');
  assert.equal(m.resume, true);
  assert.match(m.text, /^\[team\] Updates from your workers:/);
  assert.match(m.text, /- w1 \(task w1\) the runner restarted while it was working; resumed automatically/);
  for (const sid of ['w2', 'w3', 'boom']) assert.match(m.text, new RegExp(`- ${sid} \\(task ${sid}\\) LOST: the runner restarted while it was working and it was NOT resumed \\(last active [^)]+\\): `));
  assert.doesNotMatch(m.text, /w4/);
  assert.match(m.text, /Its branch casa\/w1 and worktree .* are kept/);

  // Once per restart: asking again does nothing.
  s.launched.length = 0;
  assert.deepEqual(await t2.resumeLost(), []);
  assert.equal(s.launched.length, 0);
  t2.stopAll?.();
});

test('restart: the runner\'s own check (account at its limit, preflight fault) keeps a worker lost, with the reason; a crash loop stops at the cap', async () => {
  const s = setup();
  const t = s.mk();
  t.nodes.set('mgr', { sid: 'mgr', parent: null, root: 'mgr', depth: 0, role: 'manager', state: 'working', scope: [''], cwd: s.base });
  t.nodes.set('w1', s.w('w1'));
  t.save();
  await until(() => existsSync(s.statePath) && !t.saving);
  let t2 = s.mk();
  const r = await t2.resumeLost({ check: async () => 'its account personal is excluded: no token' });
  assert.deepEqual(r, [{ sid: 'w1', resumed: false, why: 'its account personal is excluded: no token' }]);
  assert.equal(s.launched.filter((l) => l.sid === 'w1').length, 0);

  // Crash loop: each restart resumes it again, up to the cap in 24 h.
  t2.get('w1').state = 'working';
  let resumed = 0;
  for (let i = 0; i < RESTART_RESUME_CAP + 1; i++) {
    t2.save();
    await until(() => !t2.saving);
    t2.stopAll?.();
    t2 = s.mk();
    s.tick(60_000);
    const x = await t2.resumeLost();
    if (x[0]?.resumed) resumed += 1;
    else assert.match(x[0].why, new RegExp(`already resumed ${RESTART_RESUME_CAP} times after runner restarts in 24 h`));
  }
  assert.equal(resumed, RESTART_RESUME_CAP);
  t2.stopAll?.();
});

test('restart: a worker whose manager is archived is not resumed', async () => {
  const s = setup();
  const t = s.mk();
  t.nodes.set('mgr', { sid: 'mgr', parent: null, root: 'mgr', depth: 0, role: 'manager', state: 'working', scope: [''], cwd: s.base, retired: true });
  t.nodes.set('w1', s.w('w1'));
  t.save();
  await until(() => existsSync(s.statePath) && !t.saving);
  const r = await s.mk().resumeLost();
  assert.deepEqual(r, [{ sid: 'w1', resumed: false, why: 'its manager is archived' }]);
});

test('restart: worktreeBranch reads a linked worktree\'s branch without git', () => {
  const s = setup();
  assert.equal(worktreeBranch(s.wtPath), 'casa/w1');
  assert.equal(worktreeBranch(join(s.base, 'repo')), 'main');
  assert.equal(worktreeBranch(join(s.base, 'nope')), null);
});

test('restart: end to end in a Runner, the worker\'s own session is resumed in its worktree and its manager is relaunched with the news', async () => {
  const s = setup();
  const repo = join(s.base, 'repo');
  const now = Date.now();
  writeFileSync(s.statePath, JSON.stringify({ v: 1, nodes: [
    { sid: 'aaaaaaaa-1111-4111-8111-111111111111', parent: null, root: 'aaaaaaaa-1111-4111-8111-111111111111', depth: 0, role: 'manager', project: 'p', state: 'working', scope: [''], cwd: repo, repo: { top: repo } },
    { sid: 'bbbbbbbb-2222-4222-8222-222222222222', parent: 'aaaaaaaa-1111-4111-8111-111111111111', root: 'aaaaaaaa-1111-4111-8111-111111111111', depth: 1, role: 'worker', title: 'fix it', project: 'p', scope: [''],
      cwd: s.wtPath, worktree: s.wtPath, branch: 'casa/w1', budget: { minutes: 90, units: 4_000_000 }, usage: { units: 0 }, started: now, state: 'working', account: 'personal' },
  ] }));
  const config = parseConfig(JSON.stringify({
    runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://x.invalid/', secretFile: '/dev/null', tokenFile: '/dev/null',
    configDir: join(s.base, 'cfg'), projects: [{ name: 'p', path: repo }], worktreeRoot: join(s.base, 'worktrees'), teamStateFile: s.statePath,
  }));
  const link = Object.assign(new EventEmitter(), { durable: [], sent: [], sendDurable(f) { this.durable.push(f); }, send(f) { this.sent.push(f); } });
  const sdk = fakeSdk();
  const r = new Runner({ config, sdk, z: fakeZ, link, readToken: () => TOKEN, log: () => {}, parentEnv: { PATH: process.env.PATH, HOME: tmpdir() }, wakeDebounceMs: 1 });
  const out = await r.resumeLostWorkers();
  assert.deepEqual(out, [{ sid: 'bbbbbbbb-2222-4222-8222-222222222222', resumed: true }]);
  const wq = sdk.calls.queries.find((q) => q.options.resume === 'bbbbbbbb-2222-4222-8222-222222222222');
  assert.ok(wq, 'the worker\'s own Claude session is resumed');
  assert.equal(wq.options.cwd, s.wtPath);
  await until(() => sdk.calls.queries.some((q) => q.options.resume === 'aaaaaaaa-1111-4111-8111-111111111111'));
  await until(() => sdk.calls.prompts.some((p) => p.session_id === 'aaaaaaaa-1111-4111-8111-111111111111' && /^\[team\] Updates from your workers:\n- bbbbbbbb \(fix it\) the runner restarted while it was working; resumed automatically/.test(p.message.content[0].text)));
  assert.ok(sdk.calls.prompts.some((p) => /\[runner restart\]/.test(JSON.stringify(p))));
  for (const x of r.sessions.values()) x.close('closed');
  r.team.stopAll?.();
});

// ------------------------------------------- pause then update (pause1) ---
test('pause hold: while the runner pauses for an update, a worker\'s turn end is held (no nudge, no failure, not done) and a closed session keeps it working; a report still counts', async () => {
  const s = setup();
  let hold = true;
  const pushed = [];
  const t = new Team({
    sdk: fakeSdk(), z: fakeZ, wt: {}, statePath: s.statePath, casaFeatures: () => ['team1'],
    launch: () => {}, live: () => ({ queue: [], closed: false, bg: new Set(), push: (c) => pushed.push(c) }), sendDurable: () => {}, emit: () => {},
    now: () => s.now, wakeDebounceMs: 1, updateHold: () => hold,
  });
  t.nodes.set('mgr', { sid: 'mgr', parent: null, root: 'mgr', depth: 0, role: 'manager', state: 'working', scope: [''], cwd: s.base });
  for (const sid of ['w1', 'w2', 'w3', 'w4']) t.nodes.set(sid, s.w(sid));
  t.turnEnded(t.get('w1'), { type: 'result', subtype: 'success' });
  t.turnEnded(t.get('w2'), { type: 'result', subtype: 'error_during_execution' });
  t.get('w3').report = { status: 'done', summary: 'all done' };
  t.turnEnded(t.get('w3'), { type: 'result', subtype: 'success' });
  t.sessionEnded('w4', 'error');
  assert.equal(pushed.length, 0, 'no "[team] You ended your turn without calling report" nudge');
  for (const sid of ['w1', 'w2', 'w4']) {
    assert.equal(t.get(sid).state, 'working', sid);
    assert.equal(t.get(sid).detail, PAUSE_DETAIL, sid);
    assert.equal(t.get(sid).pauseHeld, true, sid);
  }
  assert.equal(t.get('w3').state, 'done');
  assert.deepEqual(t.pauseHeldNodes().map((n) => n.sid), ['w1', 'w2', 'w4']);
  // Without a pause the old rules apply.
  hold = false;
  t.nodes.set('w5', s.w('w5'));
  t.turnEnded(t.get('w5'), { type: 'result', subtype: 'success' });
  assert.equal(pushed.length, 1);
  t.stopAll();
});

test('update restart: marked workers resume as "runner updated; resumed" and do not count against the crash cap; their own allowance stops an update loop', async () => {
  const s = setup();
  const t = s.mk();
  t.nodes.set('mgr', { sid: 'mgr', parent: null, root: 'mgr', depth: 0, role: 'manager', state: 'working', scope: [''], cwd: s.base });
  // Already at the crash cap from earlier restarts today.
  t.nodes.set('w1', s.w('w1', { restartResumes: Array.from({ length: RESTART_RESUME_CAP }, (_, i) => s.now - (i + 1) * 60_000) }));
  t.nodes.set('w4', s.w('w4', { state: 'done' }));
  assert.equal(t.markUpdateRestart(PAUSE_DETAIL), 1);
  assert.equal(t.get('w4').updateRestart, undefined);
  let t2 = s.mk();
  assert.equal(t2.get('w1').state, 'lost');
  assert.match(t2.get('w1').detail, /^the runner updated while this was running \(paused for runner update\)/);
  const r = await t2.resumeLost();
  assert.deepEqual(r, [{ sid: 'w1', resumed: true }]);
  const w1 = s.launched.find((l) => l.sid === 'w1');
  assert.match(w1.text, /^\[runner update\] The casa runner on this machine updated .*\(paused for runner update\), which ended your session\. You have been resumed automatically: continue your task/);
  assert.equal(t2.get('w1').restartResumes.length, RESTART_RESUME_CAP, 'the crash count is untouched');
  assert.equal(t2.get('w1').updateResumes.length, 1);
  await until(() => s.launched.some((l) => l.sid === 'mgr'));
  assert.match(s.launched.find((l) => l.sid === 'mgr').text, /- w1 \(task w1\) runner updated; resumed \(paused for runner update\)/);
  assert.doesNotMatch(s.launched.find((l) => l.sid === 'mgr').text, /LOST/);

  // An update every few minutes: resumed up to UPDATE_RESUME_CAP times in 24 h, then left lost, saying why.
  let resumed = 1;
  for (let i = 0; i < UPDATE_RESUME_CAP; i++) {
    t2.markUpdateRestart();
    await until(() => !t2.saving);
    t2.stopAll();
    t2 = s.mk();
    s.tick(60_000);
    const x = await t2.resumeLost();
    if (x[0]?.resumed) resumed += 1;
    else assert.match(x[0].why, new RegExp(`already resumed ${UPDATE_RESUME_CAP} times after runner updates in 24 h`));
  }
  assert.equal(resumed, UPDATE_RESUME_CAP);
  assert.match(t2.get('w1').detail, /^the runner updated while this was running \(runner update\); not resumed: already resumed/);
  t2.stopAll();
});

test('restart: real worktree hazards keep a worker lost; a worker on another branch in its own worktree resumes with the branch in the note', async () => {
  const s2 = setup();
  const t = s2.mk();
  t.nodes.set('mgr', { sid: 'mgr', parent: null, root: 'mgr', depth: 0, role: 'manager', state: 'working', scope: [''], cwd: s2.base });
  // Another branch (with a slash), own worktree, dirty file.
  git(s2.wtOther, 'checkout', '-q', '-b', 'rewrite/core-catchup');
  writeFileSync(join(s2.wtOther, 'new.txt'), 'x');
  t.nodes.set('other', s2.w('other', { cwd: s2.wtOther, worktree: s2.wtOther, branch: 'casa/other' }));
  // The project's main checkout instead of a worktree.
  const main = s2.base + '/repo';
  t.nodes.set('main', s2.w('main', { cwd: main, worktree: main, checkout: main, branch: 'casa/w1' }));
  // A rebase in progress in its own worktree.
  const gd = readFileSync(join(s2.wtPath, '.git'), 'utf8').match(/gitdir:\s*(.+)/)[1].trim();
  mkdirSync(join(gd, 'rebase-merge'));
  t.nodes.set('rb', s2.w('rb'));
  // A worktree that is a plain directory (not registered).
  const plain = join(s2.base, 'plain');
  mkdirSync(join(plain), { recursive: true });
  t.nodes.set('plain', s2.w('plain', { cwd: plain, worktree: plain }));
  t.save();
  await until(() => existsSync(s2.statePath) && !t.saving);
  const t2 = s2.mk();
  const r = await t2.resumeLost();
  const why = Object.fromEntries(r.filter((x) => !x.resumed).map((x) => [x.sid, x.why]));
  assert.deepEqual(r.filter((x) => x.resumed).map((x) => x.sid), ['other']);
  assert.match(why.main, /main checkout, not a worker worktree/);
  assert.match(why.rb, /middle of a rebase/);
  assert.match(why.plain, /not a git checkout/);
  assert.match(t2.get('rb').detail, /not resumed: .*middle of a rebase/);
  const l = s2.launched.find((x) => x.sid === 'other');
  assert.match(l.text, /You are on branch rewrite\/core-catchup \(your assigned branch was casa\/other\); continue from there at [0-9a-f]{10}/);
  t2.stopAll?.();
});
