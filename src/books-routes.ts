/**
 * Audiobooks routes. Contract: docs/books-api.md.
 *
 * Behind the `media` surface (same gate as Movies & TV), and every route acts
 * as the signed-in person with their own Audiobookshelf key — src/books.ts.
 */
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { verify } from './sign.js';
import { audioPath, Books, BooksError, COVER_WIDTHS, coverPath } from './books.js';

export interface BooksDeps {
  books: Books;
  audit: Audit;
  gate: (req: any, reply: any, surface: string) => Principal | null;
  signingSecret: string;
}

const P = '/api/v1/books';

async function answer(reply: FastifyReply, fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof BooksError) return reply.code(e.status).header('cache-control', 'no-store').send(e.toJSON());
    throw e;
  }
}

const int = (v: unknown, d: number, min = 0, max = Number.MAX_SAFE_INTEGER) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), min), max) : d;
};

/** ABS ids are uuids; refused early so nothing else is spliced into a path. */
const ID = /^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/;
const INO = /^\d{1,24}$/;
const USER = /^[A-Za-z0-9._-]{1,64}$/;
const bad = (reply: FastifyReply, reason: string) => reply.code(400).send({ error: 'bad_request', service: 'casa', reason });

/** Headers that make an audio response seekable on iOS, passed through as ABS sent them. */
const PASS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];

