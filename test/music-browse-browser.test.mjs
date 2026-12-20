/*
 * Change music in a real browser (headless Chromium, phone 390x844 @2x): the
 * Music page's "Change music" opens the Spotify-style sheet; Home, Search (live,
 * grouped, chips), Your Library, album / playlist / artist pages with Back, the
 * "..." menu, Add to queue, the Queue, playing a song in context to the rooms
 * picked, and the Re-link prompt; the search bar at the top of every page (live
 * results, recent searches per person) and Home's Recently played (big tiles,
 * songs that play now). The browse API is the real one
 * (src/music-browse.ts) over a fake Spotify (test/music-fixtures.mjs); the
 * rooms state and /music/play are mocked. Screenshots land in /tmp/ms-*.png.
 * Skipped, visibly, when playwright or a browser is not on this machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import Fastify from 'fastify';
import { SpotifyError } from '../dist/spotify.js';
import { MusicBrowse, registerMusicBrowseRoutes } from '../dist/music-browse.js';
import { fakeBrowseSpotify } from './music-fixtures.mjs';

let pw = null;
// As the other browser tests; PLAYWRIGHT_FROM=<dir with node_modules/playwright> picks another copy whose browser is installed.
for (const from of [process.env.PLAYWRIGHT_FROM, '/home/agent/x32-simulator'].filter(Boolean)) {
  try { const p = createRequire(join(from, 'package.json'))('playwright'); if (existsSync(p.chromium.executablePath())) { pw = p; break; } pw ??= p; } catch { /* none */ }
}
const HAVE = pw && existsSync(pw.chromium.executablePath());
const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/json' };
const SHOTS = process.env.MB_SHOTS ?? '/tmp';
const DEVICE_WORDS = /echo|\bdot\b|alexa|spotify connect|device|speaker group/i;

const room = (id, name, floor, extra = {}) => ({ id, name, floor, status: 'off', on: false, other: null, volume: 30, can_play: true, note: null, hidden: false, ...extra });
function state(on = [], now = null) {
  const rooms = [room('kitchen', 'Kitchen', 'up'), room('living_room', 'Living Room', 'up'), room('bedroom', 'Master Bedroom', 'up'), room('office', 'Office', 'up'), room('tv_area', 'Basement', 'down')]
    .map((r) => (on.includes(r.id) ? { ...r, on: true, status: 'playing' } : r));
  return {
    spotify: { configured: true, linked: true, reason: null, account: { display_name: 'Devon', premium: true }, missing_scopes: [] },
    now: now && { playing: true, art: null, duration_ms: 214000, progress_ms: 30000, shuffle: false, repeat: 'off', disallows: [], rooms: on, label: on.length === 4 ? 'Upstairs' : 'Kitchen', elsewhere: null, ...now },
    idle_reason: now ? null : 'Nothing playing. Pick music and rooms.',
    rooms,
    floors: [{ id: 'up', name: 'Upstairs', rooms: ['kitchen', 'living_room', 'bedroom', 'office'] }, { id: 'down', name: 'Basement', rooms: ['tv_area'] }],
    chips: [{ id: 'everywhere', name: 'Everywhere', rooms: ['kitchen', 'living_room', 'bedroom', 'office', 'tv_area'] }, { id: 'up', name: 'Upstairs', rooms: ['kitchen', 'living_room', 'bedroom', 'office'] }, { id: 'down', name: 'Basement', rooms: ['tv_area'] }],
    rooms_reason: null, via: null, updated_at: new Date().toISOString(),
  };
}

