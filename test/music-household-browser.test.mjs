/*
 * The household Music page in a real browser (headless Chromium, phone
 * 390x844 @2x), over the REAL rooms, zones and browse routes on a fake HA and
 * two fake Spotify accounts where only Devon's lists the speakers (the one
 * speaker pipe, docs/music-rooms.md). Vida sees and controls Devon's stream,
 * plays her own private playlist on the rooms (read with her token, played on
 * Devon's account), "Started by" says who; a person with no Spotify link still
 * controls. Screenshots land in /tmp/mh-*.png. Skipped, visibly, when
 * playwright or a browser is not on this machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { SpotifyError } from '../dist/spotify.js';
import { MusicZones, MusicPrefs } from '../dist/music-zones.js';
import { MusicRooms, MusicHolds } from '../dist/music-rooms.js';
import { registerMusicRoutes } from '../dist/music-routes.js';
import { MusicBrowse, registerMusicBrowseRoutes, forPipe } from '../dist/music-browse.js';
import { fakeHa, fakeBrowseSpotify, fakeHousehold, HH_ITEM, SPA } from './music-fixtures.mjs';

let pw = null;
for (const from of [process.env.PLAYWRIGHT_FROM, '/home/agent/x32-simulator'].filter(Boolean)) {
  try { const p = createRequire(join(from, 'package.json'))('playwright'); if (existsSync(p.chromium.executablePath())) { pw = p; break; } pw ??= p; } catch { /* none */ }
}
const HAVE = pw && existsSync(pw.chromium.executablePath());
const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/json' };
const SHOTS = process.env.MB_SHOTS ?? '/tmp';
const DEVICE_WORDS = /echo|\bdot\b|alexa|spotify connect|speaker group/i;
const NAMES = { devon: 'Devon', vida: 'Vida', guest: 'Guest' };

async function boot() {
  Object.assign(HH_ITEM, { image: 'https://i.scdn.co/image/harbor', album: 'Harbor Lights', artist: 'The Paper Lanterns' });
  const ha = fakeHa({ live: true });
  const browseSp = fakeBrowseSpotify(SpotifyError, { linked: { devon: true, vida: true } });
  const hh = fakeHousehold(SpotifyError, { linked: ['devon', 'vida'] });
  const { T, plVida } = SPA;
  const yoga = [T.glass1, T.glass2, T.glass3, T.harbor3];
  // Vida's private playlist: only her token opens it. Everything else is the browse fake.
  hh.call = async (u, method, path) => {
    hh.calls.push(['call', u, `${method} ${path.split('?')[0]}`]);
    if (path.startsWith('/playlists/PlVidaYoga1')) {
      if (u !== 'vida') throw new SpotifyError(404, 'spotify_not_found', 'Spotify could not find that.');
      const items = yoga.map((t) => ({ added_at: '2026-12-01T00:00:00Z', item: t }));
      if (path.includes('/items')) return { items, total: items.length };
      return { ...plVida, items: { items, total: items.length } };
    }
    return browseSp.call(u, method, path);
  };
  const dir = tmpDir('casa-mh-browser-');
  const prefs = new MusicPrefs(dir);
  const zones = new MusicZones({ ha, spotify: hh, prefs, sleep: async () => {}, wakeWaitMs: 100, wakePollMs: 50 });
  const rooms = new MusicRooms({ zones, spotify: hh, holds: new MusicHolds(dir), prefs, sleep: async () => {}, volumeGapMs: 0, resolve: (v, p, m) => forPipe(hh, v, p, m) });
  const f = Fastify();
  f.addHook('preHandler', async (req) => { req.principal = { user: req.headers['x-who'] ?? 'devon', role: 'member', device: 'test' }; });
  const audit = [];
  registerMusicRoutes(f, { zones, rooms, audit: { log: (e) => audit.push(e) }, gate: (req) => req.principal });
  registerMusicBrowseRoutes(f, { browse: new MusicBrowse(hh), pipe: (u) => rooms.pipeFor(u), audit: { log: (e) => audit.push(e) }, gate: (req) => req.principal });
  await f.ready();
  const srv = createServer((q, s) => {
    const [u] = q.url.split('?');
    const who = q.headers['x-who'] ?? 'devon';
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ user: who, name: NAMES[who], role: 'member', surfaces: [{ name: 'media' }], library: false });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u.startsWith('/api/v1/music/')) {
      const c = []; q.on('data', (d) => c.push(d));
      return void q.on('end', () => f.inject({ method: q.method, url: q.url, headers: { 'x-who': who, 'content-type': 'application/json' }, payload: c.length ? Buffer.concat(c).toString() : undefined })
        .then((r) => { s.writeHead(r.statusCode, { 'content-type': 'application/json' }); s.end(r.payload); }));
    }
    if (u === '/api/v1/spotify/link') return j({ url: '/#music?linked' });
    if (u.startsWith('/api/')) return j({}, 404);
    let file = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(file) || u.includes('..')) file = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(file)] || 'text/plain' }); s.end(readFileSync(file));
  });
  await new Promise((r) => srv.listen(0, r));
  return { srv, f, hh, ha, rooms, audit, url: `http://localhost:${srv.address().port}/` };
}

