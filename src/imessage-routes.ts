/*
 * HTTP + WebSocket for iMessage (src/imessage.ts, docs/imessage.md).
 *
 * Devon only: the same admin gate as the Library (anyone else gets 404 on
 * every route and the socket is refused). The BlueBubbles URL and password
 * never leave the server; attachments come through casa's own proxy:
 *
 *   GET    /api/v1/imessage/status                 the banner's state (never cached)
 *   POST   /api/v1/imessage/status/check           probe the Mac now and redial the live link
 *   GET    /api/v1/imessage/chats                  conversation list (pinned first, then newest)
 *   POST   /api/v1/imessage/chats                  {addresses[], text, service?} new conversation
 *   GET    /api/v1/imessage/chats/:guid            one conversation
 *   PATCH  /api/v1/imessage/chats/:guid            {pinned?, muted?}
 *   GET    /api/v1/imessage/chats/:guid/messages   ?before=<ms>&limit= newest first
 *   POST   /api/v1/imessage/chats/:guid/send       {text, reply_to?, part?, effect?, subject?}
 *   POST   /api/v1/imessage/chats/:guid/attachment ?name=  raw body (content-type = the file's)
 *   POST   /api/v1/imessage/chats/:guid/react      {target, type, part?, remove?}
 *   POST   /api/v1/imessage/chats/:guid/read
 *   POST   /api/v1/imessage/chats/:guid/typing     {on}
 *   POST   /api/v1/imessage/messages/:guid/edit    {text, part?}
 *   POST   /api/v1/imessage/messages/:guid/unsend  {part?}
 *   GET    /api/v1/imessage/search?q=
 *   GET    /api/v1/imessage/contacts?q=
 *   GET    /api/v1/imessage/availability?address=
 *   GET    /api/v1/imessage/settings  PATCH {hide_text?, push?}
 *   GET    /api/v1/imessage/attachments/:guid[?thumb=1][&dl=1]   proxied, cached on disk (capped), Range-capable
 *   WS     /api/v1/imessage/stream                 live frames; the page sends {type:'focus', visible}
 *
 * Nothing here logs a message body or a recipient; the audit records the act only.
 */
import { createReadStream, createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { WebSocketServer, type WebSocket as WS } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { IMError, type IMessage } from './imessage.js';
import { contentDisposition } from './library-routes.js';
import type { Audit } from './audit.js';

export interface IMessageRouteDeps {
  im: IMessage;
  audit: Pick<Audit, 'log'>;
  canView: (req: FastifyRequest) => boolean;
  dataDir: string;
  cache?: { capBytes?: number; maxFileBytes?: number; hardMaxBytes?: number };
}

export const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;

/** Shown inline only when the browser just draws it; everything else downloads as octet-stream. */
const INLINE = /^(image\/(jpeg|png|gif|webp|heic|heif|avif)|video\/(mp4|quicktime|webm|x-m4v)|audio\/(mpeg|mp4|aac|x-m4a|m4a|wav|x-wav|x-caf|amr|ogg|webm))$/;
export function safeType(mime: string): { type: string; inline: boolean } {
  const m = (String(mime || '').toLowerCase().split(';')[0] ?? '').trim();
  return INLINE.test(m) ? { type: m, inline: true } : { type: 'application/octet-stream', inline: false };
}

/* ------------------------------------------------------- attachment cache */

interface CacheMeta { mime: string; name: string; size: number }

/** Files on disk under <dataDir>/imessage-cache, least recently used evicted past the cap. */
export class AttachmentCache {
  readonly dir: string;
  constructor(dataDir: string, public capBytes: number, public maxFileBytes: number) {
    this.dir = join(dataDir, 'imessage-cache');
    mkdirSync(this.dir, { recursive: true });
  }
  key(id: string): string { return createHash('sha256').update(id).digest('hex').slice(0, 40); }
  get(id: string): { path: string; meta: CacheMeta } | null {
    const k = this.key(id);
    const path = join(this.dir, `${k}.bin`);
    try {
      const meta = JSON.parse(readFileSync(join(this.dir, `${k}.json`), 'utf8')) as CacheMeta;
      const st = statSync(path);
      if (st.size !== meta.size) return null;
      const t = new Date();
      utimesSync(path, t, t);
      return { path, meta };
    } catch { return null; }
  }
  tmp(): string { return join(this.dir, `tmp-${randomBytes(8).toString('hex')}`); }
  /** Keep a downloaded temp file. Returns its cached path, or null when it is not kept (too big). */
  put(id: string, tmp: string, meta: CacheMeta): string | null {
    if (meta.size > this.maxFileBytes) return null;
    const k = this.key(id);
    const path = join(this.dir, `${k}.bin`);
    renameSync(tmp, path);
    writeFileSync(join(this.dir, `${k}.json`), JSON.stringify(meta));
    this.evict();
    return path;
  }
  usage(): number { return this.files().reduce((n, f) => n + f.size, 0); }
  private files() {
    const out: Array<{ k: string; size: number; at: number }> = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.bin')) continue;
      try { const st = statSync(join(this.dir, f)); out.push({ k: f.slice(0, -4), size: st.size, at: st.mtimeMs }); } catch { /* raced */ }
    }
    return out;
  }
  evict(): void {
    const files = this.files().sort((a, b) => a.at - b.at);
    let total = files.reduce((n, f) => n + f.size, 0);
    for (const f of files) {
      if (total <= this.capBytes) break;
      rmSync(join(this.dir, `${f.k}.bin`), { force: true });
      rmSync(join(this.dir, `${f.k}.json`), { force: true });
      total -= f.size;
    }
  }
}

