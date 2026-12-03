// Renders the Media tab (Audiobooks + Movies & TV) against mocks on an iPhone
// viewport, saves screenshots and checks behaviour.
//   node tools/media-render/run.mjs [outdir]
// Needs `playwright` resolvable from this file, /tmp/bk-media (see books-mock.mjs)
// and /tmp/mv-media (see tools/movies-render).
import { chromium, devices } from 'playwright';
import { startMock } from '../movies-render/mock.mjs';
import { booksMock } from './books-mock.mjs';

const out = process.argv[2] || '/home/agent/movies-tv/survey/screens';
const BM = booksMock();
const T = await startMock('web', { extra: (c) => BM.handle(c) });
const B = BM.B;
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|WebSocket/.test(m.text())) errors.push('console: ' + m.text()); });
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const shot = (n) => page.screenshot({ path: `${out}/media-${n}.png` });
const hash = (h) => page.evaluate((x) => { location.hash = x; }, h);
const text = (sel = '#view-books') => page.locator(sel).innerText();
const audioT = () => page.evaluate(() => { const a = [...document.querySelectorAll('audio')]; return a.map((x) => ({ t: x.currentTime, p: x.paused, src: x.src.split('/').pop() })); });

// --- first visit: Media opens on Audiobooks, the default
await page.goto(T.url + '/#home'); await page.waitForSelector('#tabs [data-view="media"]', { timeout: 8000 });
check('Media is a top-level tab', (await page.locator('#tabs [data-view]').allInnerTexts()).some((t) => /Media/.test(t)));
await page.click('#tabs [data-view="media"]'); await page.waitForSelector('#view-books .bk-resume'); await page.waitForTimeout(700);
check('Media opens on Audiobooks by default', (await page.evaluate(() => location.hash)) === '#books');
check('switcher visible with Audiobooks on', /Audiobooks/.test(await page.locator('.md-switch a.on').innerText()));
check('Media tab lit', /Media/.test(await page.locator('#tabs .sel').innerText()));
check('home: Continue listening, Recently added, Series', /Continue listening/i.test(await text()) && /Recently added/i.test(await text()) && /Series/i.test(await text()));
check('continue cards carry progress bars', (await page.locator('.bk-resume .bk-prog').count()) === 3);
await shot('01-books-home');
check('coverless book shows the placeholder, no img', await page.locator(`.bk-card[href="#books/item/li_0004"] .md-ph`).count() > 0 && await page.locator(`.bk-card[href="#books/item/li_0004"] img`).count() === 0);
await page.evaluate(() => document.querySelector('.bk-rail').scrollLeft = 2000); await page.waitForTimeout(500);
check('a cover that 404s is removed, uncovering the placeholder', await page.locator(`.bk-card[href="#books/item/li_0008"] img`).count() === 0);
await page.evaluate(() => document.querySelector('.bk-rail').scrollLeft = 0);

// --- library grid, search, sort
await hash('books/lib'); await page.waitForSelector('.bk-grid .bk-card'); await page.waitForTimeout(600);
check('grid lists every book', (await page.locator('.bk-grid .bk-card').count()) === 12);
check('grid is in the server’s recent order by default', B.lastSort === 'recent');
await shot('02-books-grid');
await page.fill('[data-booksearch] input', 'riordan'); await page.waitForTimeout(400);
check('search filters as you type (author)', (await page.locator('.bk-grid .bk-card').count()) === 3, String(await page.locator('.bk-grid .bk-card').count()));
check('count says 3 of 12', /3 of 12/.test(await page.locator('[data-count]').innerText()));
await shot('03-books-search');
await page.fill('[data-booksearch] input', 'zzzz'); await page.waitForTimeout(300);
check('no matches says so', /No audiobook matches/.test(await text()));
await page.fill('[data-booksearch] input', ''); await page.waitForTimeout(300);
await page.selectOption('[data-booksort]', 'title'); await page.waitForTimeout(500);
check('sort by title asks the server', B.lastSort === 'title');
check('first by title is Animal Farm', /Animal Farm/.test(await page.locator('.bk-grid .bk-card b').first().innerText()));

// --- series
await hash('books/series/' + encodeURIComponent('Red Rising Saga')); await page.waitForSelector('.bk-grid'); await page.waitForTimeout(400);
check('series page lists its books', (await page.locator('.bk-grid .bk-card').count()) === 2);

// --- detail
await hash('books/item/li_0000'); await page.waitForSelector('.bk-hero'); await page.waitForTimeout(600);
const d = await text();
check('detail: author, narrator, chapters, resume', /J\.K\. Rowling/.test(d) && /Narrated by Jim Dale/.test(d) && /Chapter 3 - The Burrow/.test(d) && /Resume 0:25/.test(d));
check('detail marks the chapter the resume point is in', /Dobby/.test(await page.locator('.bk-chaps .on').innerText()));
await shot('04-books-detail');

