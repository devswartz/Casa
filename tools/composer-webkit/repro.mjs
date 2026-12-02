/*
 * The Claude composer, typed at in WebKit under iPhone emulation while live
 * updates pour in (web/assets/composer.js says what broke and why).
 *
 *   npm i --no-save playwright@1.65.2 && npx playwright install webkit   # once; Linux may also need `sudo npx playwright install-deps webkit`
 *   node tools/composer-webkit/repro.mjs web    # the web composer: text, caret, selection, drafts, Send
 *   node tools/composer-webkit/native.mjs web   # the page's half of CasaHub's native composer, with a fake shell
 *
 * Against origin/main at 2f0519b repro.mjs scored 10/18 (and the Send button
 * could not be tapped at all while updates arrived); after the fix, 18/18.
 * Not part of `npm test`: Playwright is not a dependency of this repo.
 */
import { webkit, devices } from 'playwright';
import { startMock } from './mock.mjs';
const webroot = process.argv[2];
const T = await startMock(webroot);
const browser = await webkit.launch();
const ctx = await browser.newContext({ ...devices['iPhone 15'] });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
const results = [];
const check = (name, ok, detail = '') => { results.push([ok, name]); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const TA = '#cl-comp textarea[data-input]';
let flood = null;
const startFlood = (ms = 40) => { let n = 0; flood = setInterval(() => { n++; T.overview(); T.meter(); if (n % 5 === 0) T.setStatus(n % 10 ? 'idle' : 'running'); }, ms); };
const stopFlood = () => { clearInterval(flood); T.setStatus('running'); };
const val = () => page.inputValue(TA);
// A finger: lands at the button's coordinates now, with no wait for it to hold still.
const tapSend = async () => { const b = await page.$('#cl-comp [data-send]'); const r = await b.boundingBox(); await page.touchscreen.tap(r.x + r.width / 2, r.y + r.height / 2); };
const caret = () => page.$eval(TA, (t) => [t.selectionStart, t.selectionEnd]);

await page.goto(T.url + '/#claude/s1');
await page.waitForSelector(TA);
await page.waitForTimeout(400);

// 1. Typing while live updates arrive: every key lands, the node survives.
await page.tap(TA);
await page.evaluate((sel) => { window.__ta = document.querySelector(sel); }, TA);
startFlood();
const typed = 'The quick brown fox jumps over the lazy dog';
await page.keyboard.type(typed, { delay: 25 });
stopFlood();
await page.waitForTimeout(150);
check('typed text intact under live updates', (await val()) === typed, JSON.stringify(await val()));
check('caret at end after typing', JSON.stringify(await caret()) === JSON.stringify([typed.length, typed.length]), JSON.stringify(await caret()));
check('textarea node never replaced', await page.evaluate((sel) => window.__ta === document.querySelector(sel), TA));
check('textarea still focused', await page.evaluate((sel) => document.activeElement === document.querySelector(sel), TA));

// 2. Caret in the middle, then type during updates: caret must not jump.
await page.$eval(TA, (t) => { t.focus(); t.setSelectionRange(4, 4); });
startFlood();
await page.keyboard.type('very ', { delay: 30 });
stopFlood();
await page.waitForTimeout(150);
const want2 = 'The very quick brown fox jumps over the lazy dog';
check('mid-text insert lands at the caret', (await val()) === want2, JSON.stringify(await val()));
check('caret stays after the insert', (await caret())[0] === 9, JSON.stringify(await caret()));
// a selection survives a repaint
await page.$eval(TA, (t) => t.setSelectionRange(4, 8));
T.overview(); T.meter(); await page.waitForTimeout(150);
check('selection survives a repaint', JSON.stringify(await caret()) === '[4,8]', JSON.stringify(await caret()));

// 3. Slash menu while typing does not eat keys.
await page.$eval(TA, (t) => { t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); t.focus(); });
startFlood();
await page.keyboard.type('/rev', { delay: 30 });
stopFlood(); await page.waitForTimeout(100);
check('slash command typed intact', (await val()) === '/rev', JSON.stringify(await val()));
await page.$eval(TA, (t) => { t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); });

// 4. Draft per session: survives navigation and reload.
await page.tap(TA);
await page.keyboard.type('draft for s1', { delay: 5 });
await page.evaluate(() => { location.hash = '#claude/s2'; });
await page.waitForTimeout(500);
await page.evaluate(() => { location.hash = '#claude/s1'; });
await page.waitForSelector(TA); await page.waitForTimeout(500);
check('draft survives navigating away and back', (await val()) === 'draft for s1', JSON.stringify(await val()));
await page.reload(); await page.waitForSelector(TA); await page.waitForTimeout(600);
check('draft survives a reload', (await val()) === 'draft for s1', JSON.stringify(await val()));

// 5. Send: a tap during live updates sends exactly once and clears.
T.sends.length = 0;
startFlood(20);
const stable = await page.tap('#cl-comp [data-send]', { timeout: 3000, trial: true }).then(() => true, () => false);
check('Send button holds still under live updates (Playwright can tap it)', stable);
await tapSend();
await page.waitForTimeout(700);
stopFlood();
check('send tapped during updates posts once', T.sends.length === 1 && T.sends[0].text === 'draft for s1', JSON.stringify(T.sends));
check('box empty after a successful send', (await val()) === '', JSON.stringify(await val()));

// 6. Typing the next message while the previous send is in flight is not wiped.
T.sendDelay = 800; T.sends.length = 0;
await page.tap(TA); await page.keyboard.type('first', { delay: 5 });
await tapSend();
await page.waitForTimeout(100);
await page.tap(TA); await page.keyboard.type('second', { delay: 5 });
await page.waitForTimeout(1200);
check('text typed during an in-flight send survives it', (await val()) === 'second', JSON.stringify(await val()));
await page.$eval(TA, (t) => { t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); });

// 7. A failed send keeps the text, says why, and the next Send works.
T.sendDelay = 100; T.sendFail = 1; T.sends.length = 0;
await page.tap(TA); await page.keyboard.type('retry me', { delay: 5 });
await tapSend();
await page.waitForTimeout(500);
const bannerText = await page.$eval('.banner', (b) => b.textContent).catch(() => '');
check('failed send keeps the text', (await val()) === 'retry me', JSON.stringify(await val()));
check('failed send says why', /Not sent/.test(bannerText), JSON.stringify(bannerText));
await tapSend();
await page.waitForTimeout(500);
check('send works again after a failure', T.sends.length === 2 && (await val()) === '', JSON.stringify(T.sends));

// 8. A hung request does not leave Send dead forever (stuck CL.sending).
T.sendDelay = 3_600_000; T.sends.length = 0;
await page.tap(TA); await page.keyboard.type('hang', { delay: 5 });
await tapSend();
await page.waitForTimeout(300);
const sendingShown = await page.$eval('#cl-comp [data-send]', (b) => b.classList.contains('sending') || b.getAttribute('aria-busy') === 'true').catch(() => false);
check('an in-flight send is visible on the button', sendingShown);

console.log(`\n${results.filter((r) => r[0]).length}/${results.length} passed`);
await browser.close(); T.close();
process.exit(0);
