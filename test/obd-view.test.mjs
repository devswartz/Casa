/* Lab -> OBD page (web/assets/obd-view.js): read-only status, red banner while write mode is on. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const v = await import('../web/assets/obd-view.js?v=55');
const NOW = 1_800_000_000_000;
const base = {
  enabled: true,
  phone: { connected: true, user: 'devon', since: NOW - 60_000, adapter: { connected: true, name: 'OBDLink MX+', firmware: 'STN2255 v5.10.3' } },
  shim: { connected: true, since: NOW - 30_000 },
  write: { active: false, untilMs: null, remainingS: 0 },
  inflight: null, lastActivity: NOW - 2000, counts: { allowed: 3, denied: 1, errors: 0 },
  recent: [{ at: NOW - 3000, dir: 'tx', text: '0100' }, { at: NOW - 2900, dir: 'rx', text: '41 00 BE 1F A8 13' }, { at: NOW - 2000, dir: 'deny', text: '2EF190: <script>x</script>' }],
};

test('obd view: read-only status, no banner while write mode is off', () => {
  const h = v.obdHtml(base, NOW);
  assert.match(h, /OBDLink MX\+/);
  assert.match(h, /STN2255/);
  assert.match(h, /off \(read-only\)/);
  assert.doesNotMatch(h, /class="obd-banner"/);
  assert.match(h, /41 00 BE 1F A8 13/);
  assert.doesNotMatch(h, /<script>x/, 'log text is escaped');
  // No control for write mode on the web: it lives on the phone only.
  assert.doesNotMatch(h, /<button(?![^>]*data-back)/);
  assert.doesNotMatch(h, /<input/);
});

test('obd view: red banner with countdown while write mode is on', () => {
  const h = v.obdHtml({ ...base, write: { active: true, untilMs: NOW + 125_000, remainingS: 125 } }, NOW);
  assert.match(h, /class="obd-banner" role="alert">WRITE MODE ON/);
  assert.match(h, /ends in 2:05/);
});

test('obd view: disconnected states are said plainly', () => {
  const h = v.obdHtml({ ...base, phone: { connected: false }, shim: { connected: false } }, NOW);
  assert.match(h, /Phone <b class="bad">not connected/);
  assert.match(h, /Adapter <b class="bad">not connected/);
  assert.match(h, /CT105 shim <b class="bad">not connected/);
});

test('obd view: wired lazily into Lab at the current asset version', () => {
  const app = fs.readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /import\('\.\/obd-view\.js\?v=55'\)/);
  assert.match(app, /apiJson\('\/api\/v1\/obd\/status'\)/);
});
