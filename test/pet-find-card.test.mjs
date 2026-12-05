import { test } from 'node:test';
import assert from 'node:assert/strict';
const { findHtml, collarLine, collarFacts } = await import('../web/assets/pet-find.js');
const NOW = new Date(2026, 11, 5, 9, 0).getTime();
const st = (collar) => ({ configured: true, can: { live: true, buzzer: false, led: false }, missing: [], live: { on: false }, buzzer: {}, led: {}, points: [], collar });
const thu = new Date(2026, 11, 3, 14, 47).getTime();

test('a silent collar says so in plain words, with battery and last update; never "Home"', () => {
  const html = findHtml('Miley', st({ state: 'silent', report_ms: thu, battery: 44, charging: false }), null, false, NOW);
  assert.match(html, /Miley’s collar hasn’t reported since Thu 2:47 PM/);
  assert.match(html, /Battery 44% · last update Thu 2:47 PM/);
  assert.doesNotMatch(html, /Home/);
});
test('a reporting collar shows only the facts, today as a bare time', () => {
  const t = NOW - 5 * 60_000;
  assert.equal(collarLine('Miley', { state: 'ok', report_ms: t, battery: 44 }, NOW), '');
  assert.equal(collarFacts({ state: 'ok', report_ms: t, battery: 44, charging: true }, NOW), 'Battery 44% (charging) · last update 8:55 AM');
  assert.equal(collarFacts(null, NOW), '');
  assert.match(collarLine('Miley', { state: 'old', report_ms: null }, NOW), /has not reported yet/);
});
