/*
 * The Usage view and the session meter: missing data is drawn as an error,
 * nothing is labelled as money, external sessions get no buttons, and
 * transcript-derived strings cannot inject markup. Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { curveSvg, heatHtml, meterHtml, settingsHtml, usageHtml } from '../web/assets/usage-view.js';

const S = { cap: 150000, nudge_ctx: 200000, nudge_active_min: 15, resume_idle_min: 60, resume_ctx: 100000 };
const NOW = 1_800_000_000_000;
const empty = {
  generated: NOW, days: 7, tz: 'America/Chicago', settings: S, weights: [], scans: [],
  problems: [{ level: 'error', text: 'CT105 (personal) has never sent usage' }],
  totals: { responses: 0, weighted: { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0 }, tokens: {} },
  efficiency: { cap: 150000, score: null, rereads: null, restores: null, by_day: [] },
  accounts: [{ account: 'personal', machines: ['CT105'], online: true, five_hour: { util: null, error: 'no utilization snapshot yet' }, seven_day: { util: null, error: 'no utilization snapshot yet' }, weighted_today: 0, weighted_week: 0, weighted_last_hour: 0, efficiency: { score: null } }],
  sessions: [], session_count: 0, top10_share: null, top1_share: null, projects: [], sources: [], models: [], tools: [], agent_types: [], subagent_share: null,
  heatmap: Array.from({ length: 7 }, () => Array(24).fill(0)),
};

test('MISSING DATA is drawn as an error, and an empty number is a dash, never 0%', () => {
  const html = usageHtml(empty, NOW);
  assert.match(html, /class="uprob bad"><b>Missing data<\/b> CT105 \(personal\) has never sent usage/);
  assert.match(html, /no utilization snapshot yet/);
  assert.doesNotMatch(html, />0%</);
  assert.match(html, /No responses in this period/);
  assert.doesNotMatch(html, /\$\s?\d|USD|cost/i, 'nothing reads as money');
});

test('a populated view: shares, scores, fix links for each kind of waste, sources named', () => {
  const d = {
    ...empty, problems: [],
    totals: { responses: 3, weighted: { input: 0, output: 1, cache_read: 6, cache_write: 3, total: 10 }, tokens: {} },
    efficiency: { cap: 150000, score: 0.56, rereads: 0.31, restores: 0.13, by_day: [{ day: '2026-11-30', score: 0.5, rereads: 0.3, restores: 0.2, weighted: 5, responses: 2 }] },
    sessions: [{ id: '11111111-1111-4111-8111-111111111111', runner: 'ct105', title: '<img src=x onerror=alert(1)>', source: 'interactive', project: '/home/x', share: 0.6, score: 0.4, peak_ctx: 900000, median_ctx: 400000, sub_share: 0.2, curve: [[1, 10], [2, 900000]], in_casa: false }],
    sources: [{ key: 'casa', share: 0.1, score: 0.9 }, { key: 'interactive', share: 0.9, score: 0.5 }],
  };
  const html = usageHtml(d, NOW);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /Fix: Compact or Fresh start/);
  assert.match(html, /Fix: “Compact first”/);
  assert.match(html, /href="#claude\/ext\/ct105\/11111111/, 'a session casa did not start opens read-only');
  assert.match(html, /60\.0% of use · score 40%/);
  assert.match(html, /Cache reads <b>60%/);
});

test('meter: numbers, a nudge with buttons for casa sessions, read-only otherwise, errors visible', () => {
  const m = { ok: true, settings: S, ctx: 412000, per_hour: 1.5, share_today: 0.2, share_week: 0.05, score: 0.42, curve: [[1, 1], [2, 412000]], last_ts: NOW,
    nudge: { on: true, why: 'context 412K is over 200K' }, resume: { on: false }, handoffs: { from: null, to: [], writing: false } };
  const mine = meterHtml(m, { controllable: true, now: NOW });
  assert.match(mine, /412K/);
  assert.match(mine, /data-ucompact/);
  assert.match(mine, /data-ufresh/);
  assert.match(mine, /over 200K and active within 15 min/);
  const theirs = meterHtml(m, { controllable: false, now: NOW });
  assert.doesNotMatch(theirs, /data-ucompact|data-ufresh/);
  assert.match(theirs, /Read-only/);
  const idle = meterHtml({ ...m, nudge: { on: false }, resume: { on: true, why: 'idle 90 min' } }, { controllable: true, now: NOW });
  assert.match(idle, /Compact before resuming/);
  assert.match(meterHtml({ ok: false, error: 'No usage recorded for this session yet' }), /umeter bad.*No usage recorded/);
  assert.match(meterHtml({ ...m, handoffs: { from: '22222222-2222-4222-8222-222222222222', to: [], writing: false } }), /href="#claude\/22222222/);
});

test('settings panel shows the stored values and the weights as ratios', () => {
  const html = settingsHtml({ settings: S, weights: [{ model: 'claude-opus-5-5', input: 4, output: 20, cache_read: 0.2, write_5m: 1.25, write_1h: 2 }] });
  assert.match(html, /name="nudge_ctx" type="number" inputmode="numeric" value="200000"/);
  assert.match(html, /claude-opus-5-5<\/td><td>4<\/td>/);
  assert.match(html, /never money/);
});

test('heatmap and curve are safe on empty input', () => {
  assert.match(heatHtml(Array.from({ length: 7 }, () => Array(24).fill(0))), /No use/);
  assert.match(curveSvg([]), /<svg/);
});
