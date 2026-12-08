/*
 * The Usage view and the session meter: missing data is drawn as an error,
 * nothing is labelled as money, external sessions get no buttons, and
 * transcript-derived strings cannot inject markup. Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayTime, accountCardHtml, STALE_MS, chipUsageHtml, curveSvg, forecastWords, heatHtml, meterHtml, popoverUsageRows, runsOutLine, settingsHtml, span, usageHtml, windowView } from '../web/assets/usage-view.js';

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
  assert.match(html, /Fix: Compact or Hand off/);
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

// ----------------------------------------------- the list header's account chips ---
const win = (o) => ({ util: 0.5, as_of: NOW - 60_000, resets: Math.round(NOW / 1000) + 3600, forecast: { tone: 'neutral', judged: true, runout: null, early: -0.1, early_ms: -1 }, ...o });

test('header window: a fresh snapshot shows its number, ungreyed', () => {
  const v = windowView(win({ util: 0.12 }), NOW);
  assert.deepEqual([v.state, v.text, v.stale], ['ok', '12%', false]);
  assert.match(chipUsageHtml({ five_hour: win({ util: 0.12 }), seven_day: win({ util: 0.75 }) }, NOW), /<s>5h<\/s>.*<b>12%<\/b>.*<s>7d<\/s>.*<b>75%<\/b>/);
});

test('header window: older than 15 min greys the number and the popover says how old', () => {
  const old = win({ as_of: NOW - 2 * 3_600_000 });
  assert.equal(STALE_MS, 15 * 60_000);
  assert.equal(windowView(old, NOW).stale, true);
  assert.equal(windowView(win({ as_of: NOW - 14 * 60_000 }), NOW).stale, false);
  assert.match(chipUsageHtml({ five_hour: old, seven_day: old }, NOW), /class="cw neutral stale"/);
  const rows = popoverUsageRows({ five_hour: old, seven_day: old }, NOW);
  assert.deepEqual(rows.map((r) => r[0]), ['5-hour', '7-day', 'As of']);
  assert.match(rows[2][1], /class="cstale">2 h ago/);
  assert.match(rows[0][1], /cpv neutral stale/);
});

test('header window: a reset that has passed shows "—", never the old number, and no colour', () => {
  const passed = win({ util: 0.95, resets: Math.round(NOW / 1000) - 60, forecast: { tone: 'red', judged: true } });
  const v = windowView(passed, NOW);
  assert.deepEqual([v.state, v.text, v.tone], ['reset', '—', 'neutral']);
  const html = chipUsageHtml({ five_hour: passed, seven_day: passed }, NOW);
  assert.doesNotMatch(html, /95%|red|ubar/);
  assert.match(forecastWords(passed, NOW), /^reset at .*no snapshot since/);
});

test('header window: never seen is "—", never 0%', () => {
  const never = { util: null, as_of: null, resets: null, forecast: null, error: 'no utilization snapshot yet' };
  assert.equal(windowView(never, NOW).text, '—');
  assert.equal(windowView(undefined, NOW).text, '—');
  const html = chipUsageHtml({ five_hour: never, seven_day: never }, NOW);
  assert.doesNotMatch(html, /0%/);
  assert.equal((html.match(/<b>—<\/b>/g) || []).length, 2);
  assert.match(forecastWords(never, NOW), /no snapshot yet/);
  assert.equal(popoverUsageRows({ five_hour: never, seven_day: never }, NOW).length, 2, 'no "As of" row without a snapshot');
});

test('header window: the colour is the server forecast; neutral, amber and red, with words', () => {
  for (const tone of ['neutral', 'amber', 'red']) {
    assert.equal(windowView(win({ forecast: { tone, judged: true } }), NOW).tone, tone);
    assert.match(chipUsageHtml({ five_hour: win({ forecast: { tone, judged: true } }) }, NOW), new RegExp(`class="cw ${tone}"`));
  }
  const ahead = win({ forecast: { tone: 'red', judged: true, runout: NOW + 3_600_000, early: 0.4, early_ms: 38 * 3_600_000 } });
  assert.match(forecastWords(ahead, NOW), /^On pace to run out .+, about 1 day 14 h before reset$/);
  assert.equal(forecastWords(win(), NOW), 'On pace to last until reset');
  assert.equal(forecastWords(win({ forecast: { tone: 'neutral', judged: false, why: 'too early in the window to forecast' } }), NOW), 'too early in the window to forecast');
  assert.equal(span(200 * 60_000), '3 h 20 min');
  assert.equal(span(40 * 60_000), '40 min');
});

test('header window: the account chip passes its own stale threshold (30 min), not the 15-min default', () => {
  const w = win({ as_of: NOW - 20 * 60_000 });
  assert.equal(windowView(w, NOW).stale, true);
  assert.equal(windowView(w, NOW, 30 * 60_000).stale, false);
  assert.doesNotMatch(chipUsageHtml({ five_hour: w, seven_day: w }, NOW, 30 * 60_000), /stale/);
});

// ---- the desktop sidebar's usage block ----
import { sideUsageHtml } from '../web/assets/usage-view.js';
{
  const win = (util, extra = {}) => ({ util, as_of: NOW - 60_000, resets: NOW / 1000 + 86_400, ...extra });
  const ov = {
    accounts: [
      { name: 'personal', online: true, as_of: NOW - 60_000, limits: { five_hour: win(0.31, { forecast: { tone: 'neutral', judged: true, early: 0 } }), seven_day: win(0.8, { forecast: { tone: 'red', judged: true, early: 3, runout: NOW + 3_600_000 } }) } },
      { name: 'work', online: true, as_of: null, limits: { five_hour: null, seven_day: null } },
    ],
  };

  test('SIDEBAR block: one clickable block, an entry per account with bars, % and the warning line', () => {
    const html = sideUsageHtml(ov, NOW);
    assert.match(html, /class="sidehub" data-usage role="button"/);
    assert.match(html, /<h4><i><\/i>Personal(?:<span class="upace[^>]*>[^<]*<\/span>)?<\/h4>/);
    assert.match(html, /<h4><i><\/i>Work(?:<span class="upace[^>]*>[^<]*<\/span>)?<\/h4>/);
    assert.match(html, /uhbar[^"]*"><span>5h<\/span><u style="--p:31%"><\/u><b>31%<\/b>/);
    assert.match(html, /uhbar bad"><span>7d<\/span><u style="--p:80%"><\/u><b>80%<\/b>/, 'same red threshold as the cards');
    assert.match(html, /<p class="w">Runs out /);
    assert.match(html, /<b>—<\/b>/, 'a missing value is a dash');
    assert.match(html, /No reading yet/);
  });

  test('SIDEBAR block: hidden when Claude is not available, a visible error when there is nothing to show', () => {
    assert.equal(sideUsageHtml(ov, NOW, false), '');
    assert.match(sideUsageHtml(null, NOW), /Usage unavailable/);
    assert.match(sideUsageHtml({ accounts: [] }, NOW), /Usage unavailable/);
  });

  test('SIDEBAR block: a stale reading is dated and not passed off as current; names are escaped', () => {
    const html = sideUsageHtml({ account_stale_ms: 1000, accounts: [{ name: '<b>x', online: false, as_of: NOW - 3_600_000, limits: { five_hour: win(0.2), seven_day: win(0.2) } }] }, NOW);
    assert.match(html, /Last reading 1h ago/);
    assert.match(html, /stale/);
    assert.doesNotMatch(html, /<b>x/);
  });
}

// ---- weekly pace factor ----
import { paceFactor, accountUsageCardsHtml } from '../web/assets/usage-view.js';
{
  const wk = 7 * 86_400_000;
  // an account `el` of the way through its week, with the router's pace `p`
  const acct = (el, p, word = 'ahead') => ({ name: 'personal', online: true, as_of: NOW - 60_000, machines: [], pace: p == null ? null : { pace: p, word },
    limits: { five_hour: { util: 0.2, as_of: NOW - 60_000, resets: NOW / 1000 + 3600 }, seven_day: { util: 0.5, as_of: NOW - 60_000, resets: (NOW + (1 - el) * wk) / 1000 } } });

  test('PACE factor: the router number with one decimal; neutral to 1.15, amber above (the "ahead" line), red from 1.3', () => {
    assert.deepEqual(paceFactor(acct(0.5, 1.1), NOW), { text: '×1.1', tone: 'neutral', value: 1.1 });
    assert.equal(paceFactor(acct(0.5, 0.9, 'behind'), NOW).tone, 'neutral');
    assert.equal(paceFactor(acct(0.5, 1.15), NOW).tone, 'neutral');
    assert.equal(paceFactor(acct(0.5, 1.2), NOW).tone, 'amber');
    assert.equal(paceFactor(acct(0.5, 1.3), NOW).tone, 'amber');
    assert.equal(paceFactor(acct(0.5, 1.45), NOW).tone, 'red');
  });

  test('PACE factor: "—" early in the week, with no reset, or with no server pace', () => {
    assert.equal(paceFactor(acct(0.03, 9), NOW).text, '—');
    assert.equal(paceFactor(acct(0.05, 1.1), NOW).text, '×1.1');
    const noReset = acct(0.5, 1.1); noReset.limits.seven_day.resets = null;
    assert.equal(paceFactor(noReset, NOW).text, '—');
    assert.equal(paceFactor(acct(0.5, null), NOW).text, '—');
    assert.equal(paceFactor({}, NOW).value, null);
  });

  test('PACE factor: shown on the account title row (sidebar and card), not on the bars, and in the pace line, from the same number as the words', () => {
    const ov = { accounts: [acct(0.5, 1.26)] };
    const side = sideUsageHtml(ov, NOW);
    assert.match(side, /<h4>.*class="upace amber"[^>]*>×1\.3<\/span><\/h4>/s);
    assert.equal((side.match(/class="upace [a-z]+"/g) || []).length, 1);
    assert.doesNotMatch(side, /<div class="uhbar[^>]*>(?:(?!<\/div>).)*upace/s, 'not on a bar row');
    const card = accountUsageCardsHtml(ov, NOW);
    assert.match(card, /<h4>.*class="upace amber"[^>]*>×1\.3<\/span><\/h4>/s);
    assert.doesNotMatch(card, /<div class="uhbar[^>]*>(?:(?!<\/div>).)*upace/s, 'not on a bar row');
    assert.match(card, /Ahead of its week · 1\.3/);
    const young = sideUsageHtml({ accounts: [acct(0.02, 9)] }, NOW);
    assert.match(young, /class="upace neutral"[^>]*>—<\/span>/);
    assert.doesNotMatch(accountUsageCardsHtml({ accounts: [acct(0.02, 9)] }, NOW), /Ahead of its week ·/);
  });
}

// ---- a plan with no 5-hour window (personal on Ultra since 2026-12-07) ----
{
  const wk = 7 * 86_400_000;
  const absent = { util: null, as_of: null, resets: null, per_hour: null, eta: null, limited_by: null, error: null, forecast: null, absent: true };
  const seven = { util: 0.3, as_of: NOW - 60_000, resets: (NOW + 0.5 * wk) / 1000, per_hour: 0.01, forecast: { tone: 'neutral', judged: true, early: 0 } };
  const ultra = { name: 'personal', online: true, as_of: NOW - 60_000, machines: [], problems: [], pace: { pace: 0.6, word: 'behind' }, limits: { five_hour: absent, seven_day: seven } };
  const work = { name: 'work', online: true, as_of: NOW - 60_000, machines: [], problems: [], pace: { pace: 1, word: 'on pace' },
    limits: { five_hour: { util: 0.2, as_of: NOW - 60_000, resets: NOW / 1000 + 3600 }, seven_day: { util: 0.5, as_of: NOW - 60_000, resets: (NOW + 0.5 * wk) / 1000 } } };
  const rows = (html, name) => html.split('<h4><i></i>').find((x) => x.startsWith(name)) ?? '';

  test('NO 5-HOUR WINDOW: the sidebar and the Claude usage cards hide the 5h row, never a "—"; work keeps its own', () => {
    const ov = { accounts: [ultra, work] };
    for (const html of [sideUsageHtml(ov, NOW), accountUsageCardsHtml(ov, NOW)]) {
      const p = rows(html, 'Personal');
      assert.doesNotMatch(p, /<span>5h<\/span>/, 'no 5h row for personal');
      assert.doesNotMatch(p, /<b>—<\/b>/, 'and no dash');
      assert.match(p, /<span>7d<\/span><u style="--p:30%"><\/u><b>30%<\/b>/);
      assert.doesNotMatch(p, /Runs out|Needs a look|No reading yet/, 'no forecast or fault from the missing window');
      assert.match(rows(html, 'Work'), /<span>5h<\/span><u style="--p:20%"><\/u><b>20%<\/b>/);
    }
    // The pace factor comes from its week alone.
    assert.deepEqual(paceFactor(ultra, NOW), { text: '×0.6', tone: 'neutral', value: 0.6 });
    assert.match(accountUsageCardsHtml({ accounts: [ultra] }, NOW), /Behind its week · 0\.6/);
  });

  test('NO 5-HOUR WINDOW: chips, popover, forecast and the Usage page leave it out; a never-seen 5h window is still a dash', () => {
    assert.equal(windowView(absent, NOW).state, 'absent');
    assert.equal(forecastWords(absent, NOW), '');
    assert.equal(runsOutLine(absent, NOW), '');
    const chip = chipUsageHtml(ultra.limits, NOW);
    assert.doesNotMatch(chip, /5h/);
    assert.match(chip, /<s>7d<\/s>/);
    assert.deepEqual(popoverUsageRows(ultra.limits, NOW).map((r) => r[0]), ['7-day', 'As of']);
    const page = usageHtml({ ...empty, problems: [], accounts: [{ account: 'personal', machines: ['CT105'], online: true, five_hour: absent, seven_day: seven, weighted_today: 0, weighted_week: 0, weighted_last_hour: 0, efficiency: { score: null } }] }, NOW);
    assert.doesNotMatch(page, /5-hour/);
    assert.match(page, /7-day/);
    // No reading at all (not absent): still "—", visibly.
    assert.match(sideUsageHtml({ accounts: [{ ...ultra, limits: { five_hour: null, seven_day: seven } }] }, NOW), /<span>5h<\/span><u style="--p:0%"><\/u><b>—<\/b>/);
  });
}

// ---- every reset label names its day ----
test('reset labels: a future instant always carries Today / Tomorrow / weekday; past "as of" keeps the short form', () => {
  const base = new Date(2026, 11, 8, 15, 30).getTime();            // local Tue 15:30
  const at = (days, h, m = 0) => new Date(2026, 11, 8 + days, h, m).getTime();
  assert.match(dayTime(at(0, 18), base), /^Today 6:00\sPM$/);
  assert.match(dayTime(at(1, 4), base), /^Tomorrow 4:00\sAM$/);
  assert.match(dayTime(at(3, 4), base), /^Fri 4:00\sAM$/);
  assert.match(dayTime(at(10, 4), base), /^\w{3},? \w{3} \d+,? 4:00\sAM$|^\w{3} \w{3} \d+ 4:00\sAM$/);
  assert.match(dayTime(at(0, 9), base), /^9:00\sAM$/, 'past, today: just the time');
  assert.match(dayTime(at(-1, 9), base), /^Mon 9:00\sAM$/, 'past, other day: weekday');
  const w = (resets) => ({ util: 0.5, as_of: base - 60_000, resets: resets / 1000, forecast: { tone: 'neutral', judged: false, why: 'x' } });
  assert.match(popoverUsageRows({ seven_day: w(at(1, 4)) }, base).find((r) => r[0] === '7-day')[1], /resets Tomorrow 4:00/);
  assert.match(popoverUsageRows({ seven_day: w(at(0, 20)) }, base).find((r) => r[0] === '7-day')[1], /resets Today 8:00/);
  const card = accountCardHtml({ account: 'personal', machines: [], online: true, five_hour: null, seven_day: { ...w(at(1, 4)), per_hour: 0.01 } }, base);
  assert.match(card, /resets Tomorrow 4:00/, 'the Usage page card too (it used to print the bare time up to a week away)');
  assert.doesNotMatch(card, /resets 4:00/);
});