/** `bytes=a-b` → [start, end] inclusive, or null (whole file) / 'bad'. */
export function parseRange(h: string | undefined, size: number): [number, number] | null | 'bad' {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m || (!m[1] && !m[2])) return 'bad';
  let start: number, end: number;
  if (!m[1]) { const n = Number(m[2]); start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  if (start > end || start >= size) return 'bad';
  return [start, end];
}

function serveFile(req: FastifyRequest, reply: FastifyReply, path: string, meta: CacheMeta, dl: boolean, after?: () => void) {
  const safe = safeType(meta.mime);
  const inline = safe.inline && !dl;
  const r = parseRange(req.headers.range, meta.size);
  reply.header('content-type', inline ? safe.type : 'application/octet-stream')
    .header('content-disposition', contentDisposition(inline ? 'inline' : 'attachment', meta.name))
    .header('x-content-type-options', 'nosniff').header('content-security-policy', "default-src 'none'; sandbox")
    .header('cross-origin-resource-policy', 'same-origin').header('referrer-policy', 'no-referrer')
    .header('cache-control', 'private, max-age=86400').header('accept-ranges', 'bytes');
  if (r === 'bad') { after?.(); return reply.code(416).header('content-range', `bytes */${meta.size}`).send(); }
  const stream = r ? createReadStream(path, { start: r[0], end: r[1] }) : createReadStream(path);
  if (after) { stream.on('close', after); }
  if (r) return reply.code(206).header('content-range', `bytes ${r[0]}-${r[1]}/${meta.size}`).header('content-length', String(r[1] - r[0] + 1)).send(stream);
  return reply.header('content-length', String(meta.size)).send(stream);
}

/* ------------------------------------------------------------------ routes */

