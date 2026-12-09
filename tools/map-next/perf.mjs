// MapLibre (/map-next) vs the live Leaflet base (/leaflet), same demo overlays,
// iPhone 14 emulation. Needs serve.mjs on :8790 (start it with --delay 150 for
// the LTE + tunnel stand-in used in docs/map-engine.md §5b).
//
//   node tools/map-next/perf.mjs [--browser webkit|chromium] [--cpu 4] [--loops 10] [--sat] [--json out.json]
//
// Per engine: time to first map paint and to settled; then the zoom torture
// (fly z18 -> z3 -> z18, `loops` times) and a pan sweep, sampling frame times
// with requestAnimationFrame; browser-process RSS (all WebKit/Chromium
// processes, sampled every 250 ms: JS heap is not exposed in WebKit), DOM
// nodes, <img>/<canvas> counts, tile requests and bytes, page crashes.
// --cpu applies CDP CPU throttling (Chromium only; WebKit has no equivalent).
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
const require = createRequire(join(homedir(), '.npm/_npx/e41f203b7505f1fb/node_modules/'));
const pw = require('playwright');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const which = arg('browser', 'webkit');
const cpu = Number(arg('cpu', 0));
const loops = Number(arg('loops', 10));
const sat = process.argv.includes('--sat');
const qs = arg('qs', '');
const engines = (arg('engines', 'leaflet,maplibre')).split(',');
const base = process.env.MN_URL || 'http://127.0.0.1:8790';
const START = { lat: 43.0389, lon: -87.9065 };

