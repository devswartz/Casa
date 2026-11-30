/*
 * Notivelo: app-store reviewer accounts are not people using the app.
 *
 * Prod has accounts that exist only so App Review and the ChatGPT app review
 * can sign in. They are left out of every count, the people list, the
 * activity strips and the weekday × hour chart, and the page says how many
 * were left out. The property defended here is that the exclusion happens
 * before anything is counted — the exporter's own aggregates
 * (notivelo_users_total, notivelo_active_users) still include the reviewers,
 * so no number may come from them.
 *
 * Every person's name is invented; the two reviewer labels are generic
 * account names, not people. The repo is public.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildUsers, EXCLUDED_USERS, excludedNote, faultsOf, isExcludedUser } from '../dist/apps.js';
import { appDetailHtml } from '../web/assets/apps-view.js';

const TZ = 'America/Chicago';
// 2026-06-10 18:00 UTC = 13:00 in Chicago (CDT), a Wednesday.
const NOW = Date.UTC(2026, 5, 10, 18, 0, 0) / 1000;
const M = 60;
const H = 3600;
const D = 86400;

const s = (metric, v) => ({ metric, value: [NOW, String(v)] });
const prod = (extra, v) => s({ env: 'prod', ...extra }, v);
const who = (user, v) => prod({ user, email: `${user.split(' ')[0].toLowerCase()}@example.com` }, v);
const held = (values, step = 300) => values.flatMap((v) => [{ t: v, v }, { t: v + step, v }]);
const series = (user, values) => ({ metric: { env: 'prod', user }, points: held(values) });

const REAL = ['Ada Example', 'Grace Example', 'Linus Example'];
const REVIEWERS = ['App Review', 'ChatGPT Review'];
const PER_USER = ['created', 'lastActive', 'events7d', 'history', 'lastSeen', 'seenHistory'];

/**
 * Three invented people (presence 2 / 3 / 3, as in apps-lastseen) plus both
 * reviewer accounts, which are active TODAY, joined THIS WEEK and busy in the
 * history — so if they leaked anywhere, some number would move. The exporter
 * aggregates are what a real exporter publishes: they include the reviewers.
 */
function input(over = {}) {
  return {
    now: NOW, tz: TZ,
    active: [prod({ window: '1h' }, 3), prod({ window: '24h' }, 3),
             prod({ window: '7d' }, 4), prod({ window: '30d' }, 5)],
    total: [prod({}, 5)],
    created: [who('Ada Example', NOW - 20 * D), who('Grace Example', NOW - 25 * D),
              who('Linus Example', NOW - 26 * D),
              who('App Review', NOW - 2 * D), who('ChatGPT Review', NOW - 3 * D)],
    lastActive: [who('Ada Example', NOW - 2 * H), who('Grace Example', NOW - 4 * D),
                 who('Linus Example', NOW - 12 * D),
                 who('App Review', NOW - 30 * M), who('ChatGPT Review', NOW - 40 * M)],
    events7d: [who('Ada Example', 14), who('Grace Example', 1), who('Linus Example', 0),
               who('App Review', 50), who('ChatGPT Review', 60)],
    collectors: [prod({ collector: 'sqlite' }, 1)],
    history: [
      series('Ada Example', [NOW - 6 * D, NOW - 2 * H]),
      series('Grace Example', [NOW - 4 * D]),
      series('Linus Example', [NOW - 12 * D]),
      series('App Review', [NOW - 2 * D, NOW - D, NOW - 30 * M]),
      series('ChatGPT Review', [NOW - 3 * D, NOW - 40 * M]),
    ],
    lastSeen: [who('Ada Example', NOW - 10 * M), who('Grace Example', NOW - 3 * H),
               who('Linus Example', NOW - 2 * D),
               who('App Review', NOW - 5 * M), who('ChatGPT Review', NOW - 6 * M)],
    seenHistory: [
      series('Ada Example', [NOW - 5 * D, NOW - 5 * D + 900, NOW - 10 * M]),
      series('Grace Example', [NOW - 4 * D, NOW - 3 * H]),
      series('Linus Example', [NOW - 2 * D]),
      series('App Review', [NOW - 5 * D, NOW - D, NOW - 5 * M]),
      series('ChatGPT Review', [NOW - 4 * D, NOW - 6 * M]),
    ],
    ...over,
  };
}

/** The same input with the reviewers removed from every per-user series. */
function withoutReviewers() {
  const i = input({ total: [prod({}, 3)] });
  for (const k of PER_USER) i[k] = i[k].filter((r) => !REVIEWERS.includes(r.metric.user));
  return i;
}

const page = (users) => appDetailHtml({
  key: 'notivelo', title: 'Notivelo', subtitle: 'x', stats: [], charts: [], rows: [],
  notivelo: { users, uptime: { error: 'not under test' }, capacity: { meters: [] }, faults: [], open: false },
});
const heatSum = (u) => u.heat.flat().reduce((a, b) => a + b, 0);

console.log('      synthetic users plus the two reviewer labels · tz ' + TZ);

test('the excluded list is exactly the two reviewer accounts, matched by label', () => {
  assert.deepEqual([...EXCLUDED_USERS], REVIEWERS);
  assert.equal(isExcludedUser('App Review'), true);
  assert.equal(isExcludedUser(' ChatGPT Review '), true, 'the label is trimmed like any display name');
  assert.equal(isExcludedUser('App Reviewer'), false, 'no partial matches');
  assert.equal(isExcludedUser('Ada Example'), false);
  assert.equal(isExcludedUser(undefined), false);
});

