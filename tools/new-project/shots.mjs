/*
 * Screenshots of the Claude page's New project flow, against a fake casa.
 * Not part of `npm test` (Playwright is not a dependency).
 *
 *   PW=/path/to/node_modules/playwright/index.mjs node tools/new-project/shots.mjs web <outdir>
 *
 * iPhone width (WebKit). Shots: the home with "New project", the empty form,
 * a refusal with its reason, an old runner, and New session on the new
 * project with Manager on. Exit status is the number of failed checks.
 */
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { WebSocketServer } from 'ws';

const [webroot = 'web', out = '/tmp/new-project-shots'] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const { webkit, devices } = await import(process.env.PW || 'playwright');

const now = Date.now();
const runner = {
  id: 'ct105', machine: 'HomeLab', online: true, account: 'personal', commands: [], models: [], features: ['team1', 'handoff1', 'projects1'], accounts: [],
  projects: [{ name: 'Cooking app', path: '/home/agent/thymble' }, { name: 'Movies & TV', path: '/home/agent/movies-tv' }, { name: 'home', path: '/home/agent' }],
};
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
const browser = await webkit.launch();
const page = await (await browser.newContext({ ...devices['iPhone 15'] })).newPage();
page.on('pageerror', (e) => { console.log('pageerror', e.message); fails += 1; });
const shot = (n) => page.screenshot({ path: join(out, `${n}.png`) });

await page.goto(`${url}/#claude`);
await page.waitForSelector('[data-proj-new]');
await shot('1-home');
check(await page.locator('.hsec:has-text("Projects") [data-proj-new]').isVisible(), 'Projects has New project');

await page.click('[data-proj-new]');
await page.waitForSelector('form[data-form="newproj"]');
await shot('2-form');
check((await page.getAttribute('input[name="path"]', 'placeholder')) === '/home/agent/folder', 'folder hint');

await page.fill('input[name="name"]', 'Garden planner');
await page.fill('input[name="path"]', '/home/agent/nope');
await page.click('button[type="submit"]');
await page.waitForSelector('.cwarn[role="alert"]');
await shot('3-refused');
check((await page.textContent('.cwarn[role="alert"]')).includes('does not exist on this machine'), 'refusal shows the runner\'s reason');
check((await page.inputValue('input[name="name"]')) === 'Garden planner', 'the form keeps what was typed');

await page.fill('input[name="path"]', '/home/agent/garden');
await page.click('button[type="submit"]');
await page.waitForSelector('form[data-form="new"]');
await shot('4-new-session');
check(await page.locator('input[name="project"][value="Garden planner"]').isChecked(), 'New session opens on the new project');
check(await page.locator('input[name="manager"]').isChecked(), 'with Manager on');

runner.features = ['team1'];
for (const ws of sockets) ws.send(JSON.stringify(ov()));
await page.goto(`${url}/#claude/newproject`);
await page.reload();
await page.waitForSelector('form[data-form="newproj"]');
await shot('5-old-runner');
check(await page.locator('button[type="submit"]').isDisabled(), 'old runner: Add is off');

await browser.close();
for (const ws of sockets) ws.terminate();
wss.close(); srv.close();
console.log(`${fails} failed; shots in ${out}`);
process.exit(fails);
