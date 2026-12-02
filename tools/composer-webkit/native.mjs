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
const T = await startMock(process.argv[2], { sendDelay: 100 });
const browser = await webkit.launch();
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

// A. Browser (no handler): web composer visible, content not covered.
{
  const ctx = await browser.newContext({ ...devices['iPhone 15'] });
  const page = await ctx.newPage();
  await page.goto(T.url + '/#claude/s1'); await page.waitForSelector('#cl-comp textarea', { state: 'attached' }); await page.waitForTimeout(600);
  check('browser: web input row visible', await page.isVisible('#cl-comp .crowin'));
  const m = await page.evaluate(() => { const se = document.scrollingElement; return { gap: se.scrollHeight - (se.scrollTop + innerHeight), pad: parseFloat(getComputedStyle(document.body).paddingBottom), comp: document.querySelector('.ccomp').getBoundingClientRect().height }; });
  check('browser: page bottom padding = composer height', Math.abs(m.pad - m.comp) < 2, JSON.stringify(m));
  check('browser: opens at the latest message', m.gap < 4, JSON.stringify(m));
  await page.setViewportSize({ width: 393, height: 420 }); await page.waitForTimeout(300);
  const g2 = await page.evaluate(() => { const se = document.scrollingElement; return se.scrollHeight - (se.scrollTop + innerHeight); });
  check('browser: a shorter window (keyboard) keeps it at the latest', g2 < 4, String(g2));
  await ctx.close();
}

// B. CasaHub (handler present).
const ctx = await browser.newContext({ ...devices['iPhone 15'] });
await ctx.addInitScript(() => {
  window.__msgs = [];
  window.webkit = { messageHandlers: { casaComposer: { postMessage: (m) => window.__msgs.push(JSON.parse(JSON.stringify(m))) } } };
});
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
const last = () => page.evaluate(() => window.__msgs[window.__msgs.length - 1]);
await page.goto(T.url + '/#claude/s1'); await page.waitForSelector('#cl-comp textarea', { state: 'attached' }); await page.waitForTimeout(600);
check('native: web input row hidden', !(await page.isVisible('#cl-comp .crowin')));
let m = await last();
check('native: state open with key, placeholder, busy', m?.open === true && m.key === 's1' && m.busy === true && m.enabled === true && /follow-up/.test(m.placeholder), JSON.stringify(m));
const n0 = await page.evaluate(() => window.__msgs.length);
for (let i = 0; i < 20; i++) { T.overview(); T.meter(); }
await page.waitForTimeout(300);
check('native: live updates do not spam the shell', (await page.evaluate(() => window.__msgs.length)) - n0 <= 1);
T.setStatus('idle'); await page.waitForTimeout(200);
m = await last();
check('native: status change reaches the shell', m.busy === false && m.placeholder === 'Reply to Claude…', JSON.stringify(m));
// typing natively mirrors into the page (slash menu)
await page.evaluate(() => window.casaComposer.input({ key: 's1', text: '/rev' }));
await page.waitForTimeout(100);
check('native: slash menu follows native typing', await page.isVisible('.cslash button[data-cmd="review"]'));
await page.tap('.cslash button[data-cmd="review"]'); await page.waitForTimeout(100);
m = await last();
check('native: picking a command prefills the native box', m.prefill === true && m.draft === '/review ', JSON.stringify(m));
// send through the one path, with an image
T.sends.length = 0;
const ok = await page.evaluate(() => window.casaComposer.send({ key: 's1', text: 'from native', images: [{ mime: 'image/jpeg', data: '/9j/AA==' }] }));
check('native: send() resolves true and posts text + image', ok === true && T.sends.length === 1 && T.sends[0].text === 'from native' && T.sends[0].images === 1, JSON.stringify(T.sends));
const bad = await page.evaluate(() => window.casaComposer.send({ key: 's2', text: 'wrong chat' }));
check('native: send() for another chat is refused', bad === false && T.sends.length === 1);
T.sendFail = 1;
const failed = await page.evaluate(() => window.casaComposer.send({ key: 's1', text: 'x' }));
check('native: failed send resolves false with a banner', failed === false && /Not sent/.test(await page.textContent('.banner')));
// sending flag goes true then false
T.sendDelay = 500;
const p = page.evaluate(() => window.casaComposer.send({ key: 's1', text: 'slow' }));
await page.waitForTimeout(150);
m = await last();
check('native: sending state is reported', m.sending === true, JSON.stringify(m));
await p; await page.waitForTimeout(50);
m = await last();
check('native: sending clears afterwards', m.sending === false);
// navigation closes and reopens with the next key
await page.evaluate(() => { location.hash = '#claude'; }); await page.waitForTimeout(300);
m = await last();
check('native: leaving the chat closes the bar', m.open === false, JSON.stringify(m));
await page.evaluate(() => { location.hash = '#claude/s2'; }); await page.waitForTimeout(500);
m = await last();
check('native: next chat opens with its key', m.open === true && m.key === 's2', JSON.stringify(m));
await page.evaluate(() => { location.hash = '#home'; }); await page.waitForTimeout(300);
check('native: another tab closes the bar', (await last()).open === false);
// draft mirrored to storage survives reload
await page.evaluate(() => window.casaComposer.input({ key: 's1', text: 'kept' }));
await page.goto(T.url + '/#claude/s1'); await page.waitForSelector('#cl-comp textarea', { state: 'attached' }); await page.waitForTimeout(500);
m = await last();
check('native: after a reload the page offers the same draft', m.draft === 'kept' && m.prefill === false, JSON.stringify(m));
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
await browser.close(); T.close(); process.exit(0);
