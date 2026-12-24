/*
 * The thermostat's Away preset (2026-12-24): Home Assistant answered 200 to
 * climate.set_preset_mode while the integration only logged that its cloud had
 * refused, so casa said nothing and the chip sprang back. The entity's own
 * preset is the proof now, and a miss is a sentence on the page.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { presetFailure, upstreamDetail } from '../dist/climate-confirm.js';
import { climateDetail } from '../dist/thing.js';
import { actionFailure } from '../web/assets/thing-view.js';

const ID = 'climate.comfortsync';
/** The real entity's attributes, preset_mode null and all. */
const attrs = (preset = null) => ({
  hvac_modes: ['off', 'heat', 'cool', 'heat_cool'], temperature_unit: '°F', min_temp: 55, max_temp: 90,
  fan_modes: ['auto', 'on', 'Circulate'], preset_modes: ['none', 'away'], current_temperature: 68, temperature: null,
  target_temp_high: 85, target_temp_low: 62, current_humidity: 26, fan_mode: 'auto', hvac_action: 'idle',
  preset_mode: preset, friendly_name: 'ComfortSync', supported_features: 27,
});
const fakeHa = ({ preset = null, log = [], fixture = false } = {}) => {
  const ha = {
    isFixture: fixture, asked: 0, areaOf: () => null,
    states: new Map([[ID, { entity_id: ID, state: 'heat_cool', attributes: attrs(preset) }]]),
    registryOf: () => ({ platform: 'myicomfort' }),
    request: async (type) => { assert.equal(type, 'system_log/list'); ha.asked++; return log; },
    set: (p) => ha.states.set(ID, { entity_id: ID, state: 'heat_cool', attributes: attrs(p) }),
  };
  return ha;
};
const row = (over = {}) => ({ name: 'myicomfort.api', level: 'ERROR', message: ['Thermostat cloud service not responding.'], timestamp: Date.now() / 1000, ...over });
const away = { preset_mode: 'away' };

test('Away that arrives a moment later is a success, and the log is not read', async () => {
  const ha = fakeHa();
  setTimeout(() => ha.set('away'), 150);
  assert.equal(await presetFailure(ha, ID, 'set_preset_mode', away, Date.now(), 1000), null);
  assert.equal(ha.asked, 0);
});

test('None counts as reached when the integration reports null', async () => {
  const ha = fakeHa({ preset: 'away' });
  setTimeout(() => ha.set(null), 100);
  assert.equal(await presetFailure(ha, ID, 'set_preset_mode', { preset_mode: 'none' }, Date.now(), 1000), null);
});

test('a refusal the integration only logged is reported in its own words, without the full wait', async () => {
  const t0 = Date.now();
  const why = await presetFailure(fakeHa({ log: [row()] }), ID, 'set_preset_mode', away, t0);
  assert.match(why, /ComfortSync did not switch to Away; it still reports no preset\./);
  assert.match(why, /“Thermostat cloud service not responding\.”/);
  assert.ok(Date.now() - t0 < 5000);
});

test('old errors, warnings and other integrations are never given as the reason', async () => {
  const log = [row({ timestamp: Date.now() / 1000 - 600 }), row({ level: 'WARNING' }), row({ name: 'roborock.api' })];
  const why = await presetFailure(fakeHa({ log }), ID, 'set_preset_mode', away, Date.now(), 300);
  assert.match(why, /accepted the request, but nothing changed/);
});

test('an unreadable log still leaves a visible failure', async () => {
  assert.match(await presetFailure(fakeHa({ log: null }), ID, 'set_preset_mode', away, Date.now(), 300), /did not switch to Away/);
});

test('other services, other domains and the demo house are not held up', async () => {
  assert.equal(await presetFailure(fakeHa(), ID, 'set_temperature', {}, Date.now()), null);
  assert.equal(await presetFailure(fakeHa(), 'fan.attic', 'set_preset_mode', away, Date.now()), null);
  assert.equal(await presetFailure(fakeHa({ fixture: true }), ID, 'set_preset_mode', away, Date.now()), null);
});

test('the wording of a refusal', () => {
  assert.equal(upstreamDetail(400, { message: 'Preset mode x is not valid' }), 'Home Assistant refused it (400): Preset mode x is not valid');
  assert.equal(upstreamDetail(500, null), 'Home Assistant refused it (500).');
  assert.equal(actionFailure('Lamp', { ok: false, detail: 'Why.' }), 'That did not work. Why.');
  assert.equal(actionFailure('Lamp', null), 'That did not work. Lamp is unchanged.');
});

test('both ways to call a service check the preset', () => {
  for (const f of ['server.ts', 'chat.ts']) {
    assert.match(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'), /await presetFailure\(/, f);
  }
});

let pw = null;
try { pw = createRequire('/home/agent/x32-simulator/package.json')('playwright'); } catch { /* none */ }
const HAVE = pw && existsSync(pw.chromium.executablePath());
const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

test('in a browser: a refused Away puts the chip back AND keeps the reason; an accepted one stays', { skip: !HAVE && 'playwright/chromium not available', timeout: 60000 }, async () => {
  const ha = fakeHa();
  const posts = [];
  let detail = 'ComfortSync did not switch to Away.';
  const srv = createServer((q, s) => {
    const [u] = q.url.split('?');
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ user: 'devon', name: 'Devon', role: 'admin', surfaces: [{ name: 'home' }] });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === `/api/v1/thing/${ID}`) return j(climateDetail(ha, ha.states.get(ID)));
    if (u === '/api/v1/action') {
      let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => {
        posts.push(JSON.parse(b));
        if (detail) return j({ ok: false, upstream_status: 200, detail }, 502);
        ha.set('away'); j({ ok: true, upstream_status: 200 });
      });
      return;
    }
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  const browser = await pw.chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(10_000);
    await page.routeWebSocket(/\/api\/v1\/stream/, () => {});
    await page.goto(`http://localhost:${srv.address().port}/#home/${ID}`);
    const chip = page.locator('[data-preset="away"]');
    await chip.click();
    await page.locator('#view-home > .banner').waitFor();
    assert.match(await page.locator('.banner').innerText(), /did not switch to Away/);
    assert.match(await page.locator('[data-preset="none"]').getAttribute('class'), /\bsel\b/);
    assert.deepEqual(posts[0], { entity_id: ID, service: 'set_preset_mode', data: away, source: 'ui' });

    detail = null;
    await chip.click();
    await page.waitForResponse((r) => r.url().includes('/api/v1/thing/'));
    await page.waitForTimeout(100);
    assert.match(await chip.getAttribute('class'), /\bsel\b/);
    assert.equal(await page.locator('.banner').count(), 0, 'the old failure is gone');
  } finally { await browser.close(); srv.close(); }
});
