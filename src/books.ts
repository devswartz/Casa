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
  /** Optional comma-separated library ids to restrict to. Empty: every book library the person can see. */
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
/** One narrated version of a book: a distinct ABS item (usually in its own ABS library). */
export interface Edition {
  id: string; label: string; narrator: string | null; library: string; duration_sec: number;
  progress: Progress; /** ms epoch of this person's last listen to THIS edition, 0 = never */ last_played: number;
}
export interface Book {
  id: string; title: string; subtitle: string | null; author: string | null; narrator: string | null;
  series: Series | null; duration_sec: number; cover_url: string | null; added_at: number; progress: Progress;
  /** Every edition of this book (this one included), in ABS library order. One entry when there is only one. */
  editions?: Edition[];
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

// ---------------------------------------------------------------- editions ---

/** One ABS item with where it lives and this person's progress on it. */
export interface Entry { item: AbsItem; lib: number; libName: string; prog?: AbsProgress }

const fold = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’']/g, '');
/** Lower-case, accents and punctuation gone, "(Unabridged)" and a leading "The" ignored. Numbers stay: Book 1 is not Book 2. */
export function normTitle(s: string | null | undefined): string {
  return fold(s ?? '').replace(/[(\[][^)\]]*[)\]]/g, ' ').replace(/\bunabridged\b|\babridged\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/^the /, '');
}
const authorKey = (md: AbsMetadata) => normTitle(md.authorName || md.authors?.map((a) => a.name).join(' ') || '');
const seqKey = (q: string | null | undefined) => {
  const n = parseFloat(q ?? '');
  return Number.isFinite(n) ? String(n) : normTitle(q);
};

/** What makes two items the same book, or null when there is no safe basis. Series + sequence first;
 *  else title AND author (a title alone is never enough). */
export function editionKey(i: AbsItem): string | null {
  const md = i.media.metadata ?? {};
  const sr = md.series?.length ? { name: md.series[0]!.name, sequence: md.series[0]!.sequence ?? null } : parseSeries(md.seriesName);
  if (sr && sr.sequence != null && sr.sequence !== '' && normTitle(sr.name)) return `s|${normTitle(sr.name)}|${seqKey(sr.sequence)}`;
  const t = normTitle(md.title), a = authorKey(md);
  return t && a ? `t|${t}|${a}` : null;
}

/**
 * Entries -> one group per book. Items merge only across different libraries
 * (two items of the same library are different books, whatever they are
 * called), and an item with no safe key stands alone. Each group is in ABS
 * library order; groups come out in the order their first entry came in.
 */
export function groupEditions(entries: Entry[]): Entry[][] {
  const groups: Entry[][] = [];
  const byKey = new Map<string, Entry[][]>();
  for (const e of entries) {
    const k = editionKey(e.item);
    const cands = k ? byKey.get(k) ?? [] : [];
    const g = cands.find((c) => !c.some((x) => x.lib === e.lib));
    if (g) { g.push(e); continue; }
    const ng = [e];
    groups.push(ng);
    if (k) byKey.set(k, [...cands, ng]);
  }
  for (const g of groups) g.sort((a, b) => a.lib - b.lib);
  return groups;
}

const started = (p?: AbsProgress) => Boolean(p && (p.isFinished || (p.currentTime ?? 0) > 0));
/** The edition to show first: the one this person listened to last, else the first library. */
export function defaultEdition(g: Entry[]): Entry {
  let best = g[0]!;
  for (const e of g) if (started(e.prog) && (!started(best.prog) || (e.prog!.lastUpdate ?? 0) > (best.prog!.lastUpdate ?? 0))) best = e;
  return best;
}

/** "Hugh Laurie, Full Cast" -> "Full Cast"; "Jim Dale" -> "Jim Dale". */
export function editionLabel(narrator: string | null, libName: string): string {
  if (narrator && /full[- ]cast/i.test(narrator)) return 'Full Cast';
  return narrator?.trim() || libName;
}

// -------------------------------------------------------------------- Books ---

