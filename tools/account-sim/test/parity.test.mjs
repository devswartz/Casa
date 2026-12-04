/*
 * Parity: the simulator's `balanced` policy IS the runner's decide()
 * (runner/src/accounts.mjs), imported rather than re-implemented, so the
 * numbers in docs/account-balancing.md describe what the runner does.
 * Divergences, by design and listed here so they stay visible:
 *   - the simulator sees every reading (every account always fresh), so the
 *     runner's probe / unknown-usage path never runs in it;
 *   - the runner LEARNS each account's session cost from readings; the
 *     simulator gives either the converged value (`balanced`) or the prior
 *     alone (`balanced/prior`);
 *   - the runner's `burn` is measured from 5-hour readings; the simulator
 *     sums its sessions' recent rates (the same quantity, without rounding).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../sim.mjs';
import { SCENARIOS, build, burst, accountsAt } from '../scenarios.mjs';
import { runnerBalanced, mostRoom, DEFAULTS } from '../policies.mjs';
import { decide } from '../../../runner/src/accounts.mjs';

const F = { work: 115, personal: 90, extra: 115 };
const short = (sc) => ({ ...sc, end: sc.start + 3 * 1440 });

test('the simulator\'s balanced policy runs the runner\'s own decide(), call for call', () => {
  const sc = short(SCENARIOS.find((s) => s.key === 'mixed'));
  let calls = 0;
  const spy = (...a) => { calls += 1; return decide(...a); };
  const b1 = build(sc, 2);
  const viaSpy = simulate({ accounts: b1.accounts, sessions: b1.sessions, policy: runnerBalanced(DEFAULTS, { F, decide: spy }), start: sc.start, end: sc.end });
  const b2 = build(sc, 2);
  const plain = simulate({ accounts: b2.accounts, sessions: b2.sessions, policy: runnerBalanced(DEFAULTS, { F }), start: sc.start, end: sc.end });
  assert.ok(calls > 100, `decide() was consulted (${calls} calls)`);
  assert.deepEqual([viaSpy.delivered, viaSpy.blockedH, viaSpy.switches, viaSpy.wasted], [plain.delivered, plain.blockedH, plain.switches, plain.wasted],
    'the default policy is exactly the runner decide()');
});

test('runner balanced: limits hold and usage is conserved on every scenario (learned and prior-only)', () => {
  for (const sc0 of SCENARIOS) {
    const sc = short(sc0);
    for (const learned of [true, false]) {
      const b = build(sc, 1);
      const r = simulate({ accounts: b.accounts, sessions: b.sessions, policy: runnerBalanced(DEFAULTS, { F, learned }), start: sc.start, end: sc.end, check: true });
      assert.ok(Math.abs(r.spent - (r.delivered + r.overhead)) < 1e-6, `${sc.key}: spent = delivered + switch overhead`);
    }
  }
});

test('runner balanced: a heavy burst uses both 5-hour windows; most-room runs one dry', () => {
  const sessions = burst({ t0: 60, hours: 4, n: 6 });
  const run = (policy) => simulate({ accounts: accountsAt(0, ['work', 'personal']), sessions, policy, start: 0, end: 600 });
  const bal = run(runnerBalanced(DEFAULTS, { F }));
  const share = Math.min(...bal.accounts.map((a) => a.spent)) / bal.spent;
  assert.ok(share > 0.3, `both accounts carry the burst (smaller share ${share.toFixed(2)})`);
  assert.ok(bal.exhaust5 <= run(mostRoom()).exhaust5);
});
