/**
 * Music → Change music, browsed like the Spotify app (docs/music-browse.md).
 *
 *   GET  /api/v1/music/browse/home            shelves: Recently played, Your playlists, Your albums, Your artists; recently played songs; Liked Songs count
 *   GET  /api/v1/music/browse/library         playlists, Liked Songs (count), saved albums, followed artists
 *   GET  /api/v1/music/browse/liked           Liked Songs (newest 50)
 *   GET  /api/v1/music/browse/search?q=&type= top result, songs, artists, albums, playlists
 *   GET  /api/v1/music/browse/album/:id       album and its tracks
 *   GET  /api/v1/music/browse/playlist/:id    playlist, owner and its tracks (when Spotify shares them)
 *   GET  /api/v1/music/browse/artist/:id      artist, popular songs, albums
 *   GET  /api/v1/music/browse/queue           what plays now and what comes next
 *   POST /api/v1/music/browse/queue {uri}     add a song to the queue
 *
 * Playing stays where it was: the page calls PUT /api/v1/music/play with the
 * rooms (src/music-rooms.ts). Nothing here names a speaker or a device.
 *
 * Every call acts as the signed-in casa person with THEIR Spotify link.
 *
 * FAILS VISIBLY: a part Spotify refuses or cannot answer comes back as
 * `{error, reason}` in place of its list (never an empty list); a part that
 * needs a permission the link lacks says `relink_needed` with the scope.
 *
 * Spotify's February 2026 development-mode cuts (checked 2026-12-20): no
 * artist top tracks, no new releases, no browse categories or featured
 * playlists, search at most 10 per type, playlist songs at /items (each entry
 * `item`, formerly `track`) and only for the person's own playlists. So the
 * artist's "Popular" songs come from a search for the artist, and Home has
 * no editorial shelves.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { sendFailure } from './music-fail.js';
import { SpotifyError, whose } from './spotify.js';

export interface BrowseSpotify {
  status(user: string): { configured: boolean; linked: boolean; reason?: string | null; missing_scopes?: string[] };
  call(user: string, method: string, path: string, body?: unknown): Promise<any>;
}

export interface Ref { id: string; name: string }
export interface Track {
  kind: 'track'; uri: string; id: string; name: string; subtitle: string; image: string | null;
  duration_ms: number | null; explicit: boolean; artists: Ref[]; album: (Ref & { uri: string }) | null;
}
export interface Card { kind: 'album' | 'artist' | 'playlist' | 'liked'; uri: string; id: string; name: string; subtitle: string; image: string | null }
/** A part of an answer: its items, or why there are none to show. */
export type Part<T> = { items: T[]; total?: number; reason?: string | null } | Fail;
export interface Fail { error: string; reason: string; scope?: string }

const SCOPE_OF = { recent: 'user-read-recently-played', library: 'user-library-read', follow: 'user-follow-read' } as const;
const WHAT = { recent: 'what you played recently', library: 'your Liked Songs and saved albums', follow: 'the artists you follow' } as const;
const MAX_TRACKS = 200;
/** At most this many playlists from Recently played are looked up (ones the person does not follow). */
const RECENT_LOOKUPS = 6;
const LIKED: Card = { kind: 'liked', uri: 'liked', id: '', name: 'Liked Songs', subtitle: 'Playlist', image: null };