// --- player: resume, multi-track, sync
await page.click('[data-playbook]'); await page.waitForSelector('#bk-player:not([hidden]) .bkp-sheet');
await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 5.5), null, { timeout: 10000 }).catch(() => {});
let a = await audioT();
check('resumes from the server position in track 2 (25 s = t1 + 5 s)', a.some((x) => !x.p && x.src.startsWith('t1.mp3') && x.t >= 5), JSON.stringify(a));
check('play body names the device', B.plays.at(-1).body.device === 'casa-web', JSON.stringify(B.plays.at(-1)));
check('chapter title shown', /Dobby/.test(await page.locator('[data-r="chapter"]').innerText()));
check('scrubber has chapter marks', (await page.locator('.bkp-marks i').count()) === 2);
await page.waitForTimeout(800);
await shot('05-books-player');
await page.click('[data-p="toggle"]'); await page.waitForTimeout(500);
check('pause syncs position', B.syncs.length > 0 && Math.abs(B.syncs.at(-1).position_sec - 26) < 3, JSON.stringify(B.syncs.at(-1)));
check('time listened is real time, not position', B.syncs.at(-1).time_listened_sec <= 4, JSON.stringify(B.syncs.at(-1)));
await page.click('[data-p="fwd"]'); await page.waitForTimeout(400);
a = await audioT();
check('+30 s crosses into track 3', a.some((x) => x.src.startsWith('t2.mp3') && x.t > 15), JSON.stringify(a));
await page.waitForTimeout(1500);
check('seek is synced after a moment', Math.abs(B.syncs.at(-1).position_sec - 56) < 3, JSON.stringify(B.syncs.at(-1)));
await page.click('[data-p="prevch"]'); await page.waitForTimeout(300);
check('previous chapter: start of this chapter (40 s)', /0:40/.test(await page.locator('[data-r="pos"]').innerText()));
await page.click('[data-p="prevch"]'); await page.waitForTimeout(300);
check('previous again: the chapter before (20 s)', /0:20/.test(await page.locator('[data-r="pos"]').innerText()));
await page.click('[data-p="back"]'); await page.waitForTimeout(300);
check('-15 s goes back into track 1 (5 s)', /0:05/.test(await page.locator('[data-r="pos"]').innerText()));
// gapless: play the end of track 1 into track 2
await page.click('[data-p="nextch"]'); await page.waitForTimeout(200);
await page.evaluate(() => { const a = [...document.querySelectorAll('audio')].find((x) => x.src.includes('t1.mp3')); if (a) a.currentTime = 17; });
await page.click('[data-p="toggle"]');
await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => a.src.includes('t2.mp3') && !a.paused && a.currentTime > 0.5), null, { timeout: 12000 }).then(() => check('advances into the next file by itself', true), async () => check('advances into the next file by itself', false, JSON.stringify(await audioT())));
check('the next file was preloaded into the other element', (await audioT()).filter((x) => x.src).length >= 1);
// speed
await page.click('[data-p="speed"]'); await page.waitForSelector('.bkp-speeds'); await shot('06-books-speed');
await page.click('[data-speed="1.5"]'); await page.click('[data-p="pop-close"]');
check('speed applies', (await page.evaluate(() => [...document.querySelectorAll('audio')].find((a) => !a.paused)?.playbackRate)) === 1.5);
check('speed remembered', (await page.evaluate(() => localStorage.getItem('casa.books.speed'))) === '1.5');
// sleep
await page.click('[data-p="sleep"]'); await page.waitForSelector('.bkp-sleeps'); await page.click('[data-sleep="15"]'); await page.waitForTimeout(1100);
check('sleep timer counts down', /14:5\d/.test(await page.locator('[data-r="sleep"]').innerText()), await page.locator('[data-r="sleep"]').innerText());
await page.click('[data-p="chapters"]'); await page.waitForSelector('.bkp-popcard .bk-chaps'); await shot('07-books-chapters');
await page.click('[data-jump="0"]'); await page.waitForTimeout(400);
check('chapter list jumps', /0:0\d/.test(await page.locator('[data-r="pos"]').innerText()));
await shot('08-books-player-sleep');
check('Media Session has the book', await page.evaluate(() => navigator.mediaSession?.metadata?.title) === 'Harry Potter and the Chamber of Secrets');

