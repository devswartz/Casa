/*
 * A mock BlueBubbles server for test/imessage.test.mjs (docs/imessage.md).
 *
 * REST API v1 (password in ?password=, JSON envelope {status, message, data})
 * and a socket.io endpoint speaking just enough Engine.IO v4 over a plain
 * WebSocket: `0{open}`, `40` connect, `2`/`3` ping/pong, `42[event,data]`.
 * Everything is in memory; `calls` records each request (path, query without
 * the password, body) so tests can assert what casa asked for.
 */
import http from 'node:http';
import { WebSocketServer } from 'ws';

export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6300010000000500010d0a2db40000000049454e44ae426082', 'hex');

export async function startMockBB(o = {}) {
  const password = o.password ?? 'bb-secret-pw';
  const t0 = o.t0 ?? Date.now() - 6 * 3600_000;
  const state = {
    privateApi: o.privateApi ?? true,
    helper: o.helper ?? true,
    calls: [],
    contacts: [
      { displayName: 'Alice Example', phoneNumbers: [{ address: '+1 (555) 010-0001' }], emails: [] },
      { firstName: 'Bob', lastName: 'Builder', phoneNumbers: [], emails: [{ address: 'bob@example.com' }] },
      { firstName: 'Elijah', lastName: 'Herring', phoneNumbers: [{ address: '+1 (555) 020-0001' }], emails: [] },
      { firstName: 'Jake', lastName: 'Sherry', phoneNumbers: [{ address: '+1 (555) 020-0002', label: '_$!<Mobile>!$_' }, { address: '+1 (555) 020-0012', label: '_$!<Home>!$_' }], emails: [{ address: 'jake@example.com' }] },
      { firstName: 'Jacob', lastName: 'Keiderling', phoneNumbers: [{ address: '+1 (555) 020-0003' }], emails: [] },
      { firstName: 'Ja', lastName: 'Rule', phoneNumbers: [{ address: '+1 (555) 020-0004' }], emails: [] },
    ],
    chats: [
      { guid: 'iMessage;-;+15550100001', chatIdentifier: '+15550100001', displayName: '', style: 45, isArchived: false, participants: [{ address: '+15550100001', service: 'iMessage' }] },
      { guid: 'iMessage;+;chat123', chatIdentifier: 'chat123', displayName: 'Family', style: 43, isArchived: false,
        participants: [{ address: '+15550100001', service: 'iMessage' }, { address: 'bob@example.com', service: 'iMessage' }] },
      { guid: 'SMS;-;+15550109999', chatIdentifier: '+15550109999', displayName: '', style: 45, isArchived: false, participants: [{ address: '+15550109999', service: 'SMS' }] },
    ],
    messages: [],
    attachments: {
      'att-png': { guid: 'att-png', mimeType: 'image/png', transferName: 'IMG_0001.png', totalBytes: PNG.length, body: PNG },
      'att-html': { guid: 'att-html', mimeType: 'text/html', transferName: 'evil.html', totalBytes: 30, body: Buffer.from('<script>alert(1)</script>xxxxx') },
      'att-big': { guid: 'att-big', mimeType: 'video/mp4', transferName: 'clip.mp4', totalBytes: 4096, body: Buffer.alloc(4096, 7) },
    },
    sockets: new Set(),
    refuseSocket: false,
    sendFail: null,   // { sms?: bool, status, message }: the next send/new-chat fails like BlueBubbles does
    unavailable: [],  // extra address fragments that are not on iMessage
  };
  let n = 0;
  const msg = (chat, p) => {
    const handle = p.isFromMe ? null : { address: p.from ?? chat.participants[0].address, service: chat.guid.split(';')[0] };
    const m = { guid: p.guid ?? `msg-${++n}`, noSqlText: p.noSqlText, text: p.text ?? '', isFromMe: !!p.isFromMe, handle, dateCreated: p.at ?? t0 + n * 60_000,
      dateDelivered: p.isFromMe ? (p.at ?? t0) + 1000 : null, dateRead: null, dateEdited: null, dateRetracted: null, itemType: 0, error: 0,
      attachments: p.attachments ?? [], associatedMessageGuid: p.associatedMessageGuid ?? null, associatedMessageType: p.associatedMessageType ?? null,
      threadOriginatorGuid: p.threadOriginatorGuid ?? null, expressiveSendStyleId: null, balloonBundleId: null, chats: [{ guid: chat.guid, displayName: chat.displayName, participants: chat.participants, style: chat.style }] };
    state.messages.push(m);
    return m;
  };
  const [dm, fam, sms] = state.chats;
  for (let i = 0; i < 60; i++) msg(dm, { text: `hello ${i}`, isFromMe: i % 2 === 1 });
  msg(fam, { text: 'dinner at 6?', from: 'bob@example.com' });
  msg(fam, { text: 'brunch tomorrow', from: 'bob@example.com', noSqlText: true, at: t0 - 86400000 }); // macOS 13+: text only in attributedBody
  msg(fam, { text: '', attachments: [{ guid: 'att-png', mimeType: 'image/png', transferName: 'IMG_0001.png', totalBytes: PNG.length }] });
  msg(sms, { text: 'Your code is 1234' });
  state.addMessage = (chatGuid, p) => msg(state.chats.find((c) => c.guid === chatGuid), p);

  const lastOf = (c) => [...state.messages].reverse().find((m) => m.chats[0].guid === c.guid) ?? null;
  const ok = (res, data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status, message: 'Success', data })); };
  const fail = (res, status, message) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status, message, error: { type: 'Error', message } })); };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    let body = null;
    if ((req.headers['content-type'] ?? '').includes('json') && raw.length) body = JSON.parse(raw.toString());
    const q = Object.fromEntries([...u.searchParams].filter(([k]) => k !== 'password'));
    state.calls.push({ method: req.method, path: u.pathname, query: q, body, bytes: raw.length, ctype: req.headers['content-type'] ?? '' });
    if (u.searchParams.get('password') !== password) return fail(res, 401, 'Unauthorized');
    const p = u.pathname.replace(/^\/api\/v1\//, '');
    let m;
    if (p === 'ping') return ok(res, 'pong');
    if (p === 'server/info') return ok(res, { os_version: '14.6', server_version: '1.9.9', private_api: state.privateApi, helper_connected: state.helper, detected_icloud: 'devon@icloud.example' });
    if (p === 'chat/query') return ok(res, state.chats.map((c) => ({ ...c, lastMessage: lastOf(c) })).sort((a, b) => (b.lastMessage?.dateCreated ?? 0) - (a.lastMessage?.dateCreated ?? 0)));
    if (p === 'contact') return ok(res, state.contacts);
    if (p === 'handle/availability/imessage') return ok(res, { available: !/9999/.test(u.searchParams.get('address') ?? '') && !state.unavailable.some((x) => (u.searchParams.get('address') ?? '').includes(x)) });
    if ((m = /^chat\/([^/]+)\/message$/.exec(p))) {
      const guid = decodeURIComponent(m[1]);
      const before = Number(u.searchParams.get('before')) || Infinity;
      const limit = Number(u.searchParams.get('limit')) || 25;
      return ok(res, state.messages.filter((x) => x.chats[0].guid === guid && x.dateCreated < before).sort((a, b) => b.dateCreated - a.dateCreated).slice(0, limit));
    }
    if ((m = /^chat\/([^/]+)\/read$/.exec(p))) return state.failRead ? fail(res, 500, 'Private API read failed') : ok(res, null);
    if ((m = /^chat\/([^/]+)\/typing$/.exec(p))) return ok(res, null);
    if ((m = /^chat\/([^/]+)$/.exec(p)) && req.method === 'GET') {
      const c = state.chats.find((x) => x.guid === decodeURIComponent(m[1]));
      return c ? ok(res, { ...c, lastMessage: lastOf(c) }) : fail(res, 404, 'Chat does not exist');
    }
    if (p === 'message/query') {
      let list = [...state.messages];
      if (body?.after) list = list.filter((x) => x.dateCreated > body.after);
      const where = body?.where?.[0];
      if (where) { const term = String(Object.values(where.args)[0]).replace(/%/g, '').toLowerCase(); list = list.filter((x) => !x.noSqlText && x.text.toLowerCase().includes(term)); }
      list.sort((a, b) => (body?.sort === 'ASC' ? a.dateCreated - b.dateCreated : b.dateCreated - a.dateCreated));
      return ok(res, list.slice(0, body?.limit ?? 100));
    }
    if ((p === 'message/text' || p === 'chat/new' || p === 'message/attachment') && state.sendFail && (state.sendFail.sms === undefined || state.sendFail.sms === /^SMS|^SMS;/.test(body?.chatGuid ?? body?.service ?? ''))) return fail(res, state.sendFail.status, state.sendFail.message);
    if (p === 'message/text') {
      const c = state.chats.find((x) => x.guid === body.chatGuid);
      if (!c) return fail(res, 404, 'Chat does not exist');
      return ok(res, msg(c, { text: body.message, isFromMe: true, threadOriginatorGuid: body.selectedMessageGuid ?? null }));
    }
    if (p === 'message/attachment') {
      const c = state.chats.find((x) => raw.includes(Buffer.from(x.guid)));
      return ok(res, msg(c ?? dm, { text: '', isFromMe: true, attachments: [{ guid: 'att-up', mimeType: 'image/png', transferName: 'up.png', totalBytes: 10 }] }));
    }
    if (p === 'message/react' && state.reactFail) return fail(res, 500, 'The Private API helper did not answer');
    if (p === 'message/react') return ok(res, msg(state.chats.find((x) => x.guid === body.chatGuid), { isFromMe: true, text: `Loved “x”`, associatedMessageGuid: `p:0/${body.selectedMessageGuid}`, associatedMessageType: body.reaction }));
    if ((m = /^message\/([^/]+)\/(edit|unsend)$/.exec(p))) return ok(res, { guid: decodeURIComponent(m[1]) });
    if (p === 'chat/new') {
      const c = { guid: `${body.service === 'SMS' ? 'SMS' : 'iMessage'};-;${body.addresses[0]}`, chatIdentifier: body.addresses[0], displayName: '', style: 45, isArchived: false, participants: body.addresses.map((a) => ({ address: a, service: body.service })) };
      state.chats.push(c);
      msg(c, { text: body.message, isFromMe: true });
      return ok(res, { ...c, lastMessage: lastOf(c) });
    }
    if ((m = /^attachment\/([^/]+)\/download$/.exec(p))) {
      const a = state.attachments[decodeURIComponent(m[1])];
      if (!a) return fail(res, 404, 'Attachment does not exist');
      res.writeHead(200, { 'content-type': a.mimeType, 'content-length': a.body.length });
      return res.end(a.body);
    }
    if ((m = /^attachment\/([^/]+)$/.exec(p))) {
      const a = state.attachments[decodeURIComponent(m[1])];
      return a ? ok(res, { guid: a.guid, mimeType: a.mimeType, transferName: a.transferName, totalBytes: a.totalBytes }) : fail(res, 404, 'Attachment does not exist');
    }
    return fail(res, 404, `no mock for ${req.method} ${p}`);
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname !== '/socket.io/' || u.searchParams.get('password') !== password || state.refuseSocket) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.sockets.add(ws);
      ws.on('close', () => state.sockets.delete(ws));
      ws.send(`0${JSON.stringify({ sid: 'x', upgrades: [], pingInterval: 25000, pingTimeout: 20000 })}`);
      ws.on('message', (b) => {
        const s = String(b);
        if (s === '40') ws.send('40{"sid":"y"}');
        else if (s === '2') ws.send('3');
      });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url, password, state,
    emit(event, data) { for (const ws of state.sockets) ws.send(`42${JSON.stringify([event, data])}`); },
    dropSockets() { for (const ws of state.sockets) ws.terminate(); },
    async close() { for (const ws of state.sockets) ws.terminate(); wss.close(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); },
  };
}
