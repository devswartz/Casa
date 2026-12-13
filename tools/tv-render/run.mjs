// Renders More -> TV against a mock casa on a 390x844 phone, saves screenshots of the main
// states and checks the layout and the taps.   node tools/tv-render/run.mjs [outdir]
// Needs playwright: PLAYWRIGHT=/path/to/playwright/index.mjs (default: the movies worktree's).
//
// States: off (everything asleep, letter tiles), on (remote, Slice on screen), launching
// (a tile tapped while off: the tile says Opening… and the power card shows the steps),
// unreachable (the box does not answer), failed (a job that failed at a step).
// Each is shot in dark (the app's theme) and with the phone set to light mode, which the
// app ignores on purpose (styles.css: dark is the only theme): the page must look the same.
import http from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium, devices } = await import(process.env.PLAYWRIGHT || '/home/agent/wt-movies-frontend/node_modules/playwright/index.mjs');
const out = process.argv[2] || '/home/agent/shots-tv';
await mkdir(out, { recursive: true });
const web = join(dirname(fileURLToPath(import.meta.url)), '../../web');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webmanifest': 'application/json' };

// Stand-in launcher icons (the real box sends PNGs). "slice-python" has none; "beat-blade" 404s.
const ICONS = {
  slice: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" rx="20" fill="#ff7a3d"/><circle cx="48" cy="50" r="28" fill="#ffd166"/><path d="M20 72 76 24" stroke="#fff" stroke-width="7" stroke-linecap="round"/></svg>`,
  'star-hop': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" rx="20" fill="#2a2f7a"/><path d="M48 16l9 20 22 2-17 14 5 22-19-11-19 11 5-22-17-14 22-2z" fill="#ffe46b"/></svg>`,
};
const GAMES = [
  { id: 'slice', title: 'Slice', icon: '/api/v1/tv/games/slice/icon' },
  { id: 'beat-blade', title: 'Beat Blade', icon: '/api/v1/tv/games/beat-blade/icon' },
  { id: 'star-hop', title: 'Star Hop', icon: '/api/v1/tv/games/star-hop/icon' },
  { id: 'slice-python', title: 'Slice Python', icon: null },
];
const STEPS = [{ key: 'tv_on', label: 'Turning the TV on' }, { key: 'tv_input', label: 'Switching the TV to the box' }, { key: 'box_wake', label: 'Waking the TV box' }, { key: 'open', label: 'Opening Slice' }];
const T = { posts: [], scene: 'on', job: null, jobPolls: 0, holdJob: false, failJob: false };
const row = (dot, word, reason = null) => ({ dot, word, reason, seen_at: Date.now() - 4 * 60_000 });
function status() {
  const sc = T.scene;
  const on = sc === 'on';
  const down = sc === 'unreachable';
  return {
    name: 'Living Room TV',
    configured: { launcher: true, power: true, input: true, volume: true, nav: true, text: true },
    launcher: down || sc === 'off' || sc === 'launching' ? { ok: false, error: down ? 'TV box not reachable: EHOSTUNREACH' : 'asleep', status: null } : { ok: true, error: null, status: {} },
    now: on ? 'Playing Slice' : null,
    activity: on ? { kind: 'game', id: 'slice', ready: true } : { kind: null, id: null, ready: null },
    power_state: on || down ? 'on' : 'off', tv: on || down ? 'on' : 'off', box: { awake: on, sleeping: on ? false : true },
    display: {
      tv: on || down ? row('ok', 'On') : row('off', 'Off'),
      box: on ? row('ok', 'Awake') : down ? row('bad', 'Not responding', 'TV box not reachable') : row('off', 'Asleep'),
      playing: on ? 'Playing Slice' : null, sleeps_in_min: on ? 18 : null,
    },
    games: GAMES, games_error: null, power: T.job && T.job.state === 'running' ? T.job : null,
  };
}
const json = (res, code, b) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname;
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString() || '{}') : {};
  if (p === '/api/v1/me') return json(res, 200, { name: 'Devon', surfaces: [{ name: 'media' }, { name: 'apps' }] });
  if (p === '/api/v1/rooms') return json(res, 200, { rooms: [] });
  if (p === '/api/v1/apps') return json(res, 200, { apps: [] });
  const icon = p.match(/^\/api\/v1\/tv\/games\/([^/]+)\/icon$/);
  if (icon && ICONS[icon[1]]) { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(ICONS[icon[1]]); }
  if (icon) return json(res, 404, { error: 'not_found', service: 'tv', reason: 'That game has no icon.' });
  if (p === '/api/v1/tv/status') return json(res, 200, status());
  if ((p === '/api/v1/tv/power' || (p === '/api/v1/tv/launch' && T.scene !== 'on')) && req.method === 'POST') {
    T.posts.push({ p, body });
    T.job = { id: 'j1', kind: p.endsWith('launch') ? 'launch' : body.action, by: 'devon', state: 'running', step: 'tv_on', steps: p.endsWith('launch') ? STEPS : STEPS.slice(0, 3), notes: [], message: 'Turning the TV on…', error: null, target: p.endsWith('launch') ? { game: body.game, tile: body.tile, label: body.label } : null };
    T.jobPolls = 0;
    return json(res, 202, T.job);
  }
  if (p === '/api/v1/tv/power/j1') {
    T.jobPolls++;
    if (T.holdJob || T.jobPolls === 1) T.job = { ...T.job, step: 'box_wake', message: 'Waking the TV box…' };
    else if (T.failJob) T.job = { ...T.job, state: 'failed', step: 'failed', error: { step: 'box_wake', code: 'box_not_waking' }, message: "The TV box didn't wake (no answer in 90 s)." };
    else { T.job = { ...T.job, state: 'done', step: 'done', message: 'The TV and the TV box are on.' }; T.scene = 'on'; }
    return json(res, 200, T.job);
  }
  if (p.startsWith('/api/v1/tv/') && req.method === 'POST') { T.posts.push({ p, body }); return json(res, 200, { ok: true }); }
  if (p.startsWith('/api/')) return json(res, 200, {});
  try { const f = p === '/' ? 'index.html' : p.slice(1); const d = await readFile(join(web, f)); res.writeHead(200, { 'content-type': MIME[extname(f)] || 'application/octet-stream' }); res.end(d); }
  catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${srv.address().port}`;

const browser = await chromium.launch();
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };

for (const scheme of ['dark', 'light']) {
  const ctx = await browser.newContext({ ...devices['iPhone 14'], viewport: { width: 390, height: 844 }, colorScheme: scheme, browserName: undefined, defaultBrowserType: undefined });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|WebSocket/.test(m.text())) errors.push('console: ' + m.text()); });
  const shot = (n, full = false) => page.screenshot({ path: `${out}/${scheme}-${n}.png`, fullPage: full });
  const open = async (scene) => {
    T.scene = scene; T.job = null; T.holdJob = false; T.failJob = false;
    await page.goto(url + '/#tv'); await page.reload(); await page.waitForSelector('#view-tv .tv-tiles', { timeout: 8000 });
    await page.waitForLoadState('networkidle'); await page.waitForTimeout(250);
  };
  const text = () => page.locator('#view-tv').innerText();

  // ---- on: the remote, Slice on screen
  await open('on');
  if (scheme === 'dark') {
    const small = await page.$$eval('#view-tv button', (bs) => bs.filter((b) => b.offsetParent && (b.getBoundingClientRect().height < 44 || b.getBoundingClientRect().width < 44)).map((b) => b.textContent.trim() + ':' + Math.round(b.getBoundingClientRect().width) + 'x' + Math.round(b.getBoundingClientRect().height)));
    check('every target is at least 44px', small.length === 0, small.join(', '));
    check('no sideways scroll at 390px', await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 0);
    const bb = async (sel) => page.locator(sel).first().boundingBox();
    const pw = await bb('#view-tv .tv-power'), apps = await bb('#view-tv .tv-apps'), pad = await bb('#view-tv .tv-dial');
    check('power, then apps, then the remote', pw.y < apps.y && apps.y + apps.height <= pad.y);
    check('power card and the first row of tiles are on the first screen', (await bb('[data-tile="jellyfin"]')).y + (await bb('[data-tile="jellyfin"]')).height <= 844 - 86);
    const jf = await bb('[data-tile="jellyfin"]'), g = await bb('[data-game="slice"]');
    check('Jellyfin is first and wider than a game tile', jf.width > g.width * 1.8 && jf.y <= g.y, `${Math.round(jf.width)} vs ${Math.round(g.width)}`);
    check('the running game is highlighted', await page.locator('[data-game="slice"][aria-current="true"] .tv-badge').count() === 1);
    check('a game with an icon shows it; none or a failed one shows its initial', await page.locator('[data-game="slice"] img.tv-fg').count() === 1
      && await page.locator('[data-game="slice-python"] img').count() === 0 && await page.locator('[data-game="beat-blade"] img').count() === 0
      && (await page.locator('[data-game="beat-blade"] .tv-art b').innerText()) === 'B');
    check('dial is round with OK in the middle', Math.abs(pad.width - pad.height) < 1 && await page.locator('.tv-dial .tv-ok').count() === 1);
    check('status rows say TV On, TV box Awake', /TV\s*On/.test(await text()) && /TV box\s*Awake/.test(await text()));
    // taps: wedge hit areas really are wedges (top of the dial = up, right edge = right)
    const n0 = T.posts.length;
    await page.mouse.click(pad.x + pad.width / 2, pad.y + 20); await page.waitForTimeout(300);
    await page.mouse.click(pad.x + pad.width - 20, pad.y + pad.height / 2); await page.waitForTimeout(300);
    await page.mouse.click(pad.x + pad.width / 2, pad.y + pad.height / 2); await page.waitForTimeout(300);
    const keys = T.posts.slice(n0).filter((x) => x.p.endsWith('/nav')).map((x) => x.body.key);
    check('top of the dial is Up, right edge is Right, centre is OK', keys.join() === 'up,right,ok', keys.join());
    await page.click('[data-vol="up"]'); await page.waitForTimeout(250);
    check('volume up posts', T.posts.at(-1).p === '/api/v1/tv/volume' && T.posts.at(-1).body.action === 'up');
    await page.click('[data-tile="jellyfin"]'); await page.waitForTimeout(300);
    check('Jellyfin tile launches with its label', T.posts.at(-1).p === '/api/v1/tv/launch' && T.posts.at(-1).body.tile === 'jellyfin' && T.posts.at(-1).body.label === 'Jellyfin');
    await page.click('[data-kb]'); await page.waitForTimeout(150);
    check('Keyboard opens the typing box', await page.locator('[data-text] input').count() === 1);
    await page.click('[data-kb]'); await page.waitForTimeout(150);
    await page.evaluate(() => scrollTo(0, 0));
  }
  await shot('on'); await shot('on-full', true);

  // ---- off: everything asleep; letter tiles (icons need the box)
  await open('off');
  if (scheme === 'dark') {
    check('off: no remote, power says Off', !(await page.$('[data-key]')) && /Off/.test(await page.locator('.tv-power-btn').innerText()));
    check('off: no icons are fetched from a sleeping box', await page.locator('#view-tv img').count() === 0);
  }
  await shot('off');

  // ---- launching: tap Slice while off
  T.holdJob = true;
  await page.click('[data-game="slice"]');
  await page.waitForSelector('[data-game="slice"].opening', { timeout: 4000 });
  await page.waitForTimeout(1700);
  if (scheme === 'dark') {
    check('launching: the tapped tile says Opening… and the power card shows the steps', /Opening…/.test(await page.locator('[data-game="slice"]').innerText()) && await page.locator('.tv-job.busy .tv-steps li.now').count() === 1);
    check('launching: the box row says Waking…', /Waking…/.test(await text()));
  }
  await shot('launching');

  // ---- failed: the job fails at a step
  T.holdJob = false; T.failJob = true;
  await page.waitForSelector('.tv-job.bad', { timeout: 6000 }); await page.waitForTimeout(150);
  if (scheme === 'dark') check('failed: reason, the failed step, Try again', /didn't wake/.test(await text()) && await page.locator('.tv-steps li.bad').count() === 1 && await page.locator('[data-retry-job]').count() === 1);
  await shot('failed');

  // ---- unreachable box
  await open('unreachable');
  if (scheme === 'dark') check('unreachable: the box row says Not responding with the reason; no remote', /Not responding/.test(await text()) && /not reachable/.test(await text()) && !(await page.$('[data-key]')));
  await shot('unreachable');

  // ---- reduced motion: nothing animates
  if (scheme === 'dark') {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    T.scene = 'off'; T.holdJob = true; await page.goto(url + '/#tv'); await page.reload(); await page.waitForSelector('#view-tv .tv-tiles');
    await page.click('[data-game="slice"]'); await page.waitForSelector('[data-game="slice"].opening');
    const anim = await page.$$eval('#view-tv *', (els) => els.filter((e) => getComputedStyle(e).animationName !== 'none').map((e) => e.tagName + '.' + e.className + ':' + getComputedStyle(e).animationName));
    check('prefers-reduced-motion: no animations', anim.length === 0, anim.slice(0, 5).join(', '));
    await page.emulateMedia({ reducedMotion: null });
  }
  check(`${scheme}: no page errors`, errors.length === 0, errors.join(' | '));
  await ctx.close();
}

await browser.close(); srv.close();
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