export function registerBooksRoutes(app: FastifyInstance, deps: BooksDeps): void {
  const { books, audit, gate, signingSecret } = deps;

  app.get(`${P}/status`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    return books.status(p.user);
  });

  app.get(`${P}/home`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    return answer(reply, () => books.home(p.user));
  });

  app.get<{ Querystring: { start?: string; limit?: string; sort?: string; q?: string } }>(`${P}/items`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    const sort = req.query.sort ?? 'title';
    if (!['title', 'author', 'added', 'recent'].includes(sort)) return bad(reply, 'sort must be title, author, added or recent');
    return answer(reply, () => books.items(p.user, {
      start: int(req.query.start, 0), limit: int(req.query.limit, 50, 1, 200), sort,
      q: String(req.query.q ?? '').slice(0, 100),
    }));
  });

  app.get<{ Params: { id: string } }>(`${P}/items/:id`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (!ID.test(req.params.id)) return bad(reply, 'not an Audiobookshelf item id');
    return answer(reply, () => books.detail(p.user, req.params.id));
  });

  app.post<{ Params: { id: string }; Body: { finished?: unknown } }>(`${P}/items/:id/finished`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (!ID.test(req.params.id)) return bad(reply, 'not an Audiobookshelf item id');
    const finished = req.body?.finished;
    if (typeof finished !== 'boolean') return bad(reply, 'finished must be true or false');
    return answer(reply, async () => {
      const r = await books.setFinished(p.user, req.params.id, finished);
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: `POST ${P}/items/:id/finished`, target: req.params.id,
        params: { finished }, decision: 'allow',
      });
      return r;
    });
  });

  // ------------------------------------------------------------ playback ---
  app.post<{ Params: { id: string }; Body: { device?: string } }>(`${P}/items/:id/play`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (!ID.test(req.params.id)) return bad(reply, 'not an Audiobookshelf item id');
    const device = req.body?.device ?? 'web';
    if (typeof device !== 'string' || !/^[A-Za-z0-9-]{1,32}$/.test(device)) return bad(reply, 'device must be letters, digits or -, at most 32');
    return answer(reply, async () => {
      const s = await books.play(p.user, req.params.id, device);
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: `POST ${P}/items/:id/play`, target: req.params.id,
        params: { session: s.session_id, device }, decision: 'allow',
      });
      return s;
    });
  });

  const SID = /^[0-9A-Za-z_-]{1,64}$/;
  const num = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number(v));

  app.post<{ Body: { session_id?: string; position_sec?: number; time_listened_sec?: number } }>(`${P}/playback/sync`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    const b = req.body ?? {};
    const pos = num(b.position_sec);
    const listened = num(b.time_listened_sec) ?? 0;
    if (!SID.test(String(b.session_id ?? '')) || pos === undefined || !Number.isFinite(pos) || pos < 0 || !Number.isFinite(listened) || listened < 0) {
      return bad(reply, 'session_id and position_sec (seconds, >= 0) are required; time_listened_sec >= 0');
    }
    return answer(reply, () => books.sync(p.user, String(b.session_id), pos, listened));
  });

  app.post<{ Body: { session_id?: string; position_sec?: number; time_listened_sec?: number } }>(`${P}/playback/close`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    const b = req.body ?? {};
    const pos = num(b.position_sec);
    const listened = num(b.time_listened_sec) ?? 0;
    if (!SID.test(String(b.session_id ?? '')) || (pos !== undefined && (!Number.isFinite(pos) || pos < 0)) || !Number.isFinite(listened) || listened < 0) {
      return bad(reply, 'session_id is required; position_sec and time_listened_sec are seconds >= 0');
    }
    return answer(reply, () => books.close(p.user, String(b.session_id), pos, listened));
  });

  // --------------------------------------------------------- signed bytes ---

  /** Covers: signed (an <img> sends no bearer), width signed into the path,
   *  expiry bucketed to the day, so cache forever. */
  app.get<{ Params: { id: string; w: string }; Querystring: { exp?: string; sig?: string } }>(
    '/api/v1/s/books/img/:id/:w', async (req, reply) => {
      const { id, w } = req.params;
      if (!verify(signingSecret, coverPath(id, Number(w)), Number(req.query.exp ?? 0), String(req.query.sig ?? ''))
        || String(Number(w)) !== w) {
        return reply.code(403).send({ error: 'bad_or_expired_signature' });
      }
      if (!ID.test(id) || !COVER_WIDTHS.includes(Number(w))) return reply.code(404).send({ error: 'not_found' });
      return answer(reply, async () => {
        const r = await books.raw(books.coverUpstream(id, Number(w)), {}, AbortSignal.timeout(30_000));
        if (!r.ok) {
          return reply.code(r.status === 404 ? 404 : 502).header('cache-control', 'no-store')
            .send({ error: r.status === 404 ? 'not_found' : 'upstream_error', service: 'audiobookshelf', reason: `Audiobookshelf answered HTTP ${r.status} for the cover` });
        }
        return reply.code(200)
          .header('content-type', r.headers.get('content-type') ?? 'image/jpeg')
          .header('cache-control', 'private, max-age=86400, immutable')
          .send(Buffer.from(await r.arrayBuffer()));
      });
    });

  /**
   * Audio: signed for one person, item and file, fetched from ABS with that
   * person's key. Range is passed through untouched and the answer's status
   * (200/206/416), Content-Range, Content-Length and Accept-Ranges come back
   * as ABS sent them: Safari and AVPlayer will not seek a file whose server
   * answers 200 to a ranged request. Streamed, never buffered; the upstream
   * is aborted the moment the client goes away.
   */
  app.get<{ Params: { user: string; id: string; ino: string }; Querystring: { exp?: string; sig?: string } }>(
    '/api/v1/s/books/audio/:user/:id/:ino', async (req, reply) => {
      const { user, id, ino } = req.params;
      if (!USER.test(user) || !ID.test(id) || !INO.test(ino)
        || !verify(signingSecret, audioPath(user, id, ino), Number(req.query.exp ?? 0), String(req.query.sig ?? ''))) {
        return reply.code(403).header('cache-control', 'no-store').send({ error: 'bad_or_expired_signature', service: 'casa', reason: 'this audio link is invalid or expired; open the book again' });
      }
      const ac = new AbortController();
      reply.raw.on('close', () => ac.abort());
      return answer(reply, async () => {
        const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
        const r = await books.audio(user, id, ino, range, ac.signal);
        if (r.status === 416) {
          reply.code(416).header('accept-ranges', 'bytes');
          const cr = r.headers.get('content-range');
          if (cr) reply.header('content-range', cr);
          return reply.send('');
        }
        if (r.status !== 200 && r.status !== 206) {
          await r.body?.cancel().catch(() => {});
          throw r.status === 404
            ? new BooksError(404, 'not_found', 'audiobookshelf', 'Audiobookshelf has no such audio file')
            : new BooksError(502, 'upstream_error', 'audiobookshelf', r.status === 401 || r.status === 403
              ? `Audiobookshelf refused ${user}'s key (HTTP ${r.status})` : `Audiobookshelf answered HTTP ${r.status} for the audio`);
        }
        reply.code(r.status);
        for (const h of PASS) {
          const v = r.headers.get(h);
          if (v) reply.header(h, v);
        }
        if (!r.headers.get('accept-ranges')) reply.header('accept-ranges', 'bytes');
        reply.header('cache-control', 'private, max-age=86400');
        if (req.method === 'HEAD' || !r.body) {
          await r.body?.cancel().catch(() => {});
          // An (empty) web stream, so Fastify's HEAD handler keeps ABS's
          // Content-Length instead of writing 0 over it.
          return reply.send(new ReadableStream({ start(c) { c.close(); } }));
        }
        return reply.send(Readable.fromWeb(r.body as never));
      });
    });
}
