/**
 * Audiobooks: Audiobookshelf (ABS), shaped server-side into what the UI draws.
 *
 * Contract: docs/books-api.md. Every route is in src/books-routes.ts.
 *
 *  1. STRICTLY PER PERSON. An ABS API key acts as exactly one ABS user, so
 *     each casa person has their own key (CASA_ABS_KEYS) and every call for
 *     them uses it: their progress, their Continue Listening, their sessions.
 *     A person without a key gets `not_configured`, never someone else's key.
 *  2. FAIL VISIBLY. Every failure is a BooksError naming the reason; nothing
 *     here turns a failure into an empty list.
 *  3. THE KEY STAYS IN CASA. Audio and covers reach the phone through casa's
 *     signed routes; no ABS URL or token is ever handed to the client.
 */
import { signedPath } from './sign.js';
import { imageExp } from './movies.js';

// ------------------------------------------------------------------ config ---

export interface BooksConfig {
  url: string;
  /** casa user -> that person's own ABS API key. Secrets. */
  keys: Record<string, string>;
  /** Library id to list. Empty: the library named "Audiobooks". */
  library: string;
  signingSecret: string;
}

/** `devon:<key>,vida:<key>`. ABS keys are JWTs: no commas, no colons. */
export function parseKeys(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of s.split(',').map((x) => x.trim()).filter(Boolean)) {
    const i = part.indexOf(':');
    const user = part.slice(0, i).trim();
    const key = part.slice(i + 1).trim();
    if (i <= 0 || !key || key.startsWith('<')) continue;
    out[user] = key;
  }
  return out;
}

export function booksConfigFromEnv(e: NodeJS.ProcessEnv = process.env): BooksConfig {
  return {
    url: (e.CASA_ABS_URL ?? '').trim().replace(/\/+$/, ''),
    keys: parseKeys(e.CASA_ABS_KEYS ?? ''),
    library: (e.CASA_ABS_LIBRARY ?? '').trim(),
    signingSecret: e.CASA_SIGNING_SECRET ?? '',
  };
}

// ------------------------------------------------------------------ errors ---

export type BooksService = 'audiobookshelf' | 'casa';

export class BooksError extends Error {
  constructor(
    public status: number,
    public code: 'not_configured' | 'upstream_unreachable' | 'upstream_error' | 'not_found' | 'bad_request',
    public service: BooksService,
    public reason: string,
  ) {
    super(`${service}: ${reason}`);
  }
  toJSON() { return { error: this.code, service: this.service, reason: this.reason }; }
}

type Fetch = typeof fetch;
const TIMEOUT = 15_000;

// -------------------------------------------------------------- ABS shapes ---

export interface AbsMetadata {
  title?: string | null; subtitle?: string | null; titleIgnorePrefix?: string;
  authorName?: string | null; authorNameLF?: string | null; narratorName?: string | null;
  seriesName?: string | null;
  authors?: Array<{ name: string }>; narrators?: string[];
  series?: Array<{ name: string; sequence?: string | null }>;
  description?: string | null; descriptionPlain?: string | null;
}
export interface AbsTrack {
  index: number; startOffset?: number; duration: number; title?: string;
  contentUrl?: string; mimeType?: string; ino?: string;
  metadata?: { filename?: string };
}
export interface AbsChapter { id: number; start: number; end: number; title: string }
export interface AbsItem {
  id: string; libraryId: string; addedAt?: number; updatedAt?: number; mediaType?: string;
  isMissing?: boolean;
  media: {
    metadata: AbsMetadata; coverPath?: string | null; duration?: number;
    chapters?: AbsChapter[]; tracks?: AbsTrack[];
  };
}
export interface AbsProgress {
  libraryItemId: string; episodeId?: string | null; duration?: number; progress?: number;
  currentTime?: number; isFinished?: boolean; hideFromContinueListening?: boolean; lastUpdate?: number;
}
export interface AbsMe { id: string; username: string; mediaProgress?: AbsProgress[] }
export interface AbsSession {
  id: string; userId: string; libraryItemId: string; currentTime?: number; duration?: number;
  playMethod?: number; audioTracks?: AbsTrack[]; chapters?: AbsChapter[];
}

