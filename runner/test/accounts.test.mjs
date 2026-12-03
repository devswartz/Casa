/*
 * Several accounts on one machine (src/accounts.mjs): the pure decision
 * (use it or lose it near a reset, else most room left), the book's staleness/probe/identity rules, the config's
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
  AUTO, AccountBook, FIVE_HOUR_MAX, NEAR_RESET_MS, PROBE_CAP, STALE_MS, WEEK_MAX, WEEK_S, decide, sameReset,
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

// A fresh evaluation, as AccountBook.evaluate returns it.
const ev = (name, u7, resets) => ({ name, hard: false, fresh: true, u7, resets, why: `is at ${Math.round(u7 * 100)}% of its week` });
const hard5 = (name, u5 = 0.99) => ({ name, hard: true, why: `is at ${Math.round(u5 * 100)}% of its 5-hour window` });

test('constants: 6-hour use-it-or-lose-it window, 97.5% week and 5-hour ceilings', () => {
  assert.equal(NEAR_RESET_MS, 6 * H);
  assert.equal(WEEK_MAX, 0.975);
  assert.equal(FIVE_HOUR_MAX, 0.975);
});

test('decide: the 2026-12-02 case — work just reset at 5%, personal at 96% resetting in 34 h -> work', () => {
  const now = Date.UTC(2026, 11, 2, 16, 10);
  const r = decide([ev('personal', 0.96, now + 34 * H), ev('work', 0.05, now + 7 * D - 10 * 60_000)], { def: 'personal', now });
  assert.equal(r.account, 'work');
  // 96% is under WEEK_MAX (97.5%) now, so personal is still a candidate; work simply has more room.
  assert.match(r.reason, /^work: 95% of its week left \(resets \w{3} \d\d:\d\d\) vs personal 4% left \(resets \w{3} \d\d:\d\d\)$/);
  // Above WEEK_MAX it is left alone instead.
  const r98 = decide([ev('personal', 0.98, now + 34 * H), ev('work', 0.05, now + 7 * D - 10 * 60_000)], { def: 'personal', now });
  assert.match(r98.reason, /^work: 95% of its week left \(resets \w{3} \d\d:\d\d\) vs personal at 98% of its week \(resets \w{3} \d\d:\d\d\)$/);
});

test('decide: the same accounts through the book — a burst of readings is not extrapolated', async () => {
  const now = Date.UTC(2026, 11, 2, 16, 10);
  const rWork = (Date.UTC(2026, 11, 9, 16)) / 1000;
  const rPers = (now + 34 * H) / 1000;
  const { b, clock } = book({ now: now - 6 * 60_000, probe: () => { throw new Error('not expected'); } });
  b.note('personal', win(0.96, rPers));
  for (const [i, u] of [0.01, 0.02, 0.03, 0.05].entries()) { clock.t = now - (6 - 2 * i) * 60_000; b.note('work', win(u, rWork)); }
  clock.t = now;
  const r = await b.choose();
  assert.equal(r.account, 'work');
  assert.doesNotMatch(r.reason, /projected/);
});

test('decide: near its reset with room left, an account wins however full it is (use it or lose it)', () => {
  const now = T0;
  const r = decide([ev('personal', 0.96, now + 3 * H), ev('work', 0.11, now + 4 * D)], { def: 'personal', now });
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /^personal: 4% of its week left, resets \w{3} \d\d:\d\d \(in 3 h\): use it or lose it vs work 89% left \(resets \w{3} \d\d:\d\d\)$/);
  // Just outside the window: it is left alone at 98%, and work has the room.
  assert.equal(decide([ev('personal', 0.98, now + NEAR_RESET_MS + 60_000), ev('work', 0.11, now + 4 * D)], { def: 'personal', now }).account, 'work');
});

test('decide: several near their reset -> the earliest reset wins', () => {
  const now = T0;
  const r = decide([ev('personal', 0.5, now + 5 * H), ev('work', 0.99, now + 2 * H), ev('spare', 0.1, now + 3 * D)], { def: 'personal', now });
  assert.equal(r.account, 'work');
  assert.match(r.reason, /^work: 1% of its week left, resets .* \(in 2 h\): use it or lose it vs personal 50% left, resets .*; spare 90% left/);
});

test('decide: personal at 98% not near its reset, work over its 5-hour window -> refused, with both reasons', () => {
  const now = T0;
  assert.throws(
    () => decide([ev('personal', 0.98, now + 2 * D), hard5('work')], { def: 'personal', now }),
    (e) => /^no account can take a worker: personal is at 98% of its week; it resets \w{3} \d\d:\d\d, beyond the 6-hour use-it-or-lose-it window; work is at 99% of its 5-hour window$/.test(e.message),
  );
});

test('decide: between two healthy accounts the most room left wins', () => {
  const now = T0;
  const r = decide([ev('personal', 0.6, now + D), ev('work', 0.3, now + 6 * D)], { def: 'personal', now });
  assert.equal(r.account, 'work');
  assert.match(r.reason, /^work: 70% of its week left \(resets \w{3} \d\d:\d\d\) vs personal 40% left \(resets \w{3} \d\d:\d\d\)$/);
  // A hard exclusion is listed with its reason.
  const x = decide([ev('personal', 0.89, now + D), hard5('work')], { def: 'personal', now });
  assert.equal(x.account, 'personal');
  assert.match(x.reason, /work is at 99% of its 5-hour window/);
});

test('decide: a pin is honoured at 99% of the week (Devon chose it); hard exclusions still refuse it', () => {
  const now = T0;
  const r = decide([ev('work', 0.99, now + 3 * D)], { def: 'personal', mode: 'work', now });
  assert.equal(r.account, 'work');
  assert.match(r.reason, /^work: pinned by Devon; 1% of its week left, resets \w{3} \d\d:\d\d$/);
  assert.throws(() => decide([hard5('work')], { def: 'personal', mode: 'work', now }), /pinned to work, but work is at 99%/);
  assert.throws(() => decide([], { def: 'personal', mode: 'work', now }), /which this machine does not have/);
});

test('decide: stale-unknown falls back to the default; an excluded default, or one over its week, never does', () => {
  const now = T0;
  const stale = { name: 'work', hard: false, fresh: false, why: 'usage unknown for 45 min (checks capped at 2/hour)' };
  const r = decide([{ name: 'personal', hard: false, fresh: false, why: 'usage never seen' }, stale], { def: 'personal', now });
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /^personal \(the default\): work usage unknown for 45 min.*; personal's own usage is unknown too$/);
  // Another account over its week and the default unknown: still the default, saying why.
  const r2 = decide([{ name: 'personal', hard: false, fresh: false, why: 'usage never seen' }, ev('work', 0.98, now + 3 * D)], { def: 'personal', now });
  assert.equal(r2.account, 'personal');
  assert.match(r2.reason, /work is at 98% of its week; it resets/);
  // The default excluded: refused with every reason.
  assert.throws(() => decide([hard5('personal', 0.99), stale], { def: 'personal', now }), /no account can take a worker: personal is at 99%.*work usage unknown/);
  // The default KNOWN to be over its week: not a fallback.
  assert.throws(() => decide([ev('personal', 0.98, now + 3 * D), stale], { def: 'personal', now }), /no account can take a worker: personal is at 98% of its week; it resets .*beyond the 6-hour.*; work usage unknown/);
  // One account: nothing chosen, nothing to explain (no choice to make, so WEEK_MAX does not apply).
  assert.deepEqual(decide([{ name: 'personal', hard: false, fresh: false, why: 'x' }], { def: 'personal' }), { account: 'personal', reason: null });
  assert.deepEqual(decide([ev('personal', 0.95, now + 3 * D)], { def: 'personal', now }), { account: 'personal', reason: null });
});

test('book: a reading from before the weekly reset is not used as this week\'s', async () => {
  const { b, clock } = book({ probe: () => { throw new Error('not expected'); } });
  b.note('work', win(0.8, (T0 + 10 * 60_000) / 1000));
  clock.t = T0 + 20 * 60_000;
  const e = await b.evaluate('work');
  assert.equal(e.fresh, false);
  assert.match(e.why, /passed its weekly reset since the last reading/);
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

test('book: the 5-hour window above 97.5% and a used-up week exclude the account', async () => {
  const { b } = book({ probe: () => { throw new Error('not expected'); } });
  // 96% of the 5-hour window is still usable (FIVE_HOUR_MAX is 97.5%).
  b.note('personal', win(0.5, R_PERSONAL, 0.96));
  const ok = await b.evaluate('personal');
  assert.equal(ok.hard, false);
  assert.equal(ok.fresh, true);
  // 98% is refused.
  b.note('personal', win(0.5, R_PERSONAL, 0.98));
  b.note('work', { ...win(1, R_WORK), seven_day: { utilization: 1, resetsAt: R_WORK, status: 'rejected' } });
  assert.match((await b.evaluate('personal')).why, /98% of its 5-hour window/);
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
  assert.match(w.data.account_reason, /^work: 70% of its week left \(resets \w{3} \d\d:\d\d\) vs personal 15% left/);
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