/** The smallest image at least `min` px wide, else the biggest there is. */
export function imageOf(images: unknown, min = 160): string | null {
  const a = Array.isArray(images) ? images.filter((i: any) => i && typeof i.url === 'string') : [];
  if (!a.length) return null;
  const s = [...a].sort((x: any, y: any) => (x.width ?? 0) - (y.width ?? 0));
  return (s.find((i: any) => (i.width ?? 0) >= min) ?? s[s.length - 1]).url;
}
const refs = (a: unknown): Ref[] => (Array.isArray(a) ? a.filter((x: any) => x?.name).map((x: any) => ({ id: String(x.id ?? ''), name: String(x.name) })) : []);
const year = (d: unknown) => (typeof d === 'string' && /^\d{4}/.test(d) ? d.slice(0, 4) : '');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** A track as the page shows it. `album` fills in for album tracklists (which carry no album). */
export function slimTrack(x: any, album?: { id: string; uri: string; name: string; image: string | null }): Track | null {
  if (!x || typeof x.uri !== 'string' || !/^spotify:track:/.test(x.uri)) return null;
  const artists = refs(x.artists);
  const al = x.album?.uri ? { id: String(x.album.id ?? ''), uri: String(x.album.uri), name: String(x.album.name ?? '') } : album ? { id: album.id, uri: album.uri, name: album.name } : null;
  return {
    kind: 'track', uri: x.uri, id: String(x.id ?? ''), name: String(x.name ?? ''),
    subtitle: artists.map((a) => a.name).join(', '),
    image: x.album?.images ? imageOf(x.album.images, 100) : album?.image ?? null,
    duration_ms: typeof x.duration_ms === 'number' ? x.duration_ms : null,
    explicit: x.explicit === true, artists, album: al,
  };
}
export function slimAlbum(x: any): Card | null {
  if (!x || typeof x.uri !== 'string') return null;
  const type = x.album_type === 'single' ? 'Single' : x.album_type === 'compilation' ? 'Compilation' : 'Album';
  return { kind: 'album', uri: x.uri, id: String(x.id ?? ''), name: String(x.name ?? ''), subtitle: [year(x.release_date), refs(x.artists).map((a) => a.name).join(', ') || type].filter(Boolean).join(' · '), image: imageOf(x.images) };
}
export function slimArtist(x: any): Card | null {
  if (!x || typeof x.uri !== 'string') return null;
  return { kind: 'artist', uri: x.uri, id: String(x.id ?? ''), name: String(x.name ?? ''), subtitle: 'Artist', image: imageOf(x.images) };
}
export function slimPlaylist(x: any): Card | null {
  if (!x || typeof x.uri !== 'string') return null;
  const n = x.items?.total ?? x.tracks?.total;
  return { kind: 'playlist', uri: x.uri, id: String(x.id ?? ''), name: String(x.name ?? ''), subtitle: [x.owner?.display_name ? `By ${x.owner.display_name}` : 'Playlist', typeof n === 'number' ? plural(n, 'song') : ''].filter(Boolean).join(' · '), image: imageOf(x.images) };
}
const keep = <T>(a: (T | null)[]): T[] => a.filter((x): x is T => x !== null);

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
/** Spotify's app puts one "top result" first: an exact name match (artist first), else a matching artist, else the first song. */
export function topOf(q: string, r: { tracks: Track[]; artists: Card[]; albums: Card[]; playlists: Card[] }): Track | Card | null {
  const n = norm(q);
  for (const list of [r.artists, r.tracks, r.albums, r.playlists] as (Track | Card)[][]) {
    const hit = list.find((x) => norm(x.name) === n);
    if (hit) return hit;
  }
  const a = r.artists.find((x) => norm(x.name).startsWith(n) || n.startsWith(norm(x.name)))
    ?? (n.length >= 3 ? r.artists.find((x) => norm(x.name).split(' ').some((w) => w.startsWith(n))) : undefined);
  return a ?? r.tracks[0] ?? r.artists[0] ?? r.albums[0] ?? r.playlists[0] ?? null;
}

export class BrowseError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
  toJSON() { return { error: this.code, service: 'music', reason: this.message }; }
}

export class MusicBrowse {
  constructor(private sp: BrowseSpotify) {}