// -------------------------------------------------------------- casa shapes ---

export interface Progress { position_sec: number; finished: boolean; fraction: number }
export interface Series { name: string; sequence: string | null }
export interface Book {
  id: string; title: string; subtitle: string | null; author: string | null; narrator: string | null;
  series: Series | null; duration_sec: number; cover_url: string | null; added_at: number; progress: Progress;
}
export interface Chapter { index: number; title: string; start_sec: number; end_sec: number }
export interface BookDetail extends Book {
  description: string | null;
  chapters: Chapter[];
  tracks: Array<{ index: number; title: string; start_sec: number; duration_sec: number }>;
}
export interface PlaySession {
  session_id: string; position_sec: number; duration_sec: number;
  tracks: Array<{ index: number; title: string; start_sec: number; duration_sec: number; url: string; mime: string }>;
  chapters: Chapter[];
}

export const COVER_WIDTHS = [160, 320, 480, 800, 1200];
export const LIST_COVER = 320;
export const DETAIL_COVER = 800;
/** Audio URLs live a day: a single-file book is one URL for many hours of
 *  listening, and AVPlayer fetches ranges from it the whole time. */
export const AUDIO_TTL = 86_400;

/** iPhone/Safari play all of these natively: ABS direct-plays, never transcodes. */
export const SUPPORTED_MIME = ['audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/x-m4b', 'audio/m4b', 'audio/aac', 'audio/x-aac', 'audio/flac', 'audio/x-flac'];

export const coverPath = (id: string, w: number) => `/api/v1/s/books/img/${encodeURIComponent(id)}/${w}`;
export const audioPath = (user: string, id: string, ino: string) =>
  `/api/v1/s/books/audio/${encodeURIComponent(user)}/${encodeURIComponent(id)}/${encodeURIComponent(ino)}`;

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const stripExt = (s: string) => s.replace(/\.[a-z0-9]{1,5}$/i, '');

/** "Red Queen #1" -> {name: "Red Queen", sequence: "1"}. */
export function parseSeries(s: string | null | undefined): Series | null {
  const first = (s ?? '').trim();
  if (!first) return null;
  const m = /^(.*?)\s+#([^#]+)$/.exec(first);
  return m ? { name: m[1]!.trim(), sequence: m[2]!.trim() } : { name: first, sequence: null };
}

export function progressOf(p: AbsProgress | undefined): Progress {
  if (!p) return { position_sec: 0, finished: false, fraction: 0 };
  const finished = Boolean(p.isFinished);
  return {
    position_sec: r3(Math.max(0, Number(p.currentTime) || 0)),
    finished,
    fraction: finished ? 1 : Math.min(1, Math.max(0, Number(p.progress) || 0)),
  };
}

/** Chapters from ABS, or one per audio file when ABS has none. */
export function chaptersOf(item: AbsItem, tracks = item.media.tracks ?? []): Chapter[] {
  const ch = item.media.chapters ?? [];
  if (ch.length) {
    return ch.map((c, i) => ({ index: i, title: c.title || `Chapter ${i + 1}`, start_sec: r3(c.start), end_sec: r3(c.end) }));
  }
  const title = item.media.metadata.title ?? 'Book';
  return tracks.map((t, i) => {
    const start = t.startOffset ?? 0;
    return {
      index: i,
      title: tracks.length === 1 ? title : stripExt(t.title || t.metadata?.filename || `Part ${i + 1}`),
      start_sec: r3(start),
      end_sec: r3(start + t.duration),
    };
  });
}

// -------------------------------------------------------------------- Books ---

