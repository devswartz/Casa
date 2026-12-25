/*
 * The chat's slim header, the ⋯ sheet, the composer chips and the worker's
 * read-along bar. Pure rendering plus a source check that app.js wires them
 * (and closes every sheet when the route changes: the Hand-off sheet bug).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { askManagerDraft, compactDone, composerChipsHtml, contextState, limitBanner, modelWord, readAlongHtml, sessionSheetHtml } from '../web/assets/session-sheet.js';
import { composerHtml, sessionHeadHtml } from '../web/assets/claude-view.js';

const OV = { runners: [{ id: 'wp', machine: 'Work PC', account: 'work', online: true, features: ['handoff1'], models: [{ value: 'haiku', label: 'Haiku' }, { value: 'sonnet', label: 'Sonnet' }, { value: 'opus', label: 'Opus' }] }], accounts: [], sessions: [] };
const MGR = { id: 'm1', runner: 'wp', project: 'Notivelo', title: 'Notivelo', role: 'manager', status: 'running', mode: 'bypassPermissions', model: 'sonnet', account: 'work', tokens_in: 1_200_000, tokens_out: 9600, kind: 'session' };
const METER = { ok: true, ctx: 620_000, settings: { cap: 150000, nudge_ctx: 200000, nudge_active_min: 15, resume_idle_min: 60, resume_ctx: 100000 }, nudge: { on: true, why: 'big' }, curve: [], last_ts: 1 };

test('the header is slim: back, title, one status line, ⋯. No selects, tokens or buttons', () => {
  const h = sessionHeadHtml(MGR, OV, true);
  assert.match(h, /<b data-rename>Notivelo<\/b><s><i class="cst run"><\/i>Working · Work PC · Work<\/s>/);
  assert.match(h, /class="cmore" data-ssheet/);
  assert.doesNotMatch(h, /<select|data-handoff|data-archive|cusage|in · /);
  assert.match(sessionHeadHtml({ ...MGR, status: 'waiting' }, OV, true), /cst wait/, 'amber = needs you');
  assert.match(sessionHeadHtml({ ...MGR, status: 'fault', fault: 'x' }, OV, true), /cst bad[\s\S]*Stopped by the billing guard/, 'a fault stays loud');
  assert.match(sessionHeadHtml(MGR, OV, false), /Runner offline[\s\S]*is offline/);
});

test('the sheet holds model, permissions, ask-before-deploy, context, Hand off, Move machine and Archive', () => {
  const html = sessionSheetHtml({ s: MGR, ov: OV, online: true, meter: { ...METER, nudge: { on: false }, ctx: 100_000, controllable: true }, team: { root: { ask_deploy: true }, members: [{ id: 'w1' }] } });
  assert.match(html, /data-ss-set="model" data-v="haiku"/);
  assert.match(html, /aria-checked="true" class="on" data-ss-set="model" data-v="sonnet"/);
  assert.match(html, /aria-checked="true" class="on" data-ss-set="mode" data-v="bypassPermissions"/);
  assert.match(html, /data-ss-askdeploy checked/);
  assert.match(html, /1\.2M in · 9\.6k out/);
  assert.match(html, /Manager · Work PC · Work subscription/);
  assert.match(html, /data-handoff[^>]*>[\s\S]*Hand off to a fresh manager/);
  assert.doesNotMatch(html, /data-kind="machine"/, 'a manager is handed off within its project: no Move machine');
  assert.match(html, /data-archive="m1"[\s\S]*Archive project chat and its team/);
  const s = sessionSheetHtml({ s: { ...MGR, role: undefined, kind: 'session' }, ov: OV, online: true });
  assert.match(s, /data-handoff data-kind="machine"[\s\S]*Move to another machine/);
  assert.doesNotMatch(s, /data-ss-askdeploy/, 'ask-before-deploy is a manager setting');
  assert.match(s, /Archive this session/);
});

test('offline: the model segment is disabled and Hand off cannot start', () => {
  const html = sessionSheetHtml({ s: { ...MGR, role: undefined }, ov: OV, online: false });
  assert.match(html, /data-ss-set="model" data-v="opus" disabled/);
  assert.match(html, /<button type="button" class="sgact" data-handoff disabled>/);
});

test('a worker gets no model/mode/Hand off/Archive; a terminal session gets Hand off and Archive only when quiet', () => {
  const w = sessionSheetHtml({ s: { ...MGR, role: 'worker', parent_id: 'm1' }, ov: OV, online: true });
  assert.doesNotMatch(w, /data-ss-set|data-handoff|data-archive/);
  const ext = (state, runner = 'wp') => sessionSheetHtml({ ov: OV, ext: { runner, state, item: { title: 'T' } } });
  assert.match(ext('resumable'), /data-ext-handoff[\s\S]*data-ext-archive/);
  assert.doesNotMatch(ext('live'), /data-ext-archive/);
});

test('the sheet escapes what it prints', () => {
  const html = sessionSheetHtml({ s: { ...MGR, title: '<img src=x onerror=alert(1)>' }, ov: OV, online: true });
  assert.doesNotMatch(html, /<img/);
});

test('composer chips: model · mode · context, amber with "hand off soon" past the nudge', () => {
  const calm = composerChipsHtml({ s: MGR, ov: OV, meter: { ...METER, nudge: { on: false }, ctx: 100_000 } });
  assert.match(calm, /data-ssheet>Sonnet<[\s\S]*>Bypass<[\s\S]*>Context 100K</);
  assert.doesNotMatch(calm, /hot|hand off soon/);
  const hot = composerChipsHtml({ s: MGR, ov: OV, meter: METER });
  assert.match(hot, /cchipq hot" data-ssheet>Context 620K · hand off soon/);
  assert.match(composerChipsHtml({ s: MGR, ov: OV, meter: { ...METER, nudge: { on: false }, ctx: 250_000 } }), /hot/, 'over the threshold even when idle');
  assert.match(composerChipsHtml({ s: MGR, ov: OV, meter: null }), />Sonnet<[\s\S]*>Bypass</, 'no meter yet: no context chip, and no guess');
  assert.doesNotMatch(composerChipsHtml({ s: MGR, ov: OV, meter: null }), /Context/);
  assert.equal(contextState({ ok: false, error: 'x' }), null);
  assert.equal(composerChipsHtml({ s: null, meter: null }), '');
  assert.match(composerChipsHtml({ s: null, meter: METER, ext: true }), /^<div class="cchipsq"[^]*Context 620K[^]*<\/div>$/);
  assert.doesNotMatch(composerChipsHtml({ s: null, meter: METER, ext: true }), /Sonnet|Bypass/, 'a terminal session: no model or mode to show');
});

test('composerHtml carries the chips above the input', () => {
  const c = composerHtml({ online: true, status: 'idle', chips: composerChipsHtml({ s: MGR, ov: OV, meter: METER }) });
  assert.ok(c.indexOf('cchipsq') < c.indexOf('<textarea'));
  assert.doesNotMatch(c, /cl-meter|cl-limit/);
});

test('modelWord: the runner label, else the id as a person says it', () => {
  assert.equal(modelWord(MGR, OV), 'Sonnet');
  assert.equal(modelWord({ runner: 'wp', model: 'claude-opus-5-5' }, OV), 'Opus 5.5');
  assert.equal(modelWord({ runner: 'wp' }, OV), 'Default model');
});

test('only a rejected subscription stays in the header; a warning moves into the sheet', () => {
  const ev = (info) => [{ e: { k: 'limit', info } }];
  assert.equal(limitBanner(ev({ status: 'allowed', utilization: 0.8 })), '');
  assert.match(limitBanner(ev({ status: 'rejected', type: 'five_hour' })), /rejected/);
  assert.match(sessionSheetHtml({ s: MGR, ov: OV, online: true, events: ev({ status: 'allowed', utilization: 0.8 }) }), /Subscription limit/);
});

test('a worker reads along; Ask manager is the way out, and the draft is prefilled', () => {
  const bar = readAlongHtml('Notivelo');
  assert.match(bar, /Reading along\.<\/b> Workers answer to Notivelo/);
  assert.match(bar, /data-ask-manager/);
  assert.doesNotMatch(bar, /textarea|data-send|data-attach|data-stop/, 'still no input at all');
  assert.match(readAlongHtml(''), /answer to their manager/);
  assert.equal(askManagerDraft('Windows left22 batch'), 'About Windows left22 batch: ');
  assert.match(readAlongHtml('<b>x</b>'), /&lt;b&gt;/);
});

test('app.js: every sheet closes when the route changes, Ask manager prefills, and the old blocks are gone', () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /if \(CL\.route !== route\) closeSheets\(\)/, 'renderClaude');
  assert.match(app, /if \(view !== 'claude'\) \{ closeSheets\(\);/, 'show_ for every other tab');
  assert.match(app, /function closeSheets\(\) \{\s*if \(CL\.hs\) \{ CL\.hs = null; handoffPaint\(\); \}/);
  assert.match(app, /CL\.prefill = \{ sid: CL\.session\.parent_id, text: askManagerDraft/);
  assert.match(app, /CL\.prefill\?\.sid === sub/);
  assert.doesNotMatch(app, /id="cl-meter"/);
  const css = readFileSync(new URL('../web/assets/session-sheet.css', import.meta.url), 'utf8');
  assert.match(css, /#ssheet\[hidden\]\{display:none!important\}/, 'the [hidden] guard');
  assert.match(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'), /session-sheet\.css\?v=/);
});

test('the Model pills wrap and share the row: no scroller, no clipped edge', () => {
  const css = readFileSync(new URL('../web/assets/session-sheet.css', import.meta.url), 'utf8');
  assert.match(css, /\.sgrow\[data-wrap\] \.sgseg\{[^}]*flex-wrap:wrap;overflow:visible/);
  const ov = { runners: [{ id: 'wp', models: [{ value: 'claude-opus-4-8', label: 'Opus 4.8' }, { value: 'claude-opus-4-7', label: 'Opus 4.7' }] }], accounts: [], sessions: [] };
  const html = sessionSheetHtml({ s: { ...MGR, model: 'claude-opus-4-7' }, ov });
  assert.doesNotMatch(html, /data-v="claude-opus-4-7".*?Opus 4\.7<\/button>.*Opus 4\.7 \(current\)/s);
  assert.match(html, /aria-checked="true" class="on" data-ss-set="model" data-v="claude-opus-4-7">Opus 4\.7 \(current\)/);
});

test('Compact / Hand off in "Usage details" are tappable while a turn runs (bug: both were disabled, so tapping did nothing)', () => {
  const m = { ...METER, controllable: true };
  const html = sessionSheetHtml({ s: { ...MGR, status: 'running' }, ov: OV, online: true, meter: m });
  const btn = (attr) => html.match(new RegExp(`<button[^>]*${attr}[^>]*>`))[0];
  assert.doesNotMatch(btn('data-ucompact'), /disabled/, 'a running turn queues /compact');
  assert.doesNotMatch(btn('data-ufresh'), /disabled/);
  assert.match(html, /Compact after this turn/);
  // queued: a visible state, button inert
  const q = sessionSheetHtml({ s: { ...MGR, status: 'running' }, ov: OV, online: true, meter: m, compactQ: true });
  assert.match(q, /data-ucompact disabled>Compact queued…/);
  assert.match(q, /runs when the current turn ends/);
  // offline: disabled, and the card says why
  const off = sessionSheetHtml({ s: MGR, ov: OV, online: false, meter: m });
  assert.match(off.match(/<button[^>]*data-ucompact[^>]*>/)[0], /disabled/);
  assert.match(off, /machine is offline/);
});

test('app.js: Compact shows sending / queued state and a failure banner, never silence', () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /Compact: sending…/);
  assert.match(app, /Will compact after this turn/);
  assert.match(app, /catch \(err\) \{ banner\(`compact: /);
});

test('"Compact queued" clears when the CONVERSATION has shrunk, however large the fixed base under it', () => {
  const q = { sid: 's', size: 30_000 };
  assert.equal(compactDone(q, { ok: true, ctx: 140_000, conversation: 30_000 }), false);
  assert.equal(compactDone(q, { ok: true, ctx: 115_000, conversation: 5_000 }), true, '140K to 115K is a compaction');
  assert.equal(compactDone({ sid: 's', size: 100_000 }, { ok: true, ctx: 20_000 }), true, 'an older casa: the context');
  assert.equal(compactDone(q, null), false);
  assert.equal(compactDone(q, { ok: false, error: 'x' }), false);
});