  private missing(user: string, need: keyof typeof SCOPE_OF): Fail | null {
    const scope = SCOPE_OF[need];
    if (!(this.sp.status(user).missing_scopes ?? []).includes(scope)) return null;
    return { error: 'relink_needed', scope, reason: `Re-link Spotify to enable ${WHAT[need]}: casa needs one more Spotify permission.` };
  }
  /** A SpotifyError becomes a part's reason; anything else is a real bug and throws. */
  private fail(e: unknown, need?: keyof typeof SCOPE_OF): Fail {
    if (!(e instanceof SpotifyError)) throw e;
    if (need && (e.code === 'relink_needed' || (e.status === 403 && /scope/i.test(e.message)))) return { error: 'relink_needed', scope: SCOPE_OF[need], reason: `Re-link Spotify to enable ${WHAT[need]}: Spotify says this link lacks the permission.` };
    return { error: e.code, reason: e.message };
  }
  private async part<T>(user: string, need: keyof typeof SCOPE_OF | undefined, fn: () => Promise<{ items: T[]; total?: number; reason?: string | null }>): Promise<Part<T>> {
    const m = need ? this.missing(user, need) : null;
    if (m) return m;
    try { return await fn(); } catch (e) { return this.fail(e, need); }
  }
  /** The whole request depends on Spotify being there at all: not set up or not linked is one answer, not five. */
  private need(user: string): void {
    const s = this.sp.status(user);
    if (!s.configured) throw new SpotifyError(503, 'not_configured', 'Spotify is not set up on this casa yet (docs/spotify.md).');
    if (!s.linked) throw new SpotifyError(409, 'not_linked', s.reason && s.reason !== 'Your Spotify is not linked yet.' ? s.reason : 'Your Spotify is not linked yet. Link it in Music first.');
  }

  private playlistsPart(user: string): Promise<Part<Card>> {
    return this.part(user, undefined, async () => {
      const d = await this.sp.call(user, 'GET', '/me/playlists?limit=50');
      const items = keep(((d?.items ?? []) as any[]).map(slimPlaylist));
      return { items, total: d?.total ?? items.length, reason: items.length ? null : 'No playlists of your own or followed.' };
    });
  }
  private likedCount(user: string): Promise<Part<never>> {
    return this.part(user, 'library', async () => {
      const d = await this.sp.call(user, 'GET', '/me/tracks?limit=1');
      return { items: [], total: Number(d?.total ?? 0) };
    });
  }
  private albumsPart(user: string): Promise<Part<Card>> {
    return this.part(user, 'library', async () => {
      const d = await this.sp.call(user, 'GET', '/me/albums?limit=50');
      const items = keep(((d?.items ?? []) as any[]).map((x) => slimAlbum(x?.album)));
      return { items, total: d?.total ?? items.length, reason: items.length ? null : 'No saved albums yet.' };
    });
  }
  private artistsPart(user: string): Promise<Part<Card>> {
    return this.part(user, 'follow', async () => {
      const d = await this.sp.call(user, 'GET', '/me/following?type=artist&limit=50');
      const items = keep(((d?.artists?.items ?? []) as any[]).map(slimArtist));
      return { items, total: d?.artists?.total ?? items.length, reason: items.length ? null : 'You follow no artists yet.' };
    });
  }

