// A fake casa for tools/composer-webkit: serves <webroot> statically and fakes the API and the Claude socket.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { WebSocketServer } from 'ws';

// `validate(body)`: casa's own refusal for a message body, or null (attach-split.mjs passes the server's real rule).
export function startMock(webroot, { port = 0, sendDelay = 300, sendFail = 0, surfaces = ['claude'], rooms = [], runners = [], api = {}, validate = null } = {}) {
  const T = { sends: [], sockets: new Set(), sendDelay, sendFail, hits: [] };
  const runner = { id: 'r1', machine: 'Work PC', online: true, account: 'work', commands: [{ name: 'compact', description: 'Compact' }, { name: 'review', description: 'Review' }], models: [], features: [] };
  const sess = (status = 'running') => ({ id: 's1', runner: 'r1', project: 'casa', title: 'Casa app', role: 'manager', status, mode: 'default', model: 'sonnet', account: 'work', kind: 'session', last_activity: Date.now(), tokens_in: 1, tokens_out: 1 });
  const sess2 = { ...sess('idle'), id: 's2', title: 'Other' };
  T.session = sess();
  const ov = () => ({ type: 'overview', runners: [runner, ...runners], sessions: [T.session, sess2], accounts: [], projects: [] });
  const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.webmanifest': 'application/json' };
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    let body = '';
    for await (const ch of req) body += ch;
    if (p.startsWith('/api/')) T.hits.push(p);
    if (p === '/api/v1/me') return json(res, 200, { name: 'Devon', surfaces: surfaces.map((name) => ({ name })) });
    if (p === '/api/v1/rooms') return json(res, 200, { rooms });
    if (p in api) return json(res, 200, typeof api[p] === 'function' ? api[p]() : api[p]);
    if (p === '/api/v1/claude') return json(res, 200, ov());
    if (/^\/api\/v1\/claude\/sessions\/s[12]$/.test(p)) {
      const s = p.endsWith('s1') ? T.session : sess2;
      return json(res, 200, { session: s, online: true, pending: [], team: null, events: [{ seq: 1, ts: Date.now(), e: { k: 'user', text: 'hello' } }, { seq: 2, ts: Date.now(), e: { k: 'text', text: 'Hi! '.repeat(40) } }] });
    }
    if (/\/message$/.test(p) && req.method === 'POST') {
      const b = JSON.parse(body || '{}');
      const refused = validate?.(b);
      if (refused) return json(res, 400, refused);
      T.sends.push({ path: p, text: b.text, images: (b.images || []).length, files: (b.files || []).map((f) => f.name) });
      await new Promise((r) => setTimeout(r, T.sendDelay));
      if (T.sendFail > 0) { T.sendFail--; return json(res, 500, { error: 'boom' }); }
      return json(res, 200, { ok: true });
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
  srv.on('upgrade', (req, sock, head) => {
    wss.handleUpgrade(req, sock, head, (ws) => {
      if (req.url.startsWith('/api/v1/claude/stream')) { T.sockets.add(ws); ws.on('close', () => T.sockets.delete(ws)); }
    });
  });
  T.frame = (f) => { for (const ws of T.sockets) ws.send(JSON.stringify(f)); };
  T.overview = () => T.frame(ov());
  T.setStatus = (st) => { T.session = { ...T.session, status: st }; T.frame({ type: 'session', session: T.session }); };
  T.meter = () => T.frame({ type: 'meter', sid: 's1', meter: { ok: true, ctx: Math.floor(Math.random() * 1e5), settings: { cap: 150000 } } });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => { T.url = `http://127.0.0.1:${srv.address().port}`; T.close = () => { wss.close(); srv.close(); }; resolve(T); }));
}
