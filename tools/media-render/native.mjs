// The audiobook player's iOS-shell path: with a (fake) casaAudio message
// handler present, web/assets/books-player.js must hand the book to the native
// player (ios/Casa/BookAudio.swift) and drive the sync from its events, and
// must never touch its own <audio> elements. No Swift runs here: this checks
// the page's half of the bridge contract only.
//   node tools/media-render/native.mjs
// Same needs as run.mjs (`playwright` resolvable from this file, /tmp/bk-media).
import { chromium, devices } from 'playwright';
import { startMock } from '../movies-render/mock.mjs';
import { booksMock } from './books-mock.mjs';

const BM = booksMock();
const T = await startMock('web', { extra: (c) => BM.handle(c) });
const B = BM.B;
const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined });
const page = await ctx.newPage();
await page.addInitScript(() => {
  window.__audio = [];
  window.webkit = { messageHandlers: { casaAudio: { postMessage: (m) => window.__audio.push(JSON.parse(JSON.stringify(m))) } } };
});
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const msgs = () => page.evaluate(() => window.__audio);
const last = async (op) => (await msgs()).filter((m) => m.op === op).at(-1);
const fire = (ev) => page.evaluate((e) => window.casaAudioEvent(e), ev);
const wait = (ms) => page.waitForTimeout(ms);

await page.goto(T.url + '/#books/item/li_0000'); await page.waitForSelector('.bk-hero', { timeout: 8000 }); await wait(500);
await page.click('[data-playbook]'); await page.waitForSelector('#bk-player:not([hidden]) .bkp-sheet'); await wait(800);

const load = await last('load');
check('play body names the iOS device', B.plays.at(-1).body.device === 'casa-ios', JSON.stringify(B.plays.at(-1).body));
check('the book is handed to the native player at the resume point', load && load.at === 25 && load.play === true, JSON.stringify(load && { at: load.at, play: load.play }));
check('track URLs are absolute and keep their signatures', load && load.tracks.length > 1 && load.tracks.every((t) => /^http:\/\/127\.0\.0\.1:\d+\/.*sig=/.test(t.url) && typeof t.offset === 'number'), JSON.stringify(load?.tracks?.[0]));
check('chapters, title and duration go along', load && load.chapters.length > 1 && load.title && load.duration > 0);
check('no <audio> element was given a source', await page.evaluate(() => [...document.querySelectorAll('audio')].every((a) => !a.getAttribute('src'))));

// The player reports: playing at 10 s (the mock book is 60 s long).
await fire({ kind: 'state', load: load.load, at: 10, playing: true, stalled: false, listened: 0, rate: 1 });
await fire({ kind: 'state', load: load.load, at: 11, playing: true, stalled: false, listened: 1, rate: 1 });
await wait(200);
check('the clock follows the native position', /0:11/.test(await page.locator('[data-r="pos"]').innerText()), await page.locator('[data-r="pos"]').innerText());
check('the button shows Pause', (await page.locator('[data-p="toggle"]').getAttribute('aria-label')) === 'Pause');
check('a late event from an earlier load is ignored', await (async () => {
  await fire({ kind: 'state', load: load.load - 1, at: 999, playing: false, listened: 50 });
  await wait(100);
  return /0:11/.test(await page.locator('[data-r="pos"]').innerText());
})());

// Tap pause: a message goes out; the player's own report triggers the sync.
let ns = B.syncs.length;
await page.click('[data-p="toggle"]'); await wait(150);
check('pause is sent to the native player', Boolean(await last('pause')));
await fire({ kind: 'state', load: load.load, at: 16, playing: false, stalled: false, listened: 6, rate: 1 }); await wait(400);
check('the reported pause syncs the native position and real listening time', B.syncs.length > ns && B.syncs.at(-1).position_sec === 16 && B.syncs.at(-1).time_listened_sec === 6, JSON.stringify(B.syncs.at(-1)));