export class Books {
  private libraryCache = new Map<string, { at: number; libs: Array<{ id: string; name: string }> }>();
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

  /** The book libraries this person can see, in ABS order (Ebooks-only libraries are dropped later, per item). */
  async libraries(user: string): Promise<Array<{ id: string; name: string }>> {
    const hit = this.libraryCache.get(user);
    if (hit && Date.now() - hit.at < 60_000) return hit.libs;
    const r = await this.abs<{ libraries: Array<{ id: string; name: string; mediaType: string; displayOrder?: number }> }>(user, '/api/libraries');
    const only = this.cfg.library.split(',').map((x) => x.trim()).filter(Boolean);
    const libs = (r?.libraries ?? []).filter((l) => l.mediaType === 'book' && (!only.length || only.includes(l.id)));
    if (!libs.length) {
      throw new BooksError(502, 'upstream_error', 'audiobookshelf', only.length
        ? `${user}'s Audiobookshelf account cannot see any of the configured libraries`
        : `${user}'s Audiobookshelf account sees no book library`);
    }
    const out = libs.map((l) => ({ id: l.id, name: l.name }));
    this.libraryCache.set(user, { at: Date.now(), libs: out });
    return out;
  }

  /** Items with audio. A library of ebooks only has none, so it contributes nothing. */
  private static hasAudio(i: AbsItem): boolean {
    const m = i.media as AbsItem['media'] & { numAudioFiles?: number };
    return !i.isMissing && (i.mediaType == null || i.mediaType === 'book') && (m.duration ?? 0) > 0 && m.numAudioFiles !== 0;
  }

  /** Every audiobook in every library, as entries. One failing library fails the lot: never a partial shelf. */
  private async allEntries(user: string, me: AbsMe): Promise<Entry[]> {
    const libs = await this.libraries(user);
    const prog = Books.progressMap(me);
    const lists = await Promise.all(libs.map(async (lib) => {
      const r = await this.abs<{ results: AbsItem[] }>(user, `/api/libraries/${encodeURIComponent(lib.id)}/items?sort=media.metadata.title`);
      if (!r || !Array.isArray(r.results)) throw new BooksError(502, 'upstream_error', 'audiobookshelf', `Audiobookshelf answered without a list of items for library ${lib.name}`);
      return r.results;
    }));
    return lists.flatMap((items, lib) => items.filter(Books.hasAudio)
      .map((item): Entry => ({ item, lib, libName: libs[lib]!.name, prog: prog.get(item.id) })));
  }

  /** One book per group: the default edition's shape plus the edition list. */
  private shapeGroup(g: Entry[], w = LIST_COVER): Book {
    const d = defaultEdition(g);
    return { ...this.book(d.item, d.prog, w), editions: this.editions(g) };
  }

  private editions(g: Entry[]): Edition[] {
    const labels = g.map((e) => editionLabel(this.book(e.item, undefined).narrator, e.libName));
    return g.map((e, i) => {
      const b = this.book(e.item, e.prog);
      const dup = labels.filter((l) => l === labels[i]).length > 1;
      return {
        id: e.item.id, label: dup ? `${labels[i]} (${e.libName})` : labels[i]!, narrator: b.narrator, library: e.libName,
        duration_sec: b.duration_sec, progress: b.progress, last_played: started(e.prog) ? e.prog!.lastUpdate ?? 0 : 0,
      };
    });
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
    const out: Record<string, unknown> = { audiobookshelf: this.enabled(), mapped: this.mapped(user), user: null, library: null, libraries: [] };
    if (!this.enabled()) return { ...out, reason: 'Audiobookshelf is not configured in casa (CASA_ABS_URL is empty)' };
    if (!this.mapped(user)) return { ...out, reason: `no Audiobookshelf key for ${user}` };
    try {
      const [me, libs] = await Promise.all([this.me(user), this.libraries(user)]);
      return { ...out, user: me.username ?? null, library: libs[0], libraries: libs };
    } catch (e) {
      return { ...out, reason: e instanceof BooksError ? e.reason : String(e) };
    }
  }