  /**
   * Recently played, as Spotify's app shows it, from ONE call to
   * /me/player/recently-played:
   *  - `cards`: the album, playlist or artist each song was played from,
   *    newest first, each once. Playlist and album contexts come first; a song
   *    played with no context (a list of songs) folds into its album after them.
   *    A playlist the person does not follow is looked up (a few at most); if
   *    Spotify will not say, the song's album stands in. Liked Songs is a card.
   *  - `tracks`: the songs themselves, newest first, each once, each with the
   *    context a tap plays it in (its playlist or album; an artist or Liked
   *    Songs context plays in the song's album, since Spotify cannot start
   *    those at a given song).
   */
  private recentPart(user: string, playlists: Part<Card>): Promise<{ cards: Part<Card>; tracks: Part<Track & { context: string | null }> }> {
    const m = this.missing(user, 'recent');
    if (m) return Promise.resolve({ cards: m, tracks: m });
    return (async () => {
      let d: any;
      try { d = await this.sp.call(user, 'GET', '/me/player/recently-played?limit=50'); } catch (e) { const f = this.fail(e, 'recent'); return { cards: f, tracks: f }; }
      const own = new Map(('items' in playlists ? playlists.items : []).map((p) => [p.uri, p]));
      const rows = ((d?.items ?? []) as any[]).filter((x) => typeof x?.track?.uri === 'string');
      // Playlists not among the person's own or followed: ask Spotify for their name and art (a few, at once).
      const ask = [...new Set(rows.map((x) => x.context?.uri as string | undefined).filter((u): u is string => !!u && u.startsWith('spotify:playlist:') && !own.has(u)))].slice(0, RECENT_LOOKUPS);
      const looked = new Map<string, Card | null>(await Promise.all(ask.map(async (u) => {
        const id = u.split(':')[2] ?? '';
        if (!ID.test(id)) return [u, null] as [string, Card | null];
        try { return [u, slimPlaylist(await this.sp.call(user, 'GET', `/playlists/${id}?fields=id,uri,name,images,owner(display_name),items(total),tracks(total)`))] as [string, Card | null]; }
        catch (e) { this.fail(e); return [u, null] as [string, Card | null]; }
      })));
      const seen = new Set<string>();
      const first: Card[] = [];
      const later: Card[] = [];
      const seenT = new Set<string>();
      const tracks: (Track & { context: string | null })[] = [];
      for (const x of rows) {
        const t = x.track;
        const ctx = typeof x.context?.uri === 'string' ? x.context.uri as string : null;
        let c: Card | null = null;
        let real = Boolean(ctx);
        if (ctx && own.has(ctx)) c = own.get(ctx)!;
        else if (ctx && looked.get(ctx)) c = looked.get(ctx)!;
        else if (ctx?.startsWith('spotify:album:')) c = slimAlbum(t.album);
        else if (ctx?.startsWith('spotify:artist:')) c = slimArtist((t.artists ?? []).find((a: any) => a?.uri === ctx) ?? null);
        else if (ctx && /^spotify:user:[^:]+:collection$/.test(ctx)) c = { ...LIKED };
        if (!c) { c = slimAlbum(t.album); real = false; }
        if (c && !seen.has(c.uri)) { seen.add(c.uri); (real ? first : later).push(c); }
        const s = slimTrack(t);
        if (s && !seenT.has(s.uri)) {
          seenT.add(s.uri);
          const play = ctx && (ctx.startsWith('spotify:playlist:') || ctx.startsWith('spotify:album:')) ? ctx : s.album?.uri ?? null;
          tracks.push({ ...s, context: play });
        }
      }
      const cards = [...first, ...later].slice(0, 12);
      const none = 'Nothing played recently on this Spotify account.';
      return {
        cards: { items: cards, reason: cards.length ? null : none },
        tracks: { items: tracks.slice(0, 20), reason: tracks.length ? null : none },
      };
    })();
  }

  async home(user: string) {
    this.need(user);
    const playlists = await this.playlistsPart(user);
    const [{ cards: recent, tracks: recentTracks }, liked, albums, artists] = await Promise.all([this.recentPart(user, playlists), this.likedCount(user), this.albumsPart(user), this.artistsPart(user)]);
    // Recently played names an artist without a picture; the followed list has it.
    if ('items' in recent && 'items' in artists) {
      const pic = new Map(artists.items.map((a) => [a.uri, a.image]));
      for (const c of recent.items) if (!c.image && pic.get(c.uri)) c.image = pic.get(c.uri)!;
    }
    const shelf = (id: string, title: string, p: Part<Card>) => ({ id, title, ...p });
    return {
      shelves: [
        shelf('recent', 'Recently played', recent),
        shelf('playlists', 'Your playlists', playlists),
        shelf('albums', 'Your albums', albums),
        shelf('artists', 'Your artists', artists),
      ],
      recent_tracks: recentTracks,
      liked,
      missing_scopes: this.sp.status(user).missing_scopes ?? [],
      note: 'Spotify no longer gives apps like casa its new releases or editorial playlists, so Home shows your own music.',
    };
  }

