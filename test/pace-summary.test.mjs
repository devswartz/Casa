import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paceSummary, paceAccount, allowancesOf, WEEK_MS } from '../dist/pace-summary.js';
import { paceCardHtml, paceChipHtml } from '../web/assets/pace-view.js';

const NOW = Date.UTC(2026, 11, 16, 12);
const H = 3_600_000;
// resets in `h` hours; util as a fraction
const acct = (name, util, h, o = {}) => ({ name, as_of: NOW - 60_000, stale: false, limits: { seven_day: { util, resets: (NOW + h * H) / 1000 } }, ...o });
const al = { weights: { work: 1, stavro: 2, personal: 2 }, estimated: false };

test('per account: expected is measured to its own target (reset - 24h)', () => {
  // 3.5 days into week, reset in 3.5d: target in 2.5d of 6 -> elapsed 3.5/6
  const a = paceAccount(acct('work', 0.55, 84), NOW);
  assert.ok(Math.abs(a.expected - 3.5 / 6) < 1e-9);
  assert.equal(a.word, 'on pace');
  assert.equal(paceAccount(acct('work', 0.8, 84), NOW).word, 'ahead');
  assert.equal(paceAccount(acct('work', 0.2, 84), NOW).word, 'behind');
});

test('pace = used / expected; 100% is exactly on pace; early week has no ratio', () => {
  const a = paceAccount(acct('work', 0.7, 84), NOW);
  assert.equal(a.pace_pct, Math.round((0.7 / (3.5 / 6)) * 100)); // 120
  assert.equal(a.word, 'ahead');
  assert.equal(paceAccount(acct('work', 3.5 / 6, 84), NOW).pace_pct, 100);
  // week just started: expected ~0 -> no huge number
  const early = paceAccount(acct('work', 0.05, 167), NOW);
  assert.equal(early.pace_pct, null); assert.equal(early.word, 'on pace');
  const s = paceSummary([acct('work', 0.05, 167)], null, NOW, al);
  assert.equal(s.verdict, 'ok'); assert.equal(s.pace_pct, null); assert.match(s.detail, /too early/);
});

test('combined: weighted used / weighted expected, headline carries the one number', () => {
  const s = paceSummary([acct('work', 0.9, 84), acct('stavro', 0.1, 84), acct('personal', 0.1, 24)], null, NOW, al);
  // expected: work/stavro 0.5833, personal (target in 0h) 1 -> weighted exp = (0.5833+2*0.5833+2*1)/5 = 0.7667; used = (0.9+0.2+0.2)/5=0.26
  assert.ok(Math.abs(s.pace_pct - (0.26 / 0.75) * 100) <= 1);
  assert.equal(s.verdict, 'ramp');
  assert.equal(s.detail, `${s.pace_pct}% of pace`);
  const hot = paceSummary([acct('work', 0.95, 84), acct('stavro', 0.95, 84)], null, NOW, al);
  assert.equal(hot.verdict, 'ease'); assert.ok(hot.pace_pct > 108);
  assert.match(hot.line, /^Ease off: \d+% of pace/);
});

test('forecast warning is a separate flag and never changes the verdict', () => {
  const on = [acct('work', 0.58, 84), acct('stavro', 0.58, 84)];
  const s = paceSummary(on, { warn: true, text: 'Expect limits' }, NOW, al);
  assert.equal(s.verdict, 'ok'); assert.equal(s.forecast_warn, true); assert.equal(s.forecast_text, 'Expect limits');
  assert.equal(paceSummary(on, null, NOW, al).forecast_warn, false);
  const html = paceCardHtml({ pace: s }, NOW);
  assert.match(html, /data-pace-more/); assert.match(html, /Expect limits/);
  assert.doesNotMatch(paceCardHtml({ pace: paceSummary(on, null, NOW, al) }, NOW), /data-pace-more/);
});