export function registerIMessageRoutes(app: FastifyInstance, d: IMessageRouteDeps): void {
  const im = d.im;
  const cache = new AttachmentCache(d.dataDir, d.cache?.capBytes ?? 512 * 1024 * 1024, d.cache?.maxFileBytes ?? 100 * 1024 * 1024);
  const hardMax = d.cache?.hardMaxBytes ?? 400 * 1024 * 1024;
  const guard = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    if (!d.canView(req)) return reply.code(404).send({ error: 'not_found' });
    reply.header('cache-control', 'no-store');
    try { return await fn(req, reply); } catch (e) {
      if (e instanceof IMError) return reply.code(e.status).send({ error: e.code, reason: e.message, status: im.getStatus() });
      throw e;
    }
  };
  const who = (req: FastifyRequest) => (req as unknown as { principal?: { user: string; role: string } }).principal ?? { user: 'unknown', role: 'unknown' };
  const audit = (req: FastifyRequest, method: string) => {
    const p = who(req);
    d.audit.log({ user: p.user, role: p.role, source: 'ui', method, decision: 'allow' });
  };
  const P = (req: FastifyRequest) => req.params as { guid: string };
  const Q = (req: FastifyRequest) => req.query as Record<string, string | undefined>;
  const B = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

  app.get('/api/v1/imessage/status', guard(async () => ({ status: im.getStatus(), typing: im.typingNow(), pushes: im.pushes })));
  app.post('/api/v1/imessage/status/check', guard(async () => ({ status: await im.probe() })));
  app.get('/api/v1/imessage/chats', guard(async (req) => ({ chats: await im.listChats(Q(req).fresh === '1'), status: im.getStatus(), typing: im.typingNow() })));
  app.post('/api/v1/imessage/chats', guard(async (req, reply) => { const c = await im.newChat(B(req)); audit(req, 'POST /api/v1/imessage/chats'); return reply.code(201).send({ chat: c }); }));
  app.get('/api/v1/imessage/chats/:guid', guard(async (req) => ({ chat: await im.chat(P(req).guid) })));
  app.patch('/api/v1/imessage/chats/:guid', guard(async (req) => im.setChatPref(P(req).guid, B(req))));
  app.get('/api/v1/imessage/chats/:guid/messages', guard(async (req) => {
    const before = Number(Q(req).before);
    return im.messages(P(req).guid, { before: Number.isFinite(before) ? before : undefined, limit: Number(Q(req).limit) || undefined });
  }));
  app.post('/api/v1/imessage/chats/:guid/send', guard(async (req) => { const m = await im.sendText(P(req).guid, B(req)); audit(req, 'POST /api/v1/imessage/send'); return { message: m }; }));
  app.post('/api/v1/imessage/chats/:guid/react', guard(async (req) => { await im.react(P(req).guid, B(req)); audit(req, 'POST /api/v1/imessage/react'); return { ok: true }; }));
  app.post('/api/v1/imessage/chats/:guid/read', guard(async (req) => im.markRead(P(req).guid)));
  app.post('/api/v1/imessage/chats/:guid/typing', guard(async (req) => { await im.typingSignal(P(req).guid, B(req).on === true); return { ok: true }; }));
  app.post('/api/v1/imessage/messages/:guid/edit', guard(async (req) => { await im.edit(P(req).guid, B(req).text, B(req).part); audit(req, 'POST /api/v1/imessage/edit'); return { ok: true }; }));
  app.post('/api/v1/imessage/messages/:guid/unsend', guard(async (req) => { await im.unsend(P(req).guid, B(req).part); audit(req, 'POST /api/v1/imessage/unsend'); return { ok: true }; }));
  app.get('/api/v1/imessage/search', guard(async (req) => ({ messages: await im.search(String(Q(req).q ?? '')) })));
  app.get('/api/v1/imessage/contacts', guard(async (req) => ({ contacts: await im.searchContacts(String(Q(req).q ?? ''), Q(req).fresh === '1') })));
  app.get('/api/v1/imessage/availability', guard(async (req) => im.availability(String(Q(req).address ?? ''))));
  app.get('/api/v1/imessage/settings', guard(async () => im.settings()));
  app.patch('/api/v1/imessage/settings', guard(async (req) => im.setSettings(B(req))));

  app.register(async (sub) => {
    sub.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: UPLOAD_MAX_BYTES }, (_req, body, done) => done(null, body));
    sub.post('/api/v1/imessage/chats/:guid/attachment', { bodyLimit: UPLOAD_MAX_BYTES }, guard(async (req) => {
      const data = req.body as Buffer;
      if (!Buffer.isBuffer(data) || data.length === 0) throw new IMError(400, 'invalid', 'Send the file as the request body');
      const name = String(Q(req).name ?? 'attachment').replace(/[/\\\0]/g, '_').slice(0, 200).replace(/[\ud800-\udbff]$/, '') || 'attachment';
      const m = await im.sendAttachment(P(req).guid, { name, type: String(req.headers['content-type'] ?? '').split(';')[0] || 'application/octet-stream', data });
      audit(req, 'POST /api/v1/imessage/attachment');
      return { message: m };
    }));
  });

  app.get('/api/v1/imessage/attachments/:guid', guard(async (req, reply) => {
    const guid = P(req).guid;
    const thumb = Q(req).thumb === '1';
    const dl = Q(req).dl === '1';
    const id = `${guid}${thumb ? ':t' : ''}`;
    const hit = cache.get(id);
    if (hit) return serveFile(req, reply, hit.path, hit.meta, dl);
    const r = await im.attachment(guid, { width: thumb ? 640 : undefined });
    const declared = Number(r.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > hardMax) { await r.body?.cancel().catch(() => {}); throw new IMError(413, 'too_large', 'This attachment is too large to open through casa; open it on the phone or Mac.'); }
    const cd = r.headers.get('content-disposition') ?? '';
    const nameFromCd = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd)?.[1];
    let name = nameFromCd ? decodeURIComponent(nameFromCd) : '';
    let mime = (r.headers.get('content-type') ?? '').split(';')[0];
    if (!name || !mime || mime === 'application/octet-stream') {
      const info = await im.attachmentInfo(guid).catch(() => null);
      if (info) { name ||= info.name; if (!mime || (mime === 'application/octet-stream' && !thumb)) mime = info.mime; }
    }
    const tmp = cache.tmp();
    let size = 0;
    const counter = new Transform({ transform(chunk, _e, cb) { size += chunk.length; cb(size > hardMax ? new IMError(413, 'too_large', 'This attachment is too large to open through casa') : null, chunk); } });
    try {
      if (!r.body) throw new IMError(502, 'bluebubbles_error', 'BlueBubbles sent no file');
      await pipeline(Readable.fromWeb(r.body as never), counter, createWriteStream(tmp));
    } catch (e) {
      rmSync(tmp, { force: true });
      if (e instanceof IMError) throw e;
      throw new IMError(502, 'unreachable', `The attachment did not download from the Mac (${(e as Error).message})`);
    }
    const meta = { mime: mime || 'application/octet-stream', name: name || 'attachment', size };
    const kept = cache.put(id, tmp, meta);
    if (kept) return serveFile(req, reply, kept, meta, dl);
    return serveFile(req, reply, tmp, meta, dl, () => rmSync(tmp, { force: true }));
  }));
}

/* ------------------------------------------------------------------ socket */

/**
 * The page's live socket. `allowed(request)` is the same admin gate as the
 * routes (server.ts reads the session cookie). Frames go out as JSON; the page
 * sends `{type:'focus', visible}` when Messages is on screen or not, and every
 * 30 s while it is, so pushes pause while Devon is reading here.
 */
export function imessageSocket(im: IMessage, allowed: (req: IncomingMessage) => boolean) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const handle = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!allowed(request)) { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(request, socket, head, (ws: WS) => {
      const key = {};
      const send = (f: unknown) => { if (ws.readyState === 1) ws.send(JSON.stringify(f)); };
      const off = im.subscribe(send);
      send({ type: 'status', status: im.getStatus() });
      send({ type: 'typing_all', chats: im.typingNow() });
      ws.on('message', (buf) => {
        let f: { type?: unknown; visible?: unknown };
        try { f = JSON.parse(String(buf)) as typeof f; } catch { return; }
        if (f.type === 'focus') im.setViewer(key, f.visible === true);
      });
      const bye = () => { off(); im.dropViewer(key); };
      ws.on('close', bye);
      ws.on('error', bye);
    });
  };
  return { wss, handle };
}
