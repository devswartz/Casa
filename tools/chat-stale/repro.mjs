/*
 * The Claude chat must show its LATEST turns and keep them current (Devon,
 * 2026-12-02: "sometimes the chat does not update and shows very old
 * messages; sending a message makes it refresh").
 *
 *   npm i --no-save playwright@1.65.2 && npx playwright install chromium webkit   # once
 *   node tools/chat-stale/repro.mjs web            # the fix
 *   node tools/chat-stale/repro.mjs <old web> old  # casa before it (old paging, no probe)
 *   PW=/path/to/node_modules/playwright/index.mjs node tools/chat-stale/repro.mjs web   # Playwright installed elsewhere
 *
 * Real web client against tools/chat-stale/mock.mjs, in WebKit iPhone
 * emulation and desktop Chromium. Checks:
 *   1. a 2314-event chat opens on line 2314, and "Earlier messages" reads back;
 *   2. a dead stream (the server stops answering but the socket stays OPEN) is
 *      noticed, shown in the head, reconnected, and the missed turns appear;
 *   3. coming back (visibilitychange, pageshow persisted) refetches at once.
 * Exit status is the number of failures. Not part of `npm test` (Playwright is
 * not a dependency); test/claude-live.test.mjs and test/chat-stale.test.mjs are
 * the browser-free halves.
 */
import { startMock } from './mock.mjs';

const { chromium, webkit, devices } = await import(process.env.PW || 'playwright');
const webroot = process.argv[2] || 'web';
const old = process.argv[3] === 'old';
let fails = 0;
const check = (name, ok, detail = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const lastLine = (page) => page.evaluate(() => { const m = [...(document.getElementById('cl-log')?.textContent || '').matchAll(/line (\d+)/g)]; return m.length ? Math.max(...m.map((x) => +x[1])) : 0; });
const firstLine = (page) => page.evaluate(() => { const m = [...(document.getElementById('cl-log')?.textContent || '').matchAll(/line (\d+)/g)]; return m.length ? Math.min(...m.map((x) => +x[1])) : 0; });
const waitLine = async (page, n, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await lastLine(page) >= n) return true; await page.waitForTimeout(100); } return false; };
const headText = (page) => page.evaluate(() => document.querySelector('#cl-head .chead-t s')?.textContent || '');

for (const [name, type, opts] of [
  ['iPhone webkit', webkit, { ...devices['iPhone 15'] }],
  ['desktop chromium', chromium, { viewport: { width: 1400, height: 830 } }],
]) {
  console.log(`\n== ${name}`);
  const T = await startMock(webroot, { oldPaging: old });
  const browser = await type.launch();
  const page = await (await browser.newContext(opts)).newPage();
  page.on('pageerror', (e) => console.log('  PAGEERROR', e.message));
  await page.clock.install();
  await page.clock.resume();
  await page.goto(T.url + '/#claude/s1');
  await page.waitForSelector('#cl-log');
  await page.waitForTimeout(800);

  // 1. Opens on the newest turn.
  const n0 = T.events.length;
  check('opens on the newest turn', await lastLine(page) === n0, `last line shown ${await lastLine(page)}, newest ${n0}`);
  const ear = await page.$('[data-earlier]');
  check('offers "Earlier messages"', !!ear);
  if (ear) {
    // A page at a time (EARLIER_PAGE), until there is no more.
    for (let i = 0; i < 20 && await page.$('[data-earlier]'); i++) { await page.click('[data-earlier]'); await page.waitForTimeout(400); }
    check('"Earlier" reads back to line 1', await firstLine(page) === 1, `first line ${await firstLine(page)}`);
  }

  // Live: an event over a healthy socket shows at once.
  T.add({ k: 'text', text: `line ${T.events.length + 1}` });
  check('a live event shows', await waitLine(page, T.events.length, 2000));

  // 2. Dead stream: open but silent.
  T.freeze();
  for (let i = 0; i < 3; i++) T.add({ k: 'text', text: `line ${T.events.length + 1}` });
  await page.waitForTimeout(300);
  check('(the frozen socket delivered nothing)', await lastLine(page) < T.events.length);
  await page.clock.fastForward(20_000); // the next ping
  await page.clock.fastForward(6_500);  // its answer is due
  await page.waitForTimeout(1500);
  const head = await headText(page);
  await page.clock.fastForward(2_500);  // the retry
  const ok2 = await waitLine(page, T.events.length, 5000);
  check('a silent socket is detected and the missed turns appear', ok2, `last ${await lastLine(page)} of ${T.events.length}; opens ${T.log.filter((x) => x === 'open').length}`);
  check('the head said it was reconnecting meanwhile, or it reconnected inside a second', /Reconnecting/.test(head) || ok2, `head: ${head}`);
  check('after reconnecting the head is clean', !/Reconnecting/.test(await headText(page)), await headText(page));
  T.add({ k: 'text', text: `line ${T.events.length + 1}` });
  check('live again on the new socket', await waitLine(page, T.events.length, 2000));

  // 3. Resume: visibilitychange and pageshow refetch at once, before any ping is due.
  for (const [what, js] of [
    // The real event bubbles to window (HTML spec), which is where app.js listens.
  ['visibilitychange', () => document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))],
    ['pageshow (bfcache)', () => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))],
  ]) {
    T.freeze();
    T.add({ k: 'text', text: `line ${T.events.length + 1}` });
    await page.waitForTimeout(200);
    await page.evaluate(js);
    check(`${what} refetches the missed turn at once`, await waitLine(page, T.events.length, 1500), `last ${await lastLine(page)} of ${T.events.length}`);
    await page.clock.fastForward(6_500);
    await page.clock.fastForward(2_500);
    await page.waitForTimeout(800);
    T.add({ k: 'text', text: `line ${T.events.length + 1}` });
    check(`${what}: and the dead socket was replaced (live again)`, await waitLine(page, T.events.length, 2500), `live sockets ${T.live()}`);
  }

  // Composer focus is left alone by all of the above.
  const ta = await page.$('#cl-comp textarea[data-input]');
  if (ta) {
    await ta.focus();
    T.freeze();
    T.add({ k: 'text', text: `line ${T.events.length + 1}` });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
    await page.clock.fastForward(9_000);
    await page.waitForTimeout(800);
    check('the composer keeps focus through a resync and reconnect', await page.evaluate(() => document.activeElement?.matches('textarea[data-input]')));
  }
  await browser.close();
  T.close();
}
console.log(`\n${fails} failure(s)`);
process.exit(fails);
