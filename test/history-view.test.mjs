/*
 * Map → History page markup and arithmetic (web/assets/history-view.js).
 * The rule under test: an error or an empty day is SAID, never drawn as an
 * empty trail; a number is shown only when the data has one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  histDur, histMiles, histMph, histPosAt, histRoute, histRuns, histSegHtml, histShift, historyHtml, HIST_GAP_MS,
} from '../web/assets/history-view.js';

const T = 1_800_000_000_000;
const p = (sec, lat, lon) => ({ ts: T + sec * 1000, lat, lon });
const base = { people: [{ key: 'devon', name: 'Devon Swartz', is_me: true }, { key: 'vida', name: 'Vida Swartz' }], key: 'vida', day: '2026-12-01', today: '2026-12-03', sel: null };
const drive = { kind: 'drive', start_ms: T, end_ms: T + 21 * 60_000, from: { place_id: 'home', place_name: 'Home' }, to: { place_id: null, place_name: 'Somewhere' },
  distance_m: 12.4 * 1609.344, duration_ms: 21 * 60_000, avg_mps: 15, top_mps: 27.3, ended: true, points: 40 };
const stop = { kind: 'stop', place_id: 'home', place_name: 'Home', start_ms: T - 3600_000, end_ms: T, dwell_ms: 3600_000, open: false, lat: 41, lon: -90 };

test('route parsing: person and day, malformed parts dropped', () => {
  assert.deepEqual(histRoute('map/history/vida/2026-12-01'), { key: 'vida', day: '2026-12-01' });
  assert.deepEqual(histRoute('map/history'), { key: null, day: null });
  assert.deepEqual(histRoute('map/history/<x>/yesterday'), { key: null, day: null });
});

test('day shift crosses months and years', () => {
  assert.equal(histShift('2026-12-31', 1), '2027-01-01');
  assert.equal(histShift('2026-03-01', -1), '2026-02-28');
});

test('words: miles, minutes, mph', () => {
  assert.equal(histMiles(12.4 * 1609.344), '12.4 mi');
  assert.equal(histDur(65 * 60_000), '1 h 5 min');
  assert.equal(histMph(null), '');
  assert.equal(histMph(26.8224), '60 mph');
});

test('runs split at silences; the replay dot never glides across one', () => {
  const tr = [p(0, 41, -90), p(60, 41.01, -90), p(60 + HIST_GAP_MS / 1000 + 1, 41.5, -90), p(60 + HIST_GAP_MS / 1000 + 61, 41.51, -90)];
  assert.equal(histRuns(tr).length, 2);
  const mid = histPosAt(tr, T + 300_000);
  assert.equal(mid.lat, 41.01, 'waits at the last fix inside a silence');
  const half = histPosAt(tr, T + 30_000);
  assert.ok(Math.abs(half.lat - 41.005) < 1e-9, 'interpolates between close fixes');
  assert.equal(histPosAt([], T), null);
});

test('a trip row carries from → to and its stats; no top speed when the data has none', () => {
  const h = histSegHtml(drive, 1, null);
  assert.match(h, /Home → Somewhere/);
  assert.match(h, /12\.4 mi/);
  assert.match(h, /21 min/);
  assert.match(h, /top 61 mph/);
  assert.doesNotMatch(histSegHtml({ ...drive, top_mps: null }, 1, null), /top/);
  assert.match(histSegHtml({ ...drive, ended: false }, 1, null), /in progress/);
  assert.match(histSegHtml(stop, 0, 0), /class="hseg stop on"/);
});

test('the page: a day with a trail has the replay, stats and the list', () => {
  const h = historyHtml({ ...base, data: { track: [p(0, 41, -90), p(1260, 41.1, -90)], segments: [stop, drive], totals: { drives: 1, distance_m: drive.distance_m, drive_ms: drive.duration_ms, top_mps: 27.3 }, keep_days: 0 } });
  assert.match(h, /data-hplay/);
  assert.match(h, /data-hscrub/);
  assert.match(h, /<b>1 drive<\/b><i>·<\/i><b>[\d.]+ mi<\/b>/, 'the totals are one line');
  assert.match(h, /data-hseg="1"/);
  assert.match(h, /id="hist-stage"/);
  assert.match(h, /data-hperson="devon"/);
  assert.match(h, /data-hday="2026-12-02"/, 'next day offered before today');
});

test('the page: an error is said with its reason and a Retry; no replay, no list', () => {
  const h = historyHtml({ ...base, err: '/api/v1/people/vida/history → 503' });
  assert.match(h, /data-hist-err/);
  assert.match(h, /Could not load Vida’s history/);
  assert.match(h, /503/);
  assert.match(h, /data-hretry/);
  assert.doesNotMatch(h, /data-hplay|data-hseg/);
});

test('the page: an empty day says so in words', () => {
  const h = historyHtml({ ...base, data: { track: [], segments: [], totals: {}, keep_days: 45 } });
  assert.match(h, /No locations stored for Vida/);
  assert.match(h, /kept for 45 days/);
  assert.doesNotMatch(h, /data-hplay/);
});

test('the page: today has no next day', () => {
  const h = historyHtml({ ...base, day: '2026-12-03', data: null });
  assert.match(h, /aria-label="Next day" disabled/);
});

test('drive-summary switch: lives in Alerts now; History shows its state and links there; load failure visible', () => {
  const pref = { mode: 'dry-run', quiet: null, people: [{ key: 'vida', name: 'Vida Swartz', self: false, on: false }] };
  let h = historyHtml({ ...base, pref, data: null });
  assert.doesNotMatch(h, /data-hpref/, 'no settings checkbox above the content (map-review A11)');
  assert.match(h, /href="#map\/alerts">Summaries after Vida’s drives: <b>off<\/b>/);
  h = historyHtml({ ...base, pref: { error: 'HTTP 500' }, data: null });
  assert.match(h, /could not load your setting/);
});

test('wiring: the Map has a History button and app.js routes #map/history to its own view', () => {
  const mv = readFileSync(new URL('../web/assets/map-view.js', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(mv, /data-map-history="1"/);
  assert.match(mv, /closest\('\[data-map-history\]'\)/);
  assert.match(app, /sub === 'history' \? 'history'/);
  assert.match(app, /HISTORY\.show\(route\)/);
  assert.match(html, /id="view-history"/);
  assert.match(html, /history\.css\?v=/);
});
