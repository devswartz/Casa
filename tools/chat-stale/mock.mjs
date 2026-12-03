// A fake casa for tools/chat-stale: serves <webroot>, one long chat (s1), and a Claude socket that can be frozen.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { WebSocketServer } from 'ws';

/**
 * `events`: how many events s1 starts with. `oldPaging`: page like casa before
 * the fix (the OLDEST 2000 after `after`), to show the bug the repro guards.
 * T.freeze(): every open socket goes silent but stays OPEN (no pongs, no
 * frames, no close) — a half-open link as a sleeping phone sees it. Sockets
 * opened after it are healthy.
 */
export function startMock(webroot, { events = 2314, oldPaging = false, page = 2000 } = {}) {
  const T = { sockets: new Set(), hits: [], log: [] };
  const runner = { id: 'r1', machine: 'Work PC', online: true, account: 'work', commands: [], models: [], features: [] };
  T.session = { id: 's1', runner: 'r1', project: 'casa', title: 'Long manager', role: 'manager', status: 'idle', mode: 'default', model: 'sonnet', account: 'work', kind: 'session', last_activity: Date.now(), tokens_in: 1, tokens_out: 1 };
  T.events = [];
  T.add = (e) => {
    const x = { seq: T.events.length + 1, ts: Date.now(), e };
    T.events.push(x);
    for (const ws of T.sockets) if (!ws.frozen && ws.focus === 's1') ws.send(JSON.stringify({ type: 'ev', sid: 's1', ...x }));
    return x.seq;
  };
  T.add({ k: 'user', text: 'line 1' });
  for (let i = 2; i <= events; i++) T.add({ k: 'text', text: `line ${i}` });
  const ov = () => ({ type: 'overview', runners: [runner], sessions: [T.session], accounts: [], projects: [] });
  const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.webmanifest': 'application/json' };
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    for await (const _ of req) { /* drain */ }
    if (p.startsWith('/api/')) T.hits.push(p + u.search);
    if (p === '/api/v1/me') return json(res, 200, { name: 'Devon', surfaces: [{ name: 'claude' }] });
    if (p === '/api/v1/rooms') return json(res, 200, { rooms: [] });
    if (p === '/api/v1/claude') return json(res, 200, ov());
    if (p === '/api/v1/claude/sessions/s1') {
      const after = Number(u.searchParams.get('after')) || 0;
      const before = Number(u.searchParams.get('before')) || Infinity;
      let evs; let gap = false;
      if (oldPaging) evs = T.events.filter((x) => x.seq > after).slice(0, page);
      else {
        // As casa: a `limit` (the page asks for its newest few hundred) narrows the page.
        const lim = Math.min(page, Number(u.searchParams.get('limit')) || page);
        const all = T.events.filter((x) => x.seq > after && x.seq < before);
        gap = all.length > lim;
        evs = all.slice(-lim);
      }
      return json(res, 200, { session: T.session, online: true, pending: [], team: null, events: evs, ...(oldPaging ? {} : { gap, last_seq: T.events.length }) });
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
      if (!req.url.startsWith('/api/v1/claude/stream')) return;
      T.sockets.add(ws);
      T.log.push('open');
      ws.on('close', () => { T.sockets.delete(ws); T.log.push('close'); });
      ws.on('message', (b) => {
        if (ws.frozen) return;
        const f = JSON.parse(String(b));
        if (f.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: f.id }));
        if (f.type === 'focus') ws.focus = f.sid;
      });
      ws.send(JSON.stringify(ov()));
    });
  });
  T.freeze = () => { for (const ws of T.sockets) ws.frozen = true; };
  T.live = () => [...T.sockets].filter((ws) => !ws.frozen).length;
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => { T.url = `http://127.0.0.1:${srv.address().port}`; T.close = () => { for (const ws of T.sockets) ws.terminate(); wss.close(); srv.close(); }; resolve(T); }));
}
