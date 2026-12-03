// A fake casa for tools/chat-switch: two long chats (s1, s2) and a short one
// (s3), served over a simulated phone link (RTT + bandwidth), with a Claude
// socket that delivers live events to the focused chat.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { WebSocketServer } from 'ws';

/** Synthetic events shaped like a real manager's: prompts, markdown, tool calls with output. */
function synth(sid, n) {
  const out = [];
  const add = (e) => out.push({ seq: out.length + 1, ts: Date.now() - (n - out.length) * 1000, e });
  let t = 0;
  while (out.length < n - 1) {
    t++;
    add({ k: 'user', text: `Turn ${t} in ${sid}: please look at the deploy and the failing test, then report.` });
    add({ k: 'status', status: 'running' });
    for (let j = 0; j < 4; j++) {
      const id = `${sid}-t${t}-${j}`;
      add({ k: 'tool', id, name: 'Bash', input: { command: `cd /srv && npm test -- --grep case${j}`, description: 'Run the tests' } });
      add({ k: 'result', id, ok: true, text: Array.from({ length: 40 }, (_, i) => `ok ${i} - case ${j}.${i} passes in ${i * 3} ms`).join('\n') });
    }
    add({ k: 'text', text: `## Turn ${t}\n\nAll **${t * 7}** checks pass. Notes:\n\n- the deploy is clean\n- \`npm test\` passed\n\n\`\`\`js\nconst x = ${t};\n\`\`\`` });
    add({ k: 'turn', ok: true });
  }
  add({ k: 'text', text: `MARK-${sid}` });
  return out.slice(-n);
}

/** Real events, if a dump is given: [{seq, ts, body}] as `sqlite3 -json` prints them (kept out of the repo). */
async function real(file, sid) {
  const rows = JSON.parse(await readFile(file, 'utf8')).map((r) => ({ seq: r.seq, ts: r.ts, e: JSON.parse(r.body) }));
  rows.push({ seq: rows.length ? rows.at(-1).seq + 1 : 1, ts: Date.now(), e: { k: 'text', text: `MARK-${sid}` } });
  return rows;
}

export async function startMock(webroot, { real: dir = null, n = 3000, rtt = 80, bps = 1.5e6 } = {}) {
  const T = { sockets: new Set(), hits: [] };
  const runner = { id: 'r1', machine: 'Work PC', online: true, account: 'work', commands: [], models: [], features: [] };
  const mk = (id, title) => ({ id, runner: 'r1', project: 'casa', title, role: 'manager', status: 'idle', mode: 'default', model: 'sonnet', account: 'work', kind: 'session', last_activity: Date.now(), tokens_in: 1, tokens_out: 1 });
  T.sessions = { s1: mk('s1', 'First long chat'), s2: mk('s2', 'Second long chat'), s3: mk('s3', 'Short chat') };
  T.events = {
    s1: dir ? await real(join(dir, 's1.json'), 's1') : synth('s1', n),
    s2: dir ? await real(join(dir, 's2.json'), 's2') : synth('s2', n),
    s3: synth('s3', 40),
  };
  T.add = (sid, e) => {
    const x = { seq: T.events[sid].at(-1).seq + 1, ts: Date.now(), e };
    T.events[sid].push(x);
    for (const ws of T.sockets) if (ws.focus === sid) ws.send(JSON.stringify({ type: 'ev', sid, ...x }));
    return x.seq;
  };
  const ov = () => ({ type: 'overview', runners: [runner], sessions: Object.values(T.sessions), accounts: [], projects: [] });
  const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.webmanifest': 'application/json' };
  // The phone link: one round trip, then the body at `bps` bytes/s.
  const slow = (bytes) => new Promise((r) => setTimeout(r, rtt + (bytes / bps) * 1000));
  const json = async (res, code, body) => { const s = JSON.stringify(body); await slow(s.length); res.writeHead(code, { 'content-type': 'application/json' }); res.end(s); };
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    for await (const _ of req) { /* drain */ }
    if (p.startsWith('/api/')) T.hits.push(p + u.search);
    if (p === '/api/v1/me') return json(res, 200, { name: 'Devon', surfaces: [{ name: 'claude' }] });
    if (p === '/api/v1/rooms') return json(res, 200, { rooms: [] });
    if (p === '/api/v1/claude') return json(res, 200, ov());
    const m = /^\/api\/v1\/claude\/sessions\/(s\d)$/.exec(p);
    if (m) {
      // As ClaudeStore.page: the NEWEST `limit` after `after` (or before `before`).
      const all = T.events[m[1]];
      const after = Number(u.searchParams.get('after')) || 0;
      const before = Number(u.searchParams.get('before')) || Infinity;
      const limit = Math.min(2000, Math.max(1, Number(u.searchParams.get('limit')) || 2000));
      const sel = all.filter((x) => x.seq > after && x.seq < before);
      const gap = sel.length > limit;
      return json(res, 200, { session: T.sessions[m[1]], online: true, pending: [], team: null, events: sel.slice(-limit), gap, last_seq: all.at(-1).seq });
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
      ws.on('close', () => T.sockets.delete(ws));
      ws.on('message', (b) => {
        const f = JSON.parse(String(b));
        if (f.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: f.id }));
        if (f.type === 'focus') ws.focus = f.sid;
      });
      ws.send(JSON.stringify(ov()));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => { T.url = `http://127.0.0.1:${srv.address().port}`; T.close = () => { for (const ws of T.sockets) ws.terminate(); wss.close(); srv.close(); }; resolve(T); }));
}
