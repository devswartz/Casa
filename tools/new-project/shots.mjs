/*
 * Screenshots of the Claude page's New project flow, against a fake casa.
 * Not part of `npm test` (Playwright is not a dependency).
 *
 *   PW=/path/to/node_modules/playwright/index.mjs node tools/new-project/shots.mjs web <outdir> [phone|desktop|both]
 *
 * phone = iPhone 15 (WebKit), desktop = 1440x900 (Chromium); both by default,
 * each into its own sub-folder. Shots: the home with "New project", the empty
 * form, a refusal with its reason, New session on the new project with
 * Manager on, then the folder picker (home, a deep breadcrumb, filter over a
 * cut list, New folder and its refusal, an empty folder, an error, Use, the
 * last folder remembered, a runner without mkdir1) and an old runner. The
 * fake casa below keeps a small in-memory folder tree. Exit status is the
 * number of failed checks.
 */
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { WebSocketServer } from 'ws';

const [webroot = 'web', outRoot = '/tmp/new-project-shots', which = 'both'] = process.argv.slice(2);
const { webkit, chromium, devices } = await import(process.env.PW || 'playwright');

const now = Date.now();
const FULL = ['team1', 'handoff1', 'projects1', 'browse1', 'mkdir1'];
const runner = { id: 'ct105', machine: 'HomeLab', online: true, account: 'personal', commands: [], models: [], features: [...FULL], accounts: [], projects: [] };
const HOME = '/home/agent';
/** The fake machine's folders: path -> set of sub-folder names. */
let tree;
function resetWorld() {
  runner.features = [...FULL];
  runner.projects = [{ name: 'Cooking app', path: '/home/agent/thymble' }, { name: 'Movies & TV', path: '/home/agent/movies-tv' }, { name: 'home', path: HOME }];
  tree = new Map();
  const add = (p) => { let acc = ''; for (const seg of p.split('/').filter(Boolean)) { const parent = acc || '/'; acc += '/' + seg; if (!tree.has(parent)) tree.set(parent, new Set()); tree.get(parent).add(seg); if (!tree.has(acc)) tree.set(acc, new Set()); } };
  for (const d of ['thymble', 'movies-tv', 'casa', 'audiobooks', 'Documents', 'Downloads', 'x32-simulator', 'notes', 'scratch', 'sandbox', 'experiments', 'photos-2026', 'go', '.cache'].map((x) => `${HOME}/${x}`)) add(d);
  add(`${HOME}/projects/clients/acme-corporation/website-redesign-2027/frontend/src/components`);
  add(`${HOME}/projects/clients/acme-corporation/website-redesign-2027/backend`);
  for (let i = 0; i < 620; i++) add(`${HOME}/scratch/run-${String(i).padStart(4, '0')}`);
}
const MAXD = 500;
function listing(path) {
  const p = (path || HOME).replace(/(.)\/+$/, '$1');
  if (p === `${HOME}/projects/broken`) return { err: `${p}: EACCES: permission denied, scandir '${p}'` };
  if (!p.startsWith(HOME)) return { err: `${p} is outside the folders this runner may use (${HOME})` };
  if (!tree.has(p)) return { err: `${p} does not exist on this machine` };
  const dirs = [...tree.get(p)].filter((d) => !d.startsWith('.')).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  return { path: p, parent: p === HOME ? null : p.slice(0, p.lastIndexOf('/')), roots: [HOME], dirs: dirs.slice(0, MAXD), truncated: dirs.length > MAXD };
}
const sessions = [
  { id: 'm1', runner: 'ct105', project: 'Movies & TV', title: 'Movies & TV manager', role: 'manager', status: 'idle', mode: 'bypassPermissions', account: 'personal', kind: 'session', created_at: now - 3e6, last_activity: now - 6e5 },
  { id: 'm2', runner: 'ct105', project: 'Cooking app', title: 'Cooking app manager', role: 'manager', status: 'idle', mode: 'bypassPermissions', account: 'personal', kind: 'session', created_at: now - 9e6, last_activity: now - 7e6 },
];
const ov = () => ({ type: 'overview', runners: [runner], sessions, accounts: [], projects: [], needs: [], generated: Date.now() });
const sockets = new Set();
const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.webmanifest': 'application/json', '.woff2': 'font/woff2' };
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  let body = '';
  for await (const c of req) body += c;
  if (p === '/api/v1/me') return json(res, 200, { name: 'Devon', surfaces: [{ name: 'claude' }] });
  if (p === '/api/v1/rooms') return json(res, 200, { rooms: [] });
  if (p === '/api/v1/claude') return json(res, 200, ov());
  if (p === '/api/v1/claude/runners/ct105/projects' && req.method === 'POST') {
    const b = JSON.parse(body || '{}');
    if (b.path === '/home/agent/nope') return json(res, 502, { error: 'runner_error', detail: '/home/agent/nope does not exist on this machine' });
    const proj = { name: b.name, path: b.path };
    runner.projects.splice(runner.projects.length - 1, 0, proj);
    for (const ws of sockets) ws.send(JSON.stringify(ov()));
    return json(res, 200, { runner: 'ct105', project: proj, projects: runner.projects });
  }
  if (p === '/api/v1/claude/runners/ct105/dirs' && req.method === 'GET') {
    if (!runner.features.includes('browse1')) return json(res, 409, { error: 'runner_needs_update', detail: "ct105's runner predates browsing folders; update it first" });
    const l = listing(u.searchParams.get('path') || '');
    await new Promise((r) => setTimeout(r, 120));
    return l.err ? json(res, 502, { error: 'runner_error', detail: l.err }) : json(res, 200, { runner: 'ct105', ...l });
  }
  if (p === '/api/v1/claude/runners/ct105/dirs' && req.method === 'POST') {
    if (!runner.features.includes('mkdir1')) return json(res, 409, { error: 'runner_needs_update', detail: "ct105's runner predates creating folders; update it first" });
    const b = JSON.parse(body || '{}');
    const name = String(b.name || '').trim();
    if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(name)) return json(res, 502, { error: 'runner_error', detail: `${name} is a reserved name on Windows` });
    const l = listing(b.parent);
    if (l.err) return json(res, 502, { error: 'runner_error', detail: l.err });
    if (tree.get(l.path).has(name)) return json(res, 502, { error: 'runner_error', detail: `${name} already exists in ${l.path}` });
    tree.get(l.path).add(name);
    tree.set(`${l.path}/${name}`, new Set());
    return json(res, 200, { runner: 'ct105', ...listing(`${l.path}/${name}`), created: name });
  }
  if (p.startsWith('/api/')) return json(res, 200, {});
  const file = p === '/' ? 'index.html' : p.slice(1);
  try {
    const data = await readFile(join(webroot, file));
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  } catch { res.writeHead(404); res.end(); }
});
const wss = new WebSocketServer({ noServer: true });
srv.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, (ws) => {
  if (!req.url.startsWith('/api/v1/claude/stream')) return;
  sockets.add(ws);
  ws.on('close', () => sockets.delete(ws));
  ws.on('message', (b) => { const f = JSON.parse(String(b)); if (f.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: f.id })); });
  ws.send(JSON.stringify(ov()));
}));
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${srv.address().port}`;

let fails = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails += 1; };

async function run(kind) {
  resetWorld();
  const out = join(outRoot, kind);
  mkdirSync(out, { recursive: true });
  const browser = kind === 'phone' ? await webkit.launch() : await chromium.launch();
  const ctx = await browser.newContext(kind === 'phone' ? { ...devices['iPhone 15'] } : { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('pageerror', e.message); fails += 1; });
  const shot = (n) => page.screenshot({ path: join(out, `${n}.png`) });
  const sheetIdle = async () => { await page.waitForSelector('[data-browse-sheet]'); await page.waitForFunction(() => document.querySelector('[data-browse-rows]')?.getAttribute('aria-busy') === 'false'); };
  console.log(`--- ${kind}`);

  await page.goto(`${url}/#claude`);
  await page.waitForSelector('[data-proj-new]');
  await shot('01-home');
  check(await page.locator('[data-proj-new]').first().isVisible(), 'Projects has New project');

  await page.locator('[data-proj-new]').first().click();
  await page.waitForSelector('form[data-form="newproj"]');
  await shot('02-form');
  check((await page.getAttribute('input[name="path"]', 'placeholder')) === '/home/agent/folder', 'folder hint');

  await page.fill('input[name="name"]', 'Garden planner');
  await page.fill('input[name="path"]', '/home/agent/nope');
  await page.click('button[type="submit"]');
  await page.waitForSelector('.cwarn[role="alert"]');
  await shot('03-refused');
  check((await page.textContent('.cwarn[role="alert"]')).includes('does not exist on this machine'), 'refusal shows the runner\'s reason');
  check((await page.inputValue('input[name="name"]')) === 'Garden planner', 'the form keeps what was typed');

  // ---- the folder picker
  await page.evaluate(() => localStorage.clear());
  await page.fill('input[name="path"]', '');
  await page.click('[data-browse-open]');
  await sheetIdle();
  await shot('04-browse-home');
  check((await page.textContent('.cbcrumb.cur')).trim() === 'Home', 'starts at home (nothing typed, nothing remembered)');
  check((await page.textContent('.cbuse')).includes('Use “Home”'), 'Use names the folder');
  check(await page.locator('.cbrow:has-text("thymble") em').textContent() === 'Project: Cooking app', 'existing projects are marked');
  const sheetBox = await page.locator('.cbsheet').boundingBox();
  const vp = page.viewportSize();
  check(kind === 'phone' ? sheetBox.height > vp.height * 0.85 && Math.abs(sheetBox.y + sheetBox.height - vp.height) < 2 : sheetBox.width >= 600 && sheetBox.height >= 600, `sheet is large (${Math.round(sheetBox.width)}x${Math.round(sheetBox.height)} in ${vp.width}x${vp.height})`);
  const rowH = (await page.locator('.cbrow').first().boundingBox()).height;
  check(rowH >= 48, `folder rows are big tap targets (${rowH}px)`);

  for (const seg of ['projects', 'clients', 'acme-corporation', 'website-redesign-2027', 'frontend', 'src']) {
    await page.locator(`.cbrow[aria-label="Open ${seg}"]`).click();
    await sheetIdle();
  }
  await shot('05-deep-breadcrumb');
  const crumbs = await page.locator('.cbcrumb').allTextContents();
  check(crumbs.length === 7 && crumbs.at(-1) === 'src', `breadcrumb has every level (${crumbs.join(' › ')})`);
  const cur = await page.locator('.cbcrumb.cur').boundingBox();
  const nav = await page.locator('.cbcrumbs').boundingBox();
  check(cur.x + cur.width <= nav.x + nav.width + 1, 'the current crumb is scrolled into view');
  await page.locator('.cbcrumb[data-browse-go="/home/agent/projects/clients"]').click();
  await sheetIdle();
  check((await page.textContent('.cbcrumb.cur')).trim() === 'clients', 'a crumb jumps up several levels at once');

  await page.locator('.cbcrumb[data-browse-go="/home/agent"]').click();
  await sheetIdle();
  await page.locator('.cbrow[aria-label="Open scratch"]').click();
  await sheetIdle();
  check(await page.locator('.cbmsg:has-text("Showing the first 500 folders only")').isVisible(), 'a cut list says so');
  await page.fill('[data-browse-filter]', '061');
  await shot('06-filter-truncated');
  check(await page.locator('.cbrow').count() === 0 || (await page.locator('.cbrow').allTextContents()).every((t) => t.includes('061')), 'filter narrows the rows');
  check(await page.locator('[data-browse-filter]').evaluate((e) => e === document.activeElement), 'filter keeps focus while typing');
  await page.fill('[data-browse-filter]', 'run-0042');
  await page.press('[data-browse-filter]', 'Enter');
  await sheetIdle();
  check((await page.textContent('.cbcrumb.cur')).trim() === 'run-0042', 'Enter in the filter opens the only match');
  await shot('07-empty-folder');
  check(await page.locator('.cbempty:has-text("No folders in")').isVisible(), 'an empty folder says so and offers New folder');

  await page.locator('.cbcrumb[data-browse-go="/home/agent"]').click();
  await sheetIdle();
  await page.click('.cbtop [data-browse-mk]');
  await page.waitForSelector('[data-browse-mk-name]');
  check(await page.locator('[data-browse-mk-name]').evaluate((e) => e === document.activeElement), 'the name field takes focus');
  await page.fill('[data-browse-mk-name]', 'con');
  await page.press('[data-browse-mk-name]', 'Enter');
  await page.waitForSelector('.cbmk .cwarn[role="alert"]');
  await shot('08-newfolder-refused');
  check((await page.textContent('.cbmk .cwarn')).includes('reserved name on Windows'), 'a refused name shows the runner\'s reason');
  check((await page.inputValue('input[name="name"]')) === 'Garden planner', 'Enter in the sheet did not submit the form');
  await page.fill('[data-browse-mk-name]', 'garden');
  await shot('09-newfolder-typing');
  await page.click('[data-browse-mk-create]');
  await page.waitForSelector('.cbok');
  await sheetIdle();
  await shot('10-newfolder-created');
  check((await page.textContent('.cbcrumb.cur')).trim() === 'garden', 'after creating, the sheet is inside the new folder');
  check((await page.inputValue('input[name="path"]')) === '/home/agent/garden', 'and it is selected in the Folder box');
  await page.click('.cbtop [data-browse-mk]');
  await page.fill('[data-browse-mk-name]', 'x');
  await page.keyboard.press('Escape');
  check(!(await page.locator('[data-browse-mk-name]').count()), 'Esc closes the New folder field first');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-browse-sheet]', { state: 'detached' });
  check(true, 'Esc then closes the sheet');

  await page.fill('input[name="path"]', '/home/agent/projects/broken');
  tree.get('/home/agent/projects').add('broken'); tree.set('/home/agent/projects/broken', new Set());
  await page.evaluate(() => localStorage.clear());
  await page.click('[data-browse-open]');
  await sheetIdle();
  check((await page.textContent('.cbok')).includes('Could not open /home/agent/projects/broken'), 'an unopenable typed folder falls back to home and says why');
  await page.locator('.cbrow[aria-label="Open projects"]').click();
  await sheetIdle();
  await page.locator('.cbrow[aria-label="Open broken"]').click();
  await sheetIdle();
  await shot('11-error');
  check((await page.textContent('.cbsheet .cwarn[role="alert"]')).includes('EACCES'), 'an error shows its reason');
  check(!(await page.locator('.cbempty').count()), 'an error is not an empty folder');
  check(await page.locator('[data-browse-pick]').isDisabled(), 'Use is off on an error');

  await page.locator('.cbcrumb[data-browse-go="/home/agent/projects"]').click();
  await sheetIdle();
  await page.locator('.cbrow[aria-label="Open clients"]').click();
  await sheetIdle();
  await page.click('[data-browse-pick]');
  await page.waitForSelector('[data-browse-sheet]', { state: 'detached' });
  await shot('12-picked');
  check((await page.inputValue('input[name="path"]')) === '/home/agent/projects/clients', 'Use fills the Folder box');
  check(!(await page.locator('.cwarn:has-text("Not added")').count()), 'the earlier refusal is cleared by a new choice');
  await page.fill('input[name="path"]', '');
  await page.click('[data-browse-open]');
  await sheetIdle();
  check((await page.textContent('.cbcrumb.cur')).trim() === 'clients', 'reopening starts at the last folder browsed on that machine');
  await page.click('.cbscrim', { position: { x: 5, y: 5 } }).catch(() => page.click('.cbtop [data-browse-close]'));
  await page.waitForSelector('[data-browse-sheet]', { state: 'detached' });

  runner.features = ['team1', 'handoff1', 'projects1', 'browse1'];
  for (const ws of sockets) ws.send(JSON.stringify(ov()));
  await page.waitForTimeout(150);
  await page.fill('input[name="path"]', '');
  await page.click('[data-browse-open]');
  await sheetIdle();
  await shot('13-no-mkdir1');
  check(await page.locator('.cbtop [data-browse-mk]').isDisabled(), 'a runner without mkdir1: New folder is off');
  check((await page.textContent('.cbhead')).includes('New folder needs a runner update'), 'with the update notice');
  check(await page.locator('.cbrow').count() > 0, 'browsing still works');
  await page.click('.cbtop [data-browse-close]');

  runner.features = ['team1', 'handoff1', 'projects1', 'browse1', 'mkdir1'];
  for (const ws of sockets) ws.send(JSON.stringify(ov()));
  await page.waitForTimeout(150);
  await page.fill('input[name="path"]', '/home/agent/garden');
  await page.click('button[type="submit"]');
  await page.waitForSelector('form[data-form="new"]');
  await shot('14-new-session');
  check(await page.locator('input[name="project"][value="Garden planner"]').isChecked(), 'New session opens on the new project');
  check(await page.locator('input[name="manager"]').isChecked(), 'with Manager on');

  runner.features = ['team1'];
  for (const ws of sockets) ws.send(JSON.stringify(ov()));
  await page.goto(`${url}/#claude/newproject`);
  await page.reload();
  await page.waitForSelector('form[data-form="newproj"]');
  await shot('15-old-runner');
  check(await page.locator('button[type="submit"]').isDisabled(), 'old runner: Add is off');
  check(await page.locator('[data-browse-open]').isDisabled(), 'old runner: Browse is off');

  await browser.close();
}

for (const k of which === 'both' ? ['phone', 'desktop'] : [which]) await run(k);
for (const ws of sockets) ws.terminate();
wss.close(); srv.close();
console.log(`${fails} failed; shots in ${outRoot}`);
process.exit(fails);