export class Books {
  private libraryCache: { id: string; name: string } | null = null;
  /** ABS session id -> who opened it. In memory; after a restart ABS is asked. */
  private sessions = new Map<string, { user: string; item: string }>();
  private absUserIds = new Map<string, string>();

  constructor(public cfg: BooksConfig, private f: Fetch = (...a) => fetch(...a)) {}

  enabled(): boolean { return this.cfg.url !== ''; }
  mapped(user: string): boolean { return Boolean(this.cfg.keys[user]); }

  private key(user: string): string {
    if (!this.enabled()) {
      throw new BooksError(503, 'not_configured', 'audiobookshelf', 'Audiobookshelf is not configured in casa (CASA_ABS_URL is empty)');
    }
    const k = this.cfg.keys[user];
    if (!k) throw new BooksError(403, 'not_configured', 'audiobookshelf', `no Audiobookshelf key for ${user}`);
    return k;
  }

  /** One ABS call as `user`; every failure becomes a BooksError with the reason. */
  private async abs<T>(user: string, path: string, init: RequestInit = {}, json = true): Promise<T> {
    const key = this.key(user);
    let res: Response;
    try {
      res = await this.f(`${this.cfg.url}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${key}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers as Record<string, string> ?? {}) },
        signal: init.signal ?? AbortSignal.timeout(TIMEOUT),
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string; message?: string } };
      const why = err.name === 'TimeoutError' ? `no answer in ${TIMEOUT / 1000}s` : err.cause?.code ?? err.cause?.message ?? err.message;
      throw new BooksError(502, 'upstream_unreachable', 'audiobookshelf', `Audiobookshelf is unreachable (${why})`);
    }
    if (res.status === 404) throw new BooksError(404, 'not_found', 'audiobookshelf', 'Audiobookshelf has no such item');
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
      throw new BooksError(502, 'upstream_error', 'audiobookshelf', res.status === 401 || res.status === 403
        ? `Audiobookshelf refused ${user}'s key (HTTP ${res.status})`
        : `Audiobookshelf answered HTTP ${res.status}${body ? `: ${body}` : ''}`);
    }
    if (!json) return undefined as T;
    const text = await res.text();
    if (text === '' || text === 'OK') return undefined as T;
    try { return JSON.parse(text) as T; } catch {
      throw new BooksError(502, 'upstream_error', 'audiobookshelf', 'Audiobookshelf answered with something that is not JSON');
    }
  }

  // ---- lookups ----

  async me(user: string): Promise<AbsMe> {
    const me = await this.abs<AbsMe>(user, '/api/me');
    if (me?.id) this.absUserIds.set(user, me.id);
    return me;
  }

  async library(user: string): Promise<{ id: string; name: string }> {
    if (this.libraryCache) return this.libraryCache;
    const r = await this.abs<{ libraries: Array<{ id: string; name: string; mediaType: string }> }>(user, '/api/libraries');
    const libs = r?.libraries ?? [];
    const lib = this.cfg.library
      ? libs.find((l) => l.id === this.cfg.library)
      : libs.find((l) => l.mediaType === 'book' && l.name.trim().toLowerCase() === 'audiobooks');
    if (!lib) {
      throw new BooksError(502, 'upstream_error', 'audiobookshelf', this.cfg.library
        ? `${user}'s Audiobookshelf account cannot see library ${this.cfg.library}`
        : `no library named "Audiobooks" in ${user}'s Audiobookshelf`);
    }
    this.libraryCache = { id: lib.id, name: lib.name };
    return this.libraryCache;
  }

  private async allItems(user: string): Promise<AbsItem[]> {
    const lib = await this.library(user);
    const r = await this.abs<{ results: AbsItem[] }>(user, `/api/libraries/${encodeURIComponent(lib.id)}/items?sort=media.metadata.title`);
    if (!r || !Array.isArray(r.results)) throw new BooksError(502, 'upstream_error', 'audiobookshelf', 'Audiobookshelf answered without a list of items');
    return r.results.filter((i) => !i.isMissing);
  }