async function boot(opts = {}) {
  const sp = fakeBrowseSpotify(SpotifyError, opts);
  const f = Fastify();
  f.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerMusicBrowseRoutes(f, { browse: new MusicBrowse(sp), audit: { log() {} }, gate: (req) => req.principal });
  await f.ready();
  const plays = [];
  const player = [];
  let st = state(['kitchen'], { title: 'Harbor Lights', artist: 'The Paper Lanterns', uri: 'spotify:track:TrHarbor001' });
  const srv = createServer((q, s) => {
    const [u] = q.url.split('?');
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    const body = () => new Promise((r) => { const c = []; q.on('data', (d) => c.push(d)); q.on('end', () => r(c.length ? JSON.parse(Buffer.concat(c).toString()) : {})); });
    if (u === '/api/v1/me') return j({ user: 'devon', name: 'Devon', role: 'admin', surfaces: [{ name: 'media' }], library: true });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === '/api/v1/music/state') return j(st);
    if (u === '/api/v1/music/play' && q.method === 'PUT') {
      return void body().then((b) => { plays.push(b); st = state(b.rooms, { title: 'Salt in the Rigging', artist: 'The Paper Lanterns', uri: 'spotify:track:TrHarbor002' }); j(st); });
    }
    if (u.startsWith('/api/v1/music/player/')) return void body().then((b) => { player.push([u.split('/').pop(), b]); j(st); });
    if (u.startsWith('/api/v1/music/browse/')) {
      return void body().catch(() => ({})).then((b) => f.inject({ method: q.method, url: q.url, payload: q.method === 'POST' ? b : undefined }))
        .then((r) => { s.writeHead(r.statusCode, { 'content-type': 'application/json' }); s.end(r.payload); });
    }
    if (u === '/api/v1/spotify/link') return j({ url: '/#music?relinked' });
    if (u.startsWith('/api/')) return j({}, 404);
    let file = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(file) || u.includes('..')) file = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(file)] || 'text/plain' }); s.end(readFileSync(file));
  });
  await new Promise((r) => srv.listen(0, r));
  return { srv, f, sp, plays, player, url: `http://localhost:${srv.address().port}/` };
}

/** Album art: a coloured square per image id, so the shots look like covers. */
function cover(url) {
  let h = 0;
  for (const c of url) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const a = h % 360, b = (a + 50) % 360;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${a} 55% 45%)"/><stop offset="1" stop-color="hsl(${b} 60% 22%)"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/><circle cx="${30 + (h % 40)}" cy="${30 + ((h >> 5) % 40)}" r="${14 + (h % 12)}" fill="rgba(255,255,255,.18)"/></svg>`;
}

async function phone(browser, t) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  await page.route('https://i.scdn.co/**', (r) => r.fulfill({ status: 200, contentType: 'image/svg+xml', body: cover(r.request().url()) }));
  await page.routeWebSocket(/\/api\/v1\/stream/, () => {});
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${t.url}#music`);
  await page.waitForSelector('[data-change]');
  return { page, errors };
}
const shot = (page, name) => page.screenshot({ path: join(SHOTS, `ms-${name}.png`) });
const sheetText = (page) => page.locator('.mb-sheet').innerText();

