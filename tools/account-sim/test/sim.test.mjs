import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulate, WEEK } from '../sim.mjs';
import { SCENARIOS, build, burst, accountsAt } from '../scenarios.mjs';
import { mostRoom, waterfill, pace, balanced, runnerBalanced, paceOf, globalPace, DEFAULTS } from '../policies.mjs';
import { buildProfile, forecast } from '../profile.mjs';

const F = { work: 115, personal: 90, extra: 115 };
const POLS = [() => mostRoom(), () => waterfill(DEFAULTS, { F }), () => pace(), () => runnerBalanced(DEFAULTS, { F }), () => balanced(DEFAULTS, { F }),
  (b) => balanced(DEFAULTS, { F, forecast: b.forecast }), (b) => balanced(DEFAULTS, { F, forecast: b.forecast, move: true })];
const short = (sc) => ({ ...sc, end: sc.start + 4 * 1440 });

test('limits are never exceeded and usage is conserved, every policy x scenario', () => {
  for (const sc0 of SCENARIOS) {
    const sc = short(sc0);
    for (const mk of POLS) {
      const b = build(sc, 1);
      const start7 = b.accounts.reduce((x, a) => x + a.used7, 0);
      // check:true makes simulate() throw the minute any window goes past its limit
      const r = simulate({ accounts: b.accounts, sessions: b.sessions, policy: mk(b), start: sc.start, end: sc.end, check: true });
      assert.ok(Math.abs(r.spent - (r.delivered + r.overhead)) < 1e-6, `${sc.key}/${r.policy}: spent = delivered + switch overhead`);
      const perSession = r.sessions.reduce((x, s) => x + s.done, 0);
      assert.ok(Math.abs(perSession - r.delivered) < 1e-6, 'sessions account for every delivered wu');
      for (const s of r.sessions) assert.ok(s.done <= s.work + 1e-9, 'no session gets more than it asked for');
      assert.ok(r.delivered <= r.demand + 1e-6);
      assert.ok(Math.abs(r.overhead - r.switches * 1.2) < 1e-6, 'each switch costs exactly one context re-read');
      void start7;
    }
  }
});

test('deterministic: the same inputs give the same numbers', () => {
  const sc = short(SCENARIOS.find((s) => s.key === 'mixed'));
  const run = () => { const b = build(sc, 3); return simulate({ accounts: b.accounts, sessions: b.sessions, policy: balanced(DEFAULTS, { F, forecast: b.forecast }), start: sc.start, end: sc.end }); };
  const a = run(); const b = run();
  assert.deepEqual([a.delivered, a.blockedH, a.switches, a.wasted], [b.delivered, b.blockedH, b.switches, b.wasted]);
});

test('a 5-hour window holds F, then resets 300 minutes after its first use', () => {
  const accounts = [{ name: 'a', F: 10, W: 1000, reset7: WEEK }];
  const sessions = [{ id: 'x', start: 0, rate: 60, work: 30 }];   // 1 wu/min, wants 30
  const one = { name: 'one', choose: () => 'a', onLimited: () => null };
  const r = simulate({ accounts, sessions, policy: one, start: 0, end: 320 });
  assert.equal(Math.round(r.delivered), 20);                      // 10 in the first window, 10 after the reset at 300
  assert.equal(r.exhaust5, 2);                                     // both windows run dry
  assert.ok(r.blockedH > 4.5);                                     // ~290 minutes waiting
});

test('weekly reset records the unused capacity as waste', () => {
  const accounts = [{ name: 'a', F: 100, W: 50, reset7: 100, used7: 20 }];
  const r = simulate({ accounts, sessions: [], policy: { name: 'n', choose: () => null, onLimited: () => null }, start: 0, end: 200 });
  assert.equal(r.wasted, 30);
});

test('a heavy burst is spread across both accounts by balanced, concentrated by most-room', () => {
  const accounts = () => accountsAt(0, ['work', 'personal']);
  const sessions = burst({ t0: 60, hours: 4, n: 6 });
  const run = (policy) => simulate({ accounts: accounts(), sessions, policy, start: 0, end: 600 });
  const share = (r) => Math.min(...r.accounts.map((a) => a.spent)) / r.spent;
  const bal = run(balanced(DEFAULTS, { F }));
  assert.ok(share(bal) > 0.3, `balanced uses both accounts (min share ${share(bal)})`);
  assert.ok(bal.exhaust5 <= run(mostRoom()).exhaust5);
});

test('pace factor and global pace', () => {
  const a = { u7: 0.5, resetIn: WEEK / 2 };         // half the week gone, half used: on pace
  assert.equal(paceOf(a), 1);
  const b = { u7: 0.2, resetIn: WEEK / 2 };
  assert.ok(Math.abs(paceOf(b) - 0.4) < 1e-9);
  const g = globalPace([{ name: 'w', ...a }, { name: 'p', ...b }], { w: 1100, p: 900 });
  assert.ok(Math.abs(g - (0.5 * 1100 + 0.2 * 900) / (0.5 * 2000)) < 1e-9);
});

test('light work goes to the lowest pace factor', () => {
  const view = (u7w, u7p) => ({ t: 0, accounts: [
    { name: 'work', u5: 0, win5Left: null, u7: u7w, resetIn: WEEK / 2, sessions: 0, limited: false, load: [] },
    { name: 'personal', u5: 0, win5Left: null, u7: u7p, resetIn: WEEK / 4, sessions: 0, limited: false, load: [] }] });
  // work: 0.4 used at 50% gone = pace 0.8; personal: 0.6 at 75% gone = pace 0.8 + 0.0 -> hysteresis band; 0.3 at 75% = 0.4
  assert.equal(pace().choose(view(0.4, 0.3)), 'personal');
  assert.equal(balanced(DEFAULTS, { F }).choose(view(0.2, 0.7)), 'work');
});

test('profile shrinks thin cells toward the time-of-day mean; forecast walks the resets', () => {
  const h0 = Math.floor(Date.parse('2026-11-16T06:00:00Z') / 3_600_000);   // Mon 00:00 Chicago
  const rows = [];
  for (let h = h0; h < h0 + 14 * 24; h += 1) rows.push({ h, wu: 10 });
  rows.push({ h: h0 + 2, wu: 200 });                                       // one spike, Mon 02:00
  const p = buildProfile(rows);
  const mon0 = p.grid[0][0];
  assert.ok(mon0.est < mon0.raw && mon0.est > p.tod[0] - 1e-9, 'shrunk between the raw cell and its prior');
  assert.ok(Math.abs(p.grid[3][3].est - 10) < 1, 'a flat cell stays close to its value');
  const now = (h0 + 14 * 24) * 3_600_000;
  const f = forecast(p, { now, accounts: [{ name: 'a', W: 100, u7: 0.5, resetsAt: now + 3_600_000 }, { name: 'b', W: 10_000, u7: 0, resetsAt: now + 7 * 86_400_000 }] });
  assert.ok(f.waste.a > 0 && f.waste.a < 50, 'a resets in an hour with 50 wu spare: most of it is lost');
  assert.equal(f.shortfall, 0);
});
