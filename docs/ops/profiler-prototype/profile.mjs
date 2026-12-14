#!/usr/bin/env node
/*
 * Agent profiler prototype (throwaway; design in docs/ops/agent-profiler.md).
 *
 *   node profile.mjs <session.jsonl> [--json]
 *
 * Reads ONE Claude Code transcript (plus <session>/subagents/*.jsonl if any)
 * and attributes every token (price-weighted) and every second of agent
 * execution to one category. Prints only category names, tool names, counts
 * and sizes: never prompt, command or file content.
 *
 * Token model (reconciles exactly with the transcript's usage fields):
 *  - output tokens: thinking_tokens -> reasoning; the rest split over the
 *    response's tool calls by input size (text blocks -> productive).
 *  - context: every request re-reads everything before it. The growth in
 *    context between two requests (exact, from usage) is split over the items
 *    that arrived in between (prev. assistant output, tool results, user
 *    messages, compaction summaries) by size. Each item then pays one cache
 *    write and a cache read on every later request until the next compaction
 *    ("carry cost"). Reads are scaled per request so they sum to the real
 *    cache_read; a cache write well above the growth is cache invalidation.
 *  - hidden calls (compaction requests are not logged as messages) come from
 *    the cost-state record: its totals minus the transcript's.
 * Time model: wall clock between transcript timestamps. Model time = trigger
 * -> last block of the response (thinkingDurationMs -> reasoning); tool time
 * = tool_use line -> tool_result line (parallel calls share the interval);
 * compaction = compactMetadata.durationMs; gaps with the agent idle (waiting
 * for a user/manager message) are reported as waiting, not execution.
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';

const W = { // src/usage.ts DEFAULT weights (claude_usage_weights): price units per token
  'claude-opus-5-5': { input: 4, output: 20, cache_read: 0.2, write_5m: 1.25, write_1h: 2 },
  'claude-opus-5': { input: 5, output: 25, cache_read: 0.5, write_5m: 1.25, write_1h: 2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cache_read: 0.1, write_5m: 1.25, write_1h: 2 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cache_read: 0.01, write_5m: 1.25, write_1h: 2 },
};
const wOf = (m) => W[m] ?? W['claude-opus-5-5'];
const CATS = ['exploration', 'file reads', 'manager/worker comms', 'cache invalidation', 'build/test',
  'reasoning', 'compaction/handoff', 'planning', 'large outputs', 'failed attempts', 'productive', 'fixed context'];
const LARGE = 4000;          // tokens; a tool result's carry above this -> "large outputs"
const IMG_BYTES = 6400;      // nominal size of an image block (~1.6K tokens)

const file = process.argv[2];
if (!file) { console.error('usage: node profile.mjs <session.jsonl> [--json]'); process.exit(2); }
const parse = (f) => readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const L = parse(file);
const ms = (t) => Date.parse(t);

// ---------- classification ----------
const COMMS = /^(mcp__casa__)?(update_manager|report|ask_manager|message_worker|message_project|start_worker|get_result|wait_for_workers|list_workers|stop_worker|merge_worker|notify_devon|show_user|ask_devon|SendMessage)$/;
const BUILD = /\b(npm (run )?(test|build|ci|lint|typecheck)|npx (tsc|vitest|jest|playwright|eslint)|tsc\b|vitest|jest\b|pytest|cargo (build|test|check)|go (build|test|vet)|make\b|node --test|xcodebuild|gradlew?|mvn\b|dotnet (build|test)|bun test|deno test)/;
const EXPLORE = /^((\/usr)?\/bin\/|command )?(grep|rg|ugrep|find|ls|tree|fd|git (log|show|status|diff|grep|blame|ls-files|branch|worktree)|wc|du|which|file|stat|casa-vault search)\b/;
const READ = /^(cat|head|tail|sed -n|less|bat|jq|nl|awk|sqlite3)\b/;
const EDITS = /(sed -i|>\s*[\w./~-]|\btee\b|git apply|apply_patch|\bmv\b|\bcp\b|git (commit|checkout|reset|rebase|merge))/;
const stripCd = (c) => String(c ?? '').trim().replace(/^(cd\s+[^;&|]+\s*(&&|;)\s*)+/, '').replace(/^(timeout\s+\d+\s+|[A-Z_]+=\S*\s+)+/, '');
function classify(name, input) {
  if (COMMS.test(name)) return 'manager/worker comms';
  if (/^(TodoWrite|EnterPlanMode|ExitPlanMode)$/.test(name)) return 'planning';
  if (/^(Read|NotebookRead)$/.test(name)) return 'file reads';
  if (/^(Grep|Glob|LS|ToolSearch)$/.test(name)) return 'exploration';
  if (name === 'Agent' || name === 'Task') return input?.subagent_type === 'Explore' ? 'exploration' : input?.subagent_type === 'Plan' ? 'planning' : 'productive';
  if (name === 'Bash') {
    const c = String(input?.command ?? '');
    if (BUILD.test(c)) return 'build/test';
    const h = stripCd(c);
    if (EXPLORE.test(h)) return 'exploration';
    if (READ.test(h) && !EDITS.test(c)) return 'file reads';
    if (/casa-api\.sh .*\/(message|report|team)/.test(c)) return 'manager/worker comms';
    return 'productive';
  }
  return 'productive';
}
const repeatKey = (name, input) => {
  if (name === 'Read') return `R:${input?.file_path}:${input?.offset ?? ''}:${input?.limit ?? ''}`;
  if (name === 'Grep') return `G:${input?.pattern}:${input?.path ?? ''}:${input?.glob ?? ''}`;
  if (name === 'Glob') return `GL:${input?.pattern}:${input?.path ?? ''}`;
  if (name === 'Bash') return `B:${String(input?.command ?? '').replace(/\s+/g, ' ').trim()}`;
  return null;
};
const isEdit = (name, input) => /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name) || (name === 'Bash' && EDITS.test(String(input?.command ?? '')));
const bytesOf = (content) => typeof content === 'string' ? content.length
  : Array.isArray(content) ? content.reduce((s, b) => s + (b?.type === 'text' ? (b.text?.length ?? 0) : b?.type === 'image' ? IMG_BYTES : JSON.stringify(b ?? '').length), 0) : 0;

// ---------- build responses (dedupe by message.id, per-field max) ----------
const resp = new Map(); const order = [];
const tools = new Map();     // tool_use id -> call
const items = [];            // things that enter the context, in order: {ts, bytes, kind, ref}
const compactions = [];
let costState = null;
for (const o of L) {
  if (o.type === 'cost-state') costState = o;
  if (o.type === 'system' && o.subtype === 'compact_boundary') {
    const m = o.compactMetadata ?? {};
    compactions.push({ ts: ms(o.timestamp), trigger: m.trigger, pre: m.preTokens ?? 0, post: m.postTokens ?? 0, dur: m.durationMs ?? 0 });
    items.push({ ts: ms(o.timestamp), kind: 'boundary' });
  }
  if (o.type === 'assistant' && o.message?.id) {
    const id = o.message.id; const u = o.message.usage ?? {};
    let r = resp.get(id);
    if (!r) { r = { id, model: o.message.model, first: ms(o.timestamp), last: 0, in: 0, out: 0, cr: 0, cw: 0, cw5: 0, cw1: 0, th: 0, thMs: 0, tools: [], textBytes: 0, side: !!o.isSidechain }; resp.set(id, r); order.push(r); }
    r.last = Math.max(r.last, ms(o.timestamp));
    r.in = Math.max(r.in, u.input_tokens ?? 0); r.out = Math.max(r.out, u.output_tokens ?? 0);
    r.cr = Math.max(r.cr, u.cache_read_input_tokens ?? 0); r.cw = Math.max(r.cw, u.cache_creation_input_tokens ?? 0);
    r.cw5 = Math.max(r.cw5, u.cache_creation?.ephemeral_5m_input_tokens ?? 0); r.cw1 = Math.max(r.cw1, u.cache_creation?.ephemeral_1h_input_tokens ?? 0);
    r.th = Math.max(r.th, u.output_tokens_details?.thinking_tokens ?? 0);
    r.thMs = Math.max(r.thMs, o.thinkingDurationMs ?? 0);
    for (const b of o.message.content ?? []) {
      if (b.type === 'tool_use') {
        const call = { id: b.id, name: b.name, input: b.input, cat: classify(b.name, b.input), inBytes: JSON.stringify(b.input ?? {}).length, useTs: ms(o.timestamp), resp: r, resTs: null, resBytes: 0, err: false, repeat: false };
        tools.set(b.id, call); r.tools.push(call);
      } else if (b.type === 'text') r.textBytes += b.text?.length ?? 0;
    }
  }
  if (o.type === 'user' && o.message) {
    const c = o.message.content;
    if (Array.isArray(c) && c.some((b) => b?.type === 'tool_result')) {
      for (const b of c) if (b?.type === 'tool_result') {
        const call = tools.get(b.tool_use_id); if (!call) continue;
        call.resTs = ms(o.timestamp); call.resBytes = bytesOf(b.content); call.err = !!b.is_error || !!o.toolUseResult?.interrupted;
        items.push({ ts: call.resTs, bytes: call.resBytes, kind: 'result', ref: call });
      }
    } else {
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join('') : '';
      const bytes = bytesOf(c);
      const cat = o.isCompactSummary ? 'compaction/handoff' : /^\s*\[team\]/.test(text) ? 'manager/worker comms' : 'fixed context';
      items.push({ ts: ms(o.timestamp), bytes, kind: o.isMeta ? 'meta' : 'user', cat, prompt: !o.isMeta && !o.isCompactSummary });
    }
  }
}
order.sort((a, b) => a.first - b.first);

// repeats and failures
{
  const seen = new Set(); let editsSince = 0; const lastBuild = new Map();
  for (const r of order) for (const t of r.tools) {
    if (isEdit(t.name, t.input)) editsSince++;
    const k = repeatKey(t.name, t.input);
    if (t.cat === 'build/test' && k) { if (lastBuild.has(k) && lastBuild.get(k) === editsSince) t.repeat = true; lastBuild.set(k, editsSince); }
    else if (k && (t.cat === 'exploration' || t.cat === 'file reads')) { if (seen.has(k)) t.repeat = true; seen.add(k); }
    if (t.err && t.cat !== 'build/test') t.cat = 'failed attempts';
  }
}

// orientation: exploration/reads before the first edit (what a code index would replace)
let firstEditTs = Infinity;
for (const r of order) for (const t of r.tools) if (isEdit(t.name, t.input)) { firstEditTs = Math.min(firstEditTs, t.useTs); }
for (const r of order) for (const t of r.tools) if (t.useTs < firstEditTs && (t.cat === 'exploration' || t.cat === 'file reads')) t.orient = true;
// ---------- accumulators ----------
const acc = Object.fromEntries(CATS.map((c) => [c, { units: 0, out: 0, carry: 0, sec: 0, calls: 0, repeatUnits: 0, repeatCalls: 0 }]));
const add = (cat, units, f = 'units') => { acc[cat].units += units; if (f !== 'units') acc[cat][f] += units; };
const callCat = (t, part = 'body') => part === 'excess' ? 'large outputs' : t.cat;
let totalUnits = 0;
const ttl = { n: 0, units: 0 };
const orient = { units: 0, calls: 0 };   // invalidations after a gap > 1h (cache TTL expiry)

// output tokens
for (const r of order) {
  const w = wOf(r.model);
  const thinkU = r.th * w.output; add('reasoning', thinkU, 'out');
  const rest = Math.max(0, r.out - r.th) * w.output;
  const shares = r.tools.map((t) => [t, t.inBytes]); const tb = r.textBytes + 1;
  const sum = shares.reduce((s, [, b]) => s + b, 0) + tb;
  for (const [t, b] of shares) { const u = rest * b / sum; add(t.cat, u, 'out'); if (t.repeat) acc[t.cat].repeatUnits += u; if (t.orient) orient.units += u; }
  add('productive', rest * tb / sum, 'out');
  r.input = r.in * w.input;
  totalUnits += thinkU + rest;
}

// context: carry cost
{
  let pool = []; let prevCtx = 0; let prev = null; let ii = 0; let base0 = null;
  for (const r of order) {
    const w = wOf(r.model);
    const ctx = r.in + r.cr + r.cw;
    // items that arrived before this request
    const arrived = []; let boundary = false;
    while (ii < items.length && items[ii].ts <= r.first) { const it = items[ii++]; if (it.kind === 'boundary') boundary = true; else arrived.push(it); }
    // reads of the existing pool, scaled to the real cache_read (+ uncached input)
    const poolTok = pool.reduce((s, p) => s + p.tok, 0);
    let delta;
    if (base0 == null) { base0 = ctx; pool.push({ tok: ctx, cat: 'fixed context' }); delta = 0; add('fixed context', r.cw1 * w.input * w.write_1h + r.cw5 * w.input * w.write_5m + (r.cw - r.cw1 - r.cw5) * w.input * w.write_1h + r.cr * w.cache_read + r.in * w.input, 'carry'); totalUnits += r.cw1 * w.input * w.write_1h + r.cw5 * w.input * w.write_5m + (r.cw - r.cw1 - r.cw5) * w.input * w.write_1h + r.cr * w.cache_read + r.in * w.input; prevCtx = ctx; prev = r; continue; }
    if (boundary || ctx < prevCtx * 0.7) {
      // compaction: new pool = fixed base + summary/preserved (charged to compaction)
      pool = [{ tok: Math.min(base0, ctx), cat: 'fixed context' }, { tok: Math.max(0, ctx - base0), cat: 'compaction/handoff' }];
      const u = r.cr * w.cache_read + r.in * w.input + r.cw * w.input * w.write_1h;
      add('compaction/handoff', u, 'carry'); totalUnits += u; prevCtx = ctx; prev = r; continue;
    }
    const readU = r.cr * w.cache_read;
    for (const p of pool) { const u = poolTok ? readU * p.tok / poolTok : 0; add(p.cat, u, 'carry'); if (p.repeat) acc[p.cat].repeatUnits += u; if (p.orient) orient.units += u; }
    totalUnits += readU;
    // growth since the previous request, split over what arrived
    delta = Math.max(0, ctx - prevCtx);
    const fromAsst = Math.min(delta, prev.out);
    const rest = delta - fromAsst;
    const newItems = [];
    // previous assistant output stays in context: same split as its output
    if (fromAsst > 0) {
      const tb = prev.textBytes + 1; const sum = prev.tools.reduce((s, t) => s + t.inBytes, 0) + tb;
      for (const t of prev.tools) newItems.push({ tok: fromAsst * t.inBytes / sum, cat: t.cat, repeat: t.repeat, orient: t.orient });
      newItems.push({ tok: fromAsst * tb / sum, cat: 'productive' });
    }
    const bsum = arrived.reduce((s, it) => s + (it.bytes ?? 0), 0);
    for (const it of arrived) {
      const tok = bsum ? rest * (it.bytes ?? 0) / bsum : 0;
      if (it.kind === 'result') {
        const t = it.ref; const body = Math.min(tok, LARGE);
        newItems.push({ tok: body, cat: t.cat, repeat: t.repeat, orient: t.orient });
        if (tok > LARGE) newItems.push({ tok: tok - LARGE, cat: 'large outputs' });
      } else newItems.push({ tok, cat: it.cat ?? 'productive' });
    }
    if (!arrived.length && rest > 0) newItems.push({ tok: rest, cat: 'productive' });
    // writes: expected = growth; anything above is invalidation (re-writing a prefix that was cached)
    const wRate = r.cw ? (r.cw1 * w.write_1h + r.cw5 * w.write_5m + (r.cw - r.cw1 - r.cw5) * w.write_1h) / r.cw * w.input : w.input * w.write_1h;
    const writeU = r.cw * wRate + r.in * w.input; totalUnits += writeU;
    const expected = Math.min(r.cw + r.in, delta);
    const invalid = Math.max(0, r.cw + r.in - delta);
    const nsum = newItems.reduce((s, p) => s + p.tok, 0);
    for (const p of newItems) { const u = nsum ? (expected * wRate) * p.tok / nsum : 0; add(p.cat, u, 'carry'); if (p.repeat) acc[p.cat].repeatUnits += u; if (p.orient) orient.units += u; }
    if (invalid > 2000) { add('cache invalidation', invalid * wRate, 'carry'); acc['cache invalidation'].calls++; if (r.first - prev.last > 3600_000) { ttl.n++; ttl.units += invalid * wRate; } }
    else if (invalid > 0) add('productive', invalid * wRate, 'carry');
    if (!nsum) add('productive', expected * wRate, 'carry');
    pool.push(...newItems.filter((p) => p.tok > 0));
    prevCtx = ctx; prev = r;
  }
}

// hidden calls (compaction requests) from cost-state
let hidden = null;
if (costState?.modelUsage) {
  const t = { in: 0, out: 0, cr: 0, cw5: 0, cw1: 0 }; let units = 0;
  for (const [m, u] of Object.entries(costState.modelUsage)) {
    const w = wOf(m);
    units += (u.inputTokens ?? 0) * w.input + (u.outputTokens ?? 0) * w.output + (u.cacheReadInputTokens ?? 0) * w.cache_read
      + (u.cacheCreationEphemeral5mInputTokens ?? 0) * w.input * w.write_5m + (u.cacheCreationEphemeral1hInputTokens ?? 0) * w.input * w.write_1h;
  }
  hidden = Math.max(0, units - totalUnits);
  if (compactions.length) add('compaction/handoff', hidden); else add('productive', hidden);
  totalUnits += hidden;
}

// ---------- time ----------
let execMs = 0, waitMs = 0;
{
  // trigger of each response = latest context item at or before its first line
  const trig = items.filter((i) => i.kind !== 'meta').map((i) => i.ts).sort((a, b) => a - b);
  let k = 0; let lastEnd = null;
  for (const r of order) {
    while (k < trig.length && trig[k] <= r.first) k++;
    const start = k ? trig[k - 1] : r.first;
    const prevEnd = lastEnd ?? start;
    // gap after the previous response's tools finished and before this trigger: idle if a prompt arrived
    const triggerItem = items.filter((i) => i.ts === start)[0];
    if (triggerItem && (triggerItem.kind === 'user') && start > prevEnd) waitMs += start - prevEnd;
    const modelMs = Math.max(0, r.last - start);
    const thMs = Math.min(r.thMs, modelMs);
    acc.reasoning.sec += thMs / 1000;
    const rest = (modelMs - thMs) / 1000;
    const sum = r.tools.reduce((s, t) => s + t.inBytes, 0) + r.textBytes + 1;
    for (const t of r.tools) acc[t.cat].sec += rest * t.inBytes / sum;
    acc.productive.sec += rest * (r.textBytes + 1) / sum;
    // tool phase: parallel calls share [r.last, max result]
    const done = r.tools.filter((t) => t.resTs);
    const end = Math.max(r.last, ...done.map((t) => t.resTs));
    const durs = done.map((t) => Math.max(0, t.resTs - t.useTs)); const ds = durs.reduce((a, b) => a + b, 0);
    const phase = end - r.last;
    done.forEach((t, i) => {
      const s = (ds ? phase * durs[i] / ds : 0) / 1000;
      // waiting on workers is not execution
      if (/wait_for_workers|AskUserQuestion|ask_manager|ask_devon/.test(t.name)) { waitMs += s * 1000; return; }
      acc[t.cat].sec += s; if (t.repeat) acc[t.cat].repeatSec = (acc[t.cat].repeatSec ?? 0) + s;
      if (t.resBytes / 3.5 > LARGE) { /* time stays with the activity */ }
    });
    for (const t of r.tools) { acc[t.cat].calls++; if (t.repeat) acc[t.cat].repeatCalls++; }
    execMs += modelMs + phase;
    lastEnd = end;
  }
  for (const c of compactions) { acc['compaction/handoff'].sec += c.dur / 1000; acc['compaction/handoff'].calls++; }
}

