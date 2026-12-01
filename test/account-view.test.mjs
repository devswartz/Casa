/*
 * The list header's per-ACCOUNT view (src/account-view.ts, rendered by
 * claude-view.js indicatorHtml): readings merged across every runner that
 * uses an account, newest wins; old readings marked stale; machines,
 * problems and worker routing per account. Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountsView, ACCOUNT_STALE_MS } from '../dist/account-view.js';
import { ClaudeHub, ClaudeStore, parseRunners, secretHash } from '../dist/claude.js';
import { accountPopoverHtml, accountState, accountUsageLine, indicatorHtml, listHtml } from '../web/assets/claude-view.js';

const NOW = Date.UTC(2026, 11, 1, 18);
const R5 = Math.round(NOW / 1000) + 3 * 3600;
const R7 = Math.round(NOW / 1000) + 3 * 86_400;
const snap = (ts, u7, runner = 'ct105', u5 = 0.1) => ({ ts, runner, five_hour_util: u5, five_hour_resets: R5, seven_day_util: u7, seven_day_resets: R7 });
const acct = (name, o = {}) => ({ name, default: false, token: 'ok', checked: true, fault: null, usage: null, ...o });
const CT105 = { id: 'ct105', account: 'work', machine: 'HomeLab', online: true, fault: null, features: ['accounts1'], worker_account: 'auto',
  accounts: [acct('work', { default: true }), acct('personal')] };
const WORKPC = { id: 'workpc', account: 'work', machine: 'Work PC', online: false, fault: null, features: ['accounts1'], worker_account: 'auto',
  accounts: [acct('work', { default: true })] };

test('one entry per account, sorted, each listing the machines that use it', () => {
  const v = accountsView([CT105, WORKPC], () => [], NOW);
  assert.deepEqual(v.map((a) => a.name), ['personal', 'work']);
  assert.deepEqual(v[0].machines.map((m) => [m.machine, m.default, m.multi]), [['HomeLab', false, true]]);
  assert.deepEqual(v[1].machines.map((m) => [m.machine, m.default, m.multi, m.online]), [['HomeLab', true, true, true], ['Work PC', true, false, false]]);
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
  const live = { ...CT105, accounts: [acct('work', { default: true, usage: { at: NOW - 60_000, windows: { five_hour: { utilization: 0.2, resetsAt: R5 }, seven_day: { utilization: 0.61, resetsAt: R7 } } } }), acct('personal')] };
  const w2 = accountsView([live, WORKPC], (n) => (n === 'work' ? work : []), NOW).find((a) => a.name === 'work');
  assert.equal(w2.limits.seven_day.util, 0.61);
  assert.equal(w2.from, 'HomeLab');
  // ...but an OLDER live reading never overrides a newer stored one.
  const old = { ...CT105, accounts: [acct('work', { default: true, usage: { at: NOW - 3_600_000, windows: { seven_day: { utilization: 0.1, resetsAt: R7 } } } }), acct('personal')] };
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
  const bad = { ...CT105, accounts: [acct('work', { default: true }), acct('personal', { token: 'has no usable token (ENOENT)', fault: { code: 'account_mismatch', detail: 'reset differs', at: NOW } })] };
  const p = accountsView([bad], () => [], NOW).find((a) => a.name === 'personal');
  assert.deepEqual(p.problems, ['HomeLab: token has no usable token (ENOENT)', 'HomeLab: account_mismatch: reset differs']);
  assert.equal(accountState(p), 'bad');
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
  // The runners' own limits are the same merged numbers.
  assert.equal(ov.runners.find((r) => r.id === 'ct105').limits.seven_day.util, 0.35);
});

// ------------------------------------------------------------------ page ---

const lim = (u7, asOf) => ({ five_hour: { util: 0.12, resets: R5, as_of: asOf, forecast: null }, seven_day: { util: u7, resets: R7, as_of: asOf, forecast: null } });
const ov = () => ({
  runners: [CT105, WORKPC], sessions: [], account_stale_ms: ACCOUNT_STALE_MS,
  accounts: [
    { name: 'personal', limits: lim(0.84, NOW - 45 * 60_000), as_of: NOW - 45 * 60_000, from: 'HomeLab', stale: true, online: true, problems: [],
      machines: [{ runner: 'ct105', machine: 'HomeLab', online: true, default: false, multi: true }] },
    { name: 'work', limits: lim(0.3, NOW - 60_000), as_of: NOW - 60_000, from: 'Work PC', stale: false, online: true, problems: [],
      machines: [{ runner: 'ct105', machine: 'HomeLab', online: true, default: true, multi: true }, { runner: 'workpc', machine: 'Work PC', online: false, default: true, multi: false }] },
  ],
});

test('page: one chip per account, "Personal" and "Work", with both windows; a stale one says how old', () => {
  const ind = indicatorHtml(ov(), null, {}, NOW);
  assert.match(ind, /class="cdot cacc on stale" data-pop="acct:personal"[^>]*><i><\/i><span class="cname">Personal<\/span><span class="cuse">[^]*84%[^]*<em class="cage"[^>]*>45m<\/em>/);
  assert.match(ind, /class="cdot cacc on" data-pop="acct:work"[^>]*><i><\/i><span class="cname">Work<\/span><span class="cuse">[^]*30%/);
  assert.doesNotMatch(ind.split('data-pop="acct:work"')[1].split('</button>')[0], /cage|stale/);
  assert.match(ind, /data-pop="machines"[^>]*aria-label="Machines, 1 of 2 online. HomeLab: Online, Work PC: Offline"[^]*cname">1\/2</);
  assert.doesNotMatch(ind, /cname">(HomeLab|Work PC)/);
});

test('page: the account popover has windows and resets, machines and their state, problems, and per-machine routing', () => {
  const o = ov();
  const pop = accountPopoverHtml(o.accounts[1], o, NOW);
  assert.match(pop, /<b>Work<\/b><s>1 of 2 machines online<\/s>/);
  assert.match(pop, /<dt>5-hour<\/dt><dd><b class="cpv neutral">12%<\/b> · resets /);
  assert.match(pop, /<dt>7-day<\/dt><dd><b class="cpv neutral">30%<\/b> · resets /);
  assert.match(pop, /<dt>Read on<\/dt><dd>Work PC<\/dd>/);
  assert.match(pop, /cmrow on"><i><\/i><span>HomeLab · online <s class="cfc">· default[^]*cmrow off"><i><\/i><span>Work PC · offline/);
  assert.match(pop, /<dt>Problems<\/dt><dd>None<\/dd>/);
  // Routing only for the machine with several accounts, named because two machines use Work.
  assert.match(pop, /<dt>New workers<\/dt><dd><b class="cpacct">HomeLab<\/b><br><span class="cwacct"[^]*data-wacct="auto" data-wacct-runner="ct105" aria-pressed="true"/);
  assert.doesNotMatch(pop, /data-wacct-runner="workpc"/);
  // Stale: said in words.
  assert.match(accountPopoverHtml(o.accounts[0], o, NOW), /class="cstale">stale \(over 30 min old\); it refreshes when a session runs on Personal/);
  // Never read: said, not drawn as zero.
  const none = { ...o.accounts[0], limits: null, as_of: null, from: null };
  assert.match(accountPopoverHtml(none, o, NOW), /no reading yet/);
  // A problem shows, and the chip goes red.
  const bad = { ...o.accounts[0], problems: ['HomeLab: token missing'] };
  assert.match(accountPopoverHtml(bad, o, NOW), /<dt>Problems<\/dt><dd><span class="cerr">HomeLab: token missing<\/span>/);
  assert.match(indicatorHtml({ ...o, accounts: [bad] }, null, {}, NOW), /class="cdot cacc bad stale"/);
  // Opened from the header.
  assert.match(indicatorHtml(o, 'acct:work', {}, NOW), /data-pop="acct:work" aria-expanded="true"[^]*class="cpop" role="dialog" aria-label="Work subscription"/);
});

test('page: "No machine is online" still comes from the runners, whatever the accounts say', () => {
  const o = { ...ov(), runners: [{ ...CT105, online: false }, WORKPC] };
  assert.match(listHtml(o, {}, NOW), /No machine is online/);
  assert.match(indicatorHtml(o, null, {}, NOW), /cmach off"[^>]*0 of 2 online[^]*cname">0\/2</);
});

test('page: a session\'s usage line is its OWN account\'s, by name', () => {
  const o = ov();
  assert.match(accountUsageLine({ runner: 'ct105', account: 'personal' }, o, NOW), /^Personal · 5h 12% · 7d 84% · as of /);
  assert.match(accountUsageLine({ runner: 'ct105', account: 'work' }, o, NOW), /^Work · 5h 12% · 7d 30%/);
  assert.equal(accountUsageLine({ runner: 'ct105', account: 'personal' }, { ...o, accounts: [] }, NOW), '');
});