  async home(user: string): Promise<{ continue_listening: Book[]; recent: Book[]; series: Array<{ name: string; books: Book[]; cover_url: string | null }> }> {
    const me = await this.me(user);
    const groups = groupEditions(await this.allEntries(user, me));
    const dflt = new Map(groups.map((g) => [g, defaultEdition(g)]));
    const continue_listening = groups
      .filter((g) => { const p = dflt.get(g)!.prog; return p && !p.isFinished && !p.hideFromContinueListening && (p.currentTime ?? 0) > 0; })
      .sort((a, b) => (dflt.get(b)!.prog!.lastUpdate ?? 0) - (dflt.get(a)!.prog!.lastUpdate ?? 0))
      .map((g) => this.shapeGroup(g));
    const added = (g: Entry[]) => Math.max(...g.map((e) => e.item.addedAt ?? 0));
    const recent = [...groups].sort((a, b) => added(b) - added(a)).slice(0, 20).map((g) => this.shapeGroup(g));
    const bySeries = new Map<string, Book[]>();
    for (const g of groups) {
      const b = this.shapeGroup(g);
      if (!b.series) continue;
      bySeries.set(b.series.name, [...(bySeries.get(b.series.name) ?? []), b]);
    }
    const seq = (b: Book) => { const n = parseFloat(b.series?.sequence ?? ''); return Number.isFinite(n) ? n : Infinity; };
    const series = [...bySeries.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, books]) => {
        books.sort((a, b) => seq(a) - seq(b) || a.title.localeCompare(b.title));
        return { name, books, cover_url: books[0]?.cover_url ?? null };
      });
    return { continue_listening, recent, series };
  }

  async items(user: string, o: { start: number; limit: number; sort?: string; q?: string }): Promise<{ total: number; start: number; items: Book[] }> {
    const me = await this.me(user);
    let groups = groupEditions(await this.allEntries(user, me));
    const q = (o.q ?? '').trim().toLowerCase();
    if (q) {
      // Any edition may match: searching a narrator finds the book.
      groups = groups.filter((g) => g.some((e) => {
        const md = e.item.media.metadata ?? {};
        return [md.title, md.subtitle, md.authorName, md.narratorName, md.seriesName, e.libName]
          .some((x) => (x ?? '').toLowerCase().includes(q));
      }));
    }
    const top = (g: Entry[]) => defaultEdition(g).item;
    const title = (g: Entry[]) => (top(g).media.metadata.titleIgnorePrefix ?? top(g).media.metadata.title ?? '').toLowerCase();
    const byTitle = (a: Entry[], b: Entry[]) => title(a).localeCompare(title(b));
    const sorted = [...groups];
    switch (o.sort) {
      case 'author': {
        const au = (g: Entry[]) => (top(g).media.metadata.authorNameLF ?? top(g).media.metadata.authorName ?? '￿').toLowerCase();
        sorted.sort((a, b) => au(a).localeCompare(au(b)) || byTitle(a, b));
        break;
      }
      case 'added': {
        const ad = (g: Entry[]) => Math.max(...g.map((e) => e.item.addedAt ?? 0));
        sorted.sort((a, b) => ad(b) - ad(a) || byTitle(a, b));
        break;
      }
      case 'recent': {
        const lu = (g: Entry[]) => Math.max(0, ...g.map((e) => e.prog?.lastUpdate ?? 0));
        sorted.sort((a, b) => lu(b) - lu(a) || byTitle(a, b));
        break;
      }
      default: sorted.sort(byTitle);
    }
    return {
      total: sorted.length,
      start: o.start,
      items: sorted.slice(o.start, o.start + o.limit).map((g) => this.shapeGroup(g)),
    };
  }

  /** The item, refused unless it is an audiobook in a book library this person can see. */
  private async item(user: string, id: string): Promise<AbsItem> {
    const [i, libs] = await Promise.all([
      this.abs<AbsItem>(user, `/api/items/${encodeURIComponent(id)}?expanded=1`),
      this.libraries(user),
    ]);
    if (!i || !libs.some((l) => l.id === i.libraryId) || (i.media.tracks ?? []).length === 0 && !(i.media.duration ?? 0)) {
      throw new BooksError(404, 'not_found', 'audiobookshelf', 'that is not an audiobook in your Audiobookshelf libraries');
    }
    return i;
  }

  async detail(user: string, id: string): Promise<BookDetail> {
    const [i, me] = await Promise.all([this.item(user, id), this.me(user)]);
    const tracks = i.media.tracks ?? [];
    // The other editions of this book: the same grouping the list uses.
    const group = groupEditions(await this.allEntries(user, me)).find((g) => g.some((e) => e.item.id === id));
    return {
      ...this.book(i, Books.progressMap(me).get(i.id), DETAIL_COVER),
      editions: group ? this.editions(group) : this.editions([{ item: i, lib: 0, libName: '', prog: Books.progressMap(me).get(i.id) }]),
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

  /**
   * The person says this book is finished (with minutes left, say), or takes
   * that back. It is their own ABS progress on this one item (edition).
   *
   * ABS leaves the position alone when marking finished, but zeroes it when
   * un-finishing, so the place is read first and written back: an undo lands
   * where they were. The answer is read back from ABS, never assumed.
   */
  async setFinished(user: string, id: string, finished: boolean): Promise<{ ok: true; progress: Progress }> {
    const item = await this.item(user, id);
    const read = async () => Books.progressMap(await this.me(user)).get(id);
    const patch = (body: Record<string, unknown>) => this.abs(user, `/api/me/progress/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(body) }, false);
    const before = finished ? undefined : await read();
    if (finished) await patch({ isFinished: true });
    else if (before?.isFinished) {
      await patch({ isFinished: false });
      const at = Number(before.currentTime) || 0;
      const duration = Number(item.media.duration) || Number(before.duration) || 0;
      // Within 10 s of the end ABS would mark it finished again; start over then.
      if (at > 0 && duration - at >= 10) {
        try { await patch({ currentTime: at, progress: at / duration }); } catch (e) {
          if (!(e instanceof BooksError)) throw e;
          throw new BooksError(e.status, e.code, e.service, `marked unfinished, but your place in the book could not be restored: ${e.reason}`);
        }
      }
    }
    const after = progressOf(await read());
    if (after.finished !== finished) {
      throw new BooksError(502, 'upstream_error', 'audiobookshelf', `Audiobookshelf accepted the request but still shows the book as ${after.finished ? 'finished' : 'not finished'}`);
    }
    return { ok: true, progress: after };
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
    await this.gone(sid, async () => {
      await this.ownSession(user, sid);
      await this.abs(user, `/api/session/${encodeURIComponent(sid)}/sync`, {
        method: 'POST', body: JSON.stringify({ currentTime: position, timeListened: listened }),
      }, false);
    });
    return { ok: true };
  }

  /** ABS keeps open sessions in memory only: one that expired, was closed by
   *  another open from the same device, or died with an ABS restart answers
   *  404. Say that (the player then opens a fresh session and saves into it)
   *  and forget it, instead of "no such item". */
  private async gone(sid: string, fn: () => Promise<void>): Promise<void> {
    try { await fn(); } catch (e) {
      if (!(e instanceof BooksError) || e.status !== 404) throw e;
      if (e.reason === 'no such listening session') throw e;     // somebody else's: not ours to forget
      this.sessions.delete(sid);
      throw new BooksError(404, 'not_found', 'audiobookshelf', 'Audiobookshelf no longer has this listening session open (it expired or was replaced)');
    }
  }

  /** `position` undefined: close without saving anything (ABS skips the sync). */
  async close(user: string, sid: string, position: number | undefined, listened: number): Promise<{ ok: true }> {
    this.key(user);
    await this.gone(sid, async () => {
      await this.ownSession(user, sid);
      await this.abs(user, `/api/session/${encodeURIComponent(sid)}/close`, {
        method: 'POST',
        ...(position !== undefined ? { body: JSON.stringify({ currentTime: position, timeListened: listened }) } : {}),
      }, false);
    });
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