const pageProbe = () => {
  // Frame sampler and helpers, installed before the page's own scripts.
  globalThis.__frames = [];
  let last = 0; let on = false;
  const tick = (t) => { if (on && last) globalThis.__frames.push(t - last); last = t; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  globalThis.__frameStart = () => { globalThis.__frames = []; last = 0; on = true; };
  globalThis.__frameStop = () => { on = false; const f = globalThis.__frames.slice(); return f; };
};

function frameStats(f) {
  if (!f.length) return null;
  const s = [...f].sort((a, b) => a - b);
  const total = f.reduce((a, b) => a + b, 0);
  return { frames: f.length, fps: +(1000 * f.length / total).toFixed(1), p50: +s[Math.floor(s.length * 0.5)].toFixed(1), p95: +s[Math.floor(s.length * 0.95)].toFixed(1), max: +s[s.length - 1].toFixed(1), over50ms: f.filter((x) => x > 50).length };
}

// Only processes under this script (other sessions on the box run browsers too).
function listPids() {
  const rows = execFileSync('ps', ['-e', '-o', 'pid=,ppid=']).toString().trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const kids = new Map();
  for (const [p, pp] of rows) { if (!kids.has(pp)) kids.set(pp, []); kids.get(pp).push(p); }
  const out = new Set(); const stack = [process.pid];
  while (stack.length) { const p = stack.pop(); for (const k of kids.get(p) || []) { out.add(k); stack.push(k); } }
  return out;
}
function sumRss(pids) {
  // RSS of the browser's own processes (WebKit: UI, WebProcess, NetworkProcess; Chromium: browser, renderer, GPU).
  let kb = 0;
  for (const l of execFileSync('ps', ['-e', '-o', 'pid=,rss=']).toString().trim().split('\n')) {
    const [p, r] = l.trim().split(/\s+/).map(Number);
    if (pids.has(p)) kb += r;
  }
  return kb / 1024;
}

async function run(engine) {
    const browser = await pw[which].launch();
    const ctx = await browser.newContext({ ...pw.devices['iPhone 14'], ...(which === 'chromium' ? { } : {}) });
  const page = await ctx.newPage();
  let crashes = 0; const errors = [];
  page.on('crash', () => { crashes++; });
  page.on('pageerror', (e) => errors.push(e.message));
  if (which === 'chromium' && cpu) { const c = await ctx.newCDPSession(page); await c.send('Emulation.setCPUThrottlingRate', { rate: cpu }); }
  await page.addInitScript(pageProbe);
  await page.addInitScript((c) => localStorage.setItem('casa.mapnext.camera', JSON.stringify(c)), { ...START, zoom: 16 });
  await fetch(`${base}/__stats/reset`);
  const mine = listPids;
  let pids = mine();
  let peak = 0; const sampler = setInterval(() => { pids = mine(); peak = Math.max(peak, sumRss(pids)); }, 250);
  const url = engine === 'maplibre' ? `${base}/map-next?demo=1${sat ? '&sat=1' : ''}${qs ? '&' + qs : ''}` : `${base}/leaflet${sat ? '?sat=1' : ''}`;
  const t0 = Date.now();
  await page.goto(url);
  const ready = engine === 'maplibre'
    ? () => globalThis.__mapnext && globalThis.__mapnext.loaded() && globalThis.__mapnext.areTilesLoaded()
    : () => { const m = globalThis.__leaflet; if (!m) return false; const imgs = [...document.querySelectorAll('img.leaflet-tile')]; return imgs.length > 0 && imgs.every((i) => i.complete) && !document.querySelector('.leaflet-tile-container img:not(.leaflet-tile-loaded)'); };
  const firstPaint = engine === 'maplibre'
    ? () => globalThis.__mapnext && globalThis.__mapnext.loaded()
    : () => !!document.querySelector('img.leaflet-tile-loaded');
  await page.waitForFunction(firstPaint, null, { timeout: 60000, polling: 50 });
  const tFirst = Date.now() - t0;
  await page.waitForFunction(ready, null, { timeout: 60000, polling: 50 });
  const tSettled = Date.now() - t0;
  const firstView = await (await fetch(`${base}/__stats`)).json();
  const rssStart = sumRss(mine());
  const peakLoad = peak; peak = 0;

  // The torture: fly out to z3 and back to z18, `loops` times; then 12 pans of
  // 300 px at z15. Run inside the page; frame intervals are kept only while
  // the map is moving, and each move's overrun (wall time past its nominal
  // duration) is the "lag" a finger would feel.
  const seq = async ([engine, ops]) => {
    const m = engine === 'maplibre' ? globalThis.__mapnext : globalThis.__leaflet;
    const frames = []; const over = [];
    let moving = false; let last = 0; let running = true;
    const tick = (t) => { if (moving && last) frames.push(t - last); last = t; if (running) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    const C = [43.0389, -87.9065];
    for (const op of ops) {
      if (op.jump != null) { if (engine === 'maplibre') m.jumpTo({ zoom: op.jump }); else m.setZoom(op.jump, { animate: false }); await new Promise((r) => setTimeout(r, 800)); continue; }
      const t = performance.now(); moving = true; last = 0;
      await new Promise((r) => {
        m.once('moveend', r);
        if (op.fly != null) {
          if (engine === 'maplibre') m.flyTo({ center: [C[1], C[0]], zoom: op.fly, duration: op.ms, essential: true });
          else m.flyTo(C, op.fly, { duration: op.ms / 1000 });
        } else if (engine === 'maplibre') m.panBy([op.dx, op.dy], { duration: op.ms });
        else m.panBy([op.dx, op.dy], { duration: op.ms / 1000 });
      });
      moving = false; over.push(performance.now() - t - op.ms);
    }
    running = false;
    return { frames, over };
  };
  const flyOps = []; for (let i = 0; i < loops; i++) flyOps.push({ fly: 3, ms: 1500 }, { fly: 18, ms: 1500 });
  const tz = Date.now();
  const z = await page.evaluate(seq, [engine, flyOps]);
  const zoomFrames = { ...frameStats(z.frames), overrunMsAvg: Math.round(z.over.reduce((a, b) => a + b, 0) / z.over.length) };
  const zoomMs = Date.now() - tz;
  await page.waitForFunction(ready, null, { timeout: 60000, polling: 100 }).catch(() => {});
  const rssAfterZoom = sumRss(mine());
  const peakZoom = peak; peak = 0;
  const panOps = [{ jump: 15 }]; for (let i = 0; i < 12; i++) panOps.push({ dx: i % 4 < 2 ? 300 : -300, dy: i % 2 ? 300 : -300, ms: 400 });
  const pn = await page.evaluate(seq, [engine, panOps]);
  const panFrames = { ...frameStats(pn.frames), overrunMsAvg: Math.round(pn.over.reduce((a, b) => a + b, 0) / pn.over.length) };
  await page.waitForFunction(ready, null, { timeout: 60000, polling: 100 }).catch(() => {});

  const dom = await page.evaluate(() => ({ nodes: document.getElementsByTagName('*').length, imgs: document.images.length, canvases: document.querySelectorAll('canvas').length }));
  clearInterval(sampler);
  const stats = await (await fetch(`${base}/__stats`)).json();
  const res = { engine, qs, browser: which, cpu: cpu || 1, sat, firstPaintMs: tFirst, settledMs: tSettled, firstView, rssStartMb: Math.round(rssStart), rssAfterZoomMb: Math.round(rssAfterZoom), rssPeakMb: { load: Math.round(peakLoad), zoom: Math.round(peakZoom), pan: Math.round(peak) }, rssEndMb: Math.round(sumRss(mine())), zoom: { ...zoomFrames, ms: zoomMs }, pan: panFrames, dom, tiles: stats, crashes, errors: errors.slice(0, 3) };
  await browser.close();
  return res;
}

const results = [];
for (const engine of engines) {
  const r = await run(engine);
  console.log(JSON.stringify(r));
  results.push(r);
}
const out = arg('json');
if (out) writeFileSync(out, JSON.stringify(results, null, 2));
