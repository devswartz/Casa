/**
 * Demand profile and forecast from casa's usage history.
 *
 * Input: a CSV of hourly usage, one row per (account, hour):
 *   account,hourSinceEpoch,wu[,sessions]
 * produced READ-ONLY on CT117 with (opus-5 rows re-weighted at opus-5-5 weights,
 * because opus-5's cache-read weight 0.5 over-counts against the limit meter):
 *
 *   ssh root@192.168.12.151 "sqlite3 -readonly -csv /opt/casa/data/casa.db \"
 *     select u.account, u.ts/3600000, sum(u.input*w.input + u.output*w.output
 *       + u.cache_read*w.cache_read + coalesce(u.cw_5m,0)*w.input*w.write_5m
 *       + (u.cache_write-coalesce(u.cw_5m,0))*w.input*w.write_1h)/1e6, count(distinct u.session_id)
 *     from claude_usage u join claude_usage_weights w on w.model =
 *       (case when u.model='claude-opus-5' then 'claude-opus-5-5' else u.model end)
 *     group by 1,2\"" > hourly.csv
 *
 *   node tools/account-sim/profile.mjs hourly.csv [--since 2026-11-18] [--state state.json] [--json]
 *
 * Profile: expected wu/h per (weekday, 4-hour block) in America/Chicago, a
 * shrinkage estimate: block = (sum + K * prior) / (n + K), prior = the same
 * time-of-day block pooled over all weekdays (itself shrunk to the overall
 * mean). K = 2 days. With ~2-3 weeks of history each block has 2-3 samples,
 * so the pooled time-of-day shape carries much of the weight; `conf` = n/(n+K).
 *
 * Forecast (--state, or the built-in snapshot): expected household demand until
 * each account's weekly reset, against what that account and the others have
 * left, and the global pace.
 */
import { readFileSync } from 'node:fs';

export const TZ = 'America/Chicago';
export const K = 2;
export const BLOCK_H = 4;
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const fmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: '2-digit', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' });
export function local(ms) {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { dow: DAYS.indexOf(p.weekday), hour: Number(p.hour), date: `${p.year}-${p.month}-${p.day}` };
}

/** rows: [{h (hour since epoch), wu}] summed over accounts. Returns the profile. */
export function buildProfile(rows, { since = null, until = null } = {}) {
  const byHour = new Map();
  for (const r of rows) byHour.set(r.h, (byHour.get(r.h) ?? 0) + r.wu);
  const hs = [...byHour.keys()].sort((a, b) => a - b);
  let h0 = since ? Math.floor(Date.parse(`${since}T06:00:00Z`) / 3_600_000) : hs[0];
  const h1 = until ?? hs[hs.length - 1];
  const nb = 24 / BLOCK_H;
  const cells = Array.from({ length: 7 }, () => Array.from({ length: nb }, () => []));
  const days = new Map();
  for (let h = h0; h <= h1; h += 1) {
    const l = local(h * 3_600_000);
    cells[l.dow][Math.floor(l.hour / BLOCK_H)].push(byHour.get(h) ?? 0);
    days.set(l.date, (days.get(l.date) ?? 0) + (byHour.get(h) ?? 0));
  }
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  const all = cells.flat(2);
  const overall = mean(all);
  // time-of-day prior, pooled over weekdays, shrunk to the overall mean (in days of evidence)
  const tod = Array.from({ length: nb }, (_, b) => {
    const xs = cells.flatMap((d) => d[b]);
    const n = xs.length / BLOCK_H;
    return (mean(xs) * n + overall * K) / (n + K);
  });
  const grid = cells.map((d) => d.map((xs, b) => {
    const n = xs.length / BLOCK_H;                 // days of evidence
    const est = (mean(xs) * n + tod[b] * K) / (n + K);
    const sd = Math.sqrt(mean(xs.map((x) => (x - mean(xs)) ** 2)));
    return { est, raw: mean(xs), n, conf: n / (n + K), sd };
  }));
  return { grid, tod, overall, days: [...days].sort(), from: h0, to: h1, hoursOfHistory: h1 - h0 + 1 };
}

/** Expected household demand (wu/h) at time ms, from a profile. */
export const rateAt = (prof, ms) => { const l = local(ms); return prof.grid[l.dow][Math.floor(l.hour / BLOCK_H)].est; };

export function demandBetween(prof, t0, t1) {
  let x = 0;
  for (let t = t0; t < t1; t += 3_600_000) x += rateAt(prof, t) * Math.min(1, (t1 - t) / 3_600_000);
  return x;
}

