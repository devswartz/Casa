/**
 * Music: Spotify on the house's speakers through Spotify Connect (docs/spotify.md).
 *
 * Each casa person links their OWN Spotify account (authorization code with
 * PKCE). Their tokens live only on the box, in `<dataDir>/spotify/tokens.json`
 * (data/ is gitignored, the file is 0600) and are never sent to the browser,
 * logged or printed. Every call acts as the signed-in casa person.
 *
 * The Echo Dots are ordinary Spotify Connect devices once the Spotify account
 * is linked to Alexa: casa lists them with /me/player/devices and moves
 * playback to one with a transfer. Alexa multi-room groups are Connect devices
 * too (one id per group), so a group plays in sync; src/music-zones.ts joins them
 * with Home Assistant's rooms, floors and volumes.
 *
 * FAILS VISIBLY: an unreachable Spotify, an unlinked account, no active
 * device, a free (non-Premium) account or an app still in development mode
 * without this person added each come back as a SpotifyError with a plain
 * reason, never as an empty list.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean; status: number; headers: { get(name: string): string | null }; text(): Promise<string>;
}>;

export const AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
export const TOKEN_URL = 'https://accounts.spotify.com/api/token';
export const API = 'https://api.spotify.com/v1';
export const CALLBACK_PATH = '/api/v1/spotify/callback';
export const DEFAULT_REDIRECT = 'https://home.devswartz.com/api/v1/spotify/callback';
export const SCOPES = [
  'user-read-private',            // the account's product: Premium or not
  'user-read-playback-state',     // devices and now playing
  'user-modify-playback-state',   // transfer, play, pause, skip, volume
  'user-read-currently-playing',
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-read-recently-played',    // Music → Change music → Recent
  'user-library-read',            // Music → Change music → Liked Songs, saved albums
  'user-follow-read',             // Music → Change music → Library → artists you follow
];
/** Scopes added after the first links (2026-12-20): a link without them must be made again to use them. */
export const LIBRARY_SCOPES = ['user-read-recently-played', 'user-library-read', 'user-follow-read'];
/**
 * Said wherever a device is chosen. Alexa multi-room groups ARE Connect devices
 * (checked live 2026-12-19: Upstairs, Downstairs and Cooking are listed, each id the
 * leader Echo's id with an `_amzn_N` suffix), so a group plays in Alexa's own sync.
 */
export const GROUP_NOTE = 'Alexa speaker groups (several Echoes together, made in the Alexa app) are Spotify speakers too: pick one and it plays in sync on all of them. A group seems to show up only while Spotify can reach every speaker in it. Rooms shows each room and group with its own volume.';
const LINK_TTL_MS = 10 * 60_000;
const TIMEOUT_MS = 10_000;

export class SpotifyError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); this.name = 'SpotifyError'; }
  toJSON() { return { error: this.code, service: 'spotify', reason: this.message }; }
}

const PRODUCT_RETRY_MS = 3600_000;

/** true = Premium, false = Spotify says free/open, null = Spotify did not say (do not claim either). */
export function premiumOf(product: string | undefined | null): boolean | null {
  if (!product || product === 'unknown') return null;
  return product === 'premium';
}

export interface Link {
  access_token: string;
  refresh_token: string;
  /** Epoch ms the access token stops working. */
  expires_at: number;
  scope: string;
  spotify_id: string;
  display_name: string;
  /** 'premium' | 'free' | 'open' | … as Spotify reports it. */
  product: string;
  linked_at: number;
  /** Epoch ms of the last try to learn an 'unknown' product again (at most hourly). */
  product_checked_at?: number;
}

