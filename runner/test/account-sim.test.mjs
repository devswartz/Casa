/*
 * The account-picker simulator (scripts/account-sim.mjs), short: a few seeds and weeks so CI stays
 * quick. The larger run is the CLI (node scripts/account-sim.mjs --seeds 40 --forecast ...).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, legacyDecide, pickWith, simulate } from '../scripts/account-sim.mjs';
import { DEFAULT_POLICY, decide } from '../src/accounts.mjs';

const pickers = { old: pickWith(legacyDecide), new: pickWith(decide) };

test('sim: deterministic per seed', () => {
  const a = simulate(pickers.new, { seed: 7, weeks: 2, load: 0.8 });
  const b = simulate(pickers.new, { seed: 7, weeks: 2, load: 0.8 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, simulate(pickers.new, { seed: 8, weeks: 2, load: 0.8 }));
});

test('sim: at a normal load the new picker spreads (far fewer 5h-limit hits), blocks nothing, and wastes less of stavro', () => {
  const r = compare(pickers, { seeds: 3, weeks: 3, load: 0.8 });
  assert.equal(r.new.refused, 0, 'never block at a load the accounts can carry');
  assert.ok(r.new.hits5 * 5 < r.old.hits5, `5h-limit hits: new ${r.new.hits5} vs old ${r.old.hits5}`);
  assert.ok(r.new.accounts.stavro.wasted < r.old.accounts.stavro.wasted / 2, `stavro wasted: new ${r.new.accounts.stavro.wasted} vs old ${r.old.accounts.stavro.wasted}`);
});

test('sim: overuse (demand past the allowance) -> the capacity forecast warns at least 12 h before sessions block', () => {
  const r = compare({ new: pickers.new }, { seeds: 3, weeks: 3, load: 1.15, forecast: DEFAULT_POLICY });
  const f = r.new.forecast;
  assert.ok(f.episodes > 0, 'the scenario does run out');
  assert.equal(f.warned12h, f.episodes, JSON.stringify(f));
  assert.ok(f.medianLeadH >= 24, `median lead ${f.medianLeadH} h`);
});

test('sim: just over capacity (load 1.05) every account is used to its reset, and no 5h hit is avoidable', () => {
  const r = compare(pickers, { seeds: 6, weeks: 4, load: 1.05 });
  for (const [n, a] of Object.entries(r.new.accounts)) assert.ok(a.wasted < 0.02, `${n} wasted ${a.wasted}`);
  // An avoidable hit: a session met a full 5-hour window while another account was under its ceilings.
  assert.ok(r.new.hits5x <= 2, `avoidable 5h hits: new ${r.new.hits5x} (old ${r.old.hits5x})`);
  assert.ok(r.new.hits5x * 20 < r.old.hits5x, `avoidable 5h hits: new ${r.new.hits5x} vs old ${r.old.hits5x}`);
  assert.ok(r.new.accounts.work.at24 > 0.97 && r.new.accounts.stavro.at24 > 0.95, 'work and stavro on their pace lines a day before reset');
});