  async library(user: string) {
    this.need(user);
    const [playlists, liked, albums, artists] = await Promise.all([this.playlistsPart(user), this.likedCount(user), this.albumsPart(user), this.artistsPart(user)]);
    return { playlists, liked, albums, artists, missing_scopes: this.sp.status(user).missing_scopes ?? [] };
  }

  async liked(user: string) {
    this.need(user);
    const p = await this.part(user, 'library', async () => {
      const d = await this.sp.call(user, 'GET', '/me/tracks?limit=50');
      const items = keep(((d?.items ?? []) as any[]).map((x) => slimTrack(x?.track)));
      return { items, total: d?.total ?? items.length, reason: items.length ? null : 'No Liked Songs on this Spotify account.' };
    });
    return { name: 'Liked Songs', tracks: p };
  }

  async search(user: string, q: string, type: string | null) {
    this.need(user);
    const all = ['track', 'artist', 'album', 'playlist'];
    const types = type && all.includes(type) ? [type] : all;
    const d = await this.sp.call(user, 'GET', `/search?${new URLSearchParams({ q, type: types.join(','), limit: '10' })}`);
    const tracks = keep(((d?.tracks?.items ?? []) as any[]).map((x) => slimTrack(x)));
    const artists = keep(((d?.artists?.items ?? []) as any[]).map(slimArtist));
    const albums = keep(((d?.albums?.items ?? []) as any[]).map(slimAlbum));
    const playlists = keep(((d?.playlists?.items ?? []) as any[]).map(slimPlaylist));
    const r = { tracks, artists, albums, playlists };
    const n = tracks.length + artists.length + albums.length + playlists.length;
    return { q, type: types.length === 1 ? types[0] : null, top: types.length === 1 ? null : topOf(q, r), ...r, reason: n ? null : `Spotify found nothing for "${q}".` };
  }

  async album(user: string, id: string) {
    this.need(user);
    const a = await this.sp.call(user, 'GET', `/albums/${id}`);
    const head = { id: String(a?.id ?? id), uri: String(a?.uri ?? `spotify:album:${id}`), name: String(a?.name ?? ''), image: imageOf(a?.images, 300) };
    const raw: any[] = [...(a?.tracks?.items ?? [])];
    const total = Number(a?.tracks?.total ?? raw.length);
    let more: string | null = null;
    try {
      while (raw.length < Math.min(total, MAX_TRACKS)) {
        const p = await this.sp.call(user, 'GET', `/albums/${id}/tracks?limit=50&offset=${raw.length}`);
        if (!p?.items?.length) break;
        raw.push(...p.items);
      }
    } catch (e) { more = `Only the first ${raw.length} of ${total} songs: ${this.fail(e).reason}`; }
    const tracks = keep(raw.map((t) => slimTrack(t, head)));
    if (!more && total > tracks.length) more = `Showing the first ${tracks.length} of ${total} songs. Play plays them all.`;
    const artists = refs(a?.artists);
    return {
      album: { ...head, kind: 'album', artists, image: imageOf(a?.images, 300), year: year(a?.release_date), type: a?.album_type ?? 'album', total },
      tracks: { items: tracks, total, reason: more },
    };
  }