test('Change music: browse like the Spotify app (phone)', { skip: !HAVE && 'playwright/chromium not available', timeout: 120000 }, async () => {
  const browser = await pw.chromium.launch();
  const t = await boot();
  try {
    const { page, errors } = await phone(browser, t);
    const tap = (sel) => page.locator(sel).first().tap();

    // Home
    await tap('[data-change]');
    await page.waitForSelector('.mb-sheet .mb-shelf .mb-card img');
    assert.match(await sheetText(page), /Recently played[\s\S]*Your playlists[\s\S]*Your albums[\s\S]*Your artists/);
    assert.match(await page.locator('.mb-where').innerText(), /Plays in Kitchen/);
    await page.waitForTimeout(150);
    await shot(page, 'home');

    // Search: live, grouped, then a chip
    await tap('[data-btab="search"]');
    await page.locator('#mb-q').fill('lantern');
    await page.waitForSelector('.mb-topres');
    assert.match(await sheetText(page), /Top result[\s\S]*Songs[\s\S]*Artists[\s\S]*Albums/);
    assert.match(await page.locator('.mb-topres').innerText(), /The Paper Lanterns/);
    await page.waitForTimeout(150);
    await shot(page, 'search');
    await tap('[data-btype="track"]');
    await page.waitForFunction(() => !document.querySelector('.mb-topres') && document.querySelectorAll('.mb-results .mb-track').length >= 4);
    await shot(page, 'search-songs');

    // Artist from the search, then its album, then Back twice keeps the search
    await tap('[data-btype=""]');
    await page.waitForSelector('.mb-topres');
    await tap('.mb-topres');
    await page.waitForSelector('.mb-hero.artist');
    await page.waitForSelector('.mb-sheet .mb-track');
    assert.match(await sheetText(page), /Popular[\s\S]*Albums/);
    await page.waitForTimeout(150);
    await shot(page, 'artist');
    await tap('.mb-card[data-bgo="album:AlHarbor001"]');
    await page.waitForSelector('.mb-num');
    assert.equal(await page.locator('.mb-track').count(), 4);
    await page.waitForTimeout(150);
    await shot(page, 'album');

    // The "..." menu, Add to queue
    await page.locator('[data-bmenu="1"]').tap();
    await page.waitForSelector('.mb-menu');
    await shot(page, 'menu');
    await tap('[data-bmact="queue"]');
    await page.waitForSelector('.mb-toast');
    assert.match(await page.locator('.mb-toast').innerText(), /Added to queue: Salt in the Rigging/);
    assert.equal(t.sp.calls.filter((c) => c.key === 'POST /me/player/queue').at(-1).query.uri, 'spotify:track:TrHarbor002');

    // Play a song in its album, to the rooms picked (Upstairs)
    await tap('[data-brooms]');
    await tap('[data-bfloor="up"]');
    await page.waitForFunction(() => /Upstairs/.test(document.querySelector('.mb-where')?.textContent || ''));
    await page.locator('[data-bplay="1"]').tap();
    await page.waitForFunction(() => /Playing in Upstairs/.test(document.querySelector('.mb-toast')?.textContent || ''));
    assert.deepEqual(t.plays.at(-1), { context_uri: 'spotify:album:AlHarbor001', offset_uri: 'spotify:track:TrHarbor002', rooms: ['kitchen', 'living_room', 'bedroom', 'office'] });
    await page.waitForSelector('.mb-mini');
    assert.match(await page.locator('.mb-mini').innerText(), /Salt in the Rigging/);
    await shot(page, 'played');

    await tap('[data-bback]');
    await page.waitForSelector('.mb-hero.artist');
    await tap('[data-bback]');
    await page.waitForSelector('.mb-topres');
    assert.equal(await page.locator('#mb-q').inputValue(), 'lantern', 'Back returns to the search as it was');

    // Library -> playlists, someone else's playlist, own playlist
    await tap('[data-btab="library"]');
    await page.waitForSelector('[data-bgo="liked:"]');
    await page.waitForTimeout(150);
    await shot(page, 'library');
    await tap('[data-bgo="playlist:PlSunday001"]');
    await page.waitForSelector('.mb-sheet .mb-track');
    assert.match(await sheetText(page), /Sunday Kitchen[\s\S]*By Devon · 3 songs/);
    await page.waitForTimeout(150);
    await shot(page, 'playlist');
    await tap('[data-bback]');
    await tap('[data-blib="artists"]');
    await page.waitForSelector('[data-bgo="artist:ArMaraVale1"]');
    await tap('[data-blib="playlists"]');
    await tap('[data-bgo="playlist:PlOthers001"]');
    await page.waitForSelector('.mb-hero');
    await page.waitForFunction(() => /only for your own playlists/.test(document.querySelector('.mb-body')?.textContent || ''));
    await shot(page, 'playlist-other');
    await tap('[data-ball="play"]');
    await page.waitForFunction(() => /Playing in/.test(document.querySelector('.mb-toast')?.textContent || ''));
    assert.equal(t.plays.at(-1).context_uri, 'spotify:playlist:PlOthers001');

    // Liked Songs, shuffle
    await tap('[data-bback]');
    await tap('[data-bgo="liked:"]');
    await page.waitForSelector('.mb-hero.liked');
    await page.waitForSelector('.mb-sheet .mb-track');
    await shot(page, 'liked');
    await tap('[data-ball="shuffle"]');
    await page.waitForFunction(() => /Playing in/.test(document.querySelector('.mb-toast')?.textContent || ''));
    assert.ok(t.plays.at(-1).uris.length === 3);
    assert.deepEqual(t.player.at(-1), ['shuffle', { on: true }]);

    // Queue
    await tap('[data-bqueue]');
    await page.waitForSelector('.mb-body[data-view="queue"] .mb-track');
    assert.match(await sheetText(page), /Now playing[\s\S]*Next up/);
    await shot(page, 'queue');

    assert.doesNotMatch(await page.locator('.mb-sheet').innerText(), DEVICE_WORDS);
    // Close: the Music page is back.
    for (const view of ['liked', 'library']) { await tap('[data-bback]'); await page.waitForSelector(`.mb-body[data-view="${view}"]`); }
    await tap('[data-bclose]');
    await page.waitForFunction(() => !document.querySelector('.mb-sheet'));
    assert.ok(await page.locator('[data-change]').isVisible());
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    t.srv.close();
  }
});

