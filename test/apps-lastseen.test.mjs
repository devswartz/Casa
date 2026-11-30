/*
 * Notivelo, round two: people who only read count as active, and the outages
 * a person would have hit are listed.
 *
 * Last seen comes from an exporter gauge that may not exist yet. Its absence is
 * expected and drawn as a note; its query FAILING is an error like any other
 * source, never zeros and never a silent fall back. The outage list is built
 * from the same 5-minute buckets as the availability strip.
 *
 * All names are invented. The repo is public.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  activeCounts, buildUptime, buildUsers, OUTAGE_LIST, OUTAGE_MIN_SEC, outagesOf, SEEN_ABSENT_NOTE,
} from '../dist/apps.js';
import { appDetailHtml } from '../web/assets/apps-view.js';

const TZ = 'America/Chicago';
// 2026-06-10 18:00 UTC = 13:00 in Chicago (CDT), a Wednesday.
const NOW = Date.UTC(2026, 5, 10, 18, 0, 0) / 1000;
const M = 60;
const H = 3600;
const D = 86400;

const s = (metric, v) => ({ metric, value: [NOW, String(v)] });
const prod = (extra, v) => s({ env: 'prod', ...extra }, v);
const who = (user, v) => prod({ user }, v);
/** A gauge read back over a range: each value held for two samples. */
const held = (values, step = 300) => values.flatMap((v) => [{ t: v, v }, { t: v + step, v }]);

/**
 * Three people. By edits: Ada today, Grace this week, Linus this month — and
 * the exporter's own window counts agree (1 / 2 / 3). By presence Grace read
 * something three hours ago and Linus two days ago, so presence says 2 / 3 / 3.
 */
function input(over = {}) {
  return {
    now: NOW, tz: TZ,
    active: [prod({ window: '1h' }, 1), prod({ window: '24h' }, 1),
             prod({ window: '7d' }, 2), prod({ window: '30d' }, 3)],
    total: [prod({}, 3)],
    created: [who('Ada Example', NOW - 20 * D), who('Grace Example', NOW - 25 * D),
              who('Linus Example', NOW - 26 * D)],
    lastActive: [who('Ada Example', NOW - 2 * H), who('Grace Example', NOW - 4 * D),
                 who('Linus Example', NOW - 12 * D)],
    events7d: [who('Ada Example', 14), who('Grace Example', 1), who('Linus Example', 0)],
    collectors: [prod({ collector: 'sqlite' }, 1)],
    history: [
      { metric: { env: 'prod', user: 'Ada Example' }, points: held([NOW - 6 * D, NOW - 2 * H]) },
      { metric: { env: 'prod', user: 'Grace Example' }, points: held([NOW - 4 * D]) },
      { metric: { env: 'prod', user: 'Linus Example' }, points: held([NOW - 12 * D]) },
    ],
    lastSeen: [who('Ada Example', NOW - 10 * M), who('Grace Example', NOW - 3 * H),
               who('Linus Example', NOW - 2 * D)],
    // The exporter began publishing last seen five days ago.
    seenHistory: [
      { metric: { env: 'prod', user: 'Ada Example' },
        points: held([NOW - 5 * D, NOW - 5 * D + 900, NOW - 10 * M]) },
      { metric: { env: 'prod', user: 'Grace Example' }, points: held([NOW - 4 * D, NOW - 3 * H]) },
      { metric: { env: 'prod', user: 'Linus Example' }, points: held([NOW - 2 * D]) },
    ],
    ...over,
  };
}

const page = (users, uptime = buildUptime(uptimeInput())) => appDetailHtml({
  key: 'notivelo', title: 'Notivelo', subtitle: 'x', stats: [], charts: [], rows: [],
  notivelo: { users, uptime, capacity: { meters: [] }, faults: [], open: false },
});

console.log('      synthetic users and probes only · tz ' + TZ);

// ------------------------------------------------------------ last seen ---