// ---------- report ----------
const firstTs = Math.min(...order.map((r) => r.first)), lastTs = Math.max(...order.map((r) => r.last));
const sumSec = CATS.reduce((s, c) => s + acc[c].sec, 0);
const raw = order.reduce((s, r) => ({ in: s.in + r.in, out: s.out + r.out, cr: s.cr + r.cr, cw: s.cw + r.cw, th: s.th + r.th }), { in: 0, out: 0, cr: 0, cw: 0, th: 0 });
const out = {
  responses: order.length, toolCalls: tools.size, compactions: compactions.length,
  wallMin: +((lastTs - firstTs) / 60000).toFixed(1), attributedSec: Math.round(sumSec), waitSec: Math.round(waitMs / 1000),
  costState: costState ? { totalSec: Math.round(costState.totalDuration / 1000), apiSec: Math.round(costState.totalAPIDuration / 1000), toolSec: Math.round(costState.totalToolDuration / 1000) } : null,
  orientation: { calls: [...tools.values()].filter((t) => t.orient).length, pctTokens: +(100 * orient.units / totalUnits).toFixed(1), firstEditMin: Number.isFinite(firstEditTs) ? +((firstEditTs - Math.min(...order.map((r) => r.first))) / 60000).toFixed(1) : null },
  ttlExpiry: { events: ttl.n, units: Math.round(ttl.units) },
  rawTokens: raw, totalUnits: Math.round(totalUnits), hiddenUnits: hidden == null ? null : Math.round(hidden),
  toolNames: [...tools.values()].reduce((m, t) => (m[t.name] = (m[t.name] ?? 0) + 1, m), {}),
  categories: CATS.map((c) => ({ cat: c, pctTokens: +(100 * acc[c].units / totalUnits).toFixed(1), units: Math.round(acc[c].units), outUnits: Math.round(acc[c].out), carryUnits: Math.round(acc[c].carry), sec: Math.round(acc[c].sec), pctSec: +(100 * acc[c].sec / (sumSec || 1)).toFixed(1), calls: acc[c].calls, repeatCalls: acc[c].repeatCalls, repeatPctTokens: +(100 * acc[c].repeatUnits / totalUnits).toFixed(1), repeatSec: Math.round(acc[c].repeatSec ?? 0) })),
  largestResultsBytes: [...tools.values()].map((t) => [t.name, t.cat, t.resBytes]).sort((a, b) => b[2] - a[2]).slice(0, 5),
  productiveBy: [...tools.values()].filter((t) => t.cat === 'productive').reduce((m, t) => { const k = t.name === 'Bash' ? 'Bash:' + (stripCd(t.input?.command).split(/\s+/)[0] || '?').replace(/[^\w.-]/g, '').slice(0, 20) : t.name; m[k] = (m[k] ?? 0) + 1; return m; }, {}),
  failed: [...tools.values()].filter((t) => t.err).reduce((m, t) => (m[t.name] = (m[t.name] ?? 0) + 1, m), {}),
  subagentFiles: (() => { const d = file.replace(/\.jsonl$/, '') + '/subagents'; return existsSync(d) ? readdirSync(d).length : 0; })(),
};
if (process.argv.includes('--json')) { console.log(JSON.stringify(out, null, 1)); process.exit(0); }
console.log(`responses ${out.responses}  tool calls ${out.toolCalls}  compactions ${out.compactions}  subagent files ${out.subagentFiles}`);
console.log(`wall ${out.wallMin} min  attributed execution ${out.attributedSec}s  waiting ${out.waitSec}s` + (out.costState ? `  | cost-state: total ${out.costState.totalSec}s api ${out.costState.apiSec}s tool ${out.costState.toolSec}s` : ''));
console.log(`raw tokens ${JSON.stringify(raw)}  weighted units ${out.totalUnits} (hidden calls ${out.hiddenUnits})`);
console.log(`orientation (exploration+reads before first edit): ${JSON.stringify(out.orientation)}`);
console.log(`cache invalidations after >1h idle (TTL expiry): ${out.ttlExpiry.events}, ${out.ttlExpiry.units} units`);
console.log('category                 tok%   units   out-units  carry-units   sec   sec%  calls  repeat(calls / tok% / sec)');
for (const c of out.categories) console.log(`${c.cat.padEnd(24)} ${String(c.pctTokens).padStart(5)} ${String(c.units).padStart(10)} ${String(c.outUnits).padStart(9)} ${String(c.carryUnits).padStart(10)} ${String(c.sec).padStart(6)} ${String(c.pctSec).padStart(6)} ${String(c.calls).padStart(6)}   ${c.repeatCalls} / ${c.repeatPctTokens} / ${c.repeatSec}`);
console.log('largest results (tool, category, bytes):', JSON.stringify(out.largestResultsBytes));
console.log('productive calls by tool/command head:', JSON.stringify(out.productiveBy));
console.log('errored calls by tool:', JSON.stringify(out.failed), ' tools:', JSON.stringify(out.toolNames));
