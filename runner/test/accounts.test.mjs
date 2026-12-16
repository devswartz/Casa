/*
 * Several accounts on one machine (src/accounts.mjs): the pure decision
 * (the use-it-or-lose-it policy: the account whose unused week must be burned fastest by its own reset; use-it-or-lose-it.test.mjs), the book's staleness/probe/identity rules, the config's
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

test('decide: the same accounts through the book — a burst of readings is not extrapolated', async () => {
  const now = Date.UTC(2026, 11, 2, 16, 10);
  const rWork = (now + 3.5 * D) / 1000;   // half its week gone: its line is at 49%
  const rPers = (now + 6 * D) / 1000;
  const { b, clock } = book({ now: now - 6 * 60_000, probe: () => { throw new Error('not expected'); } });
  b.note('personal', win(0.30, rPers));
  for (const [i, u] of [0.01, 0.02, 0.03, 0.05].entries()) { clock.t = now - (6 - 2 * i) * 60_000; b.note('work', win(u, rWork)); }
  clock.t = now;
  const r = await b.choose();
  assert.equal(r.account, 'work');
  assert.doesNotMatch(r.reason, /projected/);
});

test('decide: personal at 96% of its week, work over its 5-hour window -> personal; at 98% (over the weekly ceiling) -> refused', () => {
  const now = T0;
  const r = decide([ev('personal', 0.96, now + 2 * D), hard5('work')], { now });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, 'personal: work is at 99% of its 5-hour window, so personal (its week resets in 2 d with 4% unused)');
  assert.throws(() => decide([ev('personal', 0.98, now + 2 * D), hard5('work')], { now }), /no account can take a session: personal's week is nearly used \(98%, ceiling 97%\); work is at 99%/);
});

test('decide: without a fill account (no "work" here) the highest URGENCY wins (use it or lose it), not the most room', () => {
  const now = T0;
  // personal: 60% used with 6/7 of its week gone (pace 0.7); spare: 30% used, 1/7 gone (pace 2.1).
  const r = decide([ev('personal', 0.6, now + D), ev('spare', 0.3, now + 6 * D)], { now });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, 'personal: its week resets in 24 h with 40% unused (spare conserved: 70% unused, resets in 6 d; urgency 9.60 vs 0.14)');
  // A hard exclusion is listed with its reason.
  const x = decide([ev('personal', 0.89, now + D), hard5('work')], { now });
  assert.equal(x.account, 'personal');
  assert.match(x.reason, /work is at 99% of its 5-hour window/);
});

test('decide: a pin is honoured at 99% of the week (Devon chose it); hard exclusions still refuse it', () => {
  const now = T0;
  const r = decide([ev('work', 0.99, now + 3 * D)], { mode: 'work', now });
  assert.equal(r.account, 'work');
  assert.match(r.reason, /^work: pinned by Devon; 1% of its week left, resets \w{3} \d\d:\d\d$/);
  assert.throws(() => decide([hard5('work')], { mode: 'work', now }), /pinned to work, but work is at 99%/);
  assert.throws(() => decide([], { mode: 'work', now }), /which this machine does not have/);
});

test('decide: no default — with no known room, an unknown account is taken by the neutral rule (least recently used, then alphabetical)', () => {
  const now = T0;
  const unk = (name, why = 'usage never seen') => ({ name, hard: false, fresh: false, why });
  const stale = unk('work', 'usage unknown for 45 min (checks capped at 2/hour)');
  // Never used either: alphabetical, whatever the config order.
  const r = decide([stale, unk('personal')], { now });
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /^personal: no account has known room, so the least recently used one whose usage is unknown \(personal usage never seen\); work usage unknown for 45 min/);
  assert.doesNotMatch(r.reason, /default/);
  // Least recently used wins over alphabetical (round-robin across new sessions).
  assert.equal(decide([unk('personal'), stale], { now, lastUsed: { personal: now - 1000, work: now - 5000 } }).account, 'work');
  assert.equal(decide([unk('personal'), stale], { now, lastUsed: { personal: now - 1000 } }).account, 'work', 'never used counts as oldest');
  // Work under its ceilings always beats an unknown account (unknown is never counted as room); over a ceiling, the unknown other is tried.
  assert.equal(decide([unk('alpha'), ev('work', 0.5, now + 3 * D)], { now }).account, 'work');
  assert.equal(decide([unk('alpha'), ev('work', 0.9, now + 3 * D)], { now }).account, 'work');
  // Work over its weekly ceiling: an unknown other account is taken, saying why.
  const r2 = decide([unk('personal'), ev('work', 0.98, now + 3 * D)], { now });
  assert.equal(r2.account, 'personal');
  assert.match(r2.reason, /no account has known room.*; work's week is nearly used \(98%, ceiling 97%\)$/);
  // Excluded accounts are never taken; with nothing else it is refused with every reason.
  assert.equal(decide([hard5('alpha', 0.99), stale], { now }).account, 'work');
  assert.throws(() => decide([hard5('personal', 0.99), { name: 'work', hard: true, why: 'has no token on this PC' }], { now }), /^Error: no account can take a session: personal is at 99% of its 5-hour window; work has no token on this PC$/);
  // One account: nothing chosen, nothing to explain (no choice to make, so WEEK_MAX does not apply).
  assert.deepEqual(decide([unk('personal', 'x')], {}), { account: 'personal', reason: null });
  assert.deepEqual(decide([ev('personal', 0.95, now + 3 * D)], { now }), { account: 'personal', reason: null });
});

test('book: unknown usage is probed first, then the fresh numbers pick; still unknown (probe capped) -> neutral rule, never config order', async () => {
  const p = book({ accounts: [{ name: 'work', tokenFile: '/w' }, { name: 'personal', tokenFile: '/p' }], probe: (n) => (n === 'work' ? win(0.9, R_WORK) : win(0.2, R_PERSONAL)) });
  const r = await p.b.choose();
  assert.deepEqual(p.probes.sort(), ['personal', 'work']);
  // Work (10% unused, 18 h left) is already inside its target day: its last tenth goes first; personal
  // (80% unused, 2.7 days left, no 5-hour limit) burns hard later.
  assert.equal(r.account, 'work', 'work, past its target, before personal with 2.7 days left');
  assert.match(r.reason, /^work: its week resets in 18 h with 10% unused/);
  // Probes failing to give numbers (capped): neutral rule, and it rotates as sessions start.
  const q = book({ accounts: [{ name: 'work', tokenFile: '/w' }, { name: 'personal', tokenFile: '/p' }], probe: () => win(0.1, R_WORK) });
  for (const n of ['work', 'personal']) for (let i = 0; i < PROBE_CAP; i += 1) q.probes.push(n), q.b.probes.set(n, [...(q.b.probes.get(n) ?? []), q.clock.t]);
  const a = await q.b.choose();
  assert.equal(a.account, 'personal', 'alphabetical among never-used unknowns');
  assert.match(a.reason, /no account has known room/);
  q.b.setSessionAccount('s1', a.account);
  q.clock.t += 1000;
  assert.equal((await q.b.choose()).account, 'work', 'then the least recently used');
});

test('book: an account with no token on this PC is unavailable, not an error; the other is picked automatically', async () => {
  const enoent = (n) => Object.assign(new Error(`ENOENT: no such file or directory, open '/${n}'`), { code: 'ENOENT' });
  const { b, probes } = book({ tokens: {}, probe: () => win(0.5, R_WORK) });
  b.o.readToken = (n) => { if (n === 'personal') throw enoent(n); return TOKENS[n]; };
  const r = await b.choose();
  assert.equal(r.account, 'work');
  assert.match(r.reason, /^work: personal has no token on this PC, so work \(its week resets in 18 h with 50% unused, 50% behind its pace\)$/);
  assert.deepEqual(probes, ['work'], 'no probe without a token');
  // Nearly used too: still work while under its ceiling, saying why (personal cannot take it here).
  b.note('work', win(0.95, R_WORK));
  const a = b.pickNow();
  assert.equal(a.account, 'work');
  assert.match(a.reason, /^work: personal has no token on this PC, so work \(its week resets in 18 h with 5% unused, 5% behind its pace\)$/);
  const s = b.summary().accounts.find((a) => a.name === 'personal');
  assert.equal(s.token_state, 'missing');
  assert.equal(s.token, 'has no token on this PC');
  assert.equal(s.fault, null, 'not a fault');
  assert.ok(!('default' in b.summary()) && !('default' in s), 'no default in the summary');
});

test('book: the work account refused on its 5-hour window until 19:50 -> personal is chosen automatically', async () => {
  const { b } = book({ probe: () => { throw new Error('not expected'); } });
  const r5 = Date.UTC(2026, 11, 1, 19, 50) / 1000;
  b.note('personal', win(0.6, R_PERSONAL));
  b.note('work', win(0.1, R_WORK + WEEK_S));
  b.noteLimit('work', { resetsAt: r5, type: 'five_hour' });
  const r = await b.choose();
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /work is at 100% of its 5-hour window/);
  assert.equal(b.pickNow().account, 'personal');
  assert.equal(b.soonest(), 'work', 'with nothing available, the first to reset');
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
  await assert.rejects(b.choose(), /no account can take a session/);
});

// ------------------------------------------------------------- config ---

const baseCfg = { runner: 'r', machine: 'M', casa: 'wss://x.invalid/', secretFile: '/s', projects: [{ name: 'p', path: '/tmp' }] };

test('config: the old single-account form is a one-entry list (back-compat)', () => {
  const c = parseConfig(JSON.stringify({ ...baseCfg, account: 'personal', tokenFile: '/t' }));
  assert.deepEqual(c.accounts, [{ name: 'personal', tokenFile: '/t' }]);
  assert.equal(c.legacyAccount, 'personal');
  assert.deepEqual(c.deprecated, []);
});

test('config: accounts list in config order (no default), validated; an old "account" key loads with a deprecation line', () => {
  const c = parseConfig(JSON.stringify({ ...baseCfg, account: 'personal', tokenFile: '/p', accounts: [{ name: 'work', tokenFile: '/w' }, { name: 'personal', tokenFile: '/p' }] }));
  assert.deepEqual(c.accounts.map((a) => a.name), ['work', 'personal'], 'not reordered: the order means nothing');
  assert.ok(!('account' in c), 'no default account in the parsed config');
  assert.equal(c.legacyAccount, 'personal', 'only for a casa that predates several accounts');
  assert.equal(c.deprecated.length, 2);
  assert.match(c.deprecated[0], /"account": "personal" is deprecated and ignored: there is no default account/);
  const plain = parseConfig(JSON.stringify({ ...baseCfg, accounts: [{ name: 'work', tokenFile: '/w' }] }));
  assert.deepEqual(plain.deprecated, []);
  assert.equal(plain.legacyAccount, 'work');
  // An "account" naming none of the accounts: still loads (ignored), said once.
  const odd = parseConfig(JSON.stringify({ ...baseCfg, account: 'x', accounts: [{ name: 'a', tokenFile: '/t' }] }));
  assert.equal(odd.legacyAccount, 'a');
  assert.equal(odd.deprecated.length, 1);
  const bad = (x, re) => assert.throws(() => parseConfig(JSON.stringify({ ...baseCfg, ...x })), re);
  bad({ accounts: [{ name: 'a', tokenFile: '/t' }, { name: 'a', tokenFile: '/u' }] }, /duplicate account a/);
  bad({ accounts: [{ name: 'a', tokenFile: '/t' }, { name: 'b', tokenFile: '/t' }] }, /share the token file/);
  bad({ accounts: [{ name: 'Work PC', tokenFile: '/t' }] }, /lowercase/);
  bad({ tokenFile: '/z', accounts: [{ name: 'a', tokenFile: '/t' }] }, /its own tokenFile/);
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
    const w = options.env.CLAUDE_CODE_OAUTH_TOKEN === TOKENS.work ? win(0.31, isWorker ? workerReset : R_WORK) : win(0.85, R_PERSONAL);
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

test('runner: no default — the manager and a worker each run on work while its week must be used first, with its token', async () => {
  const h = runnerSetup();
  await h.startManager();
  // The config's old "account": "personal" is ignored: work's week resets first with more unused (probed before the pick).
  assert.equal(h.optsOf(MGR).env.CLAUDE_CODE_OAUTH_TOKEN, TOKENS.work);
  const note = h.link.durable.find((f) => f.type === 'ev' && f.sid === MGR && f.e.k === 'note' && /^Running on the work account: work: its week resets in 18 h with 70% unused, \d+% behind its pace \(personal conserved/.test(f.e.text));
  assert.ok(note, 'the pick and its reason are said on the session');
  const acctEv = h.link.durable.find((f) => f.type === 'ev' && f.sid === MGR && f.e.k === 'account');
  assert.equal(acctEv.e.name, 'work');
  assert.match(acctEv.e.reason, /^work: its week resets in 18 h with 70% unused/);
  const w = await h.call(MGR, 'start_worker', { task: 'do x', scope: { paths: ['a.txt'] }, model: 'haiku' });
  assert.equal(w.error, null, w.error);
  assert.equal(w.data.account, 'work');
  assert.match(w.data.account_reason, /^work: its week resets in 18 h with 69% unused, \d+% behind its pace \(personal conserved: 15% unused, resets in 2 d 16 h; urgency [\d.]+ vs [\d.]+\)$/);
  assert.equal(h.optsOf(w.data.sid).env.CLAUDE_CODE_OAUTH_TOKEN, TOKENS.work, 'the worker carries the WORK token');
  const spawn = h.link.durable.find((f) => f.type === 'spawn' && f.sid === w.data.sid);
  assert.equal(spawn.account, 'work');
  assert.equal(spawn.account_reason, w.data.account_reason);
  // casa hears each account's usage under its own name.
  await until(() => h.link.sent.some((f) => f.type === 'usage' && f.account === 'work'), 4000, 'work usage frame');
  assert.ok(h.link.sent.some((f) => f.type === 'accounts' && f.accounts.length === 2));
  const lw = await h.call(MGR, 'list_workers', { detail: true });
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

test('runner: until casa welcomes accounts1, every session stays on the one account an older casa files it under', async () => {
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

test('runner: every account unavailable -> no silent default: the session is told plainly, or refused when no token works', async () => {
  const SID = 'bbbbbbbb-3333-4333-8333-333333333333';
  const h = runnerSetup();
  const r5w = T0 / 1000 + 2 * 3600;
  const r5p = T0 / 1000 + 3600;
  // The start-up check of every account lands first (it would overwrite the readings below).
  await until(() => h.r.book.fp.has('work') && h.r.book.fp.has('personal') && !h.r.book.inflight.size, 4000, 'start-up checks');
  h.r.book.note('work', win(0.3, R_WORK + WEEK_S));
  h.r.book.note('personal', win(0.5, R_PERSONAL));
  h.r.book.noteLimit('work', { resetsAt: r5w, type: 'five_hour' });
  h.r.book.noteLimit('personal', { resetsAt: r5p, type: 'five_hour' });
  const res = await h.req('start', { sid: SID, project: 'proj', mode: 'default', content: [{ type: 'text', text: 'hi' }], title: 't' });
  assert.equal(res.ok, true, res.error);
  assert.equal(h.optsOf(SID).env.CLAUDE_CODE_OAUTH_TOKEN, TOKENS.personal, 'the first to reset');
  const warn = h.link.durable.find((f) => f.type === 'ev' && f.sid === SID && f.e.k === 'note' && f.e.level === 'warn');
  assert.match(warn.e.text, /^Running on the personal account: no account has room \(personal is at 100% of its 5-hour window; work is at 100% of its 5-hour window\); staying on personal, the first to reset/);
  // No usable token at all: refused, with the reason.
  h.r.o.readToken = () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); };
  const res2 = await h.req('start', { sid: 'cccccccc-3333-4333-8333-333333333333', project: 'proj', mode: 'default', content: [{ type: 'text', text: 'hi' }], title: 't' });
  assert.equal(res2.ok, false);
  assert.match(res2.error, /no account can take this session: personal has no token on this PC; work has no token on this PC/);
});

test('runner: an older casa still gets the legacy hello fields it checked (account, accounts.default)', () => {
  const h = runnerSetup();
  const hello = h.r.hello();
  assert.equal(hello.account, 'personal', 'the deprecated config "account", for a casa before 2026-12-04');
  assert.equal(hello.accounts.default, 'personal');
  assert.ok(hello.accounts.accounts.every((a) => !('default' in a)));
});

// ------------------------------------------- "fiveHourLimit": false ---
// Devon, 2026-12-14: stavro works like personal on Ultra (no 5-hour window).

test('fiveHourLimit:false: the 5-hour reading is dropped, so no gate, exclusion or limit; work unchanged', () => {
  const accounts = [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w' }, { name: 'stavro', tokenFile: '/s', fiveHourLimit: false }];
  const tokens = { ...TOKENS, stavro: tok('S') };
  const { b } = book({ tokens, accounts });
  const full = (u7, r7) => ({ five_hour: { utilization: 0.99, resetsAt: T0 / 1000 + 3600, status: 'allowed' }, seven_day: { utilization: u7, resetsAt: r7, status: 'allowed' } });
  const R_S = Date.UTC(2026, 11, 5, 3) / 1000;
  b.note('stavro', full(0.2, R_S));
  b.note('work', full(0.2, R_WORK));
  const s = b.evaluateNow('stavro');
  assert.equal(s.hard, false, 'a 99% 5-hour reading does not exclude stavro');
  assert.equal(s.u5, null);
  assert.equal(s.r5, null);
  assert.equal(b.limitOf('stavro'), null);
  assert.equal(b.usage.get('stavro').windows.five_hour, undefined);
  assert.equal(b.evaluateNow('work').hard, true, 'work still has its 5-hour gate');
  assert.match(b.evaluateNow('work').why, /5-hour/);
  // A week limit still counts.
  b.noteLimit('stavro', { resetsAt: T0 / 1000 + 3600, type: 'seven_day' });
  assert.equal(b.limitOf('stavro')?.key, 'seven_day');
});

test('fiveHourLimit:false: a turn REFUSED on a 5-hour limit still counts until its reset (2026-12-16)', () => {
  const accounts = [{ name: 'work', tokenFile: '/w' }, { name: 'stavro', tokenFile: '/s', fiveHourLimit: false }];
  const { b, clock } = book({ tokens: { ...TOKENS, stavro: tok('S') }, accounts });
  b.note('stavro', { seven_day: { utilization: 0.7, resetsAt: Date.UTC(2026, 11, 5, 3) / 1000, status: 'allowed' } });
  assert.equal(b.atLimit('stavro'), false);
  b.noteLimit('stavro', { resetsAt: T0 / 1000 + 3600, type: 'five_hour' });
  assert.deepEqual(b.limitOf('stavro'), { key: 'five_hour', resetsAt: T0 + 3_600_000 });
  assert.equal(b.atLimit('stavro'), true, 'its sessions fail over');
  // A later reading (five_hour stripped) does not clear it before the reset...
  b.note('stavro', { seven_day: { utilization: 0.7, resetsAt: Date.UTC(2026, 11, 5, 3) / 1000, status: 'allowed' } });
  assert.equal(b.atLimit('stavro'), true);
  // ...the reset does.
  clock.t = T0 + 3_600_001;
  assert.equal(b.limitOf('stavro'), null);
});

test('fiveHourLimit:false: saved state with a 5-hour window is stripped on load; config parses the flag', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { parseAccounts } = await import('../src/config.mjs');
  const f = join(mkdtempSync(join(tmpdir(), 'acct-')), 'state.json');
  writeFileSync(f, JSON.stringify({ usage: { stavro: { at: T0, windows: win(0.3, R_PERSONAL, 0.99) } } }));
  const { b } = book({ tokens: { ...TOKENS, stavro: tok('S') }, statePath: f, accounts: [{ name: 'personal', tokenFile: '/p' }, { name: 'stavro', tokenFile: '/s', fiveHourLimit: false }] });
  assert.equal(b.usage.get('stavro').windows.five_hour, undefined);
  assert.ok(b.usage.get('stavro').windows.seven_day);
  const l = parseAccounts({ accounts: [{ name: 'a', tokenFile: '/a' }, { name: 'b', tokenFile: '/b', fiveHourLimit: false }, { name: 'c', tokenFile: '/c', fiveHourLimit: true }] });
  assert.equal(l[0].fiveHourLimit, undefined);
  assert.equal(l[1].fiveHourLimit, false);
  assert.equal(l[2].fiveHourLimit, undefined);
});
