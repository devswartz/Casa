/*
 * The list header's per-ACCOUNT view (src/account-view.ts, rendered by
 * claude-view.js listHtml → usage-view.js accountUsageCardsHtml): readings merged across every runner that
 * uses an account, newest wins; old readings marked stale; machines,
 * problems and worker routing per account. Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paceOfWeek, accountsView, routingOf, ACCOUNT_STALE_MS } from '../dist/account-view.js';
import { ClaudeHub, ClaudeStore, parseRunners, secretHash } from '../dist/claude.js';
import { accountUsageLine, listHtml } from '../web/assets/claude-view.js';

const NOW = Date.UTC(2026, 11, 1, 18);
const R5 = Math.round(NOW / 1000) + 3 * 3600;
const R7 = Math.round(NOW / 1000) + 3 * 86_400;
const snap = (ts, u7, runner = 'ct105', u5 = 0.1) => ({ ts, runner, five_hour_util: u5, five_hour_resets: R5, seven_day_util: u7, seven_day_resets: R7 });
const acct = (name, o = {}) => ({ name, token: 'ok', token_state: 'ok', checked: true, fault: null, usage: null, ...o });
const CT105 = { id: 'ct105', machine: 'HomeLab', online: true, fault: null, features: ['accounts1'], worker_account: 'auto',
  accounts: [acct('work'), acct('personal')] };
const WORKPC = { id: 'workpc', machine: 'Work PC', online: false, fault: null, features: ['accounts1'], worker_account: 'auto',
  accounts: [acct('work')] };

test('one entry per account, sorted, each listing the machines that use it', () => {
  const v = accountsView([CT105, WORKPC], () => [], NOW);
  assert.deepEqual(v.map((a) => a.name), ['personal', 'work']);
  assert.deepEqual(v[0].machines.map((m) => [m.machine, m.multi]), [['HomeLab', true]]);
  assert.deepEqual(v[1].machines.map((m) => [m.machine, m.multi, m.online]), [['HomeLab', true, true], ['Work PC', false, false]]);
  assert.ok(v.every((a) => a.machines.every((m) => !('default' in m))), 'no default account anywhere');
});

test('newest wins: an account used by two runners shows the freshest reading from either', () => {
  const work = [snap(NOW - 50 * 60_000, 0.40, 'ct105'), snap(NOW - 5 * 60_000, 0.55, 'workpc')];
  const v = accountsView([CT105, WORKPC], (n) => (n === 'work' ? work : []), NOW);
  const w = v.find((a) => a.name === 'work');
  assert.equal(w.limits.seven_day.util, 0.55);
  assert.equal(w.as_of, NOW - 5 * 60_000);
  assert.equal(w.from, 'Work PC', 'says which machine read it');
  assert.equal(w.stale, false);
  // A runner's live reading newer than anything stored also wins.
  const live = { ...CT105, accounts: [acct('work', { usage: { at: NOW - 60_000, windows: { five_hour: { utilization: 0.2, resetsAt: R5 }, seven_day: { utilization: 0.61, resetsAt: R7 } } } }), acct('personal')] };
  const w2 = accountsView([live, WORKPC], (n) => (n === 'work' ? work : []), NOW).find((a) => a.name === 'work');
  assert.equal(w2.limits.seven_day.util, 0.61);
  assert.equal(w2.from, 'HomeLab');
  // ...but an OLDER live reading never overrides a newer stored one.
  const old = { ...CT105, accounts: [acct('work', { usage: { at: NOW - 3_600_000, windows: { seven_day: { utilization: 0.1, resetsAt: R7 } } } }), acct('personal')] };
  assert.equal(accountsView([old, WORKPC], (n) => (n === 'work' ? work : []), NOW).find((a) => a.name === 'work').limits.seven_day.util, 0.55);
});

test('stale: a newest reading older than 30 min is marked; none at all is stale with as_of null, never a zero', () => {
  assert.equal(ACCOUNT_STALE_MS, 30 * 60_000);
  const at = (ms) => accountsView([CT105], (n) => (n === 'work' ? [snap(NOW - ms, 0.3)] : []), NOW).find((a) => a.name === 'work');
  assert.equal(at(29 * 60_000).stale, false);
  assert.equal(at(31 * 60_000).stale, true);
  const none = accountsView([CT105], () => [], NOW).find((a) => a.name === 'personal');
  assert.deepEqual([none.as_of, none.stale, none.limits.seven_day.util, none.from], [null, true, null, null]);
});

test('a runner offline: the account is online while any machine using it is; problems name the machine', () => {
  const off = { ...CT105, online: false };
  const v = accountsView([off, WORKPC], () => [], NOW);
  assert.equal(v.find((a) => a.name === 'work').online, false);
  assert.equal(accountsView([CT105, WORKPC], () => [], NOW).find((a) => a.name === 'work').online, true);
  const bad = { ...CT105, accounts: [acct('work'), acct('personal', { token: 'has no usable token (ENOENT)', fault: { code: 'account_mismatch', detail: 'reset differs', at: NOW } })] };
  const p = accountsView([bad], () => [], NOW).find((a) => a.name === 'personal');
  assert.deepEqual(p.problems, ['HomeLab: token has no usable token (ENOENT)', 'HomeLab: account_mismatch: reset differs']);
  // No token on this PC: that account is unavailable there, not a problem to look at.
  const none = { ...WORKPC, accounts: [acct('work'), acct('personal', { token: 'has no token on this PC', token_state: 'missing' })] };
  const q = accountsView([none], () => [], NOW).find((a) => a.name === 'personal');
  assert.deepEqual(q.problems, []);
  assert.equal(q.machines[0].token_state, 'missing');
});

test('hub overview: accounts merged from claude_ratelimits across two runners, both offline', () => {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-acctv-')));
  const h = secretHash('r'.repeat(48));
  const { entries } = parseRunners(`ct105:work+personal:${h},workpc:work:${h}`);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's' });
  const now = Date.now();
  const w = (u) => ({ five_hour: { utilization: 0.1, resetsAt: Math.round(now / 1000) + 3600 }, seven_day: { utilization: u, resetsAt: Math.round(now / 1000) + 86_400 } });
  store.addRateLimit({ runner: 'ct105', account: 'work', session_id: null, ts: now - 40 * 60_000, info: {}, windows: w(0.3) });
  store.addRateLimit({ runner: 'workpc', account: 'work', session_id: null, ts: now - 2 * 60_000, info: {}, windows: w(0.35) });
  store.addRateLimit({ runner: 'ct105', account: 'personal', session_id: null, ts: now - 45 * 60_000, info: {}, windows: w(0.8) });
  const ov = hub.overview();
  assert.deepEqual(ov.accounts.map((a) => [a.name, a.limits.seven_day.util, a.stale, a.online, a.machines.length]),
    [['personal', 0.8, true, false, 1], ['work', 0.35, false, false, 2]]);
  assert.equal(ov.accounts.find((a) => a.name === 'work').from, 'workpc', 'an offline runner with no hello is named by its id');
  // Each runner's accounts carry the same merged numbers (no per-runner default account any more).
  assert.equal(ov.runners.find((r) => r.id === 'ct105').accounts.find((a) => a.name === 'work').limits.seven_day.util, 0.35);
  assert.ok(!('account' in ov.runners[0]), 'no default account on the runner row');
});

// ------------------------------------------------------------------ page ---

const lim = (u7, asOf) => ({ five_hour: { util: 0.12, resets: R5, as_of: asOf, forecast: null }, seven_day: { util: u7, resets: R7, as_of: asOf, forecast: null } });
const ov = () => ({
  runners: [CT105, WORKPC], sessions: [], account_stale_ms: ACCOUNT_STALE_MS,
  accounts: [
    { name: 'personal', limits: lim(0.84, NOW - 45 * 60_000), as_of: NOW - 45 * 60_000, from: 'HomeLab', stale: true, online: true, problems: [],
      machines: [{ runner: 'ct105', machine: 'HomeLab', online: true, multi: true }] },
    { name: 'work', limits: lim(0.3, NOW - 60_000), as_of: NOW - 60_000, from: 'Work PC', stale: false, online: true, problems: [],
      machines: [{ runner: 'ct105', machine: 'HomeLab', online: true, multi: true }, { runner: 'workpc', machine: 'Work PC', online: false, multi: false }] },
  ],
});

test('page: the home has one Usage card per account, "Personal" and "Work"; a stale one is dated; no chips, no popover', () => {
  const html = listHtml(ov(), {}, NOW);
  assert.match(html, /class="hsec"><b>Usage<\/b>[^]*data-usage>Details</);
  assert.match(html, /class="uhcard on stale"[^>]*aria-label="Personal usage, details"[^]*Personal<em class="uhage"[^>]*>45m<\/em>[^]*84%/);
  assert.match(html, /class="uhcard on"[^>]*aria-label="Work usage, details"[^]*30%/);
  assert.doesNotMatch(html, /data-pop=|class="cpop|cdot cacc|cmach/, 'the header chips and their popovers are gone (machines live on the Usage page)');
  // A problem shows on the card, never hidden.
  const bad = { ...ov().accounts[0], problems: ['HomeLab: token missing'] };
  assert.match(listHtml({ ...ov(), accounts: [bad] }, {}, NOW), /class="uhcard bad stale"[^]*Needs a look: open Usage/);
});

test('page: "No machine is online" still comes from the runners, whatever the accounts say', () => {
  const o = { ...ov(), runners: [{ ...CT105, online: false }, WORKPC] };
  assert.match(listHtml(o, {}, NOW), /class="hverdict bad"[^]*No machine is online/);
});

test('page: a session\'s usage line is its OWN account\'s, by name', () => {
  const o = ov();
  assert.match(accountUsageLine({ runner: 'ct105', account: 'personal' }, o, NOW), /^Personal · 5h 12% · 7d 84% · as of /);
  assert.match(accountUsageLine({ runner: 'ct105', account: 'work' }, o, NOW), /^Work · 5h 12% · 7d 30%/);
  assert.equal(accountUsageLine({ runner: 'ct105', account: 'personal' }, { ...o, accounts: [] }, NOW), '');
});

test('pace factor comes from the SAME 7-day reading the card shows, not a runner routing snapshot', () => {
  // R7 is 3 days away: 4/7 of the week is gone. A runner's own (older) routing says x0.4 / x2.2; the card's reading says otherwise.
  const routing = { level: 'light', accounts: [{ name: 'work', pace: 2.2, word: 'ahead', busy: 1 }, { name: 'personal', pace: 0.4, word: 'behind', busy: 0 }] };
  const rows = { work: [snap(NOW - 60_000, 0.8)], personal: [snap(NOW - 60_000, 0.13)] };
  const v = accountsView([{ ...CT105, routing }, WORKPC], (n) => rows[n] ?? [], NOW);
  assert.deepEqual(v.find((a) => a.name === 'work').pace, { word: 'ahead', pace: 1.4 });          // 0.8 / (4/7)
  assert.deepEqual(v.find((a) => a.name === 'personal').pace, { word: 'behind', pace: 0.23 });   // 0.13 / (4/7)
  assert.equal(accountsView([CT105], () => [], NOW).find((a) => a.name === 'work').pace, null, 'no reading: no pace');
  assert.equal(paceOfWeek({ util: 0.5, resets: NOW / 1000 - 1 }, NOW), null, 'a passed reset: no pace');
  assert.equal(paceOfWeek({ util: 0.5, resets: (NOW + 3.5 * 86_400_000) / 1000 }, NOW).word, 'on pace');
  assert.equal(routingOf(null, ['work']), null);
  assert.equal(routingOf({ level: 'heavy' }, ['work']), null);
  assert.deepEqual(routingOf({ level: 'loud', accounts: [{ name: 'work', pace: 'x', word: 'ahead' }] }, ['work']), { level: null, next: null, accounts: [] });
  assert.equal(routingOf({ next: 'work', accounts: [] }, ['work']).next, 'work');
  assert.equal(routingOf({ next: 'stranger', accounts: [] }, ['work']).next, null);
});

test('NO 5-HOUR WINDOW (personal on Ultra since 2026-12-07): absent, not stale, not a problem; older 5h readings ignored', () => {
  const ultra = (ts, u7) => ({ ts, runner: 'ct105', five_hour_util: null, five_hour_resets: null, seven_day_util: u7, seven_day_resets: R7 });
  // A 5-hour reading from before the upgrade (its window reset 30 min ago), then weekly-only readings.
  const before = { ...snap(NOW - 6 * 3_600_000, 0.2, 'ct105', 0.5), five_hour_resets: Math.round(NOW / 1000) - 1800 };
  const rows = [before, ultra(NOW - 20 * 60_000, 0.21), ultra(NOW - 60_000, 0.22)];
  const p = accountsView([CT105], (n) => (n === 'personal' ? rows : []), NOW).find((a) => a.name === 'personal');
  assert.equal(p.limits.five_hour.absent, true);
  assert.equal(p.limits.five_hour.util, null, 'the pre-upgrade 50% is not shown');
  assert.equal(p.limits.five_hour.error, null);
  assert.equal(p.limits.five_hour.forecast, null);
  assert.equal(p.limits.seven_day.util, 0.22);
  assert.equal(p.stale, false);
  assert.deepEqual(p.problems, []);
  // A runner's live reading without five_hour counts the same.
  const live = { ...CT105, accounts: [acct('work'), acct('personal', { usage: { at: NOW - 30_000, windows: { seven_day: { utilization: 0.23, resetsAt: R7 } } } })] };
  const q = accountsView([live], (n) => (n === 'personal' ? [before] : []), NOW).find((a) => a.name === 'personal');
  assert.equal(q.limits.five_hour.absent, true);
  assert.equal(q.limits.seven_day.util, 0.23);
  // Never a 5-hour reading at all: absent too.
  assert.equal(accountsView([CT105], (n) => (n === 'personal' ? [ultra(NOW - 60_000, 0.2)] : []), NOW).find((a) => a.name === 'personal').limits.five_hour.absent, true);
  // One weekly-only row while the 5-hour window is still live does NOT hide it (partial rows are normal).
  const mixed = [snap(NOW - 10 * 60_000, 0.3, 'ct105', 0.4), ultra(NOW - 60_000, 0.31)];
  const m = accountsView([CT105], (n) => (n === 'personal' ? mixed : []), NOW).find((a) => a.name === 'personal');
  assert.equal(m.limits.five_hour.util, 0.4);
  assert.ok(!m.limits.five_hour.absent);
  // Switched to Ultra MID-window: the last 5h reading (0%) has a reset still in the future, but two weekly-only
  // readings an hour+ later supersede it. Absent now, not 5 h from now.
  const mid = [{ ...snap(NOW - 2 * 3_600_000, 0, 'ct105', 0), five_hour_resets: Math.round(NOW / 1000) + 9000 }, ultra(NOW - 40 * 60_000, 0.2), ultra(NOW - 60_000, 0.21)];
  assert.equal(accountsView([CT105], (n) => (n === 'personal' ? mid : []), NOW).find((a) => a.name === 'personal').limits.five_hour.absent, true);
  // An account that has 5-hour readings keeps them.
  const w = accountsView([CT105], (n) => (n === 'work' ? [snap(NOW - 60_000, 0.3)] : []), NOW).find((a) => a.name === 'work');
  assert.equal(w.limits.five_hour.util, 0.1);
  assert.ok(!w.limits.five_hour.absent);
});