/** casa person → their Spotify link. One JSON file, 0600, under data/. */
export class TokenStore {
  private file: string;
  private cache: Record<string, Link> | null = null;
  constructor(dataDir: string) {
    const dir = join(dataDir, 'spotify');
    this.file = join(dir, 'tokens.json');
  }
  private load(): Record<string, Link> {
    if (this.cache) return this.cache;
    if (!existsSync(this.file)) return (this.cache = {});
    try {
      const v = JSON.parse(readFileSync(this.file, 'utf8'));
      this.cache = v && typeof v === 'object' ? v : {};
    } catch (e) {
      // A broken file is a fault to see, not "nobody is linked".
      throw new SpotifyError(500, 'token_store_unreadable', `casa could not read its Spotify link file (${(e as Error).message}).`);
    }
    return this.cache!;
  }
  private save(all: Record<string, Link>): void {
    const dir = join(this.file, '..');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
    this.cache = all;
  }
  get(user: string): Link | null { return this.load()[user] ?? null; }
  /** Every casa person with a link (the household's Spotify accounts). */
  users(): string[] { return Object.keys(this.load()); }
  set(user: string, link: Link): void { this.save({ ...this.load(), [user]: link }); }
  delete(user: string): boolean {
    const all = { ...this.load() };
    if (!all[user]) return false;
    delete all[user];
    this.save(all);
    return true;
  }
}

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(64));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

export interface SpotifyConfig {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  store: TokenStore;
  fetch?: FetchLike;
  now?: () => number;
}

export interface Device { id: string | null; name: string; type: string; is_active: boolean; volume_percent: number | null; restricted: boolean; supports_volume: boolean }
export interface Item { uri: string; id: string; kind: 'track' | 'album' | 'artist' | 'playlist'; name: string; subtitle: string; image: string | null; duration_ms?: number }

const img = (images: unknown): string | null => {
  const a = Array.isArray(images) ? images.filter((i: any) => i && typeof i.url === 'string') : [];
  if (!a.length) return null;
  // The smallest that is still at least 160 px, else the biggest there is.
  const sorted = [...a].sort((x: any, y: any) => (x.width ?? 0) - (y.width ?? 0));
  return (sorted.find((i: any) => (i.width ?? 0) >= 160) ?? sorted[sorted.length - 1]).url;
};
const names = (a: unknown) => (Array.isArray(a) ? a.map((x: any) => x?.name).filter(Boolean).join(', ') : '');

