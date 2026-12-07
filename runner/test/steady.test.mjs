/*
 * The `steady` account policy (src/accounts.mjs decide; Devon, 2026-12-07):
 * work is used steadily and fully by its weekly reset (use-it-or-lose-it),
 * personal (Ultra since 2026-12-07: weekly window only, far larger) takes the
 * rest. Also: an account with no 5-hour window is never "unknown" or re-probed
 * for it; the pin overrides; the per-account pace and session cost the Usage
 * cards show.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccountBook, COST_K, COST_PRIOR, STALE_MS, STEADY_5H_MAX, STEADY_ACCOUNT, STEADY_FINISH, WEEK_S,
  decide, paceOf, paceWord, steadyLine,
} from '../src/accounts.mjs';

const H = 3_600_000;
const D = 24 * H;
const WEEK = WEEK_S * 1000;
const NOW = Date.UTC(2026, 11, 7, 18, 0);
/** A fresh evaluation whose week is `gone` elapsed, `u7` used; optional 5-hour fields. */
const ev = (name, u7, gone, x = {}) => ({ name, hard: false, fresh: true, u7, resets: NOW + (1 - gone) * WEEK, why: `is at ${Math.round(u7 * 100)}% of its week`, ...x });
const hard = (name, why) => ({ name, hard: true, why });
const unk = (name, why = 'usage never seen') => ({ name, hard: false, fresh: false, why });
/** Personal on Ultra: no 5-hour fields at all. */
const ultra = (u7, gone) => ev('personal', u7, gone, { u5: null, r5: null });

test('constants: work is the steady account; its line ends a little under 100%; 5-hour cap 90%', () => {
  assert.equal(STEADY_ACCOUNT, 'work');
  assert.ok(STEADY_FINISH >= 0.95 && STEADY_FINISH < 1);
  assert.equal(STEADY_5H_MAX, 0.9);
  assert.equal(steadyLine(NOW + WEEK, NOW), 0, 'a week just started: 0%');
  assert.ok(Math.abs(steadyLine(NOW + WEEK / 2, NOW) - STEADY_FINISH / 2) < 1e-9);
  assert.equal(steadyLine(NOW, NOW), STEADY_FINISH, 'at its reset');
});

test('work behind its pace line -> work', () => {
  const r = decide([ev('work', 0.30, 0.5), ultra(0.10, 0.2)], { now: NOW });
  assert.equal(r.account, 'work');
  assert.equal(r.reason, 'work: behind its week, using it up steadily (30% used, 49% by now)');
  // ON the line counts as behind.
  assert.equal(decide([ev('work', 0.485, 0.5), ultra(0.1, 0.2)], { now: NOW }).account, 'work');
  // Even when personal has far more spare for its week: work's week is the one that is lost.
  assert.equal(decide([ev('work', 0.60, 0.7), ultra(0.01, 0.7)], { now: NOW }).account, 'work');
});

