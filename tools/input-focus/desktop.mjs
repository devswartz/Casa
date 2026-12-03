/*
 * Devon, 2026-12-02, desktop browser: the Claude page's message box randomly
 * loses focus while typing. Types continuously in desktop Chromium while every
 * kind of live update arrives, and logs each blur with what took the focus.
 *   npm i --no-save playwright@1.65.2 && npx playwright install chromium
 *   node tools/input-focus/desktop.mjs web [width]
 * Exit status = number of failures. Not part of `npm test` (Playwright is not a dependency).
 */
import { chromium } from 'playwright';
import { startMock } from '../composer-webkit/mock.mjs';
const webroot = process.argv[2] || 'web';
const width = Number(process.argv[3] || 1400);
const T = await startMock(webroot);
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const TA = '#cl-comp textarea[data-input]';
await page.goto(T.url + '/#claude/s1');
await page.waitForSelector(TA);
await page.waitForTimeout(400);
await page.click(TA);
await page.evaluate((sel) => {
  window.__ta = document.querySelector(sel); window.__blurs = [];
  document.addEventListener('focusout', (e) => { if (e.target === window.__ta) window.__blurs.push({ t: Math.round(performance.now()), to: e.relatedTarget?.outerHTML?.slice(0, 80) || null, still: e.target.isConnected, stack: new Error().stack.split('\n').slice(2, 5).join('|') }); }, true);
}, TA);
let n = 0;
let seq = 2;
const flood = setInterval(() => { n++; T.overview(); T.meter(); T.frame({ type: 'delta', sid: 's1', text: 'x ' }); if (n % 7 === 0) T.frame({ type: 'ev', sid: 's1', seq: ++seq, ts: Date.now(), e: { k: 'text', text: 'streamed ' + seq } }); if (n % 5 === 0) T.setStatus(n % 10 ? 'idle' : 'running'); }, 100);
const typed = 'The quick brown fox jumps over the lazy dog. '.repeat(Number(process.argv[4] || 6));
await page.keyboard.type(typed, { delay: 30 });
clearInterval(flood);
const r = await page.evaluate((sel) => ({ val: document.querySelector(sel).value, same: window.__ta === document.querySelector(sel), focused: document.activeElement === document.querySelector(sel), blurs: window.__blurs, active: document.activeElement.outerHTML.slice(0, 100) }), TA);
console.log(JSON.stringify(r.blurs));
check('every key landed', r.val === typed);
check('textarea node never replaced', r.same);
check('textarea still focused', r.focused, r.active);
check('no blur during typing', r.blurs.length === 0);
await browser.close(); T.close();
process.exit(fails);
