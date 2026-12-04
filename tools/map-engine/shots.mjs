// Screenshots of the map engine: street map and satellite at several zooms,
// showing the street-name rule, on a phone (390 px) and a desktop.
//   npm run build && node tools/map-engine/shots.mjs [outdir]
import { chromium, devices } from 'playwright';
import { mkdirSync } from 'node:fs';
import { startEngineMock } from './mock.mjs';

const out = process.argv[2] || '/home/agent/map-shots-engine';
mkdirSync(out, { recursive: true });
const T = await startEngineMock();
const HOOK = () => {
  let v;
  Object.defineProperty(window, 'L', { configurable: true, get: () => v, set: (x) => { v = x; try { x.Map.addInitHook(function () { window.__map = this; }); } catch {} } });
};
const browser = await chromium.launch();
const views = [
  ['phone', { ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined }],
  ['desktop', { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }],
];
const idle = async (page) => { await page.waitForTimeout(400); await page.waitForFunction(() => { const i = document.querySelectorAll('#map-stage img.leaflet-tile'); return [...i].every((x) => x.classList.contains('leaflet-tile-loaded')); }, null, { timeout: 20000 }).catch(() => {}); await page.waitForTimeout(700); };
const errors = [];
const label = { v: '' };
for (const [name, opts] of views) {
  for (const base of ['map', 'sat']) {
    const ctx = await browser.newContext(opts);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${name}/${base}: ${e.message}`));
    await page.addInitScript(HOOK);
    await page.addInitScript((b) => localStorage.setItem('casa.map.base', b), base);
    await page.goto(T.url + '/#map');
    await page.waitForFunction(() => window.__map && document.querySelectorAll('#map-stage .people-icon').length >= 2, null, { timeout: 15000 });
    await idle(page);
    await page.screenshot({ path: `${out}/${name}-${base}-overview.png` });
    const zooms = base === 'sat' ? [16, 17, 17.5, 18, 19] : [16, 18];
    for (const z of zooms) {
      await page.evaluate(([lat, lon, z]) => window.__map.setView([lat, lon], z, { animate: false }), [T.LAT + 0.012, T.LON + 0.01, z]);
      await idle(page);
      const on = await page.evaluate(() => document.querySelector('.leaflet-labels-pane')?.classList.contains('on') ?? null);
      const n = await page.evaluate(() => document.querySelectorAll('.leaflet-labels-pane img.leaflet-tile').length);
      console.log(`${name} ${base} z${z}: labels ${on ? 'ON' : 'off'} (${n} label tiles in DOM)`);
      await page.screenshot({ path: `${out}/${name}-${base}-z${String(z).replace('.', '_')}.png` });
    }
    await ctx.close();
  }
}
await browser.close(); T.cleanup();
console.log(errors.length ? `ERRORS\n${errors.join('\n')}` : 'no page errors');
process.exit(errors.length ? 1 : 0);
