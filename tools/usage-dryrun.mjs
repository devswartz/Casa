/**
 * Usage dry run: the runner's REAL scanner over this machine's transcripts,
 * fed through casa's REAL ingest and aggregation (an in-memory database), with
 * the aggregates printed. Connects to nothing, writes nothing, asks no model.
 *
 *   npm run build && node tools/usage-dryrun.mjs [--root ~/.claude/projects] [--days 7] [--casa-ids ids.txt]
 *
 * It also reproduces agent-74's prototype selection (every response in any
 * transcript MODIFIED in the window, rather than responses IN the window) so
 * the baselines can be compared like for like. Prints aggregates only: no
 * prompt text, no titles unless --titles.
 */
import Database from 'better-sqlite3';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Scanner, listTranscripts } from '../runner/src/scanner.mjs';
import { DEFAULT_WEIGHTS, UsageService, UsageStore, replay, sumEff } from '../dist/usage.js';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
const root = arg('--root', join(homedir(), '.claude', 'projects'));
const days = Number(arg('--days', 7));
const casaIds = new Set(arg('--casa-ids') ? readFileSync(arg('--casa-ids'), 'utf8').split(/\s+/).filter(Boolean) : []);
const now = Date.now();
const pct = (x) => (x == null ? 'n/a' : `${(100 * x).toFixed(1)}%`);

const t0 = Date.now();
const scanner = new Scanner({ root, statePath: null });
const r = await scanner.scanOnce({ maxRows: 1e9 });
const t1 = Date.now();

// Raw usage lines, for the dedupe ratio (the scanner itself never keeps them).
let raw = 0;
for (const f of await listTranscripts(root)) {
  for (const line of readFileSync(f, 'utf8').split('\n')) if (line.includes('"usage"') && line.includes('"type":"assistant"')) raw += 1;
}

const db = new Database(':memory:');
const store = new UsageStore(db);
// Ship it the way the runner does: batches of 2000 rows.
for (let i = 0; i < Math.max(1, r.rows.length); i += 2000) {
  store.ingestScan('dryrun', 'personal', { rows: r.rows.slice(i, i + 2000), sessions: i === 0 ? r.sessions : [], stats: { files: r.files } });
}
const svc = new UsageService(store, {
  tz: process.env.CASA_TZ ?? 'America/Chicago',
  casaIds: () => casaIds,
  runners: () => [{ id: 'dryrun', account: 'personal', machine: 'this machine', online: true }],
  snaps: () => [],
});

console.log(`scanned ${r.files} transcripts in ${t1 - t0} ms; ${raw} raw usage lines -> ${r.rows.length} unique responses (by message.id); ${r.errors.length} read errors`);
console.log(`stored ${db.prepare('SELECT COUNT(*) n FROM claude_usage').get().n} rows after ingest (re-ingest is idempotent)`);

for (const cap of [150_000, 250_000]) {
  store.setSettings({ cap }, 'dryrun');
  const o = svc.overview({ days, now });
  const w = o.totals.weighted;
  console.log(`\n=== responses IN the last ${days} days, CAP ${cap / 1000}K ===`);
  if (cap === 150_000) {
    console.log(`responses ${o.totals.responses}, sessions ${o.session_count}`);
    console.log(`weighted split: cache_read ${pct(w.cache_read / w.total)}, cache_write ${pct(w.cache_write / w.total)}, output ${pct(w.output / w.total)}, input ${pct(w.input / w.total)}`);
    console.log(`top-10 sessions ${pct(o.top10_share)}, top-1 ${pct(o.top1_share)}`);
    console.log(`sources: ${o.sources.map((s) => `${s.key} ${pct(s.share)} (${s.responses} resp)`).join(', ')}`);
    console.log(`models: ${o.models.map((s) => `${s.key} ${pct(s.share)}`).join(', ')}`);
    console.log(`subagent share ${pct(o.subagent_share)}`);
    console.log(`subagents by model: ${o.agent_models.map((m) => `${m.key} ${pct(m.share)}`).join(', ')}`);
    console.log(`fresh-session overhead: median ${o.fresh_overhead.median} tokens, p90 ${o.fresh_overhead.p90}, n=${o.fresh_overhead.n}`);
    console.log(`idle wakes (>${o.idle_wakes.idle_min} min, >${o.idle_wakes.ctx}): ${o.idle_wakes.wakes} wakes in ${o.idle_wakes.sessions} sessions; waking responses ${pct(o.idle_wakes.wake_share)} of use, those sessions ${pct(o.idle_wakes.session_share)}`);
    console.log(`tools (by the response that called them): ${o.tools.slice(0, 6).map((t) => `${t.key} ${pct(t.share)}`).join(', ')}`);
    console.log(`problems shown: ${o.problems.map((p) => `[${p.level}] ${p.text}`).join(' | ') || 'none'}`);
    console.log('top sessions:');
    for (const s of o.sessions.slice(0, 5)) console.log(`  ${pct(s.share).padStart(6)} score ${pct(s.score).padStart(6)} peak ${Math.round((s.peak_ctx ?? 0) / 1000)}K median ${Math.round((s.median_ctx ?? 0) / 1000)}K ${s.source.padEnd(11)} ${s.id.slice(0, 8)}${process.argv.includes('--titles') ? ` ${s.title ?? ''}` : ''}`);
  }
  console.log(`efficiency ${pct(o.efficiency.score)}  (rereads ${pct(o.efficiency.rereads)}, re-stores ${pct(o.efficiency.restores)})`);
}

// ---- agent-74's selection: all responses in transcripts modified in the window.
const recent = new Set();
for (const f of await listTranscripts(root)) {
  if (statSync(f).mtimeMs < now - days * 86_400_000) continue;
  const m = /([0-9a-f-]{36})(?:[\\/]subagents[\\/]agent-([\w-]+))?\.jsonl$/.exec(f);
  const sub = /[\\/]([0-9a-f-]{36})[\\/]subagents[\\/]agent-([\w-]+)\.jsonl$/.exec(f);
  if (sub) recent.add(`${sub[1]}|${sub[2]}`); else if (m) recent.add(`${m[1]}|main`);
}
const all = store.rowsSince(0).filter((x) => recent.has(`${x.session_id}|${x.agent_id ?? 'main'}`));
const proto = [...DEFAULT_WEIGHTS].filter((w) => ['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'].includes(w.model));
const as1h = proto.map((w) => ({ ...w, write_5m: w.write_1h }));
console.log(`\n=== agent-74's selection (${recent.size} transcripts modified in ${days} days, ${all.length} responses) ===`);
for (const cap of [150_000, 250_000]) {
  const e1 = sumEff(replay(all, cap, as1h).scored);
  const e2 = sumEff(replay(all, cap, DEFAULT_WEIGHTS).scored);
  console.log(`CAP ${cap / 1000}K: prototype weights (every write at 1h=2x) ${pct(e1.score)} (rereads ${pct(e1.rereads / e1.actual)}, re-stores ${pct(e1.restores / e1.actual)})`
    + ` | casa weights (5m writes at 1.25x) ${pct(e2.score)} (rereads ${pct(e2.rereads / e2.actual)}, re-stores ${pct(e2.restores / e2.actual)})`);
}