test('no advice to switch accounts: the line only says where new sessions are already going', () => {
  const accts = () => [acct('personal', 1, 35), acct('stavro', 0.8, 33), acct('work', 0.11, 168)];
  const routing = { next: 'stavro', accounts: [{ name: 'stavro' }, { name: 'work' }] };
  const d = paceSummary(accts(), { warn: true, text: 'x' }, NOW, al, routing);
  assert.equal(d.verdict, 'ok');
  assert.equal(d.status, 'New sessions going to Stavro (resets in 33h)');
  assert.doesNotMatch(d.line, /Shift|Use /);
  assert.equal('action' in d, false);
  const html = paceCardHtml({ pace: d }, NOW);
  assert.match(html, /New sessions going to Stavro/); assert.doesNotMatch(html, /Shift to|Use Stavro/);
  // no routing (one account, a pin, an older runner): nothing shown
  assert.equal(paceSummary(accts(), null, NOW, al).status, null);
  assert.equal(paceSummary(accts(), null, NOW, al, { next: null, accounts: [{ name: 'stavro' }] }).status, null);
  assert.equal(paceSummary(accts(), null, NOW, al, { accounts: [{ name: 'stavro', urgency: 3.2 }, { name: 'work', urgency: 0.4 }] }).status, null, 'an older runner: not guessed');
  // behind verdict does not turn into "Use X" either
  const r = paceSummary([acct('work', 0.1, 84), acct('stavro', 0.1, 30)], null, NOW, al, { next: 'stavro', accounts: [] });
  assert.equal(r.verdict, 'ramp'); assert.equal(r.status, 'New sessions going to Stavro (resets in 30h)');
});

test('an account the forecast could not count is named with the reason, also when nothing is wrong', () => {
  const on = [acct('work', 0.58, 84), acct('stavro', 0.58, 84)];
  const s = paceSummary(on, { warn: false, text: null, uncounted: [{ name: 'stavro', why: 'no token on any connected machine' }] }, NOW, al);
  assert.equal(s.uncounted, 'Not counted: Stavro (no token on any connected machine)');
  assert.match(paceCardHtml({ pace: s }, NOW), /Not counted: Stavro \(no token on any connected machine\)/);
  assert.equal(paceSummary(on, { warn: false, text: null, uncounted: [] }, NOW, al).uncounted, null);
  // Already named by the "no data" line: not said twice.
  const nd = paceSummary([on[0], acct('stavro', null, 84, { limits: null, as_of: null })], { warn: false, text: null, uncounted: [{ name: 'stavro', why: 'no reading yet' }] }, NOW, al);
  assert.equal(nd.verdict, 'nodata'); assert.match(nd.line, /Stavro/); assert.equal(nd.uncounted, null);
});

test("allowances: the runner's own shape is read; a default among them is an estimate", () => {
  const sent = (source) => ({ ref: 'work', accounts: [{ name: 'work', allowance: 1, source: 'measured' }, { name: 'stavro', allowance: 1.8, source }] });
  assert.deepEqual(allowancesOf([null, sent('measured')]), { weights: { work: 1, stavro: 1.8 }, estimated: false });
  assert.equal(allowancesOf([sent('default')]).estimated, true);
});

test('bar widths follow allowance (work 1 : stavro 2 : personal 2)', () => {
  const s = paceSummary([acct('personal', 0.5, 84), acct('stavro', 0.5, 84), acct('work', 0.5, 84)], null, NOW, al);
  assert.deepEqual(s.accounts.map((a) => a.width), [1, 1, 0.5]);
  const html = paceCardHtml({ pace: s }, NOW);
  assert.match(html, /width:50%;--p:50%/); assert.match(html, /width:100%;--p:50%/);
});

test('stale, missing or reset-passed data is a visible no data, never a guess', () => {
  assert.equal(paceSummary([], null, NOW).verdict, 'nodata');
  const s = paceSummary([acct('work', 0.5, 84), acct('stavro', 0.5, 84, { stale: true, as_of: NOW - 20 * H })], null, NOW, al);
  assert.equal(s.verdict, 'nodata');
  assert.match(s.line, /^No data: Stavro \(reading is 20h old\)/);
  assert.equal(paceSummary([acct('work', 0.5, -1)], null, NOW).verdict, 'nodata');
  assert.equal(paceSummary([{ name: 'work', as_of: null, stale: true, limits: null }], null, NOW).verdict, 'nodata');
  assert.equal(paceSummary([acct('work', null, 84)], null, NOW).verdict, 'nodata');
});

