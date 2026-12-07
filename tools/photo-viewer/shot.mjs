// Drives the full-screen photo viewer in real Chromium and photographs it.
//   node tools/photo-viewer/shot.mjs [--out /tmp/pv-shots]
// Serves web/ plus two generated pictures (one landscape, one portrait) from a tiny server.
import http from 'node:http';
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { chromium } from 'playwright';
const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/pv-shots';
mkdirSync(out, { recursive: true });
const svg = (w, h, c, t) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="${c}"/><rect x="20" y="20" width="${w - 40}" height="${h - 40}" fill="none" stroke="#fff" stroke-width="8"/><text x="50%" y="50%" fill="#fff" font-size="${h / 6}" text-anchor="middle" font-family="sans-serif">${t}</text><text x="40" y="${h / 5}" fill="#ff0" font-size="${h / 8}" font-family="sans-serif">TOP-LEFT</text></svg>`;
const pics = { '/p/land.svg': svg(1600, 1000, '#245', 'LANDSCAPE 1600x1000'), '/p/port.svg': svg(1000, 1600, '#542', 'PORTRAIT 1000x1600') };
const srv = http.createServer((q, r) => {
  const u = q.url.split('?')[0];
  if (pics[u]) { r.writeHead(200, { 'content-type': 'image/svg+xml' }); return r.end(pics[u]); }
  if (u === '/p/broken.svg') { r.writeHead(404); return r.end(); }
  if (u === '/') { r.writeHead(200, { 'content-type': 'text/html' }); return r.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"><body style="margin:0;background:#123;height:3000px"><div data-photoset style="padding:40px"><img data-photo=1 src="/p/land.svg" width=120><img data-photo=1 src="/p/port.svg" width=120><img data-photo=1 src="/p/broken.svg" width=120></div><script type=module>import {wirePhotos} from '/assets/photo-viewer.js'; wirePhotos(document.body); window.ok=1</script>`); }
  const f = new URL('../../web' + u, import.meta.url).pathname;
  if (existsSync(f) && !u.endsWith('/')) { r.writeHead(200, { 'content-type': u.endsWith('.js') ? 'text/javascript' : 'text/plain' }); return r.end(readFileSync(f)); }
  r.writeHead(404); r.end();
}).listen(0);
const url = `http://127.0.0.1:${srv.address().port}/`;
const br = await chromium.launch();
let fails = 0; const check = (n, ok) => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const box = (p, s) => p.evaluate((q) => { const r = document.querySelector(q)?.getBoundingClientRect(); return r && { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top) }; }, s);

// ---- phone, portrait 390x844, touch
const ctx = await br.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
const page = await ctx.newPage();
const errs = []; page.on('pageerror', (e) => errs.push(e.message));
await page.goto(url); await page.waitForFunction(() => window.ok);
await page.evaluate(() => scrollTo(0, 200));
await page.tap('img[src="/p/land.svg"]'); await page.waitForSelector('.pv'); await sleep(500);
const y0 = await page.evaluate(() => -parseFloat(document.body.style.top));
await page.screenshot({ path: `${out}/phone-landscape-rotated.png` });
check('landscape photo rotates on an upright phone', await page.evaluate(() => document.querySelector('.pv').classList.contains('rot')));
const fr = await box(page, '.pv-frame img.full');
check('rotated photo fills the screen width (390px)', fr && Math.abs((await page.evaluate(() => { const r = document.querySelector('.pv-frame img.full').getBoundingClientRect(); return r.width; })) - 390) < 2);
check('page behind is locked', await page.evaluate(() => document.body.style.position === 'fixed'));
await page.tap('.pv-r'); await sleep(200);
await page.screenshot({ path: `${out}/phone-landscape-rotate-off.png` });
check('toggle turns rotation off', await page.evaluate(() => !document.querySelector('.pv').classList.contains('rot')));
await page.tap('.pv-r'); await sleep(100);
// swipe left -> portrait photo (no rotation, no toggle)
const swipe = async (dx, dy) => { const c = await ctx.newCDPSession(page); const x = 195, y = 420; const t = (type, X, Y) => c.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: X, y: Y, id: 1 }] }); await t('touchStart', x, y); for (let i = 1; i <= 6; i++) await t('touchMove', x + dx * i / 6, y + dy * i / 6); await t('touchEnd'); await sleep(250); };
await swipe(-160, 0);
check('swipe left shows the next photo (2 / 3)', (await page.textContent('.pv-n')) === '2 / 3');
check('portrait photo is not rotated', await page.evaluate(() => !document.querySelector('.pv').classList.contains('rot')));
await page.screenshot({ path: `${out}/phone-portrait-photo.png` });
await swipe(-160, 0); await sleep(500);
check('a photo that will not load says so', (await page.textContent('.pv-msg').catch(() => '')) === "Couldn't load this photo");
await page.screenshot({ path: `${out}/phone-error.png` });
await swipe(160, 0); await swipe(160, 0);
check('swipe right goes back (1 / 3)', (await page.textContent('.pv-n')) === '1 / 3');
// double tap zoom
await page.touchscreen.tap(195, 420); await page.touchscreen.tap(195, 420); await sleep(200);
check('double tap zooms', await page.evaluate(() => /scale\(2\.5\)/.test(document.querySelector('.pv-pan').style.transform)));
await page.touchscreen.tap(195, 420); await page.touchscreen.tap(195, 420); await sleep(200);
await swipe(0, 220);
check('swipe down closes', !(await page.$('.pv')));
check('page scroll restored', await page.evaluate((y) => document.body.style.position === '' && Math.abs(scrollY - y) < 1, y0));

// ---- desktop: Esc, arrows, X, and a landscape window never rotates
const d = await br.newContext({ viewport: { width: 1280, height: 800 } });
const dp = await d.newPage(); await dp.goto(url); await dp.waitForFunction(() => window.ok);
await dp.click('img[src="/p/land.svg"]'); await dp.waitForSelector('.pv'); await sleep(400);
await dp.screenshot({ path: `${out}/desktop-landscape.png` });
check('desktop: landscape photo not rotated', await dp.evaluate(() => !document.querySelector('.pv').classList.contains('rot') && document.querySelector('.pv-r').hidden));
await dp.keyboard.press('ArrowRight'); check('desktop: arrow key goes next', (await dp.textContent('.pv-n')) === '2 / 3');
await dp.keyboard.press('Escape'); check('desktop: Esc closes', !(await dp.$('.pv')));
await dp.click('img[src="/p/land.svg"]'); await dp.click('.pv-x'); check('desktop: X closes', !(await dp.$('.pv')));
await dp.click('img[src="/p/land.svg"]'); await dp.mouse.click(5, 400); await sleep(450); check('desktop: click on black closes', !(await dp.$('.pv')));

// ---- phone turned to real landscape
await page.tap('img[src="/p/land.svg"]'); await page.waitForSelector('.pv'); await sleep(300);
await page.setViewportSize({ width: 844, height: 390 }); await sleep(300);
await page.screenshot({ path: `${out}/phone-really-landscape.png` });
check('phone in real landscape: not rotated', await page.evaluate(() => !document.querySelector('.pv').classList.contains('rot')));
check('no page errors', errs.length === 0);
await br.close(); srv.close();
console.log(fails ? `${fails} FAILED` : 'all passed'); process.exit(fails ? 1 : 0);
