// Renders Movies & TV against mock.mjs on an iPhone-sized viewport, saves screenshots and
// checks behaviour (reports, errors, requests).
//   node tools/movies-render/run.mjs [outdir]     needs `playwright` resolvable and /tmp/mv-media from ffmpeg
import { chromium, devices } from 'playwright';
import { startMock } from './mock.mjs';

const out = process.argv[2] || '/home/agent/movies-tv/survey/screens';
const T = await startMock('web');
const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|WebSocket/.test(m.text())) errors.push('console: ' + m.text()); });
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const shot = (n) => page.screenshot({ path: `${out}/${n}.png` });
const go = async (hash, wait = '#view-movies .mv-top, #view-movies .mv-err') => { await page.evaluate((h) => { location.hash = h; }, hash); await page.waitForSelector(wait); await page.waitForTimeout(500); };
const text = () => page.locator('#view-movies').innerText();

await page.goto(T.url + '/#movies'); await page.waitForSelector('#view-movies .mv-rail', { timeout: 8000 }); await page.waitForTimeout(600);
check('home shows Continue watching, Next up, Latest, libraries', /Continue watching/i.test(await text()) && /Next up/i.test(await text()) && /Latest/i.test(await text()) && /TV Shows/.test(await text()));
check('Media tab is lit (Movies & TV moved from More to Media)', await page.locator('#tabs .sel').innerText().then((t) => /Media/.test(t)));
await shot('01-home');

await go('movies/lib/' + '0'.repeat(30) + '5a'); await page.waitForSelector('.mv-grid'); await page.waitForTimeout(400);
check('library grid + count', (await page.locator('.mv-grid .mv-card').count()) === 25, String(await page.locator('.mv-grid .mv-card').count()));
await shot('02-library');
await page.selectOption('[data-sort]', 'year'); await page.waitForTimeout(400);
check('sort re-fetches', T.state.last.includes('/items'));

await go('movies/find/' + encodeURIComponent('dun')); await page.waitForSelector('.mv-grid'); await shot('03-search');
check('search finds Dune', (await page.locator('.mv-card b').allInnerTexts()).some((t) => /Dune/.test(t)));
await go('movies/find/zzzz'); check('search with no hits says so', /Nothing in the library matches/.test(await text()));

const id = (n) => n.toString(16).padStart(32, '0');
await go('movies/item/' + id(1), '.mv-hero'); await page.waitForTimeout(500);
check('detail: pickers default to Default', (await page.$$eval('[data-pick]', (s) => s.map((x) => x.value))).every((v) => v === ''));
check('detail: Resume offered', /Resume 0:06/.test(await text()));
await shot('04-item-movie');

await go('movies/item/' + id(50), '#mv-eps .mv-ep'); await page.waitForTimeout(500);
check('series -> next-up season selected with episodes', (await page.locator('.mv-ep').count()) === 3 && /Season 2/.test(await text()));
await shot('05-series');
await page.click('[data-season]:has-text("Season 1")'); await page.waitForTimeout(500);
check('season switch', /Watched/.test(await text()));

// --- player
await go('movies/item/' + id(1), '.mv-hero');
await page.selectOption('[data-pick="audio"]', '2');
await page.click('[data-play="resume"]');
await page.waitForSelector('.mvp video'); await page.waitForFunction(() => { const v = document.querySelector('.mvp video'); return v && v.currentTime > 7 && !v.paused; }, null, { timeout: 15000 }).catch(() => {});
await page.waitForTimeout(600);
const play = T.plays.at(-1);
check('play body: audio picked, no subtitle key, resume start', play.body.audio_index === 2 && !('subtitle_index' in play.body) && play.body.start_sec === 6, JSON.stringify(play.body));
const t0 = await page.evaluate(() => document.querySelector('.mvp video').currentTime);
check('video started at the resume point, not 0', t0 >= 6, String(t0));
check('reported playing', T.reports.some((r) => r.kind === 'playing'), JSON.stringify(T.reports.at(-1)));
check('method badge', /Remux/.test(await page.locator('.mvp-badges').innerText()));
await shot('06-player-remux');
await page.click('.mvp video', { position: { x: 10, y: 10 } }).catch(() => {});
await page.evaluate(() => document.querySelector('.mvp video').pause()); await page.waitForTimeout(300);
check('pause reports progress', T.reports.at(-1).kind === 'progress' && T.reports.at(-1).paused === true, JSON.stringify(T.reports.slice(-3)));
await page.evaluate(() => { document.querySelector('.mvp video').currentTime = 20; }); await page.waitForTimeout(500);
check('seek reports progress at the new position', Math.abs(T.reports.at(-1).position_sec - 20) < 1.5, JSON.stringify(T.reports.at(-1)));
await page.click('[data-x="gear"]'); await page.waitForTimeout(300); await shot('07-player-sheet');
await page.selectOption('.mvp [data-pick="subtitle"]', '5'); await page.waitForTimeout(900);
check('picking an image subtitle re-plays with it and shows Burn-in', T.plays.at(-1).body.subtitle_index === 5 && /Burn-in/.test(await page.locator('.mvp-badges').innerText()));
check('restart sent stopped for the old session', T.reports.some((r) => r.kind === 'stopped'));
const before = T.reports.length;
await page.click('.mvp [data-x="close"]'); await page.waitForTimeout(500);
check('close reports stopped', T.reports.slice(before).some((r) => r.kind === 'stopped'));
check('player removed', (await page.locator('.mvp').count()) === 0);

