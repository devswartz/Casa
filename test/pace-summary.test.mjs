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

test('combined: allowance-weighted, each against its own week', () => {
  const s = paceSummary([acct('work', 0.9, 84), acct('stavro', 0.1, 84), acct('personal', 0.1, 24)], null, NOW, al);
  assert.equal(s.verdict, 'ramp');
  assert.match(s.line, /^Behind pace by \d+%: room to ramp up ~\d+% of the week's total per day/);
  assert.match(s.line, /Work ahead, resets /);
  assert.match(s.line, /Stavro behind/);
});

test('on pace, ease off (ahead or forecast warns)', () => {
  const on = [acct('work', 0.58, 84), acct('stavro', 0.58, 84)];
  assert.equal(paceSummary(on, null, NOW, al).verdict, 'ok');
  assert.equal(paceSummary(on, { warn: true, text: 'x' }, NOW, al).verdict, 'ease');
  const hot = paceSummary([acct('work', 0.95, 84), acct('stavro', 0.95, 84)], null, NOW, al);
  assert.equal(hot.verdict, 'ease');
  assert.match(hot.line, /^Ahead of pace by \d+%: ease off/);
});

test('soon reset with unused allowance is named, not averaged away', () => {
  const s = paceSummary([acct('work', 0.5, 20), acct('stavro', 0.6, 84)], null, NOW, al);
  assert.match(s.line, /Work resets .* with 50% unused: use it now/);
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
  assert.match(html, /Ramp up/); assert.match(html, /class="pcrow cool"/); assert.match(html, /--m:58%/);
  assert.match(paceChipHtml({ pace: ok }), /pts vs pace/);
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
  assert.match(html, /100% used · resets in 30h/); assert.match(html, /--p:100%/);
  // after its reset the old reading is no longer valid
  assert.equal(paceAccount(acct('personal', 1, -1, { stale: true, as_of: NOW - 40 * H }), NOW).ok, false);
});

test('an old reading from the current window is used under 12h, labelled; older is no data', () => {
  const a = paceAccount(acct('work', 0.55, 84, { stale: true, as_of: NOW - 5 * H }), NOW);
  assert.ok(a.ok); assert.equal(a.age_ms, 5 * H);
  assert.match(paceCardHtml({ pace: paceSummary([acct('work', 0.55, 84, { stale: true, as_of: NOW - 5 * H })], null, NOW, al) }, NOW), /\(as of 5h ago\)/);
  assert.equal(paceAccount(acct('work', 0.55, 84, { stale: true, as_of: NOW - 13 * H }), NOW).ok, false);
  // a fresh reading shows no age
  assert.equal(paceAccount(acct('work', 0.55, 84), NOW).age_ms, null);
});
