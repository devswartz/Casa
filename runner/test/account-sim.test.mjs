/*
 * The account-picker simulator (scripts/account-sim.mjs), short: a few seeds so CI stays quick.
 * The larger run is the CLI (node scripts/account-sim.mjs --scenario all --forecast --seeds 20).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCENARIOS, compare, oldDecide, pickWith, simulate } from '../scripts/account-sim.mjs';
import { decide } from '../src/accounts.mjs';

const pickers = { old: pickWith(oldDecide), new: pickWith(decide) };
const show = (r) => JSON.stringify({ old: r.old, new: r.new });

test('sim: deterministic per seed', () => {
  const a = simulate(pickers.new, { seed: 7, weeks: 2, load: 0.8 });
  assert.deepEqual(a, simulate(pickers.new, { seed: 7, weeks: 2, load: 0.8 }));
  assert.notDeepEqual(a, simulate(pickers.new, { seed: 8, weeks: 2, load: 0.8 }));
});

test('sim, a normal week: nothing refused, work used up, stavro and personal level, fewer 5h cut-offs', () => {
  const r = compare(pickers, { seeds: 3, weeks: 3, ...SCENARIOS.normal });
  assert.equal(r.new.refused, 0, show(r));
  assert.ok(r.new.accounts.work.atReset > 0.95, show(r));
  assert.ok(r.new.gap < 0.1 && r.new.gap < r.old.gap / 2, show(r));
  assert.ok(r.new.hits5 < r.old.hits5, show(r));
});

test('sim, a quiet week: work still goes first, and the two others stay level', () => {
  const r = compare(pickers, { seeds: 3, weeks: 3, ...SCENARIOS.quiet });
  assert.equal(r.new.refused, 0, show(r));
  assert.ok(r.new.accounts.work.atReset > 0.75, show(r));
  assert.ok(r.new.accounts.work.atReset > r.new.accounts.stavro.atReset, show(r));
  assert.ok(r.new.gap < 0.1, show(r));
});

test('sim, a heavy week and the week from 2026-12-28: no more is refused or cut off than before', () => {
  for (const s of ['heavy', 'today']) {
    const r = compare(pickers, { seeds: 6, weeks: 3, ...SCENARIOS[s] });
    assert.ok(r.new.hits5x <= r.old.hits5x * 1.1 + 0.5, `${s} ${show(r)}`);
    assert.ok(r.new.refused <= r.old.refused * 1.1, `${s} ${show(r)}`);
    assert.ok(r.new.gap < r.old.gap, `${s} ${show(r)}`);
  }
});

test('sim: casa\'s capacity forecast is silent while the accounts together have room, and warns before they run out', async () => {
  const F = await import('../../src/claude-forecast.ts');
  const forecast = { fn: F.walk, rateMs: F.RATE_MS, horizonMs: F.HORIZON_MS, minSpanMs: F.MIN_SPAN_MS };
  const calm = compare({ new: pickers.new }, { seeds: 3, weeks: 3, ...SCENARIOS.normal, forecast });
  assert.equal(calm.new.forecast.warnHours, 0, JSON.stringify(calm.new.forecast));
  const heavy = compare({ new: pickers.new }, { seeds: 3, weeks: 3, ...SCENARIOS.heavy, forecast });
  const f = heavy.new.forecast;
  assert.ok(f.episodes > 0, 'the scenario does run out');
  assert.ok(f.warned12h >= f.episodes * 0.6, JSON.stringify(f));
  assert.ok(f.falseAlarmHours < f.warnHours * 0.1, JSON.stringify(f));
});

test("casa's usage alert counts with the runner's own ceilings", async () => {
  const casa = await import('../../src/claude-forecast.ts');
  const runner = await import('../src/accounts.mjs');
  assert.equal(casa.WEEK_CEILING, runner.WEEK_CEILING);
  assert.equal(casa.FIVE_HOUR_CEILING, runner.FIVE_HOUR_CEILING);
});