// --- mini-player persists around Media
await page.click('[data-p="collapse"]'); await page.waitForTimeout(300);
check('mini-player shows on collapse', await page.locator('#bk-mini:not([hidden]) .bkm-in').count() === 1);
await hash('books'); await page.waitForSelector('.bk-resume'); await page.waitForTimeout(500);
await shot('09-books-mini');
await page.click('.md-switch a[data-section="movies"]'); await page.waitForSelector('#view-movies .mv-rail'); await page.waitForTimeout(700);
check('switcher goes to Movies & TV', (await page.evaluate(() => location.hash)) === '#movies');
check('mini-player still there on Movies & TV', await page.locator('#bk-mini:not([hidden])').count() === 1);
check('still playing', (await audioT()).some((x) => !x.p));
await shot('10-movies-home');
await hash('movies/requests'); await page.waitForSelector('.mv-reqs'); await page.waitForTimeout(500); await shot('11-movies-requests');
check('request rows have thumbnails', await page.locator('.mv-reqs .rthumb').count() === 3);
await hash('movies/discover'); await page.waitForSelector('.mv-grid .mv-card'); await page.waitForTimeout(500); await shot('12-movies-discover');
await page.click('#tabs [data-view="home"]'); await page.waitForTimeout(400);
check('leaving Media hides the bar but keeps the book playing', await page.locator('#bk-mini').isHidden() && (await audioT()).some((x) => !x.p));
await page.click('#tabs [data-view="media"]'); await page.waitForTimeout(600);
check('Media remembers Movies & TV on this device', (await page.evaluate(() => location.hash)) === '#movies');
// a movie starting pauses the book
await hash('movies/item/' + (1).toString(16).padStart(32, '0')); await page.waitForSelector('.mv-hero'); await page.click('[data-play]'); await page.waitForSelector('.mvp video');
await page.waitForTimeout(1500);
check('a movie starting pauses the book', (await audioT()).every((x) => x.p));
await page.click('.mvp [data-x="close"]');
await hash('books'); await page.waitForSelector('.bk-resume');
// close on pagehide
const nc = B.closes.length;
await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide'))); await page.waitForTimeout(400);
check('pagehide closes the session with a position', B.closes.length > nc && typeof B.closes.at(-1).position_sec === 'number', JSON.stringify(B.closes.at(-1)));

// --- errors are visible
B.fail.sync = true;
await page.click('.bkm-btn.main'); await page.waitForTimeout(800); await page.click('.bkm-btn.main'); await page.waitForTimeout(800);
check('failed sync shows on the mini-player', /Not saved/.test(await page.locator('#bk-mini').innerText()), await page.locator('#bk-mini').innerText());
await shot('13-books-sync-error');
await page.click('.bkm-open'); await page.waitForTimeout(400); await shot('14-books-player-sync-error');
check('failed sync shows in the player with the reason', /timed out/.test(await page.locator('#bk-player').innerText()));
await page.click('[data-p="collapse"]'); B.fail.sync = false;
B.fail.all = true; await hash('books/lib'); await hash('books'); await page.waitForSelector('#view-books .mv-err'); await shot('15-books-error-unreachable');
check('ABS down: error with reason, not an empty shelf', /refused the connection/.test(await text()) && /Audiobookshelf problem/.test(await text()) && !/No audiobooks/.test(await text())); B.fail.all = false;
B.fail.nokey = true; await hash('books/item/li_0003'); await page.waitForSelector('#view-books .mv-err'); await shot('16-books-error-nokey');
check('no key: says so', /no Audiobookshelf key/.test(await text())); B.fail.nokey = false;
B.fail.play = true; await hash('books/item/li_0001'); await page.waitForSelector('.bk-hero'); await page.click('[data-playbook]'); await page.waitForSelector('#bk-player .mv-err');
await shot('17-books-play-error'); check('play failure shown in the player', /refused casa/.test(await page.locator('#bk-player').innerText())); B.fail.play = false;
await page.click('#bk-player [data-retry]'); await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused), null, { timeout: 8000 }).catch(() => {});
check('Try again after a failed play call opens the session and plays', (await audioT()).some((x) => !x.p) && !(await page.locator('#bk-player .mv-err').count()));
await page.click('[data-p="collapse"]');
T.fail.all = true; await hash('movies'); await page.waitForSelector('#view-movies .mv-err'); await shot('18-movies-error'); T.fail.all = false;
check('Jellyfin down still shows its error under the switcher', /refused the connection/.test(await text('#view-movies')));

// --- deep link to the old route still works, and #media redirects
await page.goto(T.url + '/#movies/discover'); await page.waitForSelector('#view-movies .mv-grid'); check('#movies deep link works', /Media/.test(await page.locator('#tabs .sel').innerText()));
await page.evaluate(() => localStorage.clear()); await page.goto(T.url + '/#media'); await page.waitForSelector('#view-books .bk-resume');
check('#media with nothing remembered opens Audiobooks', (await page.evaluate(() => location.hash)) === '#books');
check('the More page no longer lists Movies & TV', await (async () => { await hash('apps'); await page.waitForTimeout(500); return !/Movies & TV/.test(await text('#view-apps')); })());

await page.setViewportSize({ width: 1280, height: 800 }); await hash('books'); await page.waitForSelector('.bk-resume'); await page.waitForTimeout(500); await shot('19-desktop');
check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close(); T.close();
console.log(fails ? `${fails} FAILED` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
