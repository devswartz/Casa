/* Weekly allowances measured by casa from every machine's use (src/allowance.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measureAllowances, allowanceOverride, intervalsOf, fitWeeks } from '../dist/allowance.js';
import { DEFAULT_WEIGHTS } from '../dist/usage.js';
import { ClaudeHub, ClaudeStore } from '../dist/claude.js';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 14);
const RESETS = T0 / 1000 + 7 * 86_400;
const ACCTS = [{ name: 'personal', windowless: true }, { name: 'stavro', windowless: true }, { name: 'work', windowless: false }];
const near = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= tol, `${m ?? ''} ${a} is not ${b} +-${tol}`);
/** Output tokens worth `wu` weighted units on `model`. */
const use = (ts, model, wu) => ({ ts, model, input: 0, output: wu * 1e6 / DEFAULT_WEIGHTS.find((w) => w.model === model).output, cache_read: 0, cache_write: 0, cw_1h: 0, cw_5m: 0 });

/** `hours` of use on an account whose week is `size` units; 5.6 is charged at `charge56` of its list price; `share56(h)` of the units are 5.6. */
function life(size, { perHour = size / 120, hours = 100, charge56 = 0.55, share56 = () => 0 } = {}) {
  const readings = [{ ts: T0, seven_day_util: 0, seven_day_resets: RESETS }]; const spent = []; let used = 0;
  for (let h = 0; h < hours; h++) {
    const f = share56(h);
    spent.push(use(T0 + h * H, 'claude-opus-5-5', perHour * (1 - f)), use(T0 + h * H + 60_000, 'claude-opus-5-6', perHour * f));
    used += perHour * (1 - f + f * charge56);
    readings.push({ ts: T0 + h * H + 30 * 60_000, seven_day_util: Math.floor((used / size) * 100) / 100, seven_day_resets: RESETS });
  }
  return { readings, spent };
}
const measure = (lives, set, accts = ACCTS) => measureAllowances(accts, (n) => lives[n]?.readings ?? [], (n) => lives[n]?.spent ?? [], DEFAULT_WEIGHTS, set);

test('measured from all use; accounts without a 5-hour window share one value', () => {
  const al = measure({ work: life(1100), stavro: life(2100), personal: life(2200) });
  assert.equal(al.estimated, false);
  assert.equal(al.weights.work, 1);
  assert.equal(al.weights.stavro, al.weights.personal);
  near(al.weights.stavro, 1.95, 0.12);
});

test('accounts on different models: what a generation is charged is fitted, not read as a bigger week', () => {
  const lives = {
    work: life(1100, { share56: (h) => (h % 40 < 20 ? 0.2 : 0) }),
    stavro: life(2150, { share56: (h) => (h % 50 < 25 ? 1 : 0.7) }),
    personal: life(2150, { share56: (h) => (h < 50 ? 0.1 : 0.9) }),
  };
  const al = measure(lives);
  near(al.weights.stavro, 1.95, 0.2);
  const fit = fitWeeks(ACCTS.flatMap((a) => intervalsOf(a.windowless ? 'g' : a.name, lives[a.name].readings, lives[a.name].spent, DEFAULT_WEIGHTS)));
  near(fit.charge['5-6'] / fit.charge['5-5'], 0.55, 0.12, 'charge of 5.6');
});

test('thin or contradictory evidence: the fallback 1 : 2 : 2, marked as an estimate', () => {
  const fallback = { weights: { personal: 2, stavro: 2, work: 1 }, estimated: true };
  assert.deepEqual(measure({}), fallback);
  assert.deepEqual(measure({ work: life(1100, { hours: 20 }), stavro: life(2100), personal: life(2100) }), fallback, 'work itself is thin: nothing to relate to');
  assert.deepEqual(measure({ work: life(1100), stavro: life(2100, { hours: 10 }) }), fallback);
  // Weekly use that rises without the use to explain it (seen by another tool, say) fits nothing.
  const odd = (l) => ({ ...l, spent: l.spent.map((s) => ({ ...s, output: s.output * (Math.floor((s.ts - T0) / (7 * H)) % 2 ? 6 : 0.05) })) });
  assert.equal(measure({ work: odd(life(1100)), stavro: odd(life(2100)), personal: odd(life(2100)) }).estimated, true);
});