await page.click('[data-p="toggle"]'); await wait(150);
check('play is sent', Boolean(await last('play')));
await fire({ kind: 'state', load: load.load, at: 16, playing: true, listened: 6 });
await page.click('[data-p="fwd"]'); await wait(150);
check('+30 s is a native seek to 46', (await last('seek'))?.at === 46, JSON.stringify(await last('seek')));
ns = B.syncs.length;
await wait(1500);
check('the seek is synced after a moment', B.syncs.length > ns && B.syncs.at(-1).position_sec === 46, JSON.stringify(B.syncs.at(-1)));

// A lock-screen skip happens natively and is reported as `seeked`.
ns = B.syncs.length;
await fire({ kind: 'seeked', load: load.load, at: 50, playing: true, listened: 8 }); await wait(400);
check('a lock-screen skip is synced at once', B.syncs.length > ns && B.syncs.at(-1).position_sec === 50, JSON.stringify(B.syncs.at(-1)));

// speed and sleep go to the native player
await page.click('[data-p="speed"]'); await page.waitForSelector('.bkp-speeds'); await page.click('[data-speed="1.5"]'); await page.click('[data-p="pop-close"]');
check('speed is sent', (await last('rate'))?.rate === 1.5);
await page.click('[data-p="sleep"]'); await page.waitForSelector('.bkp-sleeps'); await page.click('[data-sleep="15"]'); await wait(200);
const sl = await last('sleep');
check('a 15 min sleep timer runs natively too', sl && sl.seconds > 890 && sl.seconds <= 900, JSON.stringify(sl));
await fire({ kind: 'sleep', load: load.load, at: 50, playing: false, listened: 9 }); await wait(300);
check('the native sleep firing clears the page timer', /Sleep/.test(await page.locator('[data-r="sleep"]').innerText()), await page.locator('[data-r="sleep"]').innerText());

// A failed file: the page opens a fresh session once and reloads at the same spot.
const np = B.plays.length;
await fire({ kind: 'error', load: load.load, at: 50, playing: false, listened: 9, reason: 'HTTP 403' }); await wait(800);
const reload = await last('load');
check('a native error re-opens the session and reloads where it was', B.plays.length === np + 1 && reload.load === load.load + 1 && reload.at === 50, JSON.stringify(reload && { load: reload.load, at: reload.at }));
await fire({ kind: 'error', load: reload.load, at: 50, playing: false, listened: 0, reason: 'HTTP 403' }); await wait(400);
check('a second failure is shown with the reason', /HTTP 403/.test(await page.locator('#bk-player').innerText()));

// End of the book.
await page.click('[data-retry]').catch(() => {}); await wait(800);
const l3 = await last('load');
await fire({ kind: 'state', load: l3.load, at: 30, playing: true, listened: 0 });
ns = B.syncs.length;
await fire({ kind: 'ended', load: l3.load, at: load.duration, playing: false, listened: 2 }); await wait(400);
check('the end of the book syncs the end position', B.syncs.length > ns && B.syncs.at(-1).position_sec >= load.duration - 1, JSON.stringify(B.syncs.at(-1)));

// Leaving the page stops the native player and closes the session.
const nc = B.closes.length;
await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide'))); await wait(400);
check('pagehide closes the session and stops the native player', B.closes.length > nc && Boolean(await last('stop')));

// The kill switch: casa.books.native = '0' keeps the web player.
await page.evaluate(() => localStorage.setItem('casa.books.native', '0'));
await page.reload(); await page.waitForSelector('#tabs', { timeout: 8000 });
await page.evaluate(() => { location.hash = 'books/item/li_0000'; }); await page.waitForSelector('.bk-hero'); await wait(400);
const before = (await msgs()).length;
await page.click('[data-playbook]'); await wait(1200);
check('with the switch off the web player is used', (await msgs()).length === before && B.plays.at(-1).body.device === 'casa-web' &&
  await page.evaluate(() => [...document.querySelectorAll('audio')].some((a) => a.getAttribute('src'))));

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close(); await T.close?.();
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