  async playlist(user: string, id: string) {
    this.need(user);
    const p = await this.sp.call(user, 'GET', `/playlists/${id}`);
    const box = p?.items ?? p?.tracks;
    const total = typeof box?.total === 'number' ? box.total : null;
    const head = {
      kind: 'playlist', id: String(p?.id ?? id), uri: String(p?.uri ?? `spotify:playlist:${id}`), name: String(p?.name ?? ''),
      description: String(p?.description ?? '').replace(/<[^>]*>/g, '').trim(), image: imageOf(p?.images, 300),
      owner: p?.owner?.display_name ?? p?.owner?.id ?? null, total,
    };
    const entry = (x: any) => slimTrack(x?.item ?? x?.track);
    let tracks: Part<Track>;
    try {
      const raw: any[] = Array.isArray(box?.items) ? [...box.items] : [];
      if (!raw.length && total !== 0) {
        const first = await this.sp.call(user, 'GET', `/playlists/${id}/items?limit=50`);
        raw.push(...(first?.items ?? []));
      }
      let more: string | null = null;
      try {
        while (raw.length < Math.min(total ?? 0, MAX_TRACKS)) {
          const pg = await this.sp.call(user, 'GET', `/playlists/${id}/items?limit=50&offset=${raw.length}`);
          if (!pg?.items?.length) break;
          raw.push(...pg.items);
        }
      } catch (e) { more = `Only the first ${raw.length} songs: ${this.fail(e).reason}`; }
      const items = keep(raw.map(entry));
      if (!more && total !== null && total > raw.length) more = `Showing the first ${items.length} of ${total} songs. Play plays them all.`;
      tracks = { items, total: total ?? items.length, reason: more ?? (items.length ? null : 'This playlist has no songs.') };
    } catch (e) {
      const f = this.fail(e);
      tracks = f.error === 'spotify_refused' || f.error === 'spotify_not_found'
        ? { error: 'not_shared', reason: 'Spotify shares the song list only for your own playlists. Play still plays it all.' }
        : f;
    }
    return { playlist: head, tracks };
  }

  async artist(user: string, id: string) {
    this.need(user);
    const a = await this.sp.call(user, 'GET', `/artists/${id}`);
    const name = String(a?.name ?? '');
    const head = { kind: 'artist', id: String(a?.id ?? id), uri: String(a?.uri ?? `spotify:artist:${id}`), name, image: imageOf(a?.images, 300), genres: Array.isArray(a?.genres) ? a.genres.slice(0, 3) : [] };
    const [popular, albums] = await Promise.all([
      this.part<Track>(user, undefined, async () => {
        // No top-tracks for apps since 2026-02: Spotify's own search ranks an artist's songs by popularity.
        const d = await this.sp.call(user, 'GET', `/search?${new URLSearchParams({ q: `artist:"${name.replace(/"/g, '')}"`, type: 'track', limit: '10' })}`);
        const items = keep(((d?.tracks?.items ?? []) as any[]).map((x) => slimTrack(x))).filter((t) => t.artists.some((r) => r.id === head.id));
        return { items, reason: items.length ? null : `Spotify's search found no songs by ${name}.` };
      }),
      this.part<Card>(user, undefined, async () => {
        const d = await this.sp.call(user, 'GET', `/artists/${id}/albums?include_groups=album,single&limit=20`);
        const items = keep(((d?.items ?? []) as any[]).map(slimAlbum));
        return { items, reason: items.length ? null : 'Spotify lists no albums for this artist.' };
      }),
    ]);
    return { artist: head, popular, albums };
  }

  async queue(user: string) {
    this.need(user);
    const d = await this.sp.call(user, 'GET', '/me/player/queue');
    const now = slimTrack(d?.currently_playing);
    const next = keep(((d?.queue ?? []) as any[]).map((x) => slimTrack(x))).slice(0, 30);
    return { now, next, reason: !d?.currently_playing ? 'Nothing is playing, so nothing is queued. Play something first.' : next.length ? null : 'Nothing comes next.' };
  }

  async enqueue(user: string, uri: string): Promise<void> {
    this.need(user);
    try { await this.sp.call(user, 'POST', `/me/player/queue?${new URLSearchParams({ uri })}`); }
    catch (e) {
      // Spotify's "no active device" in room words: the queue lives with what plays.
      if (e instanceof SpotifyError && ['no_active_device', 'device_not_found', 'spotify_not_found'].includes(e.code)) {
        throw new BrowseError(409, 'nothing_playing', 'Nothing is playing in a room right now. Play something first, then add songs to the queue.');
      }
      throw e;
    }
  }
}

