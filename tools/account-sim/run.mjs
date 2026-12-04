#!/usr/bin/env node
/**
 * Account-balancing simulator: every scenario x every candidate policy, averaged
 * over several seeds, printed as tables. Deterministic.
 *
 *   node tools/account-sim/run.mjs [--seeds 5] [--only mixed] [--no-sensitivity]
 */
import { simulate } from './sim.mjs';
import { SCENARIOS, build, ACCOUNTS } from './scenarios.mjs';
import { mostRoom, waterfill, pace, balanced, runnerBalanced, DEFAULTS } from './policies.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
const SEEDS = Number(arg('--seeds', 6));
const ONLY = arg('--only', null);

const Fest = Object.fromEntries(Object.entries(ACCOUNTS).map(([k, v]) => [k, v.F]));
export const POLICIES = [
  { key: 'most-room', make: () => mostRoom() },
  { key: 'waterfill', make: () => waterfill(DEFAULTS, { F: Fest }) },
  { key: 'pace', make: () => pace(DEFAULTS) },
  { key: 'balanced', make: () => runnerBalanced(DEFAULTS, { F: Fest }) },
  { key: 'balanced/prior', make: () => runnerBalanced(DEFAULTS, { learned: false }) },
  { key: 'design', make: () => balanced(DEFAULTS, { F: Fest }) },
  { key: 'design+fc', make: (b) => balanced(DEFAULTS, { F: Fest, forecast: b.forecast }) },
];

export function runScenario(sc, { seeds = SEEDS, policies = POLICIES, tweak = null } = {}) {
  const rows = [];
  for (const p of policies) {
    const acc = { donePct: 0, delivered: 0, demand: 0, blockedH: 0, heavyBlockedH: 0, allLimitedH: 0, allLimitedEpisodes: 0, exhaust5: 0, weeklyOut: 0, wasted: 0, capacityAtResets: 0, switches: 0, forcedMoves: 0, planMoves: 0, overhead: 0 };
    for (let seed = 1; seed <= seeds; seed += 1) {
      const b = build(sc, seed);
      if (tweak) tweak(b);
      const r = simulate({ accounts: b.accounts, sessions: b.sessions, policy: p.make(b), start: sc.start, end: sc.end });
      for (const k of Object.keys(acc)) if (k in r) acc[k] += r[k];
    }
    for (const k of Object.keys(acc)) acc[k] /= seeds;
    rows.push({ policy: p.key, ...acc });
  }
  return rows;
}

const f1 = (x) => x.toFixed(1);
const f0 = (x) => Math.round(x).toString();
export function table(rows) {
  const cols = [
    ['policy', (r) => r.policy, 18],
    ['done %', (r) => f1(r.donePct), 7],
    ['work wu', (r) => f0(r.delivered), 8],
    ['blocked h', (r) => f1(r.blockedH), 10],
    ['all-limited h (n)', (r) => `${f1(r.allLimitedH)} (${f1(r.allLimitedEpisodes)})`, 18],
    ['5h exh', (r) => f1(r.exhaust5), 7],
    ['wk out', (r) => f1(r.weeklyOut), 7],
    ['wasted at reset', (r) => `${f0(r.wasted)} wu (${r.capacityAtResets ? f0((100 * r.wasted) / r.capacityAtResets) : 0}%)`, 16],
    ['switches (forced/plan)', (r) => `${f1(r.switches)} (${f1(r.forcedMoves)}/${f1(r.planMoves)})`, 22],
  ];
  const head = cols.map(([h, , w]) => h.padStart(w)).join(' ');
  const best = (k, lo = true) => { const v = rows.map((r) => r[k]); return lo ? Math.min(...v) : Math.max(...v); };
  void best;
  return [head, '-'.repeat(head.length), ...rows.map((r) => cols.map(([, g, w]) => g(r).padStart(w)).join(' '))].join('\n');
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  console.log(`Account-balancing simulator: ${SEEDS} seeds per cell, 1-minute steps, limits enforced every minute.`);
  console.log('Units: wu = casa usage units. Calibrated: work 5h 115 wu / week 1100 wu; personal 5h 90 / week 900; third 115 / 1100.');
  console.log('blocked h = session-hours a session wanted to run and could not; all-limited = no account could serve while work was waiting;');
  console.log('5h exh = 5-hour windows run to 100%; wk out = weeks run to 100% before reset; wasted = weekly capacity unused at its reset;');
  console.log('switches = sessions moved to another account (each re-reads its context uncached: 1.2 wu).\n');
  for (const sc of SCENARIOS) {
    if (ONLY && sc.key !== ONLY) continue;
    const rows = runScenario(sc);
    const d = rows[0].demand;
    const days = (sc.end - sc.start) / 1440;
    const cap = sc.names.reduce((x, n) => x + ACCOUNTS[n].W, 0) * days / 7;
    console.log(`== ${sc.key}: ${sc.title}`);
    console.log(`   demand ${f0(d)} wu over ${days} days = ${f0((100 * d) / cap)}% of nominal weekly capacity\n`);
    console.log(table(rows));
    console.log('');
  }
  if (!process.argv.includes('--no-sensitivity') && !ONLY) {
    console.log('== Sensitivity (mixed and recent scenarios): the policies ASSUME weekly = 10 x 5-hour; what if the truth differs?');
    const pols = POLICIES.filter((p) => ['most-room', 'pace', 'balanced', 'balanced/prior', 'design+fc'].includes(p.key));
    for (const [label, ratio, scale] of [['true weekly = 6 x 5h (5h windows relatively big)', 6, 1.0], ['true weekly = 15 x 5h (5h windows relatively small)', 15, 1.0], ['personal plan 2x bigger than assumed', null, 1.35]]) {
      const sc = SCENARIOS.find((s) => s.key === (scale > 1 ? 'recent' : 'mixed'));
      const tweak = (b) => {
        for (const a of b.accounts) {
          if (ratio) { const w = a.W; a.F = w / ratio; }
          else if (a.name === 'personal') { a.F *= 2; a.W *= 2; a.used7 *= 2; }
        }
      };
      console.log(`\n-- ${label} (${sc.key})`);
      console.log(table(runScenario(sc, { policies: pols, tweak, seeds: Math.min(SEEDS, 3) })));
    }
  }
}
