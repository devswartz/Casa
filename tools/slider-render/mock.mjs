// A fake casa for the Home tab's sliders: serves <webroot>, answers /api/v1/me, /rooms,
// POST /api/v1/action (latency and failure are knobs) and pushes state over /api/v1/stream.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { WebSocketServer } from 'ws';

const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.webmanifest': 'application/json' };
const light = (id, name, bri, state = 'on') => ({ entity_id: id, name, domain: 'light', icon: 'lightbulb', dimmable: true, colour: false, state, step_up_required: false,
  attributes: { friendly_name: name, supported_color_modes: ['brightness'], ...(state === 'on' ? { brightness: bri } : {}) } });
const ROOMS = [
  ['Kitchen', [light('light.k_island', 'Kitchen Island', 128), light('light.k_sink', 'Kitchen Sink', 255), light('light.k_pend', 'Kitchen Pendants', 77)]],
  ['Living Room', [light('light.l_lamp', 'Living Room Lamp', 200), light('light.l_floor', 'Living Room Floor', 0, 'off'), light('light.l_tv', 'Living Room TV Wall', 100)]],
  ['Bedroom', [light('light.b_a', 'Bedroom Lamp A', 90), light('light.b_b', 'Bedroom Lamp B', 180)]],
  ['Office', [light('light.o_a', 'Office Desk', 220), light('light.o_b', 'Office Shelf', 60)]],
  ['Basement', [light('light.s_a', 'Basement Bar', 150), light('light.s_b', 'Basement Hall', 40), light('light.s_c', 'Basement Gym', 255)]],
];

export function startMock(webroot, { latency = 60 } = {}) {
  const T = { latency, fail: false, actions: [], states: new Map(), clients: new Set(), inflight: 0, maxInflight: 0 };
  for (const [, ents] of ROOMS) for (const e of ents) T.states.set(e.entity_id, { entity_id: e.entity_id, state: e.state, attributes: { ...e.attributes } });
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  T.push = (id, attrs = {}, state) => {
    const s = T.states.get(id); if (state) s.state = state; Object.assign(s.attributes, attrs);
    for (const c of T.clients) c.send(JSON.stringify({ type: 'state', state: s }));
  };
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x'); const p = u.pathname;
    let body = ''; for await (const c of req) body += c;
    if (p === '/api/v1/me') return json(res, 200, { user: 'devon', name: 'Devon', surfaces: [{ name: 'home' }] });
    if (p === '/api/v1/rooms') return json(res, 200, { rooms: ROOMS.map(([area, ents]) => ({ area, entities: ents.map((e) => ({ ...e, state: T.states.get(e.entity_id).state, attributes: T.states.get(e.entity_id).attributes })) })) });
    if (p === '/api/v1/action' && req.method === 'POST') {
      const b = JSON.parse(body); const at = Date.now(); T.actions.push({ at, ...b });
      T.inflight++; T.maxInflight = Math.max(T.maxInflight, T.inflight);
      await new Promise((r) => setTimeout(r, T.latency));
      T.inflight--;
      if (T.fail) return json(res, 502, { ok: false });
      const pct = b.data?.brightness_pct;
      if (pct != null) { const s = T.states.get(b.entity_id); s.state = 'on'; s.attributes.brightness = Math.round(pct * 255 / 100); T.push(b.entity_id); }
      return json(res, 200, { ok: true });
    }
    if (p.startsWith('/api/')) return json(res, 404, {});
    try {
      const file = p === '/' ? '/index.html' : p;
      const d = await readFile(join(webroot, file)); res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }); res.end(d);
    } catch { res.writeHead(404); res.end('no'); }
  });
  const wss = new WebSocketServer({ noServer: true });
  srv.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, (ws) => { T.clients.add(ws); ws.on('close', () => T.clients.delete(ws)); }));
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(Object.assign(T, { url: `http://127.0.0.1:${srv.address().port}`, close: () => { for (const c of T.clients) c.terminate(); srv.close(); } }))));
}