// progress timer (10s)
await go('movies/item/' + id(3), '.mv-hero'); await page.click('[data-play]'); await page.waitForSelector('.mvp video');
await page.waitForFunction(() => document.querySelector('.mvp video')?.currentTime > 0.5, null, { timeout: 10000 });
const n0 = T.reports.filter((r) => r.kind === 'progress').length; await page.waitForTimeout(10800);
check('progress every ~10s while playing', T.reports.filter((r) => r.kind === 'progress').length > n0);
check('audio transcode badge', /Audio transcode/.test(await page.locator('.mvp-badges').innerText())); await shot('08-player-audio-transcode');
const nb = T.reports.length;
await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide'))); await page.waitForTimeout(400);
check('pagehide reports stopped (keepalive)', T.reports.slice(nb).some((r) => r.kind === 'stopped'));
await page.click('.mvp [data-x="close"]');

// HLS through hls.js
await go('movies/item/' + id(2), '.mv-hero'); await page.click('[data-play]'); await page.waitForSelector('.mvp video');
await page.waitForFunction(() => document.querySelector('.mvp video')?.currentTime > 1, null, { timeout: 15000 }).then(() => check('hls.js plays an HLS stream', true), () => check('hls.js plays an HLS stream', false, await0(page)));
async function await0(p) { return p.locator('.mvp-msg').innerText().catch(() => ''); }
await shot('09-player-hls-transcode'); await page.click('.mvp [data-x="close"]');

// play failure
T.fail.play = true; await go('movies/item/' + id(4), '.mv-hero'); await page.click('[data-play]'); await page.waitForSelector('.mvp .mv-err'); 
check('play failure shown with reason', /refused casa/.test(await page.locator('.mvp-msg').innerText())); await shot('10-player-error'); await page.click('.mvp [data-x="close"]'); T.fail.play = false;

// discover
await go('movies/discover'); await page.waitForSelector('.mv-grid .mv-card'); await page.waitForTimeout(500); await shot('11-discover');
const chips = await page.locator('.mv-chip').allInnerTexts();
check('status chips: Available, Downloading 42%, Requested, Not available yet', ['Available', 'Downloading 42%', 'Requested', 'Not available yet'].every((c) => chips.includes(c)), chips.join('|'));
await go('movies/discover/find/' + encodeURIComponent('dune')); await page.waitForTimeout(300); check('discover search', (await page.locator('.mv-grid .mv-card').count()) === 1);
await go('movies/title/movie/900', '.mv-hero'); await page.waitForTimeout(400); await shot('12-title-movie');
await page.click('[data-request]'); await page.waitForSelector('.mv-ok'); await page.waitForTimeout(300);
check('movie request body', JSON.stringify(T.requests.at(-1)) === '{"type":"movie","tmdb_id":"900"}', JSON.stringify(T.requests.at(-1)));
await shot('13-title-requested');
await go('movies/title/tv/904', '.mv-hero'); await page.waitForSelector('.mv-seasons'); await page.waitForTimeout(400); await shot('14-title-tv');
await page.uncheck('[data-season-n="2"]'); await page.click('[data-request]'); await page.waitForSelector('.mv-ok');
check('tv request lists the ticked seasons', JSON.stringify(T.requests.at(-1)) === '{"type":"tv","tmdb_id":"904","seasons":[1,3]}', JSON.stringify(T.requests.at(-1)));
await go('movies/title/movie/901', '.mv-hero'); check('available title offers Play and no Request', (await page.locator('[data-playlib]').count()) === 1 && (await page.locator('[data-request]').count()) === 0);
await go('movies/requests'); await page.waitForSelector('.mv-reqs'); await shot('15-requests');
check('my requests list', (await page.locator('.mv-reqs li').count()) === 3);

// errors are visible
T.fail.all = true; await go('movies'); await page.waitForSelector('.mv-err'); await shot('16-error-jellyfin');
check('upstream down: error with reason, no empty library', /refused the connection/.test(await text()) && !/Nothing/.test(await text())); T.fail.all = false;
T.fail.seerr = true; await go('movies/discover/tv'); await page.waitForSelector('.mv-err'); await shot('17-error-jellyseerr');
check('jellyseerr not configured shows reason', /not configured/.test(await text()));
await page.setViewportSize({ width: 1280, height: 800 }); T.fail.seerr = false; await go('movies'); await page.waitForSelector('.mv-rail'); await shot('18-desktop');

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close(); T.close();
console.log(fails ? `${fails} FAILED` : 'ALL PASSED'); process.exit(fails);