test('last seen present: readers count, and the counts are computed from the list', () => {
  const u = buildUsers(input());
  assert.equal(u.error, undefined);
  assert.equal(u.basis, 'seen');
  assert.equal(u.seenNote, undefined);
  // Not the exporter's edit-based 1/2/3: Grace read today, Linus this week.
  assert.deepEqual(u.active, { day: 2, week: 3, month: 3 });
  assert.deepEqual(u.people.map((p) => p.when), ['today', 'today', 'week']);
  assert.equal(u.people.filter((p) => p.when === 'today').length, u.active.day, 'today count = today group');
  assert.equal(u.people.filter((p) => ['today', 'week'].includes(p.when)).length, u.active.week);
  assert.deepEqual(u.people.map((p) => p.name), ['Ada Example', 'Grace Example', 'Linus Example']);
  assert.equal(u.people[0].last, 'seen 10 min ago');
  assert.equal(u.people[1].last, 'seen 3h ago');
  assert.match(u.people[1].sub, /^last edit 4d ago · 1 edit this week · joined /);
  assert.match(u.people[2].sub, /last edit 12d ago · 0 edits this week/);
});

test('last seen present: strips and the weekday chart are presence, edits only before it began', () => {
  const u = buildUsers(input());
  // Ada: edit 6d ago (before last seen began: kept), edit 2h ago (after: left to
  // presence), presence 5d ago twice and 10 min ago.
  assert.deepEqual(u.people[0].days.slice(-7), [1, 2, 0, 0, 0, 0, 1]);
  // Grace: her edit 4d ago is after last seen began, so only presence counts.
  assert.deepEqual(u.people[1].days.slice(-5), [1, 0, 0, 0, 1]);
  // Linus: his edit 12d ago predates last seen; presence 2d ago.
  assert.equal(u.people[2].days.reduce((a, b) => a + b, 0), 2);
  assert.equal(u.heat.flat().reduce((a, b) => a + b, 0), 4 + 2 + 2);
});