export function slimItem(kind: Item['kind'], x: any): Item | null {
  // Spotify's lists carry null entries (removed or unavailable items).
  if (!x || typeof x.uri !== 'string') return null;
  const base = { uri: x.uri, id: String(x.id ?? ''), kind, name: String(x.name ?? '') };
  if (kind === 'track') return { ...base, subtitle: [names(x.artists), x.album?.name].filter(Boolean).join(' · '), image: img(x.album?.images), duration_ms: x.duration_ms };
  if (kind === 'album') return { ...base, subtitle: names(x.artists), image: img(x.images) };
  if (kind === 'artist') return { ...base, subtitle: 'Artist', image: img(x.images) };
  const n = x.tracks?.total ?? x.items?.total;
  return { ...base, subtitle: [x.owner?.display_name, typeof n === 'number' ? `${n} track${n === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · '), image: img(x.images) };
}

export function slimDevice(d: any): Device {
  return {
    id: typeof d?.id === 'string' ? d.id : null,
    name: String(d?.name ?? 'Unnamed device'),
    type: String(d?.type ?? 'Unknown'),
    is_active: d?.is_active === true,
    volume_percent: typeof d?.volume_percent === 'number' ? d.volume_percent : null,
    restricted: d?.is_restricted === true,
    supports_volume: d?.supports_volume !== false,
  };
}

/** Spotify's error body → a plain reason. `status` is Spotify's HTTP status. */
export function explain(status: number, body: any, retryAfter: string | null): SpotifyError {
  const msg = String(body?.error?.message ?? body?.error_description ?? body?.error ?? '').trim();
  const reason = String(body?.error?.reason ?? '');
  if (reason === 'PREMIUM_REQUIRED' || /premium required/i.test(msg)) {
    return new SpotifyError(403, 'premium_required', 'This Spotify account is not Premium. Spotify only lets Premium accounts be controlled from another app; search and playlists still work.');
  }
  if (reason === 'NO_ACTIVE_DEVICE' || /no active device/i.test(msg)) {
    return new SpotifyError(409, 'no_active_device', 'No Spotify speaker is active. Pick a speaker first.');
  }
  if (reason === 'RESTRICTION_VIOLATED' || /restriction violated/i.test(msg)) {
    return new SpotifyError(403, 'restricted', 'Spotify won\'t allow that right now (nothing playing on the speaker?). Pick a playlist or a song to start.');
  }
  if (status === 403 && /not registered|developer dashboard|user may not be registered/i.test(msg)) {
    return new SpotifyError(403, 'not_allowlisted', 'The casa Spotify app is in development mode and this Spotify account is not on its user list. Add it under User Management in the Spotify developer dashboard (docs/spotify.md).');
  }
  if (status === 401) return new SpotifyError(401, 'not_linked', 'Spotify refused this sign-in. Link Spotify again.');
  if (status === 429) return new SpotifyError(429, 'rate_limited', `Spotify asked casa to slow down${retryAfter ? `; try again in ${retryAfter} s` : ''}.`);
  if (status === 404) return new SpotifyError(404, 'spotify_not_found', msg ? `Spotify: ${msg}` : 'Spotify could not find that (the speaker may have gone to sleep).');
  if (status >= 500) return new SpotifyError(502, 'spotify_error', `Spotify had a problem (HTTP ${status}${msg ? `: ${msg}` : ''}). Try again.`);
  return new SpotifyError(status >= 400 && status < 500 ? status : 502, 'spotify_refused', `Spotify refused (HTTP ${status}${msg ? `: ${msg}` : ''}).`);
}

/** The player actions Spotify says it will refuse right now, e.g. ['pausing', 'skipping_prev']. */
export function disallowsOf(d: any): string[] {
  const x = d?.actions?.disallows;
  return x && typeof x === 'object' ? Object.keys(x).filter((k) => x[k] === true).sort() : [];
}

/**
 * Why /me/player has no item, from what Spotify actually said. The usual case is a speaker
 * that is selected but idle (is_playing false, item null, type "unknown", timestamp 0):
 * that is "nothing playing", not an ad or a private session.
 */
export function noItemReason(d: any, device: Device | null, playing: boolean): string {
  const on = device ? ` on ${device.name}` : '';
  const type = String(d?.currently_playing_type ?? 'unknown');
  if (d?.device?.is_private_session === true) return `Spotify is in a private session${on}, so it does not say what plays.`;
  if (type === 'ad') return `An ad is playing${on}.`;
  if (!playing) return `Nothing is playing${on}. Pick a playlist or a song to start.`;
  if (type === 'episode') return `A podcast is playing${on}, but Spotify does not say which.`;
  return `Something is playing${on}, but Spotify does not say what.`;
}

export class Spotify {
  private fetch: FetchLike;
  private now: () => number;
  private pending = new Map<string, { user: string; verifier: string; at: number }>();
  /** One refresh at a time per person: PKCE refresh tokens rotate, so two at once could race. */
  private refreshing = new Map<string, Promise<string>>();
  constructor(private cfg: SpotifyConfig) {
    this.fetch = cfg.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.now = cfg.now ?? Date.now;
  }

  get configured(): boolean { return this.cfg.clientId !== ''; }
  get redirectUri(): string { return this.cfg.redirectUri; }

  private need(): void {
    if (!this.configured) throw new SpotifyError(503, 'not_configured', 'Spotify is not set up on this casa yet: SPOTIFY_CLIENT_ID is missing from the server\'s .env (docs/spotify.md).');
  }

  /** A fresh authorize URL for this casa person. Single-use state, 10 minutes. */
  beginLink(user: string): string {
    this.need();
    const t = this.now();
    for (const [k, v] of this.pending) if (t - v.at > LINK_TTL_MS) this.pending.delete(k);
    const { verifier, challenge } = pkcePair();
    const state = b64url(randomBytes(32));
    this.pending.set(state, { user, verifier, at: t });
    const q = new URLSearchParams({
      client_id: this.cfg.clientId, response_type: 'code', redirect_uri: this.cfg.redirectUri,
      code_challenge_method: 'S256', code_challenge: challenge, state, scope: SCOPES.join(' '),
      // Show the account chooser, so Vida on Devon's phone links HER account.
      show_dialog: 'true',
    });
    return `${AUTHORIZE_URL}?${q}`;
  }

  private async post(form: Record<string, string>): Promise<any> {
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (this.cfg.clientSecret) headers.Authorization = `Basic ${Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString('base64')}`;
    const body = new URLSearchParams({ ...form, client_id: this.cfg.clientId }).toString();
    let r;
    try { r = await this.fetch(TOKEN_URL, { method: 'POST', headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) }); }
    catch (e) { throw new SpotifyError(502, 'spotify_unreachable', `Spotify's sign-in service could not be reached (${(e as Error)?.message ?? e}).`); }
    const text = await r.text();
    let data: any = null;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    if (!r.ok) {
      if (data?.error === 'invalid_grant') throw new SpotifyError(401, 'not_linked', `Spotify no longer accepts this link (${data.error_description || 'invalid_grant'}). Link Spotify again.`);
      if (data?.error === 'invalid_client') throw new SpotifyError(503, 'bad_client', 'Spotify does not recognise casa\'s client id/secret. Check SPOTIFY_CLIENT_ID (and SPOTIFY_CLIENT_SECRET) in .env (docs/spotify.md).');
      throw explain(r.status, data, null);
    }
    if (!data?.access_token) throw new SpotifyError(502, 'spotify_error', 'Spotify answered the sign-in without a token.');
    return data;
  }

  /** The callback: trade the code for tokens and remember them for the person who started. Returns that person. */
  async finishLink(state: string, code: string): Promise<{ user: string; display_name: string; product: string }> {
    this.need();
    const p = this.pending.get(state);
    this.pending.delete(state);
    if (!p || this.now() - p.at > LINK_TTL_MS) throw new SpotifyError(400, 'link_expired', 'This Spotify link attempt is unknown or older than 10 minutes. Start again from Music.');
    const tok = await this.post({ grant_type: 'authorization_code', code, redirect_uri: this.cfg.redirectUri, code_verifier: p.verifier });
    const meRes = await this.raw(tok.access_token, 'GET', '/me');
    const link: Link = {
      access_token: tok.access_token,
      refresh_token: String(tok.refresh_token ?? ''),
      expires_at: this.now() + Number(tok.expires_in ?? 3600) * 1000,
      scope: String(tok.scope ?? ''),
      spotify_id: String(meRes?.id ?? ''),
      display_name: String(meRes?.display_name ?? meRes?.id ?? 'Spotify'),
      product: String(meRes?.product ?? 'unknown'),
      linked_at: this.now(),
    };
    if (!link.refresh_token) throw new SpotifyError(502, 'spotify_error', 'Spotify gave no refresh token, so the link would die within the hour. Try linking again.');
    this.cfg.store.set(p.user, link);
    return { user: p.user, display_name: link.display_name, product: link.product };
  }

  /** Spotify gave no product at link time: ask /me again, at most once an hour, and keep the answer. Never throws. */
  async refreshProduct(user: string): Promise<void> {
    if (!this.configured) return;
    const l = this.cfg.store.get(user);
    if (!l || premiumOf(l.product) !== null) return;
    if (l.product_checked_at && this.now() - l.product_checked_at < PRODUCT_RETRY_MS) return;
    l.product_checked_at = this.now();
    try {
      const me = await this.call(user, 'GET', '/me');
      if (me?.product) l.product = String(me.product);
    } catch { /* stays unknown; player commands are still attempted */ }
    this.cfg.store.set(user, l);
  }

  unlink(user: string): boolean { return this.cfg.store.delete(user); }

  /** The casa people with a Spotify link (none while Spotify is not set up). Never their tokens. */
  linkedUsers(): string[] { return this.configured ? this.cfg.store.users() : []; }

  status(user: string) {
    const l = this.configured ? this.cfg.store.get(user) : null;
    return {
      configured: this.configured,
      linked: Boolean(l),
      account: l ? { display_name: l.display_name, product: l.product, premium: premiumOf(l.product), linked_at: l.linked_at } : null,
      reason: !this.configured ? 'Spotify is not set up on this casa yet (SPOTIFY_CLIENT_ID is missing; docs/spotify.md).'
        : !l ? 'Your Spotify is not linked yet.'
        : premiumOf(l.product) === false ? `This Spotify account is "${l.product}", not Premium: Spotify only allows Premium accounts to be played from casa. Search and playlists still work.`
        : null,
      group_note: GROUP_NOTE,
      /** Scopes this link lacks (granted before casa asked for them); empty when unknown. */
      missing_scopes: l && l.scope ? LIBRARY_SCOPES.filter((x) => !l.scope.split(/\s+/).includes(x)) : [],
    };
  }

  /** A working access token, refreshed when within a minute of expiring. */
  private async token(user: string, force = false): Promise<string> {
    this.need();
    const l = this.cfg.store.get(user);
    if (!l) throw new SpotifyError(401, 'not_linked', 'Your Spotify is not linked yet. Link it in Music first.');
    if (!force && l.expires_at - this.now() > 60_000) return l.access_token;
    const running = this.refreshing.get(user);
    if (running) return running;
    const job = this.refresh(user, l).finally(() => this.refreshing.delete(user));
    this.refreshing.set(user, job);
    return job;
  }

  private async refresh(user: string, l: Link): Promise<string> {
    let tok;
    try { tok = await this.post({ grant_type: 'refresh_token', refresh_token: l.refresh_token }); }
    catch (e) {
      if (e instanceof SpotifyError && e.code === 'not_linked') this.cfg.store.delete(user);
      throw e;
    }
    const next: Link = { ...l, access_token: tok.access_token, refresh_token: tok.refresh_token || l.refresh_token, expires_at: this.now() + Number(tok.expires_in ?? 3600) * 1000, scope: tok.scope || l.scope };
    this.cfg.store.set(user, next);
    return next.access_token;
  }

  private async raw(token: string, method: string, path: string, body?: unknown): Promise<any> {
    let r;
    try {
      r = await this.fetch(`${API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new SpotifyError(502, 'spotify_unreachable', `Spotify could not be reached (${(e as Error)?.message ?? e}).`);
    }
    const text = await r.text();
    let data: any = null;
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (!r.ok) throw explain(r.status, data, r.headers.get('retry-after'));
    return r.status === 204 ? null : data;
  }

  /** One Web API call as this person; a 401 refreshes once and retries. */
  async call(user: string, method: string, path: string, body?: unknown): Promise<any> {
    const t = await this.token(user);
    try { return await this.raw(t, method, path, body); }
    catch (e) {
      if (!(e instanceof SpotifyError) || e.status !== 401) throw e;
      return this.raw(await this.token(user, true), method, path, body);
    }
  }

  /** Player commands need Premium: say so before Spotify does. */
  private premium(user: string): void {
    const l = this.cfg.store.get(user);
    if (l && premiumOf(l.product) === false) throw explain(403, { error: { reason: 'PREMIUM_REQUIRED' } }, null);
  }

  async search(user: string, q: string, types: string[]): Promise<Record<'tracks' | 'albums' | 'artists' | 'playlists', Item[]>> {
    const ok = ['track', 'album', 'artist', 'playlist'];
    const want = types.filter((t) => ok.includes(t));
    const type = (want.length ? want : ok).join(',');
    const d = await this.call(user, 'GET', `/search?${new URLSearchParams({ q, type, limit: '10' })}`);
    const pick = (k: string, kind: Item['kind']) => ((d?.[k]?.items ?? []) as any[]).map((x) => slimItem(kind, x)).filter((x): x is Item => x !== null);
    return { tracks: pick('tracks', 'track'), albums: pick('albums', 'album'), artists: pick('artists', 'artist'), playlists: pick('playlists', 'playlist') };
  }

  async playlists(user: string): Promise<Item[]> {
    const d = await this.call(user, 'GET', '/me/playlists?limit=50');
    return ((d?.items ?? []) as any[]).map((x) => slimItem('playlist', x)).filter((x): x is Item => x !== null);
  }

  async devices(user: string): Promise<Device[]> {
    const d = await this.call(user, 'GET', '/me/player/devices');
    return ((d?.devices ?? []) as any[]).map(slimDevice);
  }

  async transfer(user: string, deviceId: string, play: boolean): Promise<void> {
    this.premium(user);
    await this.call(user, 'PUT', '/me/player', { device_ids: [deviceId], play });
  }

  async play(user: string, o: { device_id?: string; context_uri?: string; uris?: string[]; offset_uri?: string }): Promise<void> {
    this.premium(user);
    const q = o.device_id ? `?${new URLSearchParams({ device_id: o.device_id })}` : '';
    const body: Record<string, unknown> = {};
    if (o.context_uri) body.context_uri = o.context_uri;
    if (o.uris?.length) body.uris = o.uris;
    if (o.offset_uri && o.context_uri) body.offset = { uri: o.offset_uri };
    await this.call(user, 'PUT', `/me/player/play${q}`, Object.keys(body).length ? body : undefined);
  }

  async command(user: string, what: 'pause' | 'next' | 'previous', deviceId?: string): Promise<void> {
    this.premium(user);
    const q = deviceId ? `?${new URLSearchParams({ device_id: deviceId })}` : '';
    if (what === 'pause') await this.call(user, 'PUT', `/me/player/pause${q}`);
    else await this.call(user, 'POST', `/me/player/${what}${q}`);
  }

  async volume(user: string, percent: number, deviceId?: string): Promise<void> {
    this.premium(user);
    const q = new URLSearchParams({ volume_percent: String(Math.round(Math.min(100, Math.max(0, percent)))) });
    if (deviceId) q.set('device_id', deviceId);
    await this.call(user, 'PUT', `/me/player/volume?${q}`);
  }

  /** Move within the current item. */
  async seek(user: string, positionMs: number): Promise<void> {
    this.premium(user);
    await this.call(user, 'PUT', `/me/player/seek?${new URLSearchParams({ position_ms: String(Math.max(0, Math.round(positionMs))) })}`);
  }

  async shuffle(user: string, on: boolean): Promise<void> {
    this.premium(user);
    await this.call(user, 'PUT', `/me/player/shuffle?${new URLSearchParams({ state: on ? 'true' : 'false' })}`);
  }

  async repeat(user: string, mode: 'off' | 'context' | 'track'): Promise<void> {
    this.premium(user);
    await this.call(user, 'PUT', `/me/player/repeat?${new URLSearchParams({ state: mode })}`);
  }

  /** Recently played tracks, newest first, each once. */
  async recent(user: string): Promise<Item[]> {
    const d = await this.call(user, 'GET', '/me/player/recently-played?limit=50');
    const seen = new Set<string>();
    const out: Item[] = [];
    for (const x of (d?.items ?? []) as any[]) {
      const it = slimItem('track', x?.track);
      if (it && !seen.has(it.uri)) { seen.add(it.uri); out.push(it); }
    }
    return out;
  }

  /** Liked songs, newest first. */
  async liked(user: string): Promise<Item[]> {
    const d = await this.call(user, 'GET', '/me/tracks?limit=50');
    return ((d?.items ?? []) as any[]).map((x) => slimItem('track', x?.track)).filter((x): x is Item => x !== null);
  }

  async nowPlaying(user: string) {
    // Without additional_types Spotify hides a podcast episode (item null, type "episode").
    const d = await this.call(user, 'GET', '/me/player?additional_types=track,episode');
    if (!d) return { active: false, playing: false, device: null, item: null, progress_ms: null, reason: 'Nothing is playing on Spotify right now, on any speaker.' };
    const it = d.item;
    const item = !it ? null : it.type === 'episode'
      ? { uri: it.uri, name: it.name, subtitle: it.show?.name ?? 'Podcast', image: img(it.images ?? it.show?.images), duration_ms: it.duration_ms }
      : { uri: it.uri, name: it.name, subtitle: [names(it.artists), it.album?.name].filter(Boolean).join(' · '), image: img(it.album?.images), duration_ms: it.duration_ms, artist: names(it.artists) || null, album: it.album?.name ?? null };
    const device = d.device ? slimDevice(d.device) : null;
    const playing = d.is_playing === true;
    return {
      active: true,
      playing,
      device,
      item,
      progress_ms: typeof d.progress_ms === 'number' ? d.progress_ms : null,
      shuffle: d.shuffle_state === true,
      repeat: String(d.repeat_state ?? 'off'),
      disallows: disallowsOf(d),
      reason: item ? null : noItemReason(d, device, playing),
    };
  }
}