test('reviewers present: every count, the list, the strips and the chart leave them out', () => {
  const u = buildUsers(input());
  const clean = buildUsers(withoutReviewers());
  assert.equal(u.error, undefined);
  assert.equal(u.basis, 'seen');
  // Not the exporter's 3 / 4 / 5 and 5 accounts, which count the reviewers.
  assert.deepEqual(u.active, { day: 2, week: 3, month: 3 });
  assert.equal(u.total, 3);
  assert.deepEqual(u.signups, { week: 0, month: 3 }, 'the reviewers joined this week; nobody real did');
  assert.deepEqual(u.people.map((p) => p.name).sort(), REAL);
  assert.equal(u.people.some((p) => p.isNew), false);
  // Identical, field for field, to a world where the reviewers never existed.
  for (const k of ['active', 'total', 'signups', 'people', 'days', 'heat', 'historySince']) {
    assert.deepEqual(u[k], clean[k], k);
  }
  assert.ok(heatSum(u) > 0, 'the chart has real moments in it');
  // The counts agree with the list they sit above.
  assert.equal(u.people.filter((p) => p.when === 'today').length, u.active.day);
  assert.equal(u.people.length, u.total);
  assert.doesNotMatch(JSON.stringify(u.people), /Review/);
});

test('the edit basis leaves them out too, rather than reading the exporter windows', () => {
  const u = buildUsers(input({ lastSeen: [], seenHistory: [] }));
  assert.equal(u.basis, 'edits');
  // The exporter says 3 / 4 / 5; by the real people's edits it is 1 / 2 / 3.
  assert.deepEqual(u.active, { day: 1, week: 2, month: 3 });
  assert.equal(u.total, 3);
  assert.equal(heatSum(u), 4, "Ada's two edits, Grace's one, Linus's one");
  assert.equal(u.excluded, 2);
});

test('the exclusion is visible: a footnote counts the reviewers actually present', () => {
  const u = buildUsers(input());
  assert.equal(u.excluded, 2);
  assert.equal(u.excludedNote, '2 reviewer accounts not counted');
  const html = page(u);
  assert.match(html, /2 reviewer accounts not counted/);
  assert.doesNotMatch(html, /App Review|ChatGPT Review/, 'never by name on the page');

  // Only one present: the note counts one, in the singular.
  const one = input({ total: [prod({}, 4)] });
  for (const k of PER_USER) one[k] = one[k].filter((r) => r.metric.user !== 'ChatGPT Review');
  const u1 = buildUsers(one);
  assert.equal(u1.excluded, 1);
  assert.equal(u1.excludedNote, '1 reviewer account not counted');
  assert.equal(u1.countMismatch, undefined);
});

test('reviewers absent: nothing breaks, no footnote, nothing claimed left out', () => {
  const u = buildUsers(withoutReviewers());
  assert.equal(u.error, undefined);
  assert.equal(u.excluded, 0);
  assert.equal(u.excludedNote, undefined);
  assert.equal(u.countMismatch, undefined);
  assert.deepEqual(u.active, { day: 2, week: 3, month: 3 });
  assert.equal(u.total, 3);
  assert.doesNotMatch(page(u), /reviewer/i);
  assert.equal(excludedNote(0), undefined);
});

test('a reviewer only in the 30-day history is filtered but not reported as left out', () => {
  const i = withoutReviewers();
  i.seenHistory.push(series('App Review', [NOW - D]));
  const u = buildUsers(i);
  assert.equal(u.excluded, 0);
  assert.equal(u.excludedNote, undefined);
  assert.equal(heatSum(u), heatSum(buildUsers(withoutReviewers())));
});

test('only reviewers: an empty list is the right answer, not an exporter fault', () => {
  const i = input({ total: [prod({}, 2)] });
  for (const k of PER_USER) i[k] = i[k].filter((r) => REVIEWERS.includes(r.metric.user));
  const u = buildUsers(i);
  assert.equal(u.error, undefined);
  assert.equal(u.total, 0);
  assert.deepEqual(u.active, { day: 0, week: 0, month: 0 });
  assert.equal(u.excludedNote, '2 reviewer accounts not counted');
  assert.match(page(u), /No accounts yet[\s\S]*2 reviewer accounts not counted/);
});

test("the exporter's total disagreeing with the list is a visible warning, not a silent pick", () => {
  // The exporter counts 7 accounts; 2 are reviewers; only 3 are listed.
  const u = buildUsers(input({ total: [prod({}, 7)] }));
  assert.equal(u.total, 3, 'Accounts is still the list');
  assert.match(u.countMismatch ?? '', /counts 5 accounts \(after reviewers\) but lists 3/);
  const f = faultsOf({
    users: u, uptime: { up: true, local: true, windows: [] }, capacity: { meters: [] },
    health: new Map([['staging', 1]]), containers: [], collectors: [], backupAt: NOW, errors24h: 0, p95: 10, now: NOW,
  });
  assert.ok(f.some((x) => x.state === 'warn' && /lists 3/.test(x.text)));
  assert.equal(buildUsers(input()).countMismatch, undefined, 'agreeing totals raise nothing');
});

test('a failed source is still an error with the reviewers in the data', () => {
  const u = buildUsers(input({ lastSeen: new Error('prometheus 503') }));
  assert.match(u.error ?? '', /did not answer.*503/);
  assert.equal(u.active, undefined);
  assert.equal(u.excludedNote, undefined);
});