test('work ahead of its pace line -> personal', () => {
  const r = decide([ev('work', 0.60, 0.5), ultra(0.10, 0.2)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, 'personal: work is ahead of its week (60% used, 49% by now)');
  // Just after work's reset any use is ahead of a line at ~0%: personal until work's line catches up.
  assert.equal(decide([ev('work', 0.02, 0.005), ultra(0.5, 0.5)], { now: NOW }).account, 'personal');
  // Near its reset the line stops at STEADY_FINISH: 98% is ahead, 96% is behind.
  assert.equal(decide([ev('work', 0.98, 0.99), ultra(0.5, 0.5)], { now: NOW }).account, 'personal');
  assert.equal(decide([ev('work', 0.96, 0.999), ultra(0.5, 0.5)], { now: NOW }).account, 'work');
});

test('work behind but its 5-hour window at 95% -> personal; at 90% or after the window reset -> work', () => {
  const r = decide([ev('work', 0.30, 0.5, { u5: 0.95, r5: NOW + 2 * H }), ultra(0.1, 0.2)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, "personal: work's 5-hour window is at 95%");
  assert.equal(decide([ev('work', 0.30, 0.5, { u5: 0.90, r5: NOW + 2 * H }), ultra(0.1, 0.2)], { now: NOW }).account, 'work');
  assert.equal(decide([ev('work', 0.30, 0.5, { u5: 0.95, r5: NOW - 60_000 }), ultra(0.1, 0.2)], { now: NOW }).account, 'work', 'a reading from a 5-hour window that has since reset says nothing');
});

test('work rate-limited or excluded -> personal, saying why; personal unavailable -> work even ahead; nothing -> refused', () => {
  const r = decide([hard('work', 'is at its 5-hour limit until Mon 21:00'), ultra(0.1, 0.2)], { now: NOW });
  assert.equal(r.account, 'personal');
  assert.equal(r.reason, 'personal: work is at its 5-hour limit until Mon 21:00');
  const a = decide([ev('work', 0.8, 0.5), hard('personal', 'is at its 7-day limit until Fri 10:00')], { now: NOW });
  assert.equal(a.account, 'work');
  assert.equal(a.reason, 'work: personal is at its 7-day limit until Fri 10:00, so work although it is ahead of its week');
  assert.equal(decide([ev('work', 0.3, 0.5, { u5: 0.95, r5: NOW + H }), hard('personal', 'has no token on this PC')], { now: NOW }).account, 'work');
  assert.throws(() => decide([hard('work', 'is at 99% of its 5-hour window'), hard('personal', 'has no token on this PC')], { now: NOW }),
    /^Error: no account can take a session: work is at 99% of its 5-hour window; personal has no token on this PC$/);
  // Work's usage unknown (a probe could not run): personal, saying so.
  assert.equal(decide([unk('work'), ultra(0.1, 0.2)], { now: NOW }).reason, "personal: work's usage is unknown");
});

test('the pin overrides the steady choice', () => {
  const evs = [ev('work', 0.30, 0.5), ultra(0.10, 0.2)];
  assert.equal(decide(evs, { now: NOW }).account, 'work');
  const p = decide(evs, { mode: 'personal', now: NOW });
  assert.equal(p.account, 'personal');
  assert.match(p.reason, /^personal: pinned by Devon/);
  // Pinned to work even far ahead of its line.
  assert.equal(decide([ev('work', 0.9, 0.2), ultra(0.1, 0.2)], { mode: 'work', now: NOW }).account, 'work');
});

test('no steady account on this box: the most spare for its week; one account: nothing to choose', () => {
  assert.equal(decide([ev('alpha', 0.6, 0.5), ev('beta', 0.3, 0.5)], { now: NOW }).account, 'beta');
  assert.deepEqual(decide([ev('work', 0.9, 0.1)], { now: NOW }), { account: 'work', reason: null });
});

test('pace: utilization over the elapsed share of the account\'s OWN week, floored at 6 h; plain words', () => {
  assert.equal(paceOf(0.5, NOW + WEEK / 2, NOW).pace, 1);
  assert.ok(Math.abs(paceOf(0.2, NOW + WEEK / 2, NOW).pace - 0.4) < 1e-9);
  assert.equal(paceOf(0.05, NOW + WEEK - 60_000, NOW).pace, 0.05 * 28, 'a week minutes old reads high, not infinite');
  assert.equal(paceWord(1.05), 'on pace');
  assert.equal(paceWord(1.8), 'ahead');
  assert.equal(paceWord(0.6), 'behind');
});

// ------------------------------------------------------------- the book ---

const tok = (c) => 'sk-ant-oat01-' + c.repeat(40);
function book({ busy = {}, statePath = null, probe } = {}) {
  const clock = { t: NOW };
  const probes = [];
  const b = new AccountBook({
    accounts: [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w' }],
    readToken: (n) => tok(n === 'work' ? 'W' : 'P'), statePath, now: () => clock.t,
    busy: (n) => busy[n] ?? 0,
    ...(probe ? { probe: async (n) => { probes.push(n); return probe(n); } } : {}),
  });
  return { b, clock, busy, probes };
}
const R7W = (NOW + 3.5 * D) / 1000;   // work: half its week gone, line at 49%
const R7P = (NOW + 6 * D) / 1000;
const w = (u7, r7, u5, r5) => ({ five_hour: { utilization: u5, resetsAt: r5 }, seven_day: { utilization: u7, resetsAt: r7 } });
/** What a rate_limit_event on the Ultra plan gives (src/normalize.mjs windowsOf): no five_hour key. */
const weekOnly = (u7, r7) => ({ seven_day: { utilization: u7, resetsAt: r7, status: 'allowed' } });

test('book: personal with NO 5-hour window is fresh, not stale or unknown, and is never re-probed for it', async () => {
  const { b, clock, probes } = book({ probe: (n) => (n === 'work' ? w(0.6, R7W, 0.2, NOW / 1000 + 3600) : weekOnly(0.1, R7P)) });
  b.note('personal', weekOnly(0.1, R7P));
  b.note('work', w(0.6, R7W, 0.2, NOW / 1000 + 3600));
  const e = b.evaluateNow('personal');
  assert.equal(e.hard, false);
  assert.equal(e.fresh, true, 'a missing 5-hour window is not "unknown"');
  assert.equal(e.u5, null);
  assert.equal(e.r5, null);
  assert.equal(b.limitOf('personal'), null);
  // A null five_hour (not just absent) reads the same.
  b.note('personal', { five_hour: null, seven_day: { utilization: 0.1, resetsAt: R7P } });
  assert.equal(b.evaluateNow('personal').fresh, true);
  // Inside the 30 minutes nothing is probed, however often a session is picked.
  clock.t += 10 * 60_000;
  for (let i = 0; i < 5; i += 1) await b.choose();
  await b.freshenStale(1000);
  assert.deepEqual(probes, [], 'no probe loop for a missing 5-hour window');
  // Work ahead of its line: personal, picked on its week alone.
  const r = await b.choose();
  assert.equal(r.account, 'personal');
  assert.match(r.reason, /^personal: work is ahead of its week/);
  // The summary shows no fault and a pace word for it.
  const s = b.summary();
  assert.equal(s.accounts.find((a) => a.name === 'personal').fault, null);
  assert.equal(s.routing.accounts.find((a) => a.name === 'personal').word, 'behind');
  // Past 30 minutes it is stale like any account (by age, never by the 5-hour window): one probe each.
  clock.t += STALE_MS;
  await b.choose();
  assert.deepEqual(probes.sort(), ['personal', 'work']);
  assert.equal(b.evaluateNow('personal').fresh, true);
});

test('book: the pin (worker-account) overrides the steady choice in pickNow and choose', async () => {
  const { b } = book();
  b.note('personal', weekOnly(0.1, R7P));
  b.note('work', w(0.3, R7W, 0.1, NOW / 1000 + 3600));
  assert.equal(b.pickNow().account, 'work');
  b.setMode('personal');
  assert.equal(b.pickNow().account, 'personal');
  assert.match((await b.choose()).reason, /^personal: pinned by Devon/);
  assert.equal(b.summary().routing, null, 'pinned: nothing is routed');
  b.setMode('auto');
  assert.equal(b.pickNow().account, 'work');
});

test('book: session cost is learned per account from its own readings, from one shared prior', () => {
  const { b, clock, busy } = book();
  assert.equal(b.costOf('work').cost, COST_PRIOR);
  busy.work = 2;
  const r5 = NOW / 1000 + 4 * 3600;
  for (let i = 0; i <= 12; i += 1) { clock.t = NOW + i * 30 * 60_000; b.note('work', w(0.3, R7W, 0.05 + 0.1 * (i % 6), r5)); }
  const c = b.costOf('work');
  assert.ok(c.samples >= 8, `learned from several stretches (${c.samples})`);
  assert.ok(c.cost > COST_PRIOR && c.cost < 0.1, `moves toward 0.1 per session-hour, shrunk by the prior (${c.cost})`);
  assert.ok(COST_K > 0);
  assert.equal(b.costOf('personal').cost, COST_PRIOR, 'one account\'s readings never move another\'s');
});

test('book: evaluateNow carries the 5-hour picture; burn is measured; routing shows pace words, no demand level', () => {
  const { b, clock, busy } = book();
  const r5 = NOW / 1000 + 3 * 3600;
  busy.work = 1;
  b.note('work', w(0.66, R7W, 0.10, r5));
  b.note('personal', weekOnly(0.09, R7P));
  clock.t = NOW + 20 * 60_000;
  b.note('work', w(0.67, R7W, 0.20, r5));
  const e = b.evaluateNow('work');
  assert.equal(e.u5, 0.2);
  assert.equal(e.r5, r5 * 1000);
  assert.equal(e.busy, 1);
  assert.ok(Math.abs(e.burn - 0.3) < 1e-9, '10 points in 20 min = 0.3 of a window per hour');
  const s = b.summary();
  assert.equal(s.routing.level, null);
  assert.equal(s.routing.accounts.find((a) => a.name === 'work').word, 'ahead');
  assert.equal(s.routing.accounts.find((a) => a.name === 'personal').word, 'behind');
  assert.equal(b.pickNow().account, 'personal');
});

test('book: an older state file (snaps without r5/busy) loads and routes', async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const p = join(mkdtempSync(join(tmpdir(), 'steady-')), 'accounts.json');
  writeFileSync(p, JSON.stringify({ mode: 'auto', snaps: { work: [{ ts: NOW - H, u7: 0.3, r7: R7W, u5: 0.1 }] }, usage: { work: { windows: w(0.3, R7W, 0.1, NOW / 1000 + 3600), at: NOW - 60_000 }, personal: { windows: w(0.5, R7P, 0.1, NOW / 1000 + 3600), at: NOW - 60_000 } }, sessions: {}, lastUsed: {} }));
  const { b } = book({ statePath: p });
  assert.equal(b.costOf('work').cost, COST_PRIOR);
  assert.equal(b.evaluateNow('work').burn, null);
  assert.equal(b.pickNow().account, 'work');
});
