import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayEnd, dayStart } from '../dist/footage.js';

/*
 * Local-day arithmetic, which is the part of the timeline most likely to be
 * quietly wrong. Frigate buckets recordings by LOCAL day; if these disagree
 * with it by an hour, an evening lands on the wrong date and the day you want
 * looks empty. The archive script already lost five months of evenings to a
 * date expression nobody asserted on — see the clip-archive history — so this
 * one is asserted on.
 */
const TZ = 'America/Chicago';

test('a day starts at local midnight, not UTC midnight', () => {
  const s = dayStart('2026-11-27', TZ);
  assert.equal(new Date(s * 1000).toISOString(), '2026-11-27T06:00:00.000Z'); // CST, UTC-6
});

test('an ordinary day is exactly 24 hours long', () => {
  assert.equal(dayEnd('2026-11-27', TZ) - dayStart('2026-11-27', TZ), 86400);
});

test('the spring-forward day is 23 hours and the fall-back day is 25', () => {
  // US DST 2026: forward 8 March, back 1 November.
  assert.equal(dayEnd('2026-03-08', TZ) - dayStart('2026-03-08', TZ), 23 * 3600);
  assert.equal(dayEnd('2026-11-01', TZ) - dayStart('2026-11-01', TZ), 25 * 3600);
});

test('every day meets the next one with no gap and no overlap', () => {
  for (const [a, b] of [['2026-03-07', '2026-03-08'], ['2026-03-08', '2026-03-09'],
                        ['2026-10-31', '2026-11-01'], ['2026-11-01', '2026-11-02'],
                        ['2026-12-31', '2027-01-01']]) {
    assert.equal(dayEnd(a, TZ), dayStart(b, TZ), `${a} should end where ${b} begins`);
  }
});

test('a day in a zone east of Greenwich still starts before its UTC midnight', () => {
  const s = dayStart('2026-06-15', 'Europe/Berlin');
  assert.equal(new Date(s * 1000).toISOString(), '2026-06-14T22:00:00.000Z'); // CEST, UTC+2
});

test('a day that matches the shape but is not a real date is refused', async () => {
  const { validDay } = await import('../dist/footage.js');
  assert.ok(validDay('2026-11-27', TZ));
  assert.ok(validDay('2026-02-28', TZ));
  // these all match /^\d{4}-\d{2}-\d{2}$/ and then roll over into another month
  for (const bad of ['2026-13-45', '2026-02-30', '2026-00-10', '2026-11-31', 'xxxx-11-27']) {
    assert.equal(validDay(bad, TZ), false, `${bad} should be refused`);
  }
});