function cover(url) {
  let h = 0;
  for (const c of url) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const a = h % 360, b = (a + 50) % 360;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${a} 55% 45%)"/><stop offset="1" stop-color="hsl(${b} 60% 22%)"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/><circle cx="${30 + (h % 40)}" cy="${30 + ((h >> 5) % 40)}" r="${14 + (h % 12)}" fill="rgba(255,255,255,.18)"/></svg>`;
}

async function phone(browser, t, who) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, extraHTTPHeaders: { 'x-who': who } });
  const page = await ctx.newPage();
  await page.route('https://i.scdn.co/**', (r) => r.fulfill({ status: 200, contentType: 'image/svg+xml', body: cover(r.request().url()) }));
  await page.routeWebSocket(/\/api\/v1\/stream/, () => {});
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${t.url}#music`);
  await page.waitForSelector('.mu-now');
  return { page, ctx, errors };
}
const shot = (page, name) => page.screenshot({ path: join(SHOTS, `mh-${name}.png`) });
const nowText = (page) => page.locator('.mu-now').innerText();

test('household Music: one speaker pipe, Vida plays her private playlist on Devon\'s stream, anyone controls (phone)', { skip: !HAVE && 'playwright/chromium not available', timeout: 120000 }, async () => {
  const browser = await pw.chromium.launch();
  const t = await boot();
  try {
    await t.rooms.play('devon', { context_uri: SPA.harbor.uri }, ['kitchen']);

    // Vida: sees Devon's music, started by Devon, with every control.
    const v = await phone(browser, t, 'vida');
    await v.page.waitForFunction(() => /Started by Devon/.test(document.querySelector('.mu-now')?.textContent || ''));
    assert.match(await nowText(v.page), /Harbor Lights[\s\S]*Kitchen[\s\S]*Started by Devon/);
    assert.ok(await v.page.locator('[data-player="pause"]').count());
    await v.page.waitForTimeout(150);
    await shot(v.page, 'vida-now');

    // Her own private playlist, from her own Library, played on the rooms.
    await v.page.locator('[data-change]').first().tap();
    await v.page.locator('[data-btab="library"]').first().tap();
    await v.page.locator('[data-bgo="playlist:PlVidaYoga1"]').first().tap();
    await v.page.waitForSelector('.mb-sheet .mb-track');
    assert.match(await v.page.locator('.mb-sheet').innerText(), /Yoga Flow/);
    await v.page.waitForTimeout(150);
    await shot(v.page, 'vida-playlist');
    await v.page.locator('.mb-track [data-bplay="1"]').tap();
    await v.page.waitForFunction(() => /Playing in Kitchen/.test(document.querySelector('.mb-toast')?.textContent || ''));
    const play = t.hh.calls.filter((c) => c[0] === 'play').at(-1);
    assert.equal(play[1], 'devon', 'played on the pipe account');
    assert.deepEqual(play[2].uris, [SPA.T.glass2.uri, SPA.T.glass3.uri, SPA.T.harbor3.uri], 'as her songs, from the tapped one');
    assert.deepEqual(t.hh.calls.filter((c) => c[1] === 'vida' && c[0] !== 'call'), [], 'Vida\'s account never commands a speaker');
    await v.page.waitForTimeout(150);
    await shot(v.page, 'vida-played');
    while (await v.page.locator('[data-bback]').count()) await v.page.locator('[data-bback]').first().tap();
    await v.page.locator('[data-bclose]').first().tap();
    await v.page.waitForFunction(() => /Started by you/.test(document.querySelector('.mu-now')?.textContent || ''));
    await shot(v.page, 'vida-started');

    // Devon: the same music, started by Vida.
    const d = await phone(browser, t, 'devon');
    await d.page.waitForFunction(() => /Started by Vida/.test(document.querySelector('.mu-now')?.textContent || ''));
    await d.page.waitForTimeout(150);
    await shot(d.page, 'devon-now');

    // A person with no Spotify link: sees it, pauses it (on Devon's stream); only picking music asks to link.
    const g = await phone(browser, t, 'guest');
    await g.page.waitForSelector('.mu-now [data-player="pause"]');
    assert.match(await nowText(g.page), /Started by Vida[\s\S]*You can still control what plays[\s\S]*Link Spotify/);
    assert.equal(await g.page.locator('[data-change]').count(), 0);
    await g.page.waitForTimeout(150);
    await shot(g.page, 'guest');
    await g.page.locator('[data-player="pause"]').tap();
    await g.page.waitForSelector('.mu-now [data-player="resume"]');
    assert.deepEqual(t.hh.calls.filter((c) => c[0] === 'pause').at(-1), ['pause', 'devon']);
    assert.ok(t.audit.some((e) => e.user === 'guest' && /player\/pause/.test(e.method)), 'audited as the guest');
    await shot(g.page, 'guest-paused');

    for (const p of [v.page, d.page, g.page]) assert.doesNotMatch(await p.locator('.mu-now').innerText(), DEVICE_WORDS);
    assert.deepEqual([...v.errors, ...d.errors, ...g.errors], []);
  } finally {
    await browser.close();
    t.srv.close();
    await t.f.close();
  }
});