test('last seen absent: the edit basis, exactly as before, with a visible note', () => {
  const u = buildUsers(input({ lastSeen: [], seenHistory: [] }));
  assert.equal(u.error, undefined);
  assert.equal(u.basis, 'edits');
  assert.equal(u.seenNote, SEEN_ABSENT_NOTE);
  assert.deepEqual(u.active, { day: 1, week: 2, month: 3 }, "the exporter's windows");
  assert.deepEqual(u.people.map((p) => p.when), ['today', 'week', 'month']);
  assert.equal(u.people[0].last, '2h ago');
  assert.doesNotMatch(u.people[0].sub, /last edit/);
  assert.equal(u.heat.flat().reduce((a, b) => a + b, 0), 4, 'edits only');
  // Omitting the inputs entirely is the same as an empty answer.
  const { lastSeen, seenHistory, ...rest } = input();
  assert.equal(buildUsers(rest).basis, 'edits');

  const html = page(u);
  assert.match(html, /class="nnote">Readers aren(&#39;|')t counted yet/);
  assert.match(html, /active = created or edited something/);
  assert.match(html, /When people edit/);
  assert.doesNotMatch(html, /nerr/, 'a note, not a red fault');
});

test('last seen partial: a person without it counts by their edits', () => {
  const u = buildUsers(input({
    // Linus has no last seen; Grace's is OLDER than her last edit.
    lastSeen: [who('Ada Example', NOW - 10 * M), who('Grace Example', NOW - 9 * D)],
    seenHistory: [{ metric: { env: 'prod', user: 'Ada Example' }, points: held([NOW - 10 * M]) }],
  }));
  assert.equal(u.basis, 'seen');
  const by = Object.fromEntries(u.people.map((p) => [p.name, p]));
  assert.equal(by['Grace Example'].last, 'seen 4d ago', 'max(last_seen, last_active)');
  assert.equal(by['Grace Example'].when, 'week');
  assert.equal(by['Linus Example'].last, 'seen 12d ago');
  assert.equal(by['Linus Example'].when, 'month');
  assert.deepEqual(u.active, { day: 1, week: 2, month: 3 });
  // Linus has no presence history, so his edit is what his strip shows.
  assert.equal(by['Linus Example'].days.reduce((a, b) => a + b, 0), 1);
});

test('last seen query failing is the error path, never zeros and never a quiet fallback', () => {
  const u = buildUsers(input({ lastSeen: new Error('prometheus 503') }));
  assert.match(u.error, /did not answer.*503/);
  assert.equal(u.active, undefined);
  assert.equal(u.people, undefined);
  assert.equal(u.seenNote, undefined, 'not dressed up as "not shipped yet"');
  const html = page(u);
  assert.match(html, /User data unavailable/);
  assert.doesNotMatch(html, /nnote/);
});

test('last seen history failing keeps counts and names and says so', () => {
  const u = buildUsers(input({ seenHistory: new Error('prometheus timeout') }));
  assert.equal(u.error, undefined);
  assert.deepEqual(u.active, { day: 2, week: 3, month: 3 });
  assert.match(u.historyError, /timeout/);
  assert.ok(u.people.every((p) => p.days === null));
});

test('on the seen basis the exporter windows are not required', () => {
  const u = buildUsers(input({ active: [] }));
  assert.equal(u.error, undefined);
  assert.deepEqual(u.active, { day: 2, week: 3, month: 3 });
  assert.ok(buildUsers(input({ active: [], lastSeen: [] })).error, 'but they are on the edit basis');
});

test('view: the seen basis draws presence wording and no note', () => {
  const html = page(buildUsers(input()));
  assert.match(html, /active = opened the app/);
  assert.match(html, /seen 10 min ago/);
  assert.match(html, /When people use it/);
  assert.match(html, / visits?"/);
  assert.doesNotMatch(html, /nnote/);
});

test('activeCounts: windows are strict and unknowns never count', () => {
  assert.deepEqual(activeCounts([NOW - 10, NOW - D, NOW - 7 * D + 1, undefined], NOW),
    { day: 1, week: 3, month: 3 });
});

// -------------------------------------------------------------- outages ---

/** 30 days of perfect 5-minute buckets ending at NOW, then `edit` applied. */
function buckets(edit = () => {}) {
  const pts = [];
  for (let t = NOW - 30 * D + 300; t <= NOW; t += 300) pts.push({ t, v: 1 });
  edit(pts);
  return pts;
}
const at = (pts, agoSec) => pts.findIndex((p) => p.t === NOW - agoSec);
const set = (pts, agoSec, vals) => {
  const k = at(pts, agoSec);
  assert.ok(k >= 0, `no bucket ${agoSec}s ago`);
  vals.forEach((v, j) => { pts[k + j].v = v; });
};
const healthy = (pts) => pts.map((p) => ({ t: p.t, v: 1 }));

function uptimeInput(fine, localFine) {
  const pts = fine instanceof Error ? [] : fine ?? buckets();
  return {
    now: NOW, tz: TZ,
    probe: [s({ probe: 'public' }, 1)], local: [prod({}, 1)], local24: [prod({}, 1)],
    ratios: [[s({}, 1)], [s({}, 1)], [s({}, 1)]],
    fine: fine instanceof Error ? fine : [{ metric: {}, points: pts }],
    localFine: localFine instanceof Error ? localFine : [{ metric: {}, points: localFine ?? healthy(pts) }],
  };
}

test('outages: adjacent failing buckets merge into one, intermittent or not', () => {
  // The shape of a real one: half, out, one check lost, one lost, out, half.
  const pts = buckets((p) => set(p, 2 * D, [0.5, 0, 0.9, 0.9, 0, 0.5]));
  const { list, blips } = outagesOf(pts, healthy(pts), NOW, TZ);
  assert.equal(list.length, 1);
  assert.equal(blips, 0);
  assert.equal(list[0].duration, '16m');
  assert.equal(list[0].cause, 'tunnel');
  assert.equal(list[0].ongoing, false);
  // Starts half a bucket before the first failing bucket's end.
  assert.equal(list[0].start, NOW - 2 * D - 150);
  assert.equal(list[0].when, 'Mon, Jun 8, 12:57 PM');
});

test('outages: one or two lost checks are blips, not outages', () => {
  const pts = buckets((p) => {
    set(p, 5 * D, [0.9]);          // one failed check
    set(p, 4 * D, [0.8]);          // two
    set(p, 3 * D, [0.9, 0.9]);     // two, straddling buckets
    set(p, 1 * D, [0.7]);          // three: an outage
  });
  const { list, blips } = outagesOf(pts, healthy(pts), NOW, TZ);
  assert.equal(blips, 3);
  assert.equal(list.length, 1);
  assert.equal(list[0].duration, '1m');
  assert.ok(OUTAGE_MIN_SEC > 60 && OUTAGE_MIN_SEC < 90);
});

test('outages: the app going down too is named as the app', () => {
  const pts = buckets((p) => set(p, 3 * H, [0, 0]));
  const local = healthy(pts);
  local[at(local, 3 * H) + 1].v = 0.4;
  assert.equal(outagesOf(pts, local, NOW, TZ).list[0].cause, 'app');
  // No health data at that time: unknown, not "tunnel".
  const gap = healthy(pts).filter((p) => p.t !== NOW - 3 * H);
  assert.equal(outagesOf(pts, gap, NOW, TZ).list[0].cause, 'unknown');
  assert.equal(outagesOf(pts, null, NOW, TZ).list[0].cause, 'unknown');
});

test('outages: a flapping tunnel is one outage across one clean bucket, two outages across two', () => {
  const one = buckets((p) => set(p, 8 * H, [0, 0.5, 1, 0.5, 0]));
  const r1 = outagesOf(one, healthy(one), NOW, TZ).list;
  assert.equal(r1.length, 1);
  assert.equal(r1[0].duration, '15m', 'failed time only, not the clean bucket');
  assert.equal(r1[0].span, 'over 25m');
  const two = buckets((p) => set(p, 8 * H, [0, 0.5, 1, 1, 0.5, 0]));
  assert.equal(outagesOf(two, healthy(two), NOW, TZ).list.length, 2);
  // Bridging never promotes blips: two lone lost checks either side stay blips.
  const blips = buckets((p) => set(p, 8 * H, [0.9, 1, 0.9]));
  assert.deepEqual(outagesOf(blips, healthy(blips), NOW, TZ), { list: [], blips: 1 });
});

test('outages: a gap in the probe data ends a run instead of bridging it', () => {
  const pts = buckets((p) => set(p, 6 * H, [0, 0, 0])).filter((p) => p.t !== NOW - 6 * H + 300);
  assert.equal(outagesOf(pts, healthy(pts), NOW, TZ).list.length, 2);
});

test('outages: newest first, capped, with the rest counted', () => {
  const pts = buckets((p) => { for (let k = 1; k <= OUTAGE_LIST + 2; k += 1) set(p, k * D, [0]); });
  const u = buildUptime(uptimeInput(pts));
  assert.equal(u.outages.length, OUTAGE_LIST);
  assert.equal(u.outagesMore, 2);
  assert.ok(u.outages.every((o, k) => k === 0 || o.start < u.outages[k - 1].start));
  assert.equal(u.outages[0].start, NOW - D - 300);
  const html = page({ error: 'x' }, u);
  assert.match(html, /2 earlier outages not shown/);
  assert.equal((html.match(/class="nout warn"/g) || []).length, OUTAGE_LIST);
});

test('outages: an ongoing one is flagged, and the summary says so', () => {
  const pts = buckets((p) => set(p, 600, [0, 0, 0]));
  const u = buildUptime(uptimeInput(pts));
  assert.equal(u.outages[0].ongoing, true);
  assert.equal(u.lastOutage, 'Outage ongoing since 15 min');
});

test('outages: none in the data reads "No outages since", with blips counted', () => {
  const pts = buckets((p) => set(p, 2 * D, [0.9]));
  const u = buildUptime(uptimeInput(pts));
  assert.deepEqual(u.outages, []);
  assert.equal(u.blips, 1);
  assert.equal(u.lastOutage, null, 'a blip is not the last outage');
  const html = page({ error: 'x' }, u);
  assert.match(html, /No outages since May 11/);
  assert.match(html, /1 brief blip not listed/);
  assert.match(html, /No outage in 30 days/);
});

test('outages: missing probe data stays the error state, never "No outages"', () => {
  const u = buildUptime({ ...uptimeInput(), probe: [] });
  assert.ok(u.error);
  assert.equal(u.outages, undefined);
  const e = buildUptime(uptimeInput(new Error('prometheus 500')));
  assert.match(e.error, /did not answer/);
  for (const html of [page({ error: 'x' }, u), page({ error: 'x' }, e)]) {
    assert.match(html, /Uptime unavailable/);
    assert.doesNotMatch(html, /No outages/);
  }
});

test('outages: app health history failing keeps the list and says the split is missing', () => {
  const pts = buckets((p) => set(p, 3 * H, [0]));
  const u = buildUptime(uptimeInput(pts, new Error('prometheus 503')));
  assert.equal(u.outages.length, 1);
  assert.equal(u.outages[0].cause, 'unknown');
  assert.match(u.outageCauseError, /503/);
  assert.match(page({ error: 'x' }, u), /App-or-tunnel split unavailable/);
});

test('outages: a short history says since when', () => {
  const pts = buckets().filter((p) => p.t > NOW - 10 * D);
  assert.equal(buildUptime(uptimeInput(pts)).outagesSince, 'May 31');
});
