/*
 * The Notivelo page: who is using it, whether it is up, whether it has room.
 *
 * The property most of these defend is the house rule: a source that did not
 * answer is SHOWN as unavailable, never as a zero. "0 active users" from a
 * dead exporter reads exactly like a quiet week, and the page exists to be
 * believed. So every failure shape — a Prometheus error, an empty answer, a
 * collector reporting itself down — is fed through the real builders and the
 * real view, and the output is checked for the error AND for the absence of
 * the zero that would otherwise stand in for it.
 *
 * All names here are invented. The repo is public and the real ones belong
 * to people who use the app, not to this test suite.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appsAvailableFor, buildCapacity, buildUptime, buildUsers, displayName, faultsOf,
  buildStorage, growthText, heatmap, lastDays, localParts, moments, pct, perDay,
} from '../dist/apps.js';
import { appDetailHtml } from '../web/assets/apps-view.js';

const TZ = 'America/Chicago';
// 2026-06-10 18:00 UTC = 13:00 in Chicago (CDT), a Wednesday.
const NOW = Date.UTC(2026, 5, 10, 18, 0, 0) / 1000;
const H = 3600;
const D = 86400;

const s = (metric, v) => ({ metric, value: [NOW, String(v)] });
const prod = (extra, v) => s({ env: 'prod', ...extra }, v);

function healthyUsersInput() {
  return {
    now: NOW, tz: TZ,
    active: [prod({ window: '1h' }, 1), prod({ window: '24h' }, 1),
             prod({ window: '7d' }, 2), prod({ window: '30d' }, 3)],
    total: [prod({}, 3)],
    created: [prod({ user: 'Ada Example', email: 'ada@example.com' }, NOW - 20 * D),
              prod({ user: 'Grace Example', email: 'grace@example.com' }, NOW - 3 * D),
              prod({ user: 'Linus Example', email: 'linus@example.com' }, NOW - 25 * D)],
    lastActive: [prod({ user: 'Ada Example', email: 'ada@example.com' }, NOW - 2 * H),
                 prod({ user: 'Grace Example', email: 'grace@example.com' }, NOW - 4 * D),
                 prod({ user: 'Linus Example', email: 'linus@example.com' }, NOW - 12 * D)],
    events7d: [prod({ user: 'Ada Example' }, 14), prod({ user: 'Grace Example' }, 1),
               prod({ user: 'Linus Example' }, 0)],
    collectors: [prod({ collector: 'sqlite' }, 1), prod({ collector: 'health' }, 1)],
    history: [
      // Ada edited at three distinct moments, each held for several samples.
      { metric: { env: 'prod', user: 'Ada Example' }, points: [
        { t: NOW - 3 * D, v: NOW - 3 * D }, { t: NOW - 3 * D + 300, v: NOW - 3 * D },
        { t: NOW - D, v: NOW - D }, { t: NOW - 2 * H, v: NOW - 2 * H }, { t: NOW, v: NOW - 2 * H },
      ] },
      { metric: { env: 'prod', user: 'Grace Example' }, points: [
        { t: NOW - 4 * D, v: NOW - 4 * D }, { t: NOW, v: NOW - 4 * D },
      ] },
    ],
  };
}

console.log('      synthetic users only · tz ' + TZ);

// ------------------------------------------------------------------ users ---

test('users: counts, names and order come out of a healthy exporter', () => {
  const u = buildUsers(healthyUsersInput());
  assert.equal(u.error, undefined);
  assert.deepEqual(u.active, { day: 1, week: 2, month: 3 });
  assert.equal(u.total, 3);
  assert.deepEqual(u.signups, { week: 1, month: 3 });
  assert.deepEqual(u.people.map((p) => p.name), ['Ada Example', 'Grace Example', 'Linus Example']);
  assert.deepEqual(u.people.map((p) => p.when), ['today', 'week', 'month']);
  assert.equal(u.people[0].last, '2h ago');
  assert.match(u.people[0].sub, /14 edits this week/);
  assert.equal(u.people[1].isNew, true);
  assert.equal(u.days.length, 14);
  assert.equal(u.days.at(-1), '2026-06-10');
  // Three distinct moments for Ada, one for Grace: four in the heatmap.
  assert.equal(u.heat.flat().reduce((a, b) => a + b, 0), 4);
  assert.deepEqual(u.people[0].days.slice(-4), [1, 0, 1, 1]);
});

test('users: no email ever reaches the payload', () => {
  const u = buildUsers(healthyUsersInput());
  assert.doesNotMatch(JSON.stringify(u), /@/);
  assert.equal(displayName('someone@example.com'), 'someone');
  assert.equal(displayName(''), 'Unnamed user');
});

test('users: Prometheus failing is an error, not zeros', () => {
  for (const key of ['active', 'total', 'created', 'lastActive', 'events7d', 'collectors']) {
    const u = buildUsers({ ...healthyUsersInput(), [key]: new Error('prometheus 503') });
    assert.match(u.error ?? '', /did not answer.*503/, key);
    assert.equal(u.active, undefined, `${key}: counts must be absent, not zero`);
    assert.equal(u.people, undefined, key);
  }
});

test('users: an exporter that answers nothing is an error, not zeros', () => {
  // The scrape fails → Prometheus marks every notivelo_* series stale → every
  // query returns an empty vector. That is the shape of "exporter down".
  const empty = { ...healthyUsersInput(), active: [], total: [], created: [], lastActive: [],
                  events7d: [], collectors: [] };
  const u = buildUsers(empty);
  assert.match(u.error ?? '', /not reporting/);
  assert.equal(u.active, undefined);
});

test("users: the database collector reporting itself down is an error", () => {
  const u = buildUsers({ ...healthyUsersInput(), collectors: [prod({ collector: 'sqlite' }, 0)] });
  assert.match(u.error ?? '', /cannot read/);
  assert.equal(u.active, undefined);
});

test('users: a missing window is an error, not a zero for that window', () => {
  const i = healthyUsersInput();
  const u = buildUsers({ ...i, active: i.active.filter((x) => x.metric.window !== '7d') });
  assert.ok(u.error);
  assert.equal(u.active, undefined);
});

test('users: a user count with nobody listed is an error', () => {
  const u = buildUsers({ ...healthyUsersInput(), created: [], lastActive: [], events7d: [] });
  assert.match(u.error ?? '', /reports 3 users but listed none/);
});

test('users: a genuinely empty instance is not an error', () => {
  const u = buildUsers({
    ...healthyUsersInput(),
    active: ['1h', '24h', '7d', '30d'].map((w) => prod({ window: w }, 0)),
    total: [prod({}, 0)], created: [], lastActive: [], events7d: [], history: [],
  });
  assert.equal(u.error, undefined);
  assert.deepEqual(u.active, { day: 0, week: 0, month: 0 });
  assert.deepEqual(u.people, []);
});

test('users: history failing keeps the counts and the names, and says so', () => {
  const u = buildUsers({ ...healthyUsersInput(), history: new Error('prometheus timeout') });
  assert.equal(u.error, undefined);
  assert.equal(u.people.length, 3);
  assert.match(u.historyError, /timeout/);
  assert.equal(u.heat, null);
  assert.ok(u.people.every((p) => p.days === null), 'no all-zero strips standing in for unknown');
});

test('moments: one per distinct timestamp, inside the window', () => {
  const pts = [{ t: 1, v: 100 }, { t: 2, v: 100 }, { t: 3, v: 50 }, { t: 4, v: 200 }];
  assert.deepEqual(moments(pts, 60), [100, 200]);
});

test('local time: days, hours and weekdays are the house clock', () => {
  assert.deepEqual(localParts(NOW, TZ), { day: '2026-06-10', hour: 13, dow: 2 });
  // 02:00 UTC on the 11th is still the 10th in Chicago.
  assert.equal(localParts(Date.UTC(2026, 5, 11, 2) / 1000, TZ).day, '2026-06-10');
  const days = lastDays(NOW, TZ, 3);
  assert.deepEqual(days, ['2026-06-08', '2026-06-09', '2026-06-10']);
  assert.deepEqual(perDay([NOW, NOW - D, NOW - 40 * D], days, TZ), [0, 1, 1]);
  const h = heatmap([NOW, NOW + 60], TZ);
  assert.equal(h[2][13], 2);
});

// ----------------------------------------------------------------- uptime ---

function uptimeInput(over = {}) {
  // 30 days of 5-minute buckets; one bucket fully down 3 hours ago.
  const points = [];
  for (let t = NOW - 30 * D + 300; t <= NOW; t += 300) points.push({ t, v: 1 });
  points[points.length - 37].v = 0;
  return {
    now: NOW, tz: TZ,
    probe: [s({ probe: 'public' }, 1)], local: [prod({}, 1)], local24: [prod({}, 1)],
    ratios: [[s({}, 0.9965)], [s({}, 0.9995)], [s({}, 0.99988)]],
    fine: [{ metric: {}, points }],
    ...over,
  };
}

test('uptime: windows, downtime, the daily strip and the last outage', () => {
  const u = buildUptime(uptimeInput());
  assert.equal(u.error, undefined);
  assert.equal(u.up, true);
  assert.deepEqual(u.windows.map((w) => w.pct), ['99.6', '99.95', '99.98']);
  assert.deepEqual(u.windows.map((w) => w.state), ['warn', 'ok', 'ok']);
  assert.equal(u.windows[0].down, '5m down');
  assert.equal(u.strip.length, 30);
  assert.equal(u.strip.filter((x) => x.pct != null && x.pct < 1).length, 1);
  assert.match(u.lastOutage, /^Last outage 3h ago, about 5m$/);
});

test('uptime: availability is never rounded up to look perfect', () => {
  assert.equal(pct(0.99999), '99.99');
  assert.equal(pct(0.99949), '99.94');
  assert.equal(pct(0.9886), '98.8');
  assert.equal(pct(1), '100');
});

test('uptime: no probe result is an error, not "down" and not 100%', () => {
  const u = buildUptime(uptimeInput({ probe: [] }));
  assert.match(u.error, /not reporting/);
  assert.equal(u.windows, undefined);
  const e = buildUptime(uptimeInput({ fine: new Error('prometheus 500') }));
  assert.match(e.error, /did not answer/);
});

test('uptime: a short history is labelled, not passed off as 30 days', () => {
  const i = uptimeInput();
  i.fine[0].points = i.fine[0].points.filter((p) => p.t > NOW - 10 * D);
  const u = buildUptime(i);
  assert.match(u.windows[2].partial, /^since /);
  assert.equal(u.windows[0].partial, undefined);
});

// --------------------------------------------------------------- capacity ---

const guest = (v = {}) => Object.entries({
  pve_up: 1, pve_cpu_usage_ratio: 0.05, pve_cpu_usage_limit: 4,
  pve_memory_usage_bytes: 512 * 1024 ** 2, pve_memory_size_bytes: 4 * 1024 ** 3,
  pve_disk_usage_bytes: 9 * 1024 ** 3, pve_disk_size_bytes: 10 * 1024 ** 3, ...v,
}).filter(([, x]) => x != null).map(([k, x]) => s({ __name__: k, id: 'lxc/0' }, x));

test('capacity: meters, headroom and thresholds', () => {
  const c = buildCapacity({ now: guest(), cpuPeak: [s({}, 0.2)], memPeak: [s({}, 1024 ** 3)] });
  assert.deepEqual(c.meters.map((m) => m.label), ['CPU', 'Memory', 'Server disk']);
  assert.equal(c.meters[0].value, '5.0%');
  assert.match(c.meters[0].sub, /of 4 cores · peak 20.0% today/);
  assert.match(c.meters[1].sub, /3.5 GiB free/);
  assert.equal(c.meters[2].value, '9.0 GiB');
  assert.match(c.meters[2].sub, /used of 10.0 GiB · 1.0 GiB free/);
  assert.match(c.meters[2].hint, /separate pool/);
  assert.equal(c.meters[2].state, 'bad');   // 90% disk
  assert.equal(c.meters[0].state, 'ok');
});

test('capacity: memory shows real use, cache is labelled and never drives the state', () => {
  const G = 1024 ** 3;
  // pve says 5.5 of 6 GiB (cache), node exporter says 5.6 GiB still available
  const now = guest({ pve_memory_usage_bytes: 5.5 * G, pve_memory_size_bytes: 6 * G });
  const c = buildCapacity({ now, cpuPeak: [], memPeak: [s({}, 5.8 * G)],
    avail: [s({}, 5.6 * G)], realPeak: [s({}, 0.9 * G)] });
  const m = c.meters[1];
  assert.equal(m.value, '410 MiB');
  assert.match(m.sub, /in use, of 6.0 GiB · 5.6 GiB available · peak 922 MiB/);
  assert.match(m.hint, /Server cache included: 5.5 GiB of 6.0 GiB/);
  assert.equal(m.state, 'ok');
  // no node exporter: honest fallback, labelled
  const f = buildCapacity({ now, cpuPeak: [], memPeak: [], avail: [] }).meters[1];
  assert.equal(f.value, '5.5 GiB');
  assert.match(f.sub, /incl\. cache/);
  assert.equal(f.state, 'bad');
  const e = buildCapacity({ now, cpuPeak: [], memPeak: [], avail: new Error('x') }).meters[1];
  assert.match(e.sub, /incl\. cache/);
});

test('capacity: a missing gauge is an error, not an empty bar', () => {
  const c = buildCapacity({ now: guest({ pve_disk_usage_bytes: null }), cpuPeak: [], memPeak: [] });
  assert.match(c.error, /pve_disk_usage_bytes/);
  assert.equal(c.meters, undefined);
  assert.match(buildCapacity({ now: new Error('x'), cpuPeak: [], memPeak: [] }).error, /did not answer/);
});

// ----------------------------------------------------------------- faults ---

const quiet = () => ({
  users: buildUsers(healthyUsersInput()),
  uptime: buildUptime(uptimeInput({ ratios: [[s({}, 1)], [s({}, 1)], [s({}, 1)]] })),
  capacity: buildCapacity({ now: guest({ pve_disk_usage_bytes: 1024 ** 3 }), cpuPeak: [], memPeak: [] }),
  health: new Map([['prod', 1], ['staging', 1]]),
  containers: [s({ container: 'app-prod' }, 1)],
  collectors: [prod({ collector: 'sqlite' }, 1)],
  backupAt: NOW - 3 * H, errors24h: 0, p95: 40, now: NOW,
});

test('faults: a quiet system has none, and the detail stays folded', () => {
  assert.deepEqual(faultsOf(quiet()), []);
});

test('faults: per-environment trouble opens the detail section', () => {
  for (const [over, re] of [
    [{ health: new Map([['prod', 1], ['staging', 0]]) }, /Staging is down/],
    [{ health: new Map([['prod', 1]]) }, /Staging is not reporting/],
    [{ containers: [s({ container: 'app-staging' }, 0)] }, /app-staging is stopped/],
    [{ collectors: [prod({ collector: 'files' }, 0)] }, /prod\/files/],
    [{ backupAt: NOW - 3 * D }, /backup was 3d ago/],
    [{ backupAt: null }, /No production backup/],
    [{ errors24h: 4 }, /4 server errors/],
  ]) {
    const f = faultsOf({ ...quiet(), ...over });
    assert.equal(f.length, 1, `${re}: ${JSON.stringify(f)}`);
    assert.match(f[0].text, re);
    assert.equal(f[0].detail, true, `${re} should open the detail`);
  }
});

test('faults: a missing source is itself a fault', () => {
  const users = buildUsers({ ...healthyUsersInput(), collectors: [] });
  const f = faultsOf({ ...quiet(), users });
  assert.equal(f[0].state, 'bad');
  assert.match(f[0].text, /User data unavailable/);
});

test('faults: an internet-side blip names the tunnel when the app stayed healthy', () => {
  const uptime = buildUptime(uptimeInput({ ratios: [[s({}, 0.988)], [s({}, 0.996)], [s({}, 0.996)]] }));
  const f = faultsOf({ ...quiet(), uptime });
  assert.equal(f.length, 1);
  assert.match(f[0].text, /stayed healthy on CT115/);
  assert.equal(f[0].detail, false);
});

// ------------------------------------------------------------------- view ---

function page(users, storage) {
  return appDetailHtml({
    key: 'notivelo', title: 'Notivelo', subtitle: 'x', stats: [], charts: [], rows: [],
    notivelo: { users, uptime: buildUptime(uptimeInput()),
      capacity: buildCapacity({ now: guest(), cpuPeak: [], memPeak: [] }), storage, faults: [], open: false },
  });
}

test('view: an unavailable user source draws the reason and no counts', () => {
  const html = page(buildUsers({ ...healthyUsersInput(), active: new Error('prometheus 503') }));
  assert.match(html, /User data unavailable/);
  assert.match(html, /prometheus 503/);
  assert.doesNotMatch(html, /Accounts|active<\/s>/, 'no count tiles at all');
});

test('view: healthy users draw names, counts and a folded detail', () => {
  const html = page(buildUsers(healthyUsersInput()));
  for (const name of ['Ada Example', 'Grace Example', 'Linus Example']) assert.match(html, new RegExp(name));
  assert.match(html, /<details class="nmore">/);
  assert.doesNotMatch(html, /<details class="nmore" open>/);
  assert.match(html, /When people edit/);
});

// ------------------------------------------------------------------- demo ---

test('apps never answer on a fixture-mode instance, Prometheus or not', () => {
  const look = (o) => (k) => o[k];
  assert.equal(appsAvailableFor(look({ CASA_PROMETHEUS_URL: 'http://p:9090' })), true);
  assert.equal(appsAvailableFor(look({})), false);
  assert.equal(appsAvailableFor(look({ CASA_PROMETHEUS_URL: 'http://p:9090',
    CASA_FIXTURE_FILE: '/app/config/fixture-states.json' })), false);
});

// ---- Postgres era: the exporter's database collector -------------------------

test('users: a postgres collector is read like the sqlite one did', () => {
  const u = buildUsers({ ...healthyUsersInput(), collectors: [prod({ collector: 'postgres' }, 1)] });
  assert.equal(u.error, undefined);
  assert.equal(u.total, 3);
});

test('users: during the move a working postgres collector wins over a down sqlite one', () => {
  const u = buildUsers({ ...healthyUsersInput(),
    collectors: [prod({ collector: 'sqlite' }, 0), prod({ collector: 'postgres' }, 1)] });
  assert.equal(u.error, undefined);
});

test('users: a down sqlite collector is an error carrying the exporter\'s own reason', () => {
  const u = buildUsers({ ...healthyUsersInput(),
    collectors: [prod({ collector: 'sqlite' }, 0), prod({ collector: 'files' }, 1)],
    collectorErrors: [prod({ collector: 'sqlite', error: 'last_seen: unable to open database file' }, 1)] });
  assert.match(u.error ?? '', /sqlite collector: last_seen: unable to open database file/);
  assert.equal(u.total, undefined);
});

test('users: only non-database collectors up means no word from the database collector', () => {
  const u = buildUsers({ ...healthyUsersInput(),
    collectors: [prod({ collector: 'files' }, 1), prod({ collector: 'health' }, 1)] });
  assert.match(u.error ?? '', /no word from its database collector/);
});

test('users: collector up but the newest activity is a day old is flagged as possibly frozen', () => {
  const i = healthyUsersInput();
  const u = buildUsers({ ...i,
    created: i.created.map((r) => ({ ...r, value: [NOW, String(NOW - 40 * D)] })),
    lastActive: i.lastActive.map((r) => ({ ...r, value: [NOW, String(NOW - 20 * H)] })) });
  assert.equal(u.error, undefined);
  assert.match(u.staleNote ?? '', /old copy of the database/);
  const faults = faultsOf({ ...quiet(), users: u });
  assert.ok(faults.some((f) => /old copy/.test(f.text) && f.state === 'warn'));
  assert.match(page(u), /Data may be out of date/);
});

test('users: recent activity is not flagged', () => {
  assert.equal(buildUsers(healthyUsersInput()).staleNote, undefined);
});

test('users: someone connected to the app but a user timestamp over 40 min old = frozen copy', () => {
  const i = healthyUsersInput();
  const old = (r) => ({ ...r, value: [NOW, String(NOW - 2 * H)] });
  const frozen = { ...i, created: i.created.map((r) => ({ ...r, value: [NOW, String(NOW - 40 * D)] })),
    lastActive: i.lastActive.map(old) };
  const u = buildUsers({ ...frozen, connected: [prod({ channel: 'events', stat: 'users' }, 1)] });
  assert.match(u.staleNote ?? '', /1 person is using Notivelo right now.*old copy/);
  assert.equal(buildUsers({ ...frozen, connected: [] }).staleNote, undefined, 'nobody connected: a quiet 2 h is normal');
  assert.equal(buildUsers({ ...frozen, connected: new Error('x') }).staleNote, undefined);
});

// ------------------------------------------------------------------ notes ---

const notesInput = () => ({
  ...healthyUsersInput(),
  userPages: [prod({ user: 'Ada Example' }, 40), prod({ user: 'Grace Example' }, 10),
              prod({ user: 'App Review' }, 17)],
  userTasks: [prod({ user: 'Ada Example' }, 5), prod({ user: 'Grace Example' }, 0)],
  pagesTotal: [prod({}, 70)], pagesTrashed: [prod({}, 9)],
  pagesHistory: [0, 1, 2, 3].map((k) => ({ t: NOW - (3 - k) * D, v: 60 + k * 3 })),
});

test('notes: total drops reviewer notes; per person; trend; missing person is null not 0', () => {
  const u = buildUsers(notesInput());
  assert.equal(u.notes.total, 53, '70 less the 17 reviewer notes');
  assert.equal(u.notes.trashed, 9);
  assert.equal(u.notes.delta, 53 - (60 - 17));
  assert.deepEqual(u.notes.spark, [43, 46, 49, 52]);
  const by = Object.fromEntries(u.people.map((p) => [p.name, p]));
  assert.equal(by['Ada Example'].notes, 40);
  assert.equal(by['Ada Example'].notesPct, 100);
  assert.equal(by['Grace Example'].notesPct, 25);
  assert.equal(by['Grace Example'].tasks, 0);
  assert.equal(by['Linus Example'].notes, null);
  assert.equal(by['Linus Example'].notesPct, null);
  assert.equal(by['Linus Example'].tasks, null);
  assert.deepEqual(u.people.map((p) => p.name), ['Ada Example', 'Grace Example', 'Linus Example'], 'order unchanged');
});

test('notes: view shows the total, bars, and a dash for an unknown person', () => {
  const html = page(buildUsers(notesInput()));
  assert.match(html, /class="nnotes"/);
  assert.match(html, /<b>53<\/b>/);
  assert.match(html, /\+10 in 30 days · 9 in the trash/);
  assert.match(html, /<b>40<\/b> notes · 5 open tasks/);
  assert.match(html, /<b>—<\/b> notes/);
  assert.doesNotMatch(html, /Per-person notes unavailable/);
});

test('notes: a failed per-person query is an error, not zeros; absent series draws no rows', () => {
  const bad = buildUsers({ ...notesInput(), userPages: new Error('prometheus 503') });
  assert.match(bad.notes.error, /prometheus 503/);
  assert.equal(bad.notes.perPerson, false);
  assert.match(page(bad), /Per-person notes unavailable/);
  const none = buildUsers({ ...notesInput(), userPages: [], pagesTotal: new Error('x') });
  assert.equal(none.notes.total, null);
  assert.match(page(none), /Note count unavailable/);
  assert.doesNotMatch(page(none), /class="npn/);
});

// ---------------------------------------------------------------- storage ---

const storageInput = (o = {}) => ({
  db: 35e6, uploads: 14e6, files: 31,
  byType: [prod({ type: 'image' }, 8e6), prod({ type: 'application' }, 6e6)],
  backupBytes: [prod({ tier: 'daily' }, 240e6), prod({ tier: 'weekly' }, 30e6)],
  backupCount: [prod({ tier: 'daily' }, 14), prod({ tier: 'weekly' }, 3)],
  dbHistory: [{ t: NOW - D, v: 35e6 }],
  uploadsHistory: [0, 10, 20, 30].map((k) => ({ t: NOW - (30 - k) * D, v: 8e6 + k * 0.2e6 })),
  activeUsers: 4, server: { used: 4.5 * 1024 ** 3, size: 39 * 1024 ** 3 }, ...o,
});

test('storage: shares, per-person average, growth only with a week of history', () => {
  const st = buildStorage(storageInput());
  assert.equal(st.total, 35e6 + 14e6 + 270e6);
  assert.equal(Math.round(st.parts.reduce((a, p) => a + p.share, 0)), 100);
  assert.equal(st.perUser.bytes, 49e6 / 4);
  assert.equal(st.parts[0].growth, undefined, 'one day of database history is not a trend');
  assert.match(st.parts[1].growth, /growing ~1\.4 MB\/week \(estimate, last 30 days\)/);
  assert.match(st.parts[2].sub, /14 daily \+ 3 weekly kept/);
  assert.match(st.parts[1].sub, /image 8\.0 MB/);
  assert.equal(growthText([]), undefined);
});

test('storage: a missing series is a dash and no share, never zero', () => {
  const st = buildStorage(storageInput({ db: null, backupBytes: new Error('prometheus 503') }));
  assert.equal(st.parts[0].bytes, null);
  assert.equal(st.parts[2].bytes, null);
  assert.equal(st.parts[0].share, null);
  assert.equal(st.partial, true);
  assert.equal(st.perUser, null, 'no database size, no honest per-person figure');
  const html = page({ ...buildUsers(healthyUsersInput()) }, buildStorage(storageInput({ db: null })));
  assert.match(html, /—<s>no figure<\/s>/);
  assert.match(html, /shares are of what is known/);
});

test('storage: view draws the bar, rows, hint and server disk', () => {
  const html = page(buildUsers(healthyUsersInput()), buildStorage(storageInput()));
  assert.match(html, /where the space goes/);
  assert.match(html, /class="nsbar"/);
  assert.match(html, /About 12\.3 MB per active person/);
  assert.match(html, /14 daily and 8 weekly/);
  assert.match(html, /4\.5 GiB of 39\.0 GiB/);
});

// ------------------------------------------------- storage: system disk rows ---

const dockerSamples = (total, rec) => [
  { metric: { __name__: 'ct115_docker_images_total_bytes' }, value: [NOW, String(total)] },
  { metric: { __name__: 'ct115_docker_images_reclaimable_bytes' }, value: [NOW, String(rec)] },
];
const mtime = (t) => [{ metric: { __name__: 'node_textfile_mtime_seconds' }, value: [NOW, String(t)] }];
const GB = 1024 ** 3;

test('system rows: images and Other = used minus listed rows', () => {
  const st = buildStorage(storageInput({
    server: { used: 36 * GB, size: 40 * GB }, docker: dockerSamples(31e9, 12e9), dockerMtime: mtime(NOW - 60), now: NOW,
  }));
  const [img, other] = st.system;
  assert.equal(img.bytes, 31e9);
  assert.match(img.sub, /12\.00 GB reclaimable/);
  assert.equal(other.bytes, 36 * GB - 31e9 - 35e6 - 14e6);
  assert.equal(other.error, undefined);
  const html = page(buildUsers(healthyUsersInput()), st);
  assert.match(html, /Container images/);
  assert.match(html, /Other \/ system/);
});

test('system rows: missing, stale or errored data is "unavailable", never zero', () => {
  const none = buildStorage(storageInput({ now: NOW })).system;
  assert.equal(none[0].bytes, null);
  assert.match(none[0].error, /Unavailable/);
  assert.equal(none[1].bytes, null);
  const stale = buildStorage(storageInput({ docker: dockerSamples(1e9, 0), dockerMtime: mtime(NOW - 7200), now: NOW })).system;
  assert.match(stale[0].error, /2h 0m old/);
  const down = buildStorage(storageInput({ docker: new Error('prometheus 503'), now: NOW })).system;
  assert.match(down[0].error, /prometheus 503/);
  const html = page(buildUsers(healthyUsersInput()), buildStorage(storageInput({ now: NOW })));
  assert.match(html, /<span class="rv">unavailable<\/span>/);
});

test('system rows: listed rows exceeding used is an explicit error, not a negative', () => {
  const o = buildStorage(storageInput({
    server: { used: 10 * GB, size: 40 * GB }, docker: dockerSamples(31e9, 0), dockerMtime: mtime(NOW), now: NOW,
  })).system[1];
  assert.equal(o.bytes, null);
  assert.match(o.error, /more than/);
});