test("Devon's override wins, per account, over a measurement and over the fallback", () => {
  const set = allowanceOverride('stavro=2.5, junk, personal=0,work=abc', () => {});
  assert.deepEqual(set, { stavro: 2.5 });
  assert.equal(measure({}, set).weights.stavro, 2.5);
  const al = measure({ work: life(1100), stavro: life(2100), personal: life(2100) }, set);
  assert.equal(al.weights.stavro, 2.5);
  near(al.weights.personal, 1.95, 0.12);
  assert.equal(measure({}, { work: 1, stavro: 2, personal: 2 }).estimated, false, 'all set: nothing is estimated');
  const said = []; allowanceOverride('nope', (m) => said.push(m));
  assert.match(said[0], /CASA_CLAUDE_ALLOWANCE part "nope" ignored/);
});

test('intervals: 5 points or more, one week, at most a day; a machine that lags or a late reading of last week adds none', () => {
  const r = (h, u, resets = RESETS) => ({ ts: T0 + h * H, seven_day_util: u, seven_day_resets: resets });
  const next = RESETS + 7 * 86_400;
  const spent = Array.from({ length: 90 }, (_, h) => use(T0 + h * H, 'claude-opus-5-5', 10));
  const got = intervalsOf('a', [r(0, 0.1), r(5, 0.15), r(6, 0.12), r(8, 0.18), r(10, 0.2), r(50, 0.4), r(55, 0.46), r(60, 0.01, next), r(61, 0.47), r(66, 0.08, next)], spent, DEFAULT_WEIGHTS);
  assert.deepEqual(got.map((x) => [Math.round(x.rise * 100), Math.round(x.units['5-5'])]), [[5, 50], [5, 50], [6, 50], [7, 60]]);
});

test('the hub measures from its database over all machines and ignores what a runner sends', () => {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-al-')));
  const hub = new ClaudeHub(store, [], { push: { configured: () => false }, audit: { log: () => {} }, log: () => {}, signingSecret: 's', queueTickMs: H });
  const now = T0 + 101 * H;
  const accounts = ACCTS.map((a) => ({ name: a.name, limits: { five_hour: a.windowless ? { absent: true } : {} } }));
  hub.runnerList = () => [{ id: 'old', allowances: { ref: 'work', accounts: [{ name: 'work', allowance: 1, source: 'measured' }, { name: 'personal', allowance: 0.95, source: 'measured' }] }, accounts: [] }];
  assert.deepEqual(hub.allowances(accounts, now), { weights: { personal: 2, stavro: 2, work: 1 }, estimated: true });
  const ins = hub.useStore.db.prepare(`INSERT INTO claude_usage (msg_id, runner, account, session_id, ts, model, input, output, cache_read, cache_write, cw_1h, cw_5m) VALUES (?, ?, ?, 's', ?, ?, 0, ?, 0, 0, 0, 0)`);
  let id = 0;
  hub.useStore.db.transaction(() => {
    for (const [name, size] of [['work', 1100], ['stavro', 2150], ['personal', 2150]]) {
      const l = life(size);
      for (const s of l.spent) if (s.output) ins.run(`m${++id}`, id % 3 ? 'ct105' : 'homepc', name, s.ts, s.model, Math.round(s.output));   // the use is spread over machines
      for (const x of l.readings) store.addRateLimit({ runner: 'workpc', account: name, session_id: null, ts: x.ts, info: {}, windows: { seven_day: { utilization: x.seven_day_util, resetsAt: x.seven_day_resets, status: 'allowed' } } });
    }
  })();
  assert.equal(hub.allowances(accounts, now + 60_000).estimated, true, 'measured once an hour');
  const al = hub.allowances(accounts, now + H);
  assert.equal(al.estimated, false);
  near(al.weights.personal, 1.95, 0.12);
  assert.equal(al.weights.personal, al.weights.stavro);
});