/** state: { now (ms), accounts: [{name, W (wu/week), u7, resetsAt (ms)}] } */
export function forecast(prof, state) {
  const WEEKMS = 7 * 86_400_000;
  const acc = state.accounts.map((a) => {
    const el = Math.min(1, Math.max(0, 1 - (a.resetsAt - state.now) / WEEKMS));
    return { ...a, elapsed: el, pace: a.u7 / Math.max(el, 1 / 28), spare: (1 - a.u7) * a.W, demand: demandBetween(prof, state.now, a.resetsAt) };
  });
  const used = acc.reduce((x, a) => x + a.u7 * a.W, 0);
  const due = acc.reduce((x, a) => x + a.elapsed * a.W, 0);
  // Walk the resets in order: demand until the first reset is shared by everyone with spare;
  // whatever an account has left at its own reset is waste.
  const sorted = [...acc].sort((a, b) => a.resetsAt - b.resetsAt);
  const spare = new Map(acc.map((a) => [a.name, a.spare]));
  let t = state.now;
  const waste = {};
  let shortfall = 0;
  for (const a of sorted) {
    let d = demandBetween(prof, t, a.resetsAt);
    // spend the soonest-resetting spare first (use it or lose it), then the rest
    for (const b of sorted) { if (d <= 0) break; const take = Math.min(d, spare.get(b.name)); spare.set(b.name, spare.get(b.name) - take); d -= take; }
    shortfall += d;
    waste[a.name] = spare.get(a.name);
    spare.set(a.name, a.W);                   // it resets: a fresh week (not used further in this horizon)
    t = a.resetsAt;
  }
  return { accounts: acc, globalPace: used / Math.max(due, 1e-9), waste, shortfall };
}

// ---------------------------------------------------------------- CLI ---
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const file = process.argv[2];
  if (!file || file.startsWith('--')) { console.error('usage: node profile.mjs hourly.csv [--since YYYY-MM-DD] [--state state.json] [--json]'); process.exit(2); }
  const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };
  const rows = readFileSync(file, 'utf8').trim().split('\n').map((l) => l.split(',')).map(([, h, wu]) => ({ h: Number(h), wu: Number(wu) }));
  const prof = buildProfile(rows, { since: arg('--since') });
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(prof.grid.map((d) => d.map((c) => Math.round(c.est * 10) / 10))));
    process.exit(0);
  }
  const blocks = Array.from({ length: 24 / BLOCK_H }, (_, b) => `${String(b * BLOCK_H).padStart(2, '0')}-${String(b * BLOCK_H + BLOCK_H).padStart(2, '0')}`);
  console.log(`Demand profile, wu/h (household, ${TZ}), ${prof.days.length} days of history (${prof.days[0][0]} .. ${prof.days.at(-1)[0]}); shrinkage K=${K} days`);
  console.log(`      ${blocks.map((b) => b.padStart(7)).join('')}    day total   evidence`);
  for (let d = 0; d < 7; d += 1) {
    const row = prof.grid[d];
    const bar = (x) => '#'.repeat(Math.round(x / 4));
    console.log(`${DAYS[d]}   ${row.map((c) => c.est.toFixed(1).padStart(7)).join('')}    ${String(Math.round(row.reduce((x, c) => x + c.est * BLOCK_H, 0))).padStart(6)} wu   ${row[0].n.toFixed(0)} days (conf ${row[0].conf.toFixed(2)})`);
    void bar;
  }
  console.log(`all   ${prof.tod.map((x) => x.toFixed(1).padStart(7)).join('')}    ${String(Math.round(prof.tod.reduce((x, y) => x + y * BLOCK_H, 0))).padStart(6)} wu   (time-of-day prior)`);
  console.log(`expected week: ${Math.round(prof.grid.flat().reduce((x, c) => x + c.est * BLOCK_H, 0))} wu; overall mean ${prof.overall.toFixed(1)} wu/h`);
  console.log('\nDaily totals (wu):');
  for (const [d, v] of prof.days) console.log(`  ${d} ${String(Math.round(v)).padStart(5)} ${'#'.repeat(Math.round(v / 20))}`);
  const st = arg('--state') ? JSON.parse(readFileSync(arg('--state'), 'utf8')) : null;
  if (st) {
    const f = forecast(prof, st);
    console.log(`\nForecast from ${new Date(st.now).toISOString()} (global pace ${f.globalPace.toFixed(2)}: ${f.globalPace > 1.05 ? 'AHEAD of schedule (burning faster than the weeks allow)' : f.globalPace < 0.95 ? 'BEHIND schedule (spare capacity)' : 'on schedule'})`);
    for (const a of f.accounts) {
      console.log(`  ${a.name.padEnd(9)} u7 ${(a.u7 * 100).toFixed(0).padStart(3)}%  ${(a.elapsed * 100).toFixed(0).padStart(3)}% of its week gone  pace ${a.pace.toFixed(2)}  spare ${Math.round(a.spare)} wu  resets ${new Date(a.resetsAt).toISOString().slice(0, 16)}Z  expected household demand before then ${Math.round(a.demand)} wu  projected unused at reset ${Math.round(f.waste[a.name])} wu`);
    }
    console.log(`  projected shortfall before the last of these resets: ${Math.round(f.shortfall)} wu`);
  }
}
