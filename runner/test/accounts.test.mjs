/*
 * Several accounts on one machine (src/accounts.mjs): the projection, the
 * pure decision, the book's staleness/probe/identity rules, the config's
 * back-compat, and the runner end to end (a worker runs on the chosen
 * account's token; a reading carrying another account's fingerprint faults).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUTO, AccountBook, PROBE_CAP, STALE_MS, WEEK_S, decide, projectWeek, sameReset,
} from '../src/accounts.mjs';
import { parseConfig } from '../src/config.mjs';
import { Runner } from '../src/runner.mjs';
import { makeRepo } from './git-repo.mjs';
import { fakeSdk, fakeZ } from './fake-sdk.mjs';

const H = 3_600_000;
const D = 24 * H;
const T0 = Date.UTC(2026, 11, 1, 18, 0, 0);
const tok = (c) => 'sk-ant-oat01-' + c.repeat(40);
const TOKENS = { personal: tok('P'), work: tok('W') };
// Personal resets Fri 10:00Z, work Wed 12:00Z (as seen live on 2026-12-01).
const R_PERSONAL = Date.UTC(2026, 11, 4, 10) / 1000;
const R_WORK = Date.UTC(2026, 11, 2, 12) / 1000;
const win = (u7, r7, u5 = 0.1) => ({ five_hour: { utilization: u5, resetsAt: T0 / 1000 + 3600, status: 'allowed' }, seven_day: { utilization: u7, resetsAt: r7, status: 'allowed' } });
const until = async (p, ms = 4000, what = 'condition') => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)); } };

function book({ tokens = TOKENS, probe, now, statePath = null, accounts } = {}) {
  const clock = { t: now ?? T0 };
  const probes = [];
  const b = new AccountBook({
    accounts: accounts ?? [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w' }],
    def: 'personal',
    readToken: (n) => { if (!tokens[n]) throw new Error(`ENOENT ${n}`); return tokens[n]; },
    statePath, now: () => clock.t,
    probe: async (n) => { probes.push(n); if (!probe) throw new Error('no probe in this test'); return probe(n); },
  });
  return { b, clock, probes };
}

// --------------------------------------------------------------- pure ---

test('sameReset: same instant modulo whole weeks, within five minutes', () => {
  assert.ok(sameReset(R_PERSONAL, R_PERSONAL));
  assert.ok(sameReset(R_PERSONAL + WEEK_S, R_PERSONAL), 'the next week is the same account');
  assert.ok(sameReset(R_PERSONAL - 2 * WEEK_S + 120, R_PERSONAL));
  assert.ok(!sameReset(R_WORK, R_PERSONAL), 'personal and work differ');
  assert.ok(!sameReset(R_PERSONAL + 3600, R_PERSONAL));
});

test('projection: recent burn, else the week average once a day old, else current use', () => {
  const r7 = (T0 + 3 * D) / 1000;
  // Recent: 50% -> 52% over one hour = 2%/h; 72 h left -> 50+2*... = 52 + 144 = 196%.
  const recent = projectWeek([{ ts: T0 - H, u7: 0.5, r7 }, { ts: T0, u7: 0.52, r7 }], T0);
  assert.equal(recent.how, 'recent burn');
  assert.ok(Math.abs(recent.projected - (0.52 + 0.02 * 72)) < 1e-9);
  // One reading, window opened 4 days ago at 40% -> 10%/day, 3 days left -> 70%.
  const avg = projectWeek([{ ts: T0, u7: 0.4, r7 }], T0);
  assert.equal(avg.how, 'average burn this week');
  assert.ok(Math.abs(avg.projected - 0.7) < 1e-9);
  // A window that opened 2 h ago: no rate yet.
  const fresh = projectWeek([{ ts: T0, u7: 0.02, r7: (T0 + 7 * D - 2 * H) / 1000 }], T0);
  assert.equal(fresh.how, 'no burn rate yet');
  assert.equal(fresh.projected, 0.02);
  // Snapshots from the PREVIOUS window are not this window's burn.
  const old = projectWeek([{ ts: T0 - 2 * H, u7: 0.95, r7: r7 - WEEK_S }, { ts: T0, u7: 0.1, r7 }], T0);
  assert.notEqual(old.how, 'recent burn');
  // Reset since the last reading: unknown, not zero use.
  assert.equal(projectWeek([{ ts: T0 - D, u7: 0.8, r7: (T0 - H) / 1000 }], T0).projected, null);
});

test('decide: lowest PROJECTED wins, not lowest current use (the reset-day example)', () => {
  const resetsSoon = T0 + D; const resetsLate = T0 + 6 * D;
  const r = decide([
    { name: 'personal', hard: false, fresh: true, projected: 0.72, resets: resetsSoon, how: 'recent burn' },   // 60% now, resets tomorrow
    { name: 'work', hard: false, fresh: true, projected: 0.90, resets: resetsLate, how: 'recent burn' },       // 30% now, resets in 6 days
  ], { def: 'personal' });
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /^personal: 72% projected at \w{3} reset vs work 90%$/);
});

test('decide: exclusions, fallback to the default when others are unknown, refusal when nothing can run', () => {
  const hard5 = { name: 'work', hard: true, why: 'is at 95% of its 5-hour window' };
  const ok = (name, p) => ({ name, hard: false, fresh: true, projected: p, resets: T0 + D, how: 'recent burn' });
  assert.equal(decide([ok('personal', 0.99), hard5], { def: 'personal' }).account, 'personal');
  assert.match(decide([ok('personal', 0.99), hard5], { def: 'personal' }).reason, /work is at 95% of its 5-hour window/);
  // Nothing fresh: the default, saying why.
  const stale = { name: 'work', hard: false, fresh: false, why: 'usage unknown for 45 min (checks capped at 2/hour)' };
  const r = decide([{ name: 'personal', hard: false, fresh: false, why: 'usage never seen' }, stale], { def: 'personal' });
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /the default.*work usage unknown for 45 min.*personal's own usage is unknown too/);
  // The default itself excluded, and nothing else fresh: refused with every reason.
  assert.throws(() => decide([{ name: 'personal', hard: true, why: 'is at 97% of its 5-hour window' }, stale], { def: 'personal' }), /no account can take a worker: personal is at 97%.*work usage unknown/);
  // Pinned: used if it can run, refused (never swapped) if not.
  assert.equal(decide([ok('work', 0.5)], { def: 'personal', mode: 'work' }).account, 'work');
  assert.match(decide([ok('work', 0.5)], { def: 'personal', mode: 'work' }).reason, /pinned by Devon/);
  assert.throws(() => decide([hard5], { def: 'personal', mode: 'work' }), /pinned to work, but work is at 95%/);
  // One account: nothing chosen, nothing to explain.
  assert.deepEqual(decide([{ name: 'personal', hard: false, fresh: false, why: 'x' }], { def: 'personal' }), { account: 'personal', reason: null });
});

// --------------------------------------------------------------- book ---

test('book: a stale account is probed before deciding; the fresh numbers decide', async () => {
  const { b, clock, probes } = book({ probe: (n) => (n === 'work' ? win(0.30, R_WORK) : win(0.84, R_PERSONAL)) });
  const r = await b.choose();
  assert.deepEqual(probes.sort(), ['personal', 'work'], 'both stale -> both checked once');
  assert.equal(r.account, 'work');
  // Fresh now: no further probes inside 30 minutes.
  clock.t += STALE_MS - 60_000;
  await b.choose();
  assert.equal(probes.length, 2);
});

test('book: probes are capped per account per hour; past the cap a stale account is "unknown", not guessed', async () => {
  const t = book({ probe: () => win(0.3, R_WORK) });
  for (let i = 0; i < PROBE_CAP + 1; i += 1) await t.b.freshen('work');
  assert.equal(t.probes.length, PROBE_CAP, 'a third check inside the hour is not run');
  t.clock.t += STALE_MS + 1;   // stale again, still inside the hour
  const e = await t.b.evaluate('work');
  assert.equal(e.fresh, false);
  assert.match(e.why, /usage unknown for \d+ min \(checks capped at 2\/hour\)/);
  assert.equal(t.probes.length, PROBE_CAP);
});

test('book: a failed probe excludes the account with the reason, and clears later', async () => {
  const { b, clock } = book({ probe: () => { throw new Error('preflight_failed: expired'); } });
  b.note('personal', win(0.5, R_PERSONAL));
  const r = await b.choose();
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /work is excluded: the usage check failed: preflight_failed: expired/);
  clock.t += 31 * 60_000;
  assert.equal(b.activeFault('work'), null, 'probe faults expire so the account is tried again');
});

test('book: missing or duplicated tokens exclude the account, visibly', async () => {
  const missing = book({ tokens: { personal: TOKENS.personal }, probe: () => win(0.1, R_WORK) });
  missing.b.note('personal', win(0.5, R_PERSONAL));
  const r = await missing.b.choose();
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /work has no usable token \(ENOENT work\)/);
  assert.equal(missing.probes.length, 0, 'no probe without a token');
  const dup = book({ tokens: { personal: TOKENS.personal, work: TOKENS.personal } });
  assert.match((await dup.b.evaluate('work')).why, /same token as personal/);
  assert.equal(dup.b.summary().accounts.find((a) => a.name === 'work').token.includes('same token'), true);
});

test('book: identity heuristic — a reading carrying another account\'s weekly reset faults; a new token clears it', async () => {
  const tokens = { ...TOKENS };
  const { b, clock } = book({ tokens });
  assert.deepEqual(b.note('personal', win(0.84, R_PERSONAL)), {});
  assert.deepEqual(b.note('work', win(0.30, R_WORK)), {});
  // Next week's reset for the same account is fine.
  clock.t += 7 * D;
  assert.deepEqual(b.note('work', win(0.01, R_WORK + WEEK_S)), {});
  // The work token now answers with personal's fingerprint: mismatch.
  const r = b.note('work', win(0.84, R_PERSONAL + WEEK_S));
  assert.equal(r.mismatch, 'personal');
  assert.equal(b.activeFault('work').code, 'account_mismatch');
  assert.equal(b.usage.get('work').windows.seven_day.utilization, 0.01, 'the bad reading is not recorded');
  // First sight can also collide: a brand-new account reporting personal's reset.
  const fresh = book();
  fresh.b.note('personal', win(0.84, R_PERSONAL));
  assert.equal(fresh.b.note('work', win(0.84, R_PERSONAL)).mismatch, 'personal');
  // Devon fixes the file: the fault clears on its own.
  tokens.work = tok('X');
  assert.equal(b.activeFault('work'), null);
  // allowSharedReset turns the check off for that account, deliberately.
  const shared = book({ accounts: [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w', allowSharedReset: true }] });
  shared.b.note('personal', win(0.84, R_PERSONAL));
  assert.deepEqual(shared.b.note('work', win(0.2, R_PERSONAL)), {});
});

test('book: an unchecked second account is probed even when pinned; mode and fingerprints survive a restart', async () => {
  const statePath = join(mkdtempSync(join(tmpdir(), 'casa-acct-')), 'accounts-state.json');
  const one = book({ statePath, probe: (n) => (n === 'work' ? win(0.3, R_WORK) : win(0.5, R_PERSONAL)) });
  one.b.setMode('work');
  const r = await one.b.choose();
  assert.equal(r.account, 'work');
  assert.deepEqual(one.probes, ['work'], 'pinned: only the pinned account is checked');
  assert.throws(() => one.b.setMode('nope'), /unknown account nope/);
  const two = book({ statePath });
  assert.equal(two.b.mode, 'work');
  assert.ok(two.b.fp.has('work'));
  two.b.setMode(AUTO);
  assert.equal(book({ statePath }).b.mode, AUTO);
});

test('book: the 5-hour window above 90% and a used-up week exclude the account', async () => {
  const { b } = book({ probe: () => { throw new Error('not expected'); } });
  b.note('personal', win(0.5, R_PERSONAL, 0.95));
  b.note('work', { ...win(1, R_WORK), seven_day: { utilization: 1, resetsAt: R_WORK, status: 'rejected' } });
  assert.match((await b.evaluate('personal')).why, /95% of its 5-hour window/);
  assert.match((await b.evaluate('work')).why, /used its whole 7-day window/);
  await assert.rejects(b.choose(), /no account can take a worker/);
});

// ------------------------------------------------------------- config ---

const baseCfg = { runner: 'r', machine: 'M', casa: 'wss://x.invalid/', secretFile: '/s', projects: [{ name: 'p', path: '/tmp' }] };

test('config: the old single-account form is a one-entry list (back-compat)', () => {
  const c = parseConfig(JSON.stringify({ ...baseCfg, account: 'personal', tokenFile: '/t' }));
  assert.equal(c.account, 'personal');
  assert.equal(c.tokenFile, '/t');
  assert.deepEqual(c.accounts, [{ name: 'personal', tokenFile: '/t' }]);
});

test('config: accounts list, default first, validated', () => {
  const c = parseConfig(JSON.stringify({ ...baseCfg, account: 'personal', accounts: [{ name: 'work', tokenFile: '/w' }, { name: 'personal', tokenFile: '/p' }] }));
  assert.equal(c.account, 'personal');
  assert.equal(c.tokenFile, '/p');
  assert.deepEqual(c.accounts.map((a) => a.name), ['personal', 'work']);
  assert.equal(parseConfig(JSON.stringify({ ...baseCfg, accounts: [{ name: 'work', tokenFile: '/w' }] })).account, 'work', 'no "account": the first is the default');
  const bad = (x, re) => assert.throws(() => parseConfig(JSON.stringify({ ...baseCfg, ...x })), re);
  bad({ accounts: [{ name: 'a', tokenFile: '/t' }, { name: 'a', tokenFile: '/u' }] }, /duplicate account a/);
  bad({ accounts: [{ name: 'a', tokenFile: '/t' }, { name: 'b', tokenFile: '/t' }] }, /share the token file/);
  bad({ accounts: [{ name: 'Work PC', tokenFile: '/t' }] }, /lowercase/);
  bad({ account: 'x', accounts: [{ name: 'a', tokenFile: '/t' }] }, /not in "accounts"/);
  bad({ accounts: [{ name: 'a' }] }, /needs a name and a tokenFile/);
  bad({ accounts: [] }, /non-empty/);
  bad({ account: 'personal' }, /"tokenFile" is required/);
});

// ------------------------------------------------------------- runner ---

function fakeLink() {
  const l = new EventEmitter();
  l.durable = []; l.sent = [];
  l.sendDurable = (f) => l.durable.push(f);
  l.send = (f) => l.sent.push(f);
  return l;
}
const MGR = 'aaaaaaaa-2222-4222-8222-222222222222';

function runnerSetup({ workerReset = R_WORK, probe } = {}) {
  const { base, repo } = makeRepo();
  const config = parseConfig(JSON.stringify({
    runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/', secretFile: '/dev/null',
    accounts: [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w' }],
    configDir: join(base, 'cfg'), projects: [{ name: 'proj', path: repo }], worktreeRoot: join(base, 'worktrees'),
    accountStateFile: join(base, 'accounts-state.json'),
  }));
  // Workers answer with a rate_limit_event carrying their account's windows.
  async function* script(msg, options) {
    const isWorker = /You are a WORKER/.test(options.systemPrompt?.append ?? '');
    const w = options.env.CLAUDE_CODE_OAUTH_TOKEN === TOKENS.work ? win(0.31, workerReset) : win(0.85, R_PERSONAL);
    yield { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { ...w.five_hour }, seven_day: { ...w.seven_day } } } };
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: `m-${Math.random()}`, content: [{ type: 'text', text: isWorker ? 'working' : 'ok' }] } };
    yield { type: 'result', subtype: 'success', num_turns: 1 };
  }
  const sdk = fakeSdk({ script });
  const link = fakeLink();
  const r = new Runner({
    config, sdk, z: fakeZ, link, readToken: (n = 'personal') => TOKENS[n], log: () => {}, wakeDebounceMs: 5,
    // The account book's clock: the fixture's resets are fixed dates (R_WORK passed on 2026-12-02).
    now: () => T0,
    parentEnv: { PATH: process.env.PATH, HOME: tmpdir() },
    probeAccount: probe ?? (async (n) => (n === 'work' ? win(0.30, R_WORK) : win(0.85, R_PERSONAL))),
  });
  link.emit('ready', { type: 'welcome', features: ['scan1', 'team1', 'accounts1'] });
  const req = async (op, args) => {
    const rid = Math.random().toString(36).slice(2);
    link.emit('frame', { type: 'req', rid, op, args });
    await until(() => link.sent.find((f) => f.rid === rid), 4000, `reply to ${op}`);
    return link.sent.find((f) => f.rid === rid);
  };
  const optsOf = (sid) => [...sdk.calls.queries].reverse().find((q) => (q.options.sessionId ?? q.options.resume) === sid)?.options;
  const call = async (sid, name, args = {}) => {
    const h = optsOf(sid).mcpServers.casa.tools.find((t) => t.name === name).handler;
    const res = await h(args);
    const t = res.content[0].text;
    let data; try { data = JSON.parse(t); } catch { data = t; }
    return { error: res.isError ? t : null, data };
  };
  const startManager = async () => {
    const res = await req('start', { sid: MGR, project: 'proj', mode: 'default', content: [{ type: 'text', text: 'lead' }], title: 'lead', team: { role: 'manager', ask_deploy: false } });
    assert.equal(res.ok, true, res.error);
    await until(() => r.live(MGR)?.status === 'idle', 4000, 'manager idle');
  };
  return { r, sdk, link, req, call, optsOf, startManager };
}

test('runner: the manager stays on the default account; a worker runs on the account the router picks, with its token', async () => {
  const h = runnerSetup();
  await h.startManager();
  assert.equal(h.optsOf(MGR).env.CLAUDE_CODE_OAUTH_TOKEN, TOKENS.personal);
  const w = await h.call(MGR, 'start_worker', { task: 'do x', scope: { paths: ['a.txt'] }, model: 'haiku' });
  assert.equal(w.error, null, w.error);
  assert.equal(w.data.account, 'work');
  assert.match(w.data.account_reason, /^work: \d+% projected at \w{3} reset vs personal \d+%/);
  assert.equal(h.optsOf(w.data.sid).env.CLAUDE_CODE_OAUTH_TOKEN, TOKENS.work, 'the worker carries the WORK token');
  const spawn = h.link.durable.find((f) => f.type === 'spawn' && f.sid === w.data.sid);
  assert.equal(spawn.account, 'work');
  assert.equal(spawn.account_reason, w.data.account_reason);
  // casa hears each account's usage under its own name.
  await until(() => h.link.sent.some((f) => f.type === 'usage' && f.account === 'work'), 4000, 'work usage frame');
  assert.ok(h.link.sent.some((f) => f.type === 'accounts' && f.accounts.length === 2));
  const lw = await h.call(MGR, 'list_workers');
  assert.equal(lw.data.workers[0].account, 'work');
  assert.deepEqual(lw.data.accounts.accounts.map((a) => a.name), ['personal', 'work']);
  // The hello carries the summary and never a token.
  const hello = JSON.stringify(h.r.hello());
  assert.ok(!hello.includes(TOKENS.work) && !hello.includes(TOKENS.personal));
  assert.equal(h.r.hello().accounts.mode, 'auto');
});

test('runner: worker_account pins new workers; a refused account leaves no worktree', async () => {
  const h = runnerSetup({ probe: async (n) => { if (n === 'work') throw new Error('expired token'); return win(0.85, R_PERSONAL); } });
  await h.startManager();
  const res = await h.req('worker_account', { mode: 'work' });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.data.mode, 'work');
  const w = await h.call(MGR, 'start_worker', { task: 'do x', scope: { paths: ['a.txt'] } });
  assert.match(w.error, /no account can run this worker: new workers are pinned to work, but work is excluded: the usage check failed: expired token/);
  assert.equal(h.r.team.nodes.size, 1, 'no worker node was created');
  assert.equal((await h.req('worker_account', { mode: 'bogus' })).ok, false);
  await h.req('worker_account', { mode: 'auto' });
  const w2 = await h.call(MGR, 'start_worker', { task: 'do y', scope: { paths: ['b.txt'] } });
  assert.equal(w2.error, null, w2.error);
  assert.equal(w2.data.account, 'personal');
  assert.match(w2.data.account_reason, /work is excluded/);
});

test('runner: a worker whose rate_limit_event carries ANOTHER account\'s reset is faulted as an account mismatch', async () => {
  // The probe says work resets on R_WORK; the worker's own turn then reports personal's reset.
  const h = runnerSetup({ workerReset: R_PERSONAL });
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'do x', scope: { paths: ['a.txt'] } });
  assert.equal(w.data.account, 'work');
  await until(() => h.link.durable.some((f) => f.type === 'ev' && f.sid === w.data.sid && f.e.k === 'fault'), 4000, 'worker fault');
  const f = h.link.durable.find((x) => x.type === 'ev' && x.sid === w.data.sid && x.e.k === 'fault').e;
  assert.equal(f.code, 'account_mismatch');
  assert.match(f.detail, /work token looks like personal's/);
  assert.equal(h.r.book.activeFault('work').code, 'account_mismatch');
});

test('runner: until casa welcomes accounts1, every worker stays on the default (an older casa would mislabel it)', async () => {
  const h = runnerSetup();
  h.link.emit('ready', { type: 'welcome', features: ['scan1', 'team1'] });
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'do x', scope: { paths: ['a.txt'] } });
  assert.equal(w.error, null, w.error);
  assert.equal(w.data.account, 'personal');
  assert.equal(w.data.account_reason, null);
  assert.equal(h.optsOf(w.data.sid).env.CLAUDE_CODE_OAUTH_TOKEN, TOKENS.personal);
  assert.ok(!h.link.sent.some((f) => f.type === 'usage' && f.account === 'work'), 'no work usage frame to an older casa');
});