test('Change music: loading, a missing permission and a refused part show, never an empty page (phone)', { skip: !HAVE && 'playwright/chromium not available', timeout: 90000 }, async () => {
  const browser = await pw.chromium.launch();
  const t = await boot({ missing: { devon: ['user-follow-read'] }, fail: { 'GET /me/albums': [429, 'rate_limited', 'Spotify is busy: try again in 30 s.'] } });
  try {
    const { page, errors } = await phone(browser, t);
    let release;
    const held = new Promise((r) => { release = r; });
    await page.route('**/api/v1/music/browse/home', async (r) => { await held; await r.continue(); });
    await page.locator('[data-change]').first().tap();
    await page.waitForSelector('.mb-skel');
    await shot(page, 'loading');
    release();
    await page.waitForSelector('[data-brelink]');
    assert.match(await sheetText(page), /Re-link Spotify to enable/);
    assert.match(await sheetText(page), /Spotify is busy: try again in 30 s\./);
    await page.locator('.mb-shelf .mb-relink').scrollIntoViewIfNeeded();
    await shot(page, 'relink');
    // Re-link goes through casa's own link start (the login itself is the person's step).
    await page.locator('[data-brelink]').first().tap();
    await page.waitForFunction(() => location.hash.includes('relinked'));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    t.srv.close();
  }
});