test('allowancesOf: absent -> defaults estimated; measured numbers and objects; default flag', () => {
  assert.equal(allowancesOf([null, undefined]).estimated, true);
  assert.deepEqual(allowancesOf([{ work: 1, stavro: 2.6 }]), { weights: { work: 1, stavro: 2.6 }, estimated: false });
  const m = allowancesOf([[{ name: 'work', value: 1, samples: 9 }, { name: 'stavro', value: 2, default: true }]]);
  assert.equal(m.estimated, true);
  assert.equal(m.weights.stavro, 2);
  assert.equal(allowancesOf([{ work: { allowance: 1 }, stavro: 'junk' }]).weights.stavro, undefined);
});

test('card and chip render; no data is shown as a fault', () => {
  const ok = paceSummary([acct('work', 0.2, 84), acct('stavro', 0.2, 84)], null, NOW, al);
  const html = paceCardHtml({ pace: ok }, NOW);
  assert.match(html, /Ramp up/); assert.match(html, /class="pcrow cool"/); assert.match(html, /34%/); assert.match(html, /--m:58%/);
  assert.match(paceChipHtml({ pace: ok }), /% of pace/);
  const bad = paceSummary([acct('work', 0.5, 84, { stale: true, as_of: NOW - 20 * H })], null, NOW, al);
  assert.match(paceCardHtml({ pace: bad }, NOW), /No data/);
  assert.match(paceCardHtml({ pace: bad }, NOW), /no data: reading is 20h old/);
  assert.equal(paceCardHtml({}, NOW), '');
  assert.ok(WEEK_MS > 0);
});

test('a full weekly reading stays valid until its own reset, however old', () => {
  const p = acct('personal', 1, 30, { stale: true, as_of: NOW - 40 * H });
  const a = paceAccount(p, NOW);
  assert.ok(a.ok && a.full && a.used === 1 && a.age_ms === null);
  const s = paceSummary([acct('work', 0.55, 84), p], null, NOW, al);
  assert.notEqual(s.verdict, 'nodata');
  const html = paceCardHtml({ pace: s }, NOW);
  assert.match(html, /Personal <small>100%<\/small>[\s\S]*30h/); assert.match(html, /--p:100%/);
  // after its reset the old reading is no longer valid
  assert.equal(paceAccount(acct('personal', 1, -1, { stale: true, as_of: NOW - 40 * H }), NOW).ok, false);
});

test('an old reading from the current window is used under 12h, labelled; older is no data', () => {
  const a = paceAccount(acct('work', 0.55, 84, { stale: true, as_of: NOW - 5 * H }), NOW);
  assert.ok(a.ok); assert.equal(a.age_ms, 5 * H);
  assert.match(paceCardHtml({ pace: paceSummary([acct('work', 0.55, 84, { stale: true, as_of: NOW - 5 * H })], null, NOW, al) }, NOW), /\(5h old\)/);
  assert.equal(paceAccount(acct('work', 0.55, 84, { stale: true, as_of: NOW - 13 * H }), NOW).ok, false);
  // a fresh reading shows no age
  assert.equal(paceAccount(acct('work', 0.55, 84), NOW).age_ms, null);
});

test('the pace card shows the same weekly % as the account cards: a 98% reading is "98%", not "100%"', () => {
  const s = paceSummary([acct('stavro', 0.98, 30)], null, NOW, al);
  assert.ok(s.accounts[0].full); // counts as full for staleness...
  const html = paceCardHtml({ pace: s }, NOW);
  assert.match(html, /Stavro <small>98%<\/small>/); // ...but is shown as read
  assert.doesNotMatch(html, /<small>100%<\/small>/);
});
