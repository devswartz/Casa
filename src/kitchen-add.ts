/**
 * "Add recipe" (docs/kitchen.md "Adding a recipe"): one entry point for a link,
 * pasted text or a picture, with a fallback chain for links that refuse
 * automated readers. Every step that fails says why in plain words; the
 * person always ends up with a draft to review, or with the reasons and the
 * two manual ways in (paste the page text, add a screenshot).
 *
 *   ordinary page:  a) plain fetch → JSON-LD, else Claude on the page text
 *                   b) a real browser (headless Chromium, CASA_KITCHEN_BROWSER), when a) was refused
 *   social post:    c) the post's public caption (oEmbed / page metadata), then
 *                      the video's description + captions through yt-dlp (CASA_KITCHEN_YTDLP)
 *   always:         d) pasted text → Claude; a screenshot/photo → Claude vision
 *
 * No stealth, no CAPTCHA solving, no paid scraping service: a bot check is
 * reported as one. The browser and yt-dlp are injected behind small function
 * types (BrowserFetch, SocialReader) so tests use fakes and ops can swap the
 * implementation (a local binary or an HTTP render service on another box).
 */
import { execFile } from 'node:child_process';
import type Database from 'better-sqlite3';
import { KitchenError, extractJsonLdRecipe, htmlToText, decodeEntities, type Draft } from './kitchen.js';
import {
  checkUrl, draftFromModel, fetchPage, importFromHtml, importFromUrl, pageImage,
  type FetchLike, type ImportResult, type RecipeLlm,
} from './kitchen-import.js';
import { dedupeKey, type Missing } from './kitchen-crouton.js';

/* ---------------------------------------------------------------- types */

export type Step = 'page' | 'browser' | 'post' | 'video' | 'text';
export interface Attempt { step: Step; label: string; error: string }

/** A page rendered by a real browser. Throws a KitchenError with the reason. */
export type BrowserFetch = (url: URL) => Promise<{ html: string; finalUrl: string }>;
/** Public words of a social post or video (caption, description, transcript). Throws a KitchenError with the reason. */
export interface SocialText {
  text: string; title: string | null; image_url: string | null;
  /** The post's canonical address when the reader resolved one (a Facebook share link → /reel/<id>/); kept as the source. */
  url?: string;
}
export type SocialReader = (url: URL) => Promise<SocialText>;

export interface LinkDeps {
  llm: RecipeLlm | null;
  fetch?: FetchLike;
  /** b) the real-browser reader; null = not set up (the attempt says so). */
  browser?: BrowserFetch | null;
  /** c) the caption reader; defaults to metaSocialReader(fetch). */
  post?: SocialReader;
  /** c) yt-dlp (description + captions); null = not set up. */
  video?: SocialReader | null;
  /** Deadline for one Claude read (LLM_DEADLINE_MS). */
  llmTimeoutMs?: number;
}

export type Via = ImportResult['via'] | 'claude-browser' | 'claude-post' | 'claude-video' | 'claude-text';
export interface LinkResult { draft: Draft; via: Via | ImportResult['via']; warnings: string[]; attempts: Attempt[] }

/** Every automatic step failed: the first reason as the message, all of them in `attempts`. */
export class ImportFailed extends KitchenError {
  constructor(status: number, message: string, readonly attempts: Attempt[]) { super(status, message); }
}

const LABEL: Record<Step, string> = {
  page: 'Reading the page',
  browser: 'Reading it in a real browser',
  post: "Reading the post's caption",
  video: 'Reading the video (description and captions)',
  text: 'Reading the pasted text',
};
const reasonOf = (e: unknown) => (e instanceof KitchenError ? e.message : String((e as Error)?.message ?? e).slice(0, 300));
const statusOf = (e: unknown) => (e instanceof KitchenError ? e.status : 502);

/* --------------------------------------------------------- social posts */

export type Social = 'instagram' | 'tiktok' | 'youtube' | 'facebook' | 'threads';
const SITE_NAME: Record<Social, string> = { instagram: 'Instagram', tiktok: 'TikTok', youtube: 'YouTube', facebook: 'Facebook', threads: 'Threads' };