test('Change music: the search bar on every page (live, recent searches per person) and Recently played first (phone)', { skip: !HAVE && 'playwright/chromium not available', timeout: 120000 }, async () => {
  const browser = await pw.chromium.launch();
  const t = await boot();
  try {
    const { page, errors } = await phone(browser, t);
    const tap = (sel) => page.locator(sel).first().tap();
    const searches = () => t.sp.calls.filter((c) => c.key === 'GET /search').length;

    // Home: the bar on top, then Recently played (tiles, then songs), then Your playlists with Liked Songs first.
    await tap('[data-change]');
    await page.waitForSelector('.mb-grid .mb-tile img');
    await page.waitForSelector('.mb-songs .mb-song img');
    const top = await page.evaluate(() => {
      const r = (s) => document.querySelector(s).getBoundingClientRect();
      return { bar: r('.mb-search input'), h: r('#mb-h-recent'), body: r('.mb-body') };
    });
    assert.ok(top.bar.height >= 48 && top.bar.width >= 260, `a big search bar (${top.bar.width}x${top.bar.height})`);
    assert.ok(top.bar.bottom <= top.body.top && top.h.top - top.body.top < 40, 'the bar is above the page, Recently played opens it');
    assert.equal(await page.locator('.mb-grid .mb-tile').count(), 6);
    assert.match(await page.locator('.mb-body').innerText(), /^Recently played[\s\S]*Songs[\s\S]*Your playlists\s*Liked Songs/);
    await page.waitForTimeout(150);
    await shot(page, 'home');

    // A recently played song plays now, in the playlist it was played from, in the rooms picked.
    await tap('.mb-song[data-bplay="0"]');
    await page.waitForFunction(() => /Playing in Kitchen/.test(document.querySelector('.mb-toast')?.textContent || ''));
    assert.deepEqual(t.plays.at(-1), { context_uri: 'spotify:playlist:PlSunday001', offset_uri: 'spotify:track:TrHarbor002', rooms: ['kitchen'] });

    // Tap the bar on Home: search opens over Home, nothing searched yet.
    await tap('#mb-q');
    await page.waitForSelector('.mb-body[data-view="search"]');
    assert.ok(await page.locator('[data-bback]').isVisible(), 'Back returns to Home');
    assert.match(await page.locator('.mb-body').innerText(), /Search for songs, artists/);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'mb-q');

    // Live results as you type, debounced (not one search per letter); the keyboard stays.
    const before = searches();
    await page.locator('#mb-q').pressSequentially('lantern', { delay: 40 });
    await page.waitForSelector('.mb-topres');
    assert.ok(searches() - before <= 2, `debounced: ${searches() - before} searches for 7 letters`);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'mb-q', 'results painted without taking the field away');
    assert.ok(await page.locator('[data-bclear]').isVisible());
    await page.waitForTimeout(150);
    await shot(page, 'search-live');

    // Enter keeps it as a recent search (this person's, on this device); Clear shows the recents.
    await page.locator('#mb-q').press('Enter');
    await page.waitForFunction(() => localStorage.getItem('casa.music.searches.devon') === '["lantern"]');
    await tap('#mb-q');
    await page.locator('#mb-q').fill('glass');
    await page.waitForFunction(() => /Glass Sky/.test(document.querySelector('.mb-topres')?.textContent || ''));
    await tap('.mb-card[data-bgo="album:AlGlassSky1"]');
    await page.waitForSelector('.mb-num');
    await tap('[data-bback]');
    await page.waitForSelector('.mb-topres');
    await tap('[data-bclear]');
    await page.waitForSelector('.mb-recents');
    assert.equal(await page.locator('#mb-q').inputValue(), '');
    assert.deepEqual(await page.locator('.mb-rq').allInnerTexts(), ['glass', 'lantern'], 'opening a result keeps the search too, newest first');
    await page.waitForTimeout(100);
    await shot(page, 'recents');
    await tap('.mb-rq[data-brq="1"]');
    await page.waitForFunction(() => /The Paper Lanterns/.test(document.querySelector('.mb-topres')?.textContent || ''));
    assert.equal(await page.locator('#mb-q').inputValue(), 'lantern');
    await tap('[data-bclear]');
    await page.waitForSelector('.mb-recents');
    await tap('[data-brdel="0"]');
    assert.deepEqual(await page.locator('.mb-rq').allInnerTexts(), ['glass']);
    await tap('[data-brclear]');
    await page.waitForFunction(() => !document.querySelector('.mb-recents') && !localStorage.getItem('casa.music.searches.devon'));

    // Back to Home: the bar is empty again. The bar also works from a detail page and Library.
    await tap('[data-bback]');
    await page.waitForSelector('.mb-body[data-view="home"] .mb-grid');
    assert.equal(await page.locator('#mb-q').inputValue(), '');
    await tap('[data-btab="library"]');
    await page.waitForSelector('[data-bgo="liked:"]');
    await tap('[data-bgo="playlist:PlSunday001"]');
    await page.waitForSelector('.mb-sheet .mb-track');
    assert.ok(await page.locator('#mb-q').isVisible(), 'the bar is on detail pages too');
    await tap('#mb-q');
    await page.locator('#mb-q').fill('mara');
    await page.waitForFunction(() => /Mara Vale/.test(document.querySelector('.mb-topres')?.textContent || ''));
    await tap('[data-bback]');
    await page.waitForSelector('.mb-hero');
    assert.match(await page.locator('.mb-hero').innerText(), /Sunday Kitchen/);
    assert.doesNotMatch(await page.locator('.mb-sheet').innerText(), DEVICE_WORDS);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    t.srv.close();
  }
});

test('Change music: without the recently-played permission Home shows Re-link, then Your playlists and Liked Songs big (phone)', { skip: !HAVE && 'playwright/chromium not available', timeout: 90000 }, async () => {
  const browser = await pw.chromium.launch();
  const t = await boot({ missing: { devon: ['user-read-recently-played'] } });
  try {
    const { page, errors } = await phone(browser, t);
    await page.locator('[data-change]').first().tap();
    await page.waitForSelector('.mb-hot [data-brelink]');
    await page.waitForSelector('.mb-shelf .mb-grid .mb-tile img');
    const txt = await page.locator('.mb-body').innerText();
    assert.match(txt, /^Recently played\s*Re-link Spotify to enable what you played recently[\s\S]*Your playlists\s*Liked Songs[\s\S]*Sunday Kitchen/);
    assert.ok(!t.sp.calls.some((c) => c.key === 'GET /me/player/recently-played'));
    await page.waitForTimeout(150);
    await shot(page, 'relink-home');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    t.srv.close();
  }
});