  private static progressMap(me: AbsMe): Map<string, AbsProgress> {
    return new Map((me.mediaProgress ?? []).filter((p) => !p.episodeId).map((p) => [p.libraryItemId, p]));
  }

  // ---- shaping ----

  cover(i: AbsItem, w: number): string | null {
    if (!i.media.coverPath) return null;
    const now = Date.now();
    return signedPath(this.cfg.signingSecret, coverPath(i.id, w), imageExp(now) - Math.floor(now / 1000));
  }

  book(i: AbsItem, p: AbsProgress | undefined, w = LIST_COVER): Book {
    const md = i.media.metadata ?? {};
    const series = md.series?.length
      ? { name: md.series[0]!.name, sequence: md.series[0]!.sequence ?? null }
      : parseSeries(md.seriesName);
    return {
      id: i.id,
      title: md.title ?? '',
      subtitle: md.subtitle || null,
      author: md.authorName || md.authors?.map((a) => a.name).join(', ') || null,
      narrator: md.narratorName || md.narrators?.join(', ') || null,
      series,
      duration_sec: r3(i.media.duration ?? 0),
      cover_url: this.cover(i, w),
      added_at: i.addedAt ?? 0,
      progress: progressOf(p),
    };
  }

  // ---- API ----

  async status(user: string): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = { audiobookshelf: this.enabled(), mapped: this.mapped(user), user: null, library: null };
    if (!this.enabled()) return { ...out, reason: 'Audiobookshelf is not configured in casa (CASA_ABS_URL is empty)' };
    if (!this.mapped(user)) return { ...out, reason: `no Audiobookshelf key for ${user}` };
    try {
      const [me, lib] = await Promise.all([this.me(user), this.library(user)]);
      return { ...out, user: me.username ?? null, library: lib };
    } catch (e) {
      return { ...out, reason: e instanceof BooksError ? e.reason : String(e) };
    }
  }

  async home(user: string): Promise<{ continue_listening: Book[]; recent: Book[]; series: Array<{ name: string; books: Book[]; cover_url: string | null }> }> {
    const [items, me] = await Promise.all([this.allItems(user), this.me(user)]);
    const prog = Books.progressMap(me);
    const byId = new Map(items.map((i) => [i.id, i]));
    const continue_listening = [...prog.values()]
      .filter((p) => byId.has(p.libraryItemId) && !p.isFinished && !p.hideFromContinueListening && (p.currentTime ?? 0) > 0)
      .sort((a, b) => (b.lastUpdate ?? 0) - (a.lastUpdate ?? 0))
      .map((p) => this.book(byId.get(p.libraryItemId)!, p));
    const recent = [...items].sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0)).slice(0, 20).map((i) => this.book(i, prog.get(i.id)));
    const groups = new Map<string, Book[]>();
    for (const i of items) {
      const b = this.book(i, prog.get(i.id));
      if (!b.series) continue;
      groups.set(b.series.name, [...(groups.get(b.series.name) ?? []), b]);
    }
    const seq = (b: Book) => { const n = parseFloat(b.series?.sequence ?? ''); return Number.isFinite(n) ? n : Infinity; };
    const series = [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, books]) => {
        books.sort((a, b) => seq(a) - seq(b) || a.title.localeCompare(b.title));
        return { name, books, cover_url: books[0]?.cover_url ?? null };
      });
    return { continue_listening, recent, series };
  }

  async items(user: string, o: { start: number; limit: number; sort?: string; q?: string }): Promise<{ total: number; start: number; items: Book[] }> {
    const [items, me] = await Promise.all([this.allItems(user), this.me(user)]);
    const prog = Books.progressMap(me);
    const q = (o.q ?? '').trim().toLowerCase();
    let list = items;
    if (q) {
      list = list.filter((i) => {
        const md = i.media.metadata ?? {};
        return [md.title, md.subtitle, md.authorName, md.narratorName, md.seriesName]
          .some((s) => (s ?? '').toLowerCase().includes(q));
      });
    }
    const title = (i: AbsItem) => (i.media.metadata.titleIgnorePrefix ?? i.media.metadata.title ?? '').toLowerCase();
    const byTitle = (a: AbsItem, b: AbsItem) => title(a).localeCompare(title(b));
    const sorted = [...list];
    switch (o.sort) {
      case 'author': {
        const au = (i: AbsItem) => (i.media.metadata.authorNameLF ?? i.media.metadata.authorName ?? '￿').toLowerCase();
        sorted.sort((a, b) => au(a).localeCompare(au(b)) || byTitle(a, b));
        break;
      }
      case 'added': sorted.sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0) || byTitle(a, b)); break;
      case 'recent': {
        const lu = (i: AbsItem) => prog.get(i.id)?.lastUpdate ?? 0;
        sorted.sort((a, b) => lu(b) - lu(a) || byTitle(a, b));
        break;
      }
      default: sorted.sort(byTitle);
    }
    return {
      total: sorted.length,
      start: o.start,
      items: sorted.slice(o.start, o.start + o.limit).map((i) => this.book(i, prog.get(i.id))),
    };
  }

  /** The item, refused unless it is in the audiobook library. */
  private async item(user: string, id: string): Promise<AbsItem> {
    const [i, lib] = await Promise.all([
      this.abs<AbsItem>(user, `/api/items/${encodeURIComponent(id)}?expanded=1`),
      this.library(user),
    ]);
    if (!i || i.libraryId !== lib.id) throw new BooksError(404, 'not_found', 'audiobookshelf', 'that is not a book in the Audiobooks library');
    return i;
  }

  async detail(user: string, id: string): Promise<BookDetail> {
    const [i, me] = await Promise.all([this.item(user, id), this.me(user)]);
    const tracks = i.media.tracks ?? [];
    return {
      ...this.book(i, Books.progressMap(me).get(i.id), DETAIL_COVER),
      description: i.media.metadata.descriptionPlain ?? i.media.metadata.description ?? null,
      chapters: chaptersOf(i, tracks),
      tracks: tracks.map((t) => ({
        index: t.index,
        title: stripExt(t.title || t.metadata?.filename || `Part ${t.index}`),
        start_sec: r3(t.startOffset ?? 0),
        duration_sec: r3(t.duration),
      })),
    };
  }

  async play(user: string, id: string, device = 'web'): Promise<PlaySession> {
    const i = await this.item(user, id);
    const s = await this.abs<AbsSession>(user, `/api/items/${encodeURIComponent(id)}/play`, {
      method: 'POST',
      body: JSON.stringify({
        deviceInfo: { deviceId: `casa-${user}-${device}`, clientName: 'casa', clientVersion: '1', manufacturer: 'Apple', model: device },
        mediaPlayer: 'casa',
        supportedMimeTypes: SUPPORTED_MIME,
        forceDirectPlay: false,
        forceTranscode: false,
      }),
    });
    if (!s?.id) throw new BooksError(502, 'upstream_error', 'audiobookshelf', 'Audiobookshelf opened no session');
    const fileOf = (t: AbsTrack) => /\/file\/(\d+)$/.exec(t.contentUrl ?? '')?.[1] ?? null;
    const tracks = s.audioTracks ?? [];
    if (s.playMethod !== 0 || !tracks.length || tracks.some((t) => !fileOf(t))) {
      // A transcode (HLS) session: refuse it rather than hand the phone a stream casa cannot proxy.
      await this.abs(user, `/api/session/${encodeURIComponent(s.id)}/close`, { method: 'POST' }, false).catch(() => {});
      throw new BooksError(502, 'upstream_error', 'audiobookshelf', 'Audiobookshelf wanted to transcode this book instead of playing its files');
    }
    this.sessions.set(s.id, { user, item: id });
    const secret = this.cfg.signingSecret;
    return {
      session_id: s.id,
      position_sec: r3(s.currentTime ?? 0),
      duration_sec: r3(s.duration ?? i.media.duration ?? 0),
      tracks: tracks.map((t) => ({
        index: t.index,
        title: stripExt(t.title || t.metadata?.filename || `Part ${t.index}`),
        start_sec: r3(t.startOffset ?? 0),
        duration_sec: r3(t.duration),
        url: signedPath(secret, audioPath(user, id, fileOf(t)!), AUDIO_TTL),
        mime: t.mimeType ?? 'audio/mpeg',
      })),
      chapters: s.chapters?.length ? chaptersOf({ ...i, media: { ...i.media, chapters: s.chapters } }) : chaptersOf(i),
    };
  }

  /** A session is touched only by the person who opened it. ABS refuses a
   *  non-admin key on somebody else's session, but an admin key (Devon's)
   *  would be let through, so casa checks too. */
  private async ownSession(user: string, sid: string): Promise<void> {
    const known = this.sessions.get(sid);
    if (known) {
      if (known.user !== user) throw new BooksError(404, 'not_found', 'audiobookshelf', 'no such listening session');
      return;
    }
    const [s, uid] = await Promise.all([
      this.abs<AbsSession>(user, `/api/session/${encodeURIComponent(sid)}`),
      this.absUserIds.get(user) ?? this.me(user).then((m) => m.id),
    ]);
    if (!s || s.userId !== uid) throw new BooksError(404, 'not_found', 'audiobookshelf', 'no such listening session');
    this.sessions.set(sid, { user, item: s.libraryItemId });
  }

  async sync(user: string, sid: string, position: number, listened: number): Promise<{ ok: true }> {
    this.key(user);
    await this.ownSession(user, sid);
    await this.abs(user, `/api/session/${encodeURIComponent(sid)}/sync`, {
      method: 'POST', body: JSON.stringify({ currentTime: position, timeListened: listened }),
    }, false);
    return { ok: true };
  }

  /** `position` undefined: close without saving anything (ABS skips the sync). */
  async close(user: string, sid: string, position: number | undefined, listened: number): Promise<{ ok: true }> {
    this.key(user);
    await this.ownSession(user, sid);
    await this.abs(user, `/api/session/${encodeURIComponent(sid)}/close`, {
      method: 'POST',
      ...(position !== undefined ? { body: JSON.stringify({ currentTime: position, timeListened: listened }) } : {}),
    }, false);
    this.sessions.delete(sid);
    return { ok: true };
  }

  // ---- bytes ----

  /** Covers are anonymous in ABS (2.36); casa's signature is what gates them,
   *  so no person's key is spent on them. Sized and JPEG for small thumbnails. */
  coverUpstream(id: string, w: number): string {
    if (!this.enabled()) throw new BooksError(503, 'not_configured', 'audiobookshelf', 'Audiobookshelf is not configured in casa (CASA_ABS_URL is empty)');
    return `${this.cfg.url}/api/items/${encodeURIComponent(id)}/cover?width=${w}&format=jpeg`;
  }

  /** Raw upstream fetch for the byte routes (cover, audio). */
  async raw(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<Response> {
    try {
      return await this.f(url, { headers, ...(signal ? { signal } : {}) });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      throw new BooksError(502, 'upstream_unreachable', 'audiobookshelf', `Audiobookshelf is unreachable (${err.cause?.code ?? err.message})`);
    }
  }

  /** The person's own key fetches their audio, Range passed through. */
  async audio(user: string, id: string, ino: string, range: string | undefined, signal: AbortSignal): Promise<Response> {
    const key = this.key(user);
    return this.raw(`${this.cfg.url}/api/items/${encodeURIComponent(id)}/file/${encodeURIComponent(ino)}`,
      { authorization: `Bearer ${key}`, ...(range ? { range } : {}) }, signal);
  }
}