/** Which social site a link is on (posts there need the caption path, not the page reader). */
export function socialKind(u: URL): Social | null {
  const h = u.hostname.toLowerCase().replace(/^(www|m|vm|vt)\./, '');
  if (h === 'instagram.com' || h === 'instagr.am') return 'instagram';
  if (h === 'tiktok.com') return 'tiktok';
  if (h === 'youtube.com' || h === 'youtu.be' || h === 'music.youtube.com') return 'youtube';
  if (h === 'facebook.com' || h === 'fb.watch' || h === 'fb.com') return 'facebook';
  if (h === 'threads.net' || h === 'threads.com') return 'threads';
  return null;
}

/** A <meta property|name="key" content="…"> value, entity-decoded; attributes in either order. */
export function metaTag(html: string, key: string): string | null {
  const re = new RegExp(`<meta\\b[^>]*(?:property|name|itemprop)\\s*=\\s*["']${key.replace(/[.:]/g, '\\$&')}["'][^>]*>`, 'i');
  const m = re.exec(html);
  const c = m && /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[0]);
  const v = c ? decodeEntities(c[1] ?? c[2] ?? '').trim() : '';
  return v || null;
}

/** Instagram's og:description is "12K likes, 40 comments - user on June 1, 2026: "caption"". Keep the caption. */
export function instagramCaption(desc: string): string {
  const m = /^[\d.,\s]*[KkMm]?\s*likes?,\s*[\d.,\s]*[KkMm]?\s*comments?\s*-\s*[^:]{1,80}:\s*([\s\S]*)$/.exec(desc.trim());
  const c = (m ? m[1]! : desc).trim();
  return c.replace(/^["“]([\s\S]*)["”]\.?$/, '$1').trim();
}

/** YouTube puts the full description in the page's player data as "shortDescription":"…". */
export function youtubeDescription(html: string): string | null {
  const m = /"shortDescription":"((?:[^"\\]|\\.)*)"/.exec(html);
  if (!m) return null;
  try { return (JSON.parse(`"${m[1]}"`) as string).trim() || null; } catch { return null; }
}

/* ------------------------------------------------------------ Facebook */

/** The hosts a Facebook link may move between while it resolves (never anywhere else). */
const isFacebookHost = (h: string) => /(^|\.)(facebook\.com|fb\.watch|fb\.com)$/i.test(h);

/** The reel/video id in a Facebook address, if it carries one. */
export function facebookVideoId(u: URL): string | null {
  const m = /\/(?:reel|reels|videos(?:\/[^/]+)?)\/(\d{6,})/.exec(u.pathname) ?? /^\/watch\/?$/.exec(u.pathname);
  if (m && m[1]) return m[1];
  const v = u.searchParams.get('v');
  return m && v && /^\d{6,}$/.test(v) ? v : null;
}

/** The short canonical address of a Facebook reel/video (tracking parameters dropped), else the link itself. */
export function canonicalFacebookUrl(u: URL): string {
  const id = facebookVideoId(u);
  return id ? `https://www.facebook.com/reel/${id}/` : u.toString();
}

/**
 * Facebook's "Redirecting..." page (what /share/v/… and fb.watch answer a reader
 * that does not run JavaScript): the target from its meta refresh or location.replace.
 */
export function facebookRedirectTarget(html: string, base: string): string | null {
  if (html.length > 20_000) return null;
  const meta = /<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["']\s*\d+\s*;\s*url=([^"']+)["']/i.exec(html);
  const js = /location\.replace\(\s*"((?:[^"\\]|\\.)*)"\s*\)/.exec(html);
  let target: string | null = meta ? decodeEntities(meta[1]!) : null;
  if (!target && js) { try { target = JSON.parse(`"${js[1]}"`) as string; } catch { target = null; } }
  if (!target) return null;
  try {
    const t = new URL(target, base);
    return /^https?:$/.test(t.protocol) && isFacebookHost(t.hostname) ? t.toString() : null;
  } catch { return null; }
}

/** og:title is "11M views · 227K reactions | <caption> | <page name>": keep the caption. */
export function facebookTitle(t: string): string {
  const parts = t.split(/\s+\|\s+/);
  if (parts.length >= 2 && /\b(views?|reactions?|likes?|comments?|shares?)\b/i.test(parts[0]!)) parts.shift();
  if (parts.length >= 2) parts.pop();
  return parts.join(' | ').trim();
}

