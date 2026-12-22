/*
 * The Toll route page in a real browser (headless Chromium, phone and desktop) against a mocked API: from More,
 * pick a place, find routes, change a preference, save, reopen and delete; faults are on screen.
 * Skipped, visibly, when playwright or a browser is not on this machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';

let pw = null; try { pw = createRequire('/home/agent/x32-simulator/package.json')('playwright'); } catch { /* none */ }
// CASA_CHROMIUM: a browser other than the one this playwright version downloads.
const EXE = process.env.CASA_CHROMIUM || pw?.chromium.executablePath(); const HAVE = pw && existsSync(EXE);
const WEB = new URL('../web/', import.meta.url).pathname, mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
const route = (o) => ({ minutes: 72, miles: 74, cents: 300, fuelCents: 880, unknown: [], fit: 'ok', roads: ['I 90', 'US 20'], tolls: [{ name: 'Plaza 1', cents: 300 }], points: [], follows: 'likely', share: 1, tags: ['pick', 'fastest'], slower: 0, saves: 0, worthBelow: null, apple: 'https://maps.apple.com/directions?source=1,2', google: 'https://www.google.com/maps/dir/?api=1', ...o });
async function boot() {
  const st = { routes: [], prefs: [], saved: [], ready: true, fail: null };
  const srv = createServer(async (q, s) => {
    const u = q.url.split('?')[0], j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    let b = ''; for await (const c of q) b += c; b = b ? JSON.parse(b) : null; const t = '/api/v1/tolls';
    if (u === '/api/v1/me') return j({ user: 'devon', name: 'Devon', role: 'admin', surfaces: [], tolls: true }); if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === t) return j({ ready: st.ready, area: 'Illinois and Pennsylvania', reason: 'The road and toll data is not installed.', prefs: { hourValue: 20, maxToll: null, maxMinutes: null, pay: 'tag', mpg: 27, gas: 3.2 }, saved: st.saved });
    if (u === `${t}/search`) return j({ hits: [{ name: 'Rockford', detail: 'IL', lat: 42.27, lon: -89.09, kind: 'city' }] });
    if (u === `${t}/prefs`) { st.prefs.push(b); return j({ prefs: b }); }
    if (u === `${t}/routes`) { st.routes.push(b); return st.fail ? j({ error: st.fail }, 422) : j({ day: b.day, mapDate: '2026-12-21', found: 3, complete: true, notes: [], sources: [{ name: 'Official', url: 'https://example.org' }], routes: [route(), route({ tags: ['cheapest'], cents: 0, follows: 'no', slower: 30, saves: 300 }), route({ tags: [], minutes: 60, cents: 0, unknown: ['Indiana Toll Road'], fit: 'unknown', worthBelow: 700, slower: null, saves: null, tolls: [{ name: 'Indiana Toll Road', cents: null }] })] }); }
    if (u === `${t}/saved`) { const r = { id: 5, created_at: '', ...b }; st.saved = [r]; return j({ saved: r }); }
    if (u === `${t}/saved/5`) { st.saved = []; return j({ ok: true }); }
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u); if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html'); s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r)); return { srv, st, url: `http://localhost:${srv.address().port}/` };
}
for (const [label, viewport] of [['phone', { width: 390, height: 844 }], ['desktop', { width: 1400, height: 900 }]]) {
  test(`toll route page (${label})`, { skip: !HAVE && 'playwright/chromium not available', timeout: 90_000 }, async () => {
    const browser = await pw.chromium.launch({ executablePath: EXE }), { srv, st, url } = await boot();
    try {
      const page = await browser.newPage({ viewport, geolocation: { latitude: 41.9, longitude: -87.9 }, permissions: ['geolocation'] }); page.setDefaultTimeout(10_000); const errors = []; page.on('pageerror', (e) => errors.push(e.message));
      await page.routeWebSocket(/\/api\/v1\/stream/, () => {}); page.on('dialog', (d) => d.accept());
      const $ = (q) => page.locator(`#view-tolls ${q}`), text = () => page.locator('#view-tolls').textContent();
      await page.goto(`${url}#apps`); await page.locator('[data-go="tolls"]').click();
      await page.waitForFunction(() => document.querySelector('[data-area]')?.textContent === 'Covers Illinois and Pennsylvania.'); await $('[data-f="to"]').fill('rock'); await $('[data-hit="0"]').click(); await $('[data-find]').click(); await $('[data-route="2"]').waitFor();
      assert.equal(st.routes[0].from.lat, 41.9); assert.equal(st.routes[0].to.name, 'Rockford'); assert.match(st.routes[0].day, /^\d{4}-\d\d-\d\d$/);
      const all = await text(); for (const re of [/Best pick for you/, /Fastest with known tolls/, /Apple\/Google Maps has the final say on the route/, /cannot be kept on this route/, /No verified price for: Indiana Toll Road/, /not counted in your budget/, /OpenStreetMap contributors/, /30 min longer, saves \$3\.00/]) assert.match(all, re);
      assert.equal(await $('[data-route="0"] a').first().getAttribute('href'), 'https://maps.apple.com/directions?source=1,2');
      for (const a of await $('.tlgo a').all()) assert.ok((await a.boundingBox()).height >= 44);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing runs off the side');
      await $('[data-prefs] summary').click(); await $('[data-p="maxToll"]').fill('6'); await $('[data-pay="cash"]').click();
      await page.waitForFunction(() => document.querySelector('[data-sum]').textContent.includes('up to $6.00')); await assertSoon(() => st.routes.length >= 2); assert.deepEqual([st.routes.at(-1).prefs.maxToll, st.routes.at(-1).prefs.pay], [600, 'cash']); assert.equal(st.prefs.at(-1).pay, 'cash');
      await $('[data-savetrip]').click(); await $('[data-open="5"]').waitFor(); assert.equal(st.saved[0].from, null, 'current location is not stored');
      const before = st.routes.length; await $('[data-open="5"]').click(); await assertSoon(() => st.routes.length > before);
      await $('[data-del="5"]').click(); await $('[data-open="5"]').waitFor({ state: 'detached' });
      st.fail = 'The destination is outside the area covered.'; await $('[data-find]').click(); await page.waitForFunction(() => document.querySelector('[data-note]').textContent.includes('outside the area')); assert.equal(await $('[data-route]').count(), 0);
      st.ready = false; await page.reload(); await $('[data-fault]').waitFor(); assert.match(await text(), /not installed/); assert.ok(await $('[data-find]').isDisabled()); assert.deepEqual(errors, []);
    } finally { await browser.close(); srv.close(); }
  });
}
async function assertSoon(ok) { for (let i = 0; i < 100; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail('it did not happen in 5 s'); }