/** Songs sent in one play when another person's playlist is played by the pipe account. */
export const PIPE_CHUNK = 100;
/** At most this many of a playlist's songs are read to find the tapped one. */
const PIPE_READ_MAX = 500;
const PLAYABLE = /^spotify:(track|episode):[A-Za-z0-9]{1,64}$/;

/**
 * Make `viewer`'s pick playable by the PIPE account (the one Spotify account
 * the speakers answer to, docs/music-rooms.md "One speaker pipe"). Albums,
 * artists, songs and any playlist the pipe account can open go as they are.
 * A playlist only the viewer can open (private, their own) is read with the
 * viewer's token and sent as songs: up to PIPE_CHUNK of them, starting at the
 * tapped song. Nothing playable: a plain reason, never a silent nothing.
 */
export async function forPipe(sp: BrowseSpotify, viewer: string, pipe: string, m: { context_uri?: string; uris?: string[]; offset_uri?: string }): Promise<{ music: { context_uri?: string; uris?: string[]; offset_uri?: string }; note: string | null }> {
  const ctx = m.context_uri;
  const pl = ctx ? /^spotify:(?:user:[^:]+:)?playlist:([A-Za-z0-9]{1,64})$/.exec(ctx) : null;
  if (ctx && /^spotify:(show|episode):/.test(ctx)) throw new BrowseError(409, 'cannot_play', 'Podcasts can\'t be played on the rooms from casa. Pick songs, an album, an artist or a playlist.');
  // Someone's Liked Songs as a context would play the PIPE account's Liked Songs: refuse rather than play the wrong person's.
  if (ctx && /^spotify:(user:[^:]+:)?collection(:|$)/.test(ctx)) throw new BrowseError(409, 'cannot_play', 'Open Liked Songs and tap a song to play them on the rooms.');
  if (!pl) return { music: m, note: null };
  const id = pl[1]!;
  try { await sp.call(pipe, 'GET', `/playlists/${id}?fields=id`); return { music: m, note: null }; } catch (e) {
    if (!(e instanceof SpotifyError) || (e.status !== 403 && e.status !== 404)) throw e;
  }
  // Only the viewer can open it: read its songs with the viewer's own token.
  const uris: string[] = [];
  let at = -1;
  try {
    let total = Infinity;
    while (uris.length < Math.min(total, PIPE_READ_MAX) && (at < 0 || uris.length < at + PIPE_CHUNK)) {
      const pg = await sp.call(viewer, 'GET', `/playlists/${id}/items?limit=50&offset=${uris.length}`);
      const items: any[] = pg?.items ?? [];
      if (typeof pg?.total === 'number') total = pg.total;
      if (!items.length) break;
      for (const x of items) {
        const u = (x?.item ?? x?.track)?.uri;
        uris.push(typeof u === 'string' && PLAYABLE.test(u) && !(x?.is_local) ? u : '');
        if (at < 0 && m.offset_uri && u === m.offset_uri) at = uris.length - 1;
      }
    }
  } catch (e) {
    if (e instanceof SpotifyError && (e.status === 403 || e.status === 404)) return { music: m, note: null }; // neither can read it: let Spotify try the playlist itself
    throw e;
  }
  // The tapped song is further down than casa reads: play that song, never another one in its place.
  if (m.offset_uri && at < 0) return { music: { uris: [m.offset_uri] }, note: `Playing only the song you picked: casa could not find it in the first ${uris.length} songs of this playlist, so the rest does not follow.` };
  const from = uris.slice(Math.max(0, at)).filter(Boolean);
  if (!from.length) throw new BrowseError(409, 'cannot_play', 'None of this playlist\'s songs can be played on the rooms (local files or podcasts only).');
  const send = from.slice(0, PIPE_CHUNK);
  const note = from.length > PIPE_CHUNK || uris.length >= PIPE_READ_MAX ? `Playing ${send.length} songs from this playlist (Spotify takes at most ${PIPE_CHUNK} at once here).` : null;
  return { music: { uris: send }, note };
}

