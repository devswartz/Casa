/* Measured allowances (src/allowance.mjs, AccountBook.allowances): Devon, 2026-12-16. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowanceOf, relativeAllowances, unitsOfUsage } from '../src/allowance.mjs';
import { AccountBook, ALLOWANCE } from '../src/accounts.mjs';

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 14, 12);

test('unitsOfUsage: tokens x the model weight / 1e6, cache writes split 5m/1h, an unknown model counts as Opus', () => {
  const u = { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 } };
  // opus-5-5: 1000x4 + 1000x20 + 1e6x0.2 + (600x2 + 400x1.25)x4 = 4000 + 20000 + 200000 + 6800 -> 0.2308
  assert.ok(Math.abs(unitsOfUsage(u, 'claude-opus-5-5') - 0.2308) < 1e-9);
  assert.ok(Math.abs(unitsOfUsage(u, 'claude-sonnet-5-5') - (2000 + 10000 + 100000 + 3400) / 1e6) < 1e-9);
  assert.equal(unitsOfUsage(u, 'mystery-model'), unitsOfUsage(u, 'claude-opus-5-6'));
  // 5.6 has its own rows (same list price as 5.5), so it never falls through to the dearer claude-opus-5 row.
  assert.equal(unitsOfUsage(u, 'claude-opus-5-6'), unitsOfUsage(u, 'claude-opus-5-5'));
  assert.equal(unitsOfUsage(u, 'claude-sonnet-5-6'), unitsOfUsage(u, 'claude-sonnet-5-5'));
  assert.notEqual(unitsOfUsage(u, 'claude-opus-5-6'), unitsOfUsage(u, 'claude-opus-5'));
  assert.equal(unitsOfUsage(null, 'x'), 0);
});

test('allowanceOf: median units per weekly rise; a reset, a gap, a drop or a counter restart starts a new interval', () => {
  const s = [];
  let un = 0;
  // 1000 wu a week: 10 wu per point. Two weeks, one interval spoiled by another machine (rise with no units here).
  for (let i = 0; i <= 30; i++) { s.push({ ts: NOW + i * H, u7: i * 0.01, r7: 1e9, un }); un += i === 12 ? 0 : 10; }
  s.push({ ts: NOW + 31 * H, u7: 0.0, r7: 1e9 + 7 * 86400, un });   // reset
  for (let i = 1; i <= 20; i++) { un += 10; s.push({ ts: NOW + (31 + i) * H, u7: i * 0.01, r7: 1e9 + 7 * 86400, un }); }
  const r = allowanceOf(s);
  assert.equal(r.wu, 1000);
  assert.ok(r.samples >= 8, `samples ${r.samples}`);
  assert.equal(allowanceOf([]).wu, null);
  assert.equal(allowanceOf([{ ts: 0, u7: 0, r7: 1, un: 0 }, { ts: 30 * H, u7: 0.5, r7: 1, un: 5 }]).samples, 0, 'longer than a day: says nothing');
});

test('relativeAllowances: the reference = 1; too few samples (here or on the reference) falls back to the default', () => {
  const m = { work: { wu: 1000, samples: 10, spread: [900, 1100] }, stavro: { wu: 1900, samples: 5, spread: null }, personal: { wu: 2500, samples: 2, spread: null } };
  const r = relativeAllowances(m, { work: 1, stavro: 2, personal: 2 });
  const by = Object.fromEntries(r.accounts.map((a) => [a.name, a]));
  assert.deepEqual([by.work.allowance, by.work.measured], [1, true]);
  assert.deepEqual([by.stavro.allowance, by.stavro.measured], [1.9, true]);
  assert.deepEqual([by.personal.allowance, by.personal.measured, by.personal.samples], [2, false, 2]);
  const none = relativeAllowances({ ...m, work: { wu: 1000, samples: 1 } }, { work: 1, stavro: 2, personal: 2 });
  assert.ok(none.accounts.every((a) => !a.measured), 'no reference: nothing is measured');
});

test('book: allowances() default 1:2:2, then measured from readings and spent units, a config allowance wins (summary.allowances)', () => {
  assert.deepEqual({ ...ALLOWANCE }, { work: 1, stavro: 2, personal: 2 });
  const clock = { t: NOW };
  const mk = (personalAllowance) => new AccountBook({
    accounts: [{ name: 'work', tokenFile: '/w' }, { name: 'stavro', tokenFile: '/s' }, { name: 'personal', tokenFile: '/p', ...(personalAllowance ? { allowance: personalAllowance } : {}) }],
    readToken: (n) => 'sk-ant-oat01-' + n[0].toUpperCase().repeat(40), statePath: null, now: () => clock.t, busy: () => 0, policy: {},
  });
  for (const b of [mk(null), mk(2.5)]) {
    clock.t = NOW;
    const first = b.allowances();
    assert.deepEqual(first.accounts.map((a) => [a.name, a.allowance, a.source]).sort(), b.policy.allowanceSet?.length
      ? [['personal', 2.5, 'set'], ['stavro', 2, 'default'], ['work', 1, 'default']] : [['personal', 2, 'default'], ['stavro', 2, 'default'], ['work', 1, 'default']]);
    // Work: 1000 wu a week; stavro 2200; personal 1800. A point of rise an hour on each.
    const wk = { work: 1000, stavro: 2200, personal: 1800 };
    for (let i = 0; i <= 40; i++) {
      clock.t = NOW + i * H;
      for (const n of Object.keys(wk)) {
        b.spend(n, wk[n] / 100);
        b.note(n, { ...(n === 'personal' ? {} : { five_hour: { utilization: 0.1, resetsAt: clock.t / 1000 + 3600 } }), seven_day: { utilization: (i + 1) / 100, resetsAt: NOW / 1000 + 5 * 86400 + (n === 'work' ? 0 : n === 'stavro' ? 7200 * 4 : 7200 * 8) } });
      }
    }
    const a = Object.fromEntries(b.summary().allowances.accounts.map((x) => [x.name, x]));
    assert.equal(b.summary().allowances.ref, 'work');
    assert.deepEqual([a.work.allowance, a.work.source], [1, 'measured']);
    assert.deepEqual([a.stavro.allowance, a.stavro.source, a.stavro.samples >= 4], [2.2, 'measured', true]);
    if (b.policy.allowanceSet?.length) assert.deepEqual([a.personal.allowance, a.personal.source, a.personal.measuredAllowance], [2.5, 'set', 1.8]);
    else assert.deepEqual([a.personal.allowance, a.personal.source], [1.8, 'measured']);
    assert.equal(b.allowanceMap().stavro, 2.2);
  }
});