const capKey = (t: string) => t.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * The post's full caption from the page's embedded JSON ("message":{"text"},
 * "savable_description":{"text"}). The page also carries the captions of other
 * reels it recommends, so only a caption that starts like this post's own
 * og:description / title (`anchor`) is taken; with no anchor nothing is.
 */
export function facebookJsonCaption(html: string, anchor: string | null): string | null {
  const want = anchor ? capKey(anchor.replace(/(\.\.\.|…)\s*$/, '')).slice(0, 40) : '';
  if (want.length < 8) return null;
  let best = '';
  const re = /"(?:message|savable_description)":\{"text":"((?:[^"\\]|\\.){1,20000})"/g;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    let t: string;
    try { t = (JSON.parse(`"${m[1]}"`) as string).trim(); } catch { continue; }
    if (capKey(t).startsWith(want) && t.length > best.length) best = t;
  }
  return best || null;
}

/**
 * A Facebook page as a reader that is not logged in sees it. Facebook answers 400
 * unless the request carries the Sec-Fetch headers every browser sends when an
 * address is opened from the address bar, and answers share links with a
 * JavaScript "Redirecting..." page; both are followed here (Facebook hosts only,
 * at most 4 hops). Returns the reel page and its canonical address.
 */
export async function fetchFacebookPage(url: URL, fetchImpl: FetchLike = fetch): Promise<{ html: string; finalUrl: string }> {
  let at = url;
  for (let hop = 0; hop < 5; hop++) {
    let res: Response;
    try {
      res = await fetchImpl(at.toString(), {
        headers: {
          'User-Agent': UA, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'Accept-Language': 'en',
          'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) { throw new KitchenError(502, `Facebook could not be reached: ${reasonOf(e)}`); }
    if (!res.ok) throw new KitchenError(502, `Facebook did not show the post (it answered ${res.status}).`);
    const html = (await res.text()).slice(0, 3_000_000);
    const here = res.url || at.toString();
    const next = facebookRedirectTarget(html, here);
    if (!next) return { html, finalUrl: here };
    at = new URL(next);
  }
  throw new KitchenError(502, 'Facebook kept redirecting the link and never showed the post.');
}

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const PASTE_HINT = 'Open the post, copy its caption (or the recipe from the comments) and paste that text here instead.';

/**
 * c) The public caption of a post, without a login: TikTok's open oEmbed, YouTube's
 * description from the watch page, otherwise the page's og:/description metadata.
 * Instagram and Facebook often answer readers that are not logged in with a login
 * page; that is reported, never worked around.
 */
export function metaSocialReader(fetchImpl: FetchLike = fetch): SocialReader {
  return async (url) => {
    const kind = socialKind(url) ?? 'instagram';
    const site = SITE_NAME[kind];
    if (kind === 'tiktok') {
      let res: Response;
      try {
        res = await fetchImpl(`https://www.tiktok.com/oembed?url=${encodeURIComponent(url.toString())}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
      } catch (e) { throw new KitchenError(502, `${site} could not be reached: ${reasonOf(e)}`); }
      if (!res.ok) throw new KitchenError(502, `${site} did not describe the post (it answered ${res.status}; the post may be private or deleted).`);
      let o: any;
      try { o = await res.json(); } catch { throw new KitchenError(502, `${site}'s description of the post was not readable.`); }
      const text = typeof o?.title === 'string' ? o.title.trim() : '';
      if (text.length < 30) throw new KitchenError(422, `${site} shows no caption long enough to hold a recipe for this post.`);
      return { text, title: null, image_url: typeof o?.thumbnail_url === 'string' ? o.thumbnail_url : null };
    }
    if (kind === 'facebook') return readFacebook(url, fetchImpl);
    let page: { html: string; finalUrl: string };
    try { page = await fetchPage(url, fetchImpl); } catch (e) {
      throw new KitchenError(statusOf(e), `${site} did not show the post: ${reasonOf(e).replace(/^Could not fetch the page: /, '')}`);
    }
    const { html, finalUrl } = page;
    const title = metaTag(html, 'og:title') ?? metaTag(html, 'twitter:title');
    let desc: string | null = kind === 'youtube' ? youtubeDescription(html) : null;
    desc ??= metaTag(html, 'og:description') ?? metaTag(html, 'description') ?? metaTag(html, 'twitter:description');
    if (desc && kind === 'instagram') desc = instagramCaption(desc);
    const text = [title && kind === 'youtube' ? title : null, desc].filter(Boolean).join('\n\n').trim();
    if (!desc || text.length < 30) {
      const login = /login|log in|sign in|accounts\/login/i.test(finalUrl) || /<title>[^<]*(log ?in|sign ?in)/i.test(html);
      throw new KitchenError(422, login
        ? `${site} asked for a login instead of showing the post, so its caption cannot be read. ${PASTE_HINT}`
        : `${site} shows no caption long enough to hold a recipe for this post. ${PASTE_HINT}`);
    }
    return { text, title, image_url: pageImage(html, finalUrl) };
  };
}

/** c) A Facebook post/reel: resolve the share link, then the caption from the embedded JSON or og: tags. */
async function readFacebook(url: URL, fetchImpl: FetchLike): Promise<SocialText> {
  const { html, finalUrl } = await fetchFacebookPage(url, fetchImpl);
  const final = new URL(finalUrl);
  const canonical = canonicalFacebookUrl(final);
  const login = /\/login|checkpoint/i.test(final.pathname) || /<title>[^<]*(log ?in|sign ?in)/i.test(html);
  const ogTitle = metaTag(html, 'og:title');
  const title = ogTitle ? facebookTitle(ogTitle) || null : null;
  const ogDesc = metaTag(html, 'og:description') ?? metaTag(html, 'description');
  const candidates = [facebookJsonCaption(html, ogDesc ?? title), ogDesc, title]
    .filter((t): t is string => !!t);
  const caption = candidates.sort((a, b) => b.length - a.length)[0] ?? '';
  // A reel's og: tags usually repeat its title; one short line cannot hold a recipe, so Claude is not asked to make one up.
  if (caption.length < 30 || (!/\n/.test(caption) && caption.length < 100)) {
    throw new KitchenError(422, login && !caption
      ? `Facebook asked for a login instead of showing the post, so casa cannot read it. ${PASTE_HINT}`
      : caption
        ? `Facebook shows only a short caption for this post ("${caption.slice(0, 120)}"), not a recipe; the recipe is probably spoken in the video or written in the comments. ${PASTE_HINT}`
        : `Facebook shows no caption for this post. ${PASTE_HINT}`);
  }
  const text = title && !caption.includes(title) ? `${title}\n\n${caption}` : caption;
  return { text, title, image_url: pageImage(html, finalUrl), url: canonical };
}

/* ------------------------------------------------------------- yt-dlp */

export type RunCmd = (bin: string, args: string[], opts: { timeoutMs: number; maxBytes: number }) => Promise<string>;

/** execFile, no shell: the URL is one argument. */
export const runCmd: RunCmd = (bin, args, opts) => new Promise((resolve, reject) => {
  execFile(bin, args, { timeout: opts.timeoutMs, maxBuffer: opts.maxBytes, encoding: 'utf8' }, (err, stdout, stderr) => {
    if (err) {
      const e = err as NodeJS.ErrnoException & { killed?: boolean };
      const why = e.code === 'ENOENT' ? `${bin} is not installed here`
        : e.killed ? `it took longer than ${Math.round(opts.timeoutMs / 1000)} s`
          : (String(stderr || '').split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? e.message);
      reject(new Error(String(why).slice(0, 300)));
      return;
    }
    resolve(stdout);
  });
});

/** A WebVTT caption file as plain sentences (no timings, no repeated rolling lines). */
export function vttToText(vtt: string): string {
  const out: string[] = [];
  for (const raw of vtt.split(/\r?\n/)) {
    const l = raw.replace(/<[^>]+>/g, '').trim();
    if (!l || l === 'WEBVTT' || /^(Kind|Language|NOTE|STYLE)\b/.test(l) || /-->/.test(l) || /^\d+$/.test(l)) continue;
    const t = decodeEntities(l);
    if (out[out.length - 1] !== t) out.push(t);
  }
  return out.join('\n');
}

/** The caption track's VTT url from yt-dlp's JSON: English (made or automatic) first, then the first made one. */
export function captionUrl(info: any): string | null {
  const vttOf = (list: unknown) => (Array.isArray(list) ? list.find((f: any) => f?.ext === 'vtt' && typeof f.url === 'string')?.url ?? null : null);
  const tracks = (field: string) => (info?.[field] && typeof info[field] === 'object' ? info[field] as Record<string, unknown> : {});
  const english = (l: string) => l === 'en' || /^en-/.test(l);
  for (const field of ['subtitles', 'automatic_captions']) {
    const t = tracks(field);
    for (const l of Object.keys(t).filter(english).sort((x, y) => (x === 'en' ? -1 : y === 'en' ? 1 : 0))) { const u = vttOf(t[l]); if (u) return u; }
  }
  for (const list of Object.values(tracks('subtitles'))) { const u = vttOf(list); if (u) return u; }
  return null;
}

/**
 * c) yt-dlp reads public video metadata (`--dump-json`, nothing downloaded) on
 * Instagram, TikTok, YouTube and Facebook; the caption track, when there is one,
 * is fetched as VTT and turned into a transcript. `bin` is CASA_KITCHEN_YTDLP.
 */
export function ytDlpReader(opts: { bin: string; run?: RunCmd; fetch?: FetchLike }): SocialReader {
  const run = opts.run ?? runCmd;
  const fetchImpl = opts.fetch ?? fetch;
  return async (url) => {
    let out: string;
    try {
      out = await run(opts.bin, ['--dump-json', '--skip-download', '--no-playlist', '--no-warnings', '--', url.toString()], { timeoutMs: 60_000, maxBytes: 30 * 1024 * 1024 });
    } catch (e) { throw new KitchenError(502, `yt-dlp could not read the video: ${reasonOf(e)}`); }
    let info: any;
    try { info = JSON.parse(out.trim().split('\n')[0] ?? ''); } catch { throw new KitchenError(502, 'yt-dlp could not read the video: its answer was not JSON.'); }
    const desc = typeof info?.description === 'string' ? info.description.trim() : '';
    let transcript = '';
    const cap = captionUrl(info);
    if (cap) {
      try {
        const res = await fetchImpl(cap, { signal: AbortSignal.timeout(15_000) });
        if (res.ok) transcript = vttToText((await res.text()).slice(0, 2_000_000));
      } catch { /* the description alone may be enough */ }
    }
    const title = typeof info?.title === 'string' ? info.title.trim() : null;
    const text = [title ? `Title: ${title}` : '', desc ? `Description:\n${desc}` : '', transcript ? `Spoken in the video (automatic captions):\n${transcript}` : ''].filter(Boolean).join('\n\n');
    if (desc.length + transcript.length < 30) throw new KitchenError(422, 'The video has no description or captions to read a recipe from.');
    return { text: text.slice(0, 40_000), title, image_url: typeof info?.thumbnail === 'string' ? info.thumbnail : null };
  };
}

/* ------------------------------------------------------- real browser */

/** A bot-check / challenge page: reported as one, never solved. */
export function isBotCheck(html: string): boolean {
  return /<title>\s*(just a moment|attention required|access denied|please verify you are a human|are you a robot)/i.test(html)
    || /cf-challenge|challenge-platform|captcha-delivery\.com|px-captcha/i.test(html.slice(0, 200_000));
}

/**
 * b) A real browser. `spec` (CASA_KITCHEN_BROWSER) is either
 *   - an http(s) URL of a render service: POST {"url"} → {"html", "url"} (or the HTML itself), or
 *   - a command whose stdout is the rendered DOM, the page URL appended as the last
 *     argument, e.g. `chromium --headless=new --no-sandbox --disable-gpu --dump-dom --virtual-time-budget=10000`.
 * The browser keeps its own User-Agent; nothing pretends to be a person.
 */
export function browserFetcher(spec: string, opts: { run?: RunCmd; fetch?: FetchLike } = {}): BrowserFetch | null {
  const s = spec.trim();
  if (!s) return null;
  const fail = (why: string) => new KitchenError(502, `The real browser could not open the page: ${why}`);
  if (/^https?:\/\//i.test(s)) {
    const fetchImpl = opts.fetch ?? fetch;
    return async (url) => {
      let res: Response;
      try {
        res = await fetchImpl(s, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: url.toString() }), signal: AbortSignal.timeout(60_000) });
      } catch (e) { throw fail(`the render service did not answer (${reasonOf(e)}).`); }
      if (!res.ok) throw fail(`the render service answered ${res.status}.`);
      const type = res.headers.get('content-type') ?? '';
      if (type.includes('json')) {
        const o = await res.json().catch(() => null) as any;
        if (!o || typeof o.html !== 'string') throw fail('the render service sent no page.');
        if (typeof o.status === 'number' && o.status >= 400) throw fail(`the site answered ${o.status}${o.status === 403 ? ' (it blocks automated readers, browsers too)' : ''}.`);
        return { html: o.html, finalUrl: typeof o.url === 'string' ? o.url : url.toString() };
      }
      return { html: await res.text(), finalUrl: url.toString() };
    };
  }
  const [bin, ...args] = s.split(/\s+/);
  const run = opts.run ?? runCmd;
  return async (url) => {
    try {
      return { html: await run(bin!, [...args, url.toString()], { timeoutMs: 45_000, maxBytes: 8 * 1024 * 1024 }), finalUrl: url.toString() };
    } catch (e) { throw fail(`${reasonOf(e)}.`); }
  };
}

/* ------------------------------------------------------------ deadline */

/** How long one Claude read may take before the request ends with a reason (the page waits a little longer). */
export const LLM_DEADLINE_MS = 60_000;

/** The recipe reader with a deadline: past it, a 504 in plain words instead of a request that hangs. */
export function withDeadline(llm: RecipeLlm, ms: number = LLM_DEADLINE_MS): RecipeLlm {
  return (input) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new KitchenError(504, `Claude took longer than ${Math.round(ms / 1000)} seconds to read the recipe, so casa stopped waiting. Try again in a moment.`)), ms);
    llm(input).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/* -------------------------------------------------------------- chain */

/** Would a real browser plausibly get what the plain fetch did not? (refused, rate-limited, or a JavaScript-only page) */
export function browserMayHelp(e: unknown): boolean {
  if (!(e instanceof KitchenError)) return false;
  return /^Could not fetch the page: the site answered (4\d\d|5\d\d)/.test(e.message) || /almost no text/.test(e.message);
}

async function readSocial(text: SocialText, url: URL, llm: RecipeLlm, what: string, ms?: number): Promise<Draft> {
  const obj = await withDeadline(llm, ms)({ kind: 'text', text: `${what}:\n\n${text.text}`, url: text.url ?? url.toString() });
  try {
    return draftFromModel(obj, { source_url: text.url ?? url.toString(), source_type: 'url', image_url: text.image_url });
  } catch (e) {
    if (e instanceof KitchenError && e.status === 422) throw new KitchenError(422, e.message.replace(' on that page', ` in the ${what.toLowerCase()}`));
    throw e;
  }
}

/**
 * A link → a draft through the fallback chain. Throws ImportFailed (all reasons)
 * when nothing worked; a bad address is a plain 400 with no attempts.
 */
export async function importLink(raw: unknown, deps: LinkDeps): Promise<LinkResult> {
  const url = checkUrl(raw);
  const attempts: Attempt[] = [];
  const failed = (step: Step, e: unknown) => attempts.push({ step, label: LABEL[step], error: reasonOf(e) });
  const give = (first: unknown): never => { throw new ImportFailed(statusOf(first), reasonOf(first), attempts); };
  const social = socialKind(url);

  if (!social) {
    let first: unknown;
    try {
      const r = await importFromUrl(url.toString(), { llm: deps.llm && withDeadline(deps.llm, deps.llmTimeoutMs), fetch: deps.fetch });
      return { ...r, attempts };
    } catch (e) { first = e; failed('page', e); }
    if (!browserMayHelp(first)) return give(first);
    if (!deps.browser) {
      attempts.push({ step: 'browser', label: LABEL.browser, error: 'Not set up on this server (CASA_KITCHEN_BROWSER), so it was not tried.' });
      return give(first);
    }
    try {
      const page = await deps.browser(url);
      if (isBotCheck(page.html)) throw new KitchenError(502, 'The site showed the browser a bot check; casa does not get past those.');
      const r = await importFromHtml(page.html, page.finalUrl, url, { llm: deps.llm && withDeadline(deps.llm, deps.llmTimeoutMs) });
      return { ...r, via: r.via === 'claude' ? 'claude-browser' : r.via, warnings: ['Read in a real browser (the site refused the plain reader).', ...r.warnings], attempts };
    } catch (e) { failed('browser', e); }
    return give(first);
  }

  const site = SITE_NAME[social];
  if (!deps.llm) {
    const e = new KitchenError(503, `Reading a ${site} post needs the Claude key (ANTHROPIC_API_KEY), which is not set.`);
    failed('post', e);
    return give(e);
  }
  let first: unknown = null;
  try {
    const text = await (deps.post ?? metaSocialReader(deps.fetch))(url);
    const draft = await readSocial(text, url, deps.llm, `${site} post caption`, deps.llmTimeoutMs);
    return { draft, via: 'claude-post', warnings: [`Read by Claude from the ${site} caption: check the amounts (posts often leave some out).`], attempts };
  } catch (e) { first = e; failed('post', e); }
  if (!deps.video) {
    attempts.push({ step: 'video', label: LABEL.video, error: 'Not set up on this server (yt-dlp, CASA_KITCHEN_YTDLP), so it was not tried.' });
    return give(first);
  }
  try {
    const text = await deps.video(url);
    const draft = await readSocial(text, url, deps.llm, `${site} video description and captions`, deps.llmTimeoutMs);
    return { draft, via: 'claude-video', warnings: [`Read by Claude from the ${site} video's description and captions: check the amounts.`], attempts };
  } catch (e) { failed('video', e); }
  return give(first);
}

/* -------------------------------------------------------- pasted text */

export const looksHtml = (s: string) => /<(html|body|div|article|script|p|li)\b/i.test(s);

/** A person's link as the recipe's source (checked; a Facebook reel by its plain address). */
export function sourceLink(raw: string): string {
  const u = checkUrl(raw);
  return socialKind(u) === 'facebook' ? canonicalFacebookUrl(u) : u.toString();
}

/**
 * d) Text a person pasted (the page they could open, a message, a caption).
 * Pasted page source with recipe data is read for free; anything else goes to Claude.
 */
export async function importFromText(raw: unknown, deps: { llm: RecipeLlm | null; url?: unknown; llmTimeoutMs?: number }): Promise<LinkResult> {
  const src = typeof deps.url === 'string' && deps.url.trim() ? sourceLink(deps.url) : null;
  let text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw new KitchenError(400, 'Paste the recipe text first.');
  if (looksHtml(text)) {
    const ld = extractJsonLdRecipe(text, src);
    if (ld) {
      if (!src) ld.source_type = 'manual';
      if (ld.image_url && !/^https?:\/\//i.test(ld.image_url)) ld.image_url = null;
      return { draft: ld, via: 'json-ld', warnings: ld.steps.length ? [] : ['The page listed no steps; add them before saving.'], attempts: [] };
    }
    text = htmlToText(text);
  }
  if (text.replace(/\s+/g, ' ').length < 40) throw new KitchenError(422, 'That is too little text to hold a recipe: paste the whole recipe (ingredients and steps).');
  if (!deps.llm) throw new KitchenError(503, 'Reading pasted text needs the Claude key (ANTHROPIC_API_KEY), which is not set.');
  const obj = await withDeadline(deps.llm, deps.llmTimeoutMs)({ kind: 'text', text: text.slice(0, 40_000), url: src });
  let draft: Draft;
  try {
    draft = draftFromModel(obj, { source_url: src, source_type: 'url' });
  } catch (e) {
    if (e instanceof KitchenError && e.status === 422) throw new KitchenError(422, e.message.replace(' on that page', ' in that text'));
    throw e;
  }
  if (!src) draft.source_type = 'manual';
  return { draft, via: 'claude-text', warnings: ['Read by Claude from the pasted text: check the quantities before saving.'], attempts: [] };
}

/* --------------------------------------------------------- duplicates */

export type DupKind = 'same' | 'link' | 'title';
export interface DupHit { id: number; title: string; source_url: string | null; kind: DupKind; missing: Missing[] }
export interface RecipeRow { id: number; title: string; source_url: string | null; n_ing: number; n_steps: number }

export function recipeRows(db: Database.Database): RecipeRow[] {
  return db.prepare(`SELECT r.id, r.title, r.source_url,
      (SELECT count(*) FROM kitchen_ingredients i WHERE i.recipe_id = r.id) AS n_ing,
      (SELECT count(*) FROM kitchen_steps s WHERE s.recipe_id = r.id) AS n_steps
    FROM kitchen_recipes r`).all() as RecipeRow[];
}

const titleKey = (t: string) => dedupeKey(t, null);
const urlKey = (u: string | null | undefined) => (u ? dedupeKey('', u).split('\n')[1]! : '');

/**
 * Recipes a new one would repeat: `same` = same title and same source (the
 * Crouton idempotency key), `link` = the same source under another title,
 * `title` = the same title from another (or no) source. The last is the case
 * that collapsed silently in the Crouton import; for new adds it is asked.
 */
export function findDuplicates(rows: RecipeRow[], title: string, sourceUrl: string | null | undefined, exceptId?: number): DupHit[] {
  const tk = titleKey(title); const uk = urlKey(sourceUrl);
  const out: DupHit[] = [];
  for (const r of rows) {
    if (r.id === exceptId) continue;
    const sameTitle = titleKey(r.title) === tk;
    const sameUrl = !!uk && urlKey(r.source_url) === uk;
    const kind: DupKind | null = sameTitle && (sameUrl || (!uk && !r.source_url)) ? 'same' : sameUrl ? 'link' : sameTitle ? 'title' : null;
    if (!kind) continue;
    const missing: Missing[] = [];
    if (!r.n_ing) missing.push('ingredients');
    if (!r.n_steps) missing.push('steps');
    out.push({ id: r.id, title: r.title, source_url: r.source_url, kind, missing });
  }
  const rank = { same: 0, link: 1, title: 2 };
  return out.sort((a, b) => rank[a.kind] - rank[b.kind] || a.id - b.id);
}

/** "Pancakes" → "Pancakes (2)" (or the next free number). */
export function suggestTitle(title: string, taken: string[]): string {
  const keys = new Set(taken.map(titleKey));
  const base = title.replace(/\s*\(\d+\)\s*$/, '').trim() || title;
  for (let n = 2; n < 1000; n++) {
    const t = `${base} (${n})`;
    if (!keys.has(titleKey(t))) return t;
  }
  return `${base} (${Date.now()})`;
}

/** Plain-language reason for a 409 on save. */
export function duplicateReason(d: DupHit): string {
  if (d.kind === 'same') return `"${d.title}" from this source is already in Kitchen.`;
  if (d.kind === 'link') return `This link is already in Kitchen as "${d.title}".`;
  return `A recipe called "${d.title}" is already in Kitchen${d.source_url ? ' (from another source)' : ''}.`;
}

/* --------------------------------------------------------------- share */

/**
 * What arrived through the share sheet (web share target / Shortcut), as the
 * #kitchen/add deep link. Only text fields travel; a shared file is kept by the
 * service worker (web/sw.js) and the page picks it up.
 */
export function shareRedirect(fields: Record<string, unknown>, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams();
  for (const k of ['url', 'text', 'title'] as const) {
    const v = fields[k];
    if (typeof v === 'string' && v.trim()) q.set(k, v.trim().slice(0, 4000));
  }
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  const s = q.toString();
  return `/#kitchen/add${s ? `?${s}` : ''}`;
}

/** The text fields of a multipart/form-data or urlencoded body (files are skipped; `files` counts them). */
export function formFields(body: Buffer | string, contentType: string): { fields: Record<string, string>; files: number } {
  const fields: Record<string, string> = {};
  let files = 0;
  const ct = contentType.toLowerCase();
  if (ct.startsWith('application/x-www-form-urlencoded')) {
    for (const [k, v] of new URLSearchParams(Buffer.isBuffer(body) ? body.toString('utf8') : body)) fields[k] ??= v;
    return { fields, files };
  }
  const bm = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!ct.startsWith('multipart/form-data') || !bm) return { fields, files };
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const delim = Buffer.from(`--${bm[1] ?? bm[2]}`);
  let pos = buf.indexOf(delim);
  while (pos !== -1) {
    const start = pos + delim.length;
    if (buf.subarray(start, start + 2).toString() === '--') break;
    const next = buf.indexOf(delim, start);
    if (next === -1) break;
    const part = buf.subarray(start, next);
    const sep = part.indexOf('\r\n\r\n');
    if (sep !== -1) {
      const head = part.subarray(0, sep).toString('utf8');
      const name = /name="([^"]*)"/i.exec(head)?.[1];
      if (/filename=/i.test(head)) { if (part.length - sep - 6 > 0) files++; }
      else if (name) fields[name] ??= part.subarray(sep + 4, part.length - 2).toString('utf8');
    }
    pos = next;
  }
  return { fields, files };
}