const ID = /^[A-Za-z0-9]{1,64}$/;
const TRACK = /^spotify:track:[A-Za-z0-9]{1,64}$/;

export function registerMusicBrowseRoutes(app: FastifyInstance, deps: {
  browse: MusicBrowse; audit: Audit; gate: (req: any, reply: any) => Principal | null;
  /** The account the speakers play on (the queue lives there), for this person. Default: their own. */
  pipe?: (user: string) => Promise<string>;
}): void {
  const { browse, audit, gate } = deps;
  const pipe = deps.pipe ?? (async (u: string) => u);
  const P = '/api/v1/music/browse';
  const bad = (reply: FastifyReply, reason: string) => reply.code(400).send({ error: 'bad_request', service: 'casa', reason });
  const route = (fn: (req: any, reply: FastifyReply, p: Principal) => Promise<unknown>) => async (req: any, reply: FastifyReply) => {
    const p = gate(req, reply);
    if (!p) return;
    if (req.params?.id !== undefined && !ID.test(String(req.params.id))) return bad(reply, 'Not a Spotify id.');
    try { return await fn(req, reply, p); }
    catch (e) { return sendFailure(audit, p, req, reply, e); }
  };
  /** The speakers' account is not the viewer's: the reason names whose Spotify it is. */
  const theirs = (via: string, viewer: string) => (e: unknown): never => { throw e instanceof SpotifyError ? new SpotifyError(e.status, e.code, whose(e.message, via, viewer)) : e; };
  app.get(`${P}/home`, route(async (_q, _r, p) => browse.home(p.user)));
  app.get(`${P}/library`, route(async (_q, _r, p) => browse.library(p.user)));
  app.get(`${P}/liked`, route(async (_q, _r, p) => browse.liked(p.user)));
  app.get(`${P}/search`, route(async (req, reply, p) => {
    const q = typeof req.query?.q === 'string' ? req.query.q.trim() : '';
    if (!q) return bad(reply, 'Type something to search for.');
    if (q.length > 200) return bad(reply, 'That search is too long.');
    const t = typeof req.query?.type === 'string' && req.query.type ? req.query.type : null;
    if (t && !['track', 'artist', 'album', 'playlist'].includes(t)) return bad(reply, 'type is track, artist, album or playlist.');
    return browse.search(p.user, q, t);
  }));
  app.get(`${P}/album/:id`, route(async (req, _r, p) => browse.album(p.user, String(req.params.id))));
  app.get(`${P}/playlist/:id`, route(async (req, _r, p) => browse.playlist(p.user, String(req.params.id))));
  app.get(`${P}/artist/:id`, route(async (req, _r, p) => browse.artist(p.user, String(req.params.id))));
  // The queue is the speakers' queue: it lives with the pipe account, whoever looks or adds.
  app.get(`${P}/queue`, route(async (_q, _r, p) => { const via = await pipe(p.user); return browse.queue(via).catch(theirs(via, p.user)); }));
  app.post(`${P}/queue`, route(async (req, reply, p) => {
    const uri = req.body?.uri;
    if (typeof uri !== 'string' || !TRACK.test(uri)) return bad(reply, 'Not a Spotify song.');
    const via = await pipe(p.user);
    await browse.enqueue(via, uri).catch(theirs(via, p.user));
    audit.log({ user: p.user, role: p.role, device: p.device, source: 'ui', method: `POST ${P}/queue`, target: uri, params: via !== p.user ? { account: via } : undefined, decision: 'allow', reason: 'music' });
    return { ok: true };
  }));
}



