/*
 * MEASURED ALLOWANCES (Devon, 2026-12-16: "allowances should be measured, not guessed").
 *
 * An account's weekly allowance, in weighted usage units (wu), is how many units of work move its
 * 7-day use from 0 to 100 %. Measured per account from two series over the same time:
 *   - its 7-day readings (u7, the week's reset r7), and
 *   - the weighted units its sessions actually spent (tokens x the model's weight, the same weights
 *     as casa's usage view: src/usage.ts DEFAULT_WEIGHTS), cumulative.
 * Each INTERVAL runs from one reading until the week has risen by at least `minMove` (readings are
 * whole percents, so a small rise is mostly rounding), inside one week (a reset ends it) and no
 * longer than `maxSpanMs`; its ratio is units spent / rise. The allowance is the MEDIAN ratio
 * (robust to the odd interval where another machine, or a session the counter did not see, moved
 * the week). Relative allowances divide by the reference account's (work = 1).
 * Pure; AccountBook feeds it from its readings, scripts/measure-allowance.mjs from casa's database.
 */

/** Weights per million tokens by model prefix (longest prefix wins): a copy of casa's DEFAULT_WEIGHTS (src/usage.ts). */
export const WEIGHTS = Object.freeze([
  // 5.6 prices checked 2026-12-21 against Claude Code 2.1.354's own cost figures (list basis): same as 5.5.
  { model: 'claude-opus-5-6', input: 4, output: 20, cache_read: 0.2, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-opus-5-5', input: 4, output: 20, cache_read: 0.2, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-opus-5', input: 5, output: 25, cache_read: 0.5, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-fable-5-2', input: 8, output: 40, cache_read: 0.2, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-fable-5-1', input: 10, output: 50, cache_read: 1.0, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-sonnet-5-6', input: 2, output: 10, cache_read: 0.1, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-sonnet-5-5', input: 2, output: 10, cache_read: 0.1, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-sonnet-5', input: 2, output: 10, cache_read: 0.2, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-haiku-5-5', input: 0.1, output: 0.5, cache_read: 0.01, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-haiku-4-5', input: 1, output: 5, cache_read: 0.1, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-haiku', input: 0.1, output: 0.5, cache_read: 0.01, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-opus', input: 4, output: 20, cache_read: 0.2, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-sonnet', input: 2, output: 10, cache_read: 0.1, write_5m: 1.25, write_1h: 2 },
]);
const weightOf = (model) => {
  let best = null;
  for (const w of WEIGHTS) if (String(model ?? '').startsWith(w.model) && (!best || w.model.length > best.model.length)) best = w;
  return best ?? WEIGHTS.find((w) => w.model === 'claude-opus-5-6');   // an unknown model counts as the newest Opus: never zero
};
const n0 = (x) => (Number.isFinite(x) && x > 0 ? x : 0);
/**
 * Weighted units (wu = tokens x weight / 1e6) of one response. `u` is an API usage object
 * (input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cache_creation
 * {ephemeral_1h_input_tokens, ephemeral_5m_input_tokens}).
 */
export function unitsOfUsage(u, model) {
  if (!u || typeof u !== 'object') return 0;
  const w = weightOf(model);
  const cw = n0(u.cache_creation_input_tokens);
  const cc = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : null;
  const m5 = cc ? n0(cc.ephemeral_5m_input_tokens) : 0;
  const write = (Math.max(0, cw - m5) * w.write_1h + m5 * w.write_5m) * w.input;
  return (n0(u.input_tokens) * w.input + n0(u.output_tokens) * w.output + n0(u.cache_read_input_tokens) * w.cache_read + write) / 1e6;
}

/** An interval needs the week to rise by at least this (readings are whole percents). */
export const ALLOWANCE_MIN_MOVE = 0.05;
/** ...within this long (a longer one says little about whose use moved it). */
export const ALLOWANCE_MAX_SPAN_MS = 24 * 3_600_000;
/** An account needs this many intervals before its measurement replaces the default. */
export const ALLOWANCE_MIN_SAMPLES = 4;

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null; };
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))] : null; };

/**
 * One account's allowance in wu per week from its readings: `series` = [{ ts, u7, r7, un }] in time
 * order, `un` the cumulative weighted units spent on it by then (any origin), r7 the week's reset
 * (seconds or ms: only compared with itself, within `resetTolMs`).
 * @returns {{ wu:number|null, samples:number, spread:[number,number]|null, ratios:number[] }}
 *   spread: the 25th and 75th percentile ratios (how much the intervals agree)
 */
export function allowanceOf(series, { minMove = ALLOWANCE_MIN_MOVE, maxSpanMs = ALLOWANCE_MAX_SPAN_MS, resetTolMs = 2 * 3_600_000 } = {}) {
  const s = (series ?? []).filter((x) => Number.isFinite(x?.ts) && Number.isFinite(x.u7) && Number.isFinite(x.un) && Number.isFinite(x.r7));
  const ms = (r) => (r < 1e11 ? r * 1000 : r);
  const ratios = [];
  let a = s[0];
  for (let i = 1; a && i < s.length; i++) {
    const b = s[i];
    // A new week (or a reading out of order, or a drop: the week only rises) starts a new interval here.
    if (Math.abs(ms(b.r7) - ms(a.r7)) > resetTolMs || b.u7 < a.u7 - 0.005 || b.un < a.un) { a = b; continue; }
    if (b.ts - a.ts > maxSpanMs) { a = b; continue; }
    const rise = b.u7 - a.u7;
    if (rise >= minMove - 1e-9) { ratios.push((b.un - a.un) / rise); a = b; }
  }
  const spread = ratios.length ? [q(ratios, 0.25), q(ratios, 0.75)] : null;
  return { wu: ratios.length ? median(ratios) : null, samples: ratios.length, spread, ratios };
}

/**
 * Relative allowances (the reference account = 1) from per-account measurements
 * ({ name: allowanceOf(...) }), falling back per account to `defaults` ({ name: share }) with
 * `measured: false` when it (or the reference) has fewer than `minSamples` intervals.
 * @returns {{ ref:string, accounts:{ name:string, allowance:number, measured:boolean, samples:number, wu:number|null, spread:[number,number]|null }[] }}
 */
export function relativeAllowances(m, defaults = {}, { ref = 'work', minSamples = ALLOWANCE_MIN_SAMPLES } = {}) {
  const names = [...new Set([...Object.keys(m ?? {}), ...Object.keys(defaults ?? {})])].sort();
  const base = m?.[ref];
  const baseOk = base && base.samples >= minSamples && base.wu > 0;
  const accounts = names.map((name) => {
    const x = m?.[name] ?? { wu: null, samples: 0, spread: null };
    const ok = baseOk && x.samples >= minSamples && x.wu > 0;
    const allowance = ok ? x.wu / base.wu : (defaults?.[name] ?? null);
    return { name, allowance: allowance == null ? null : Math.round(allowance * 100) / 100, measured: !!ok, samples: x.samples ?? 0, wu: x.wu == null ? null : Math.round(x.wu * 10) / 10, spread: x.spread ? x.spread.map((v) => Math.round(v * 10) / 10) : null };
  });
  return { ref, accounts };
}
