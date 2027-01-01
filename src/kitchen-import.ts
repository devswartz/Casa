/**
 * Recipe import for the Kitchen (docs/kitchen.md "Import"): a web page or a
 * photo becomes a DRAFT the person reviews before saving.
 *
 * URL: schema.org Recipe JSON-LD first (free, exact). Only a page without it
 * goes to Claude (CASA_KITCHEN_MODEL, default claude-haiku-5-5) as cleaned
 * text. A photo always goes to Claude vision. Every failure is a
 * KitchenError with a reason a person can read: never an empty draft.
 *
 * The model call is injected (`RecipeLlm`) so tests never reach the API.
 */
import Anthropic from '@anthropic-ai/sdk';
import sharp from 'sharp';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  KitchenError, cleanTags, decodeEntities, extractJsonLdRecipe, htmlToText, parseIngredientLine, type Draft,
} from './kitchen.js';

export type RecipeLlmInput =
  | { kind: 'text'; text: string; url: string | null }
  /** `more`: further pages of the same recipe; `note`: what the person typed along with it. */
  | { kind: 'image'; data: string; media_type: 'image/jpeg'; more?: string[]; note?: string };

/** Returns the model's JSON (RECIPE_SCHEMA) or throws a KitchenError with the reason. */
export type RecipeLlm = (input: RecipeLlmInput) => Promise<unknown>;

const nullable = (type: string) => ({ anyOf: [{ type }, { type: 'null' }] });
const lineList = {
  type: 'array',
  items: {
    type: 'object', additionalProperties: false, required: ['text', 'group'],
    properties: { text: { type: 'string' }, group: nullable('string') },
  },
};

/** The structured output Claude must return. */
export const RECIPE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['is_recipe', 'reason', 'title', 'description', 'servings', 'yield_text', 'prep_min', 'cook_min', 'total_min', 'tags', 'ingredients', 'steps', 'notes'],
  properties: {
    is_recipe: { type: 'boolean' },
    reason: { type: 'string' },
    title: { type: 'string' },
    description: nullable('string'),
    servings: nullable('number'),
    yield_text: nullable('string'),
    prep_min: nullable('integer'),
    cook_min: nullable('integer'),
    total_min: nullable('integer'),
    tags: { type: 'array', items: { type: 'string' } },
    ingredients: lineList,
    steps: lineList,
    notes: nullable('string'),
  },
} as const;

const SYSTEM = `You extract a single cooking recipe from the material you are given (web page text, a document's text, or photos of a recipe) into the JSON schema.
Rules:
- Copy ingredient lines and steps faithfully, in order, as written (keep quantities and units exactly; do not convert or invent). One ingredient per entry; one step per entry. "group" is a section heading such as "For the sauce", else null.
- Ignore everything that is not the recipe: stories, ads, comments, navigation, other recipes.
- servings is the number of servings if stated (a number), else null; yield_text is the yield wording if it is not just a number (e.g. "1 loaf"), else null. Times are minutes, and only when the material states that time; never estimate or work one out from the steps: a time that is not written is null.
- title is the recipe's title as written. Only if none is written at all, use a plain name of the dish from the ingredients (e.g. "Tomato soup"), with no made-up details.
- tags: up to 6 short lower-case words (meal type, cuisine, main ingredient).
- If there is no recipe, set is_recipe false, explain why in reason, and leave the other fields empty or null. Otherwise is_recipe true and reason "".`;

/** The Anthropic-backed RecipeLlm, or null when no key is configured. */
export function claudeRecipeLlm(opts: { apiKey: string; model: string; client?: Anthropic }): RecipeLlm | null {
  if (!opts.apiKey && !opts.client) return null;
  const client = opts.client ?? new Anthropic({ apiKey: opts.apiKey, maxRetries: 1, timeout: 90_000 });
  return async (input) => {
    const content: Anthropic.ContentBlockParam[] = input.kind === 'text'
      ? [{ type: 'text', text: `Web page${input.url ? ` (${input.url})` : ''}:\n\n<page>\n${input.text}\n</page>\n\nExtract the recipe.` }]
      : [
        ...[input.data, ...(input.more ?? [])].map((data): Anthropic.ContentBlockParam => ({ type: 'image', source: { type: 'base64', media_type: input.media_type, data } })),
        { type: 'text', text: `${input.more?.length ? 'These are the pages of one document with a recipe, in order.' : 'This is a photo of a recipe (a cookbook page, a card or a screen).'}${input.note ? ` The person who added it also typed this, which belongs to the recipe:\n\n<typed>\n${input.note}\n</typed>\n\n` : ' '}Extract the recipe.` },
      ];
    let msg: Anthropic.Message;
    try {
      msg = await client.messages.create({
        model: opts.model,
        max_tokens: 16_000,
        system: SYSTEM,
        output_config: { effort: 'low', format: { type: 'json_schema', schema: RECIPE_SCHEMA as unknown as Record<string, unknown> } },
        messages: [{ role: 'user', content }],
      });
    } catch (e) {
      throw new KitchenError(502, `Claude could not read the recipe: ${claudeErrorReason(e)}`);
    }
    if (msg.stop_reason === 'refusal') throw new KitchenError(502, 'Claude could not read the recipe: it declined this content.');
    if (msg.stop_reason === 'max_tokens') throw new KitchenError(502, 'Claude could not read the recipe: the answer was cut off (the recipe is too long).');
    const text = msg.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text;
    if (!text) throw new KitchenError(502, 'Claude could not read the recipe: it returned no answer.');
    try { return JSON.parse(text); } catch { throw new KitchenError(502, 'Claude could not read the recipe: its answer was not valid JSON.'); }
  };
}

export function claudeErrorReason(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return 'the Anthropic key (ANTHROPIC_API_KEY) was refused.';
  if (e instanceof Anthropic.PermissionDeniedError) return 'the Anthropic key is not allowed to use this model.';
  if (e instanceof Anthropic.RateLimitError) return 'the Anthropic API is rate limiting; try again in a minute.';
  if (e instanceof Anthropic.NotFoundError) return 'the model was not found (check CASA_KITCHEN_MODEL).';
  if (e instanceof Anthropic.APIConnectionTimeoutError) return 'the Anthropic API timed out.';
  if (e instanceof Anthropic.APIConnectionError) return 'could not reach the Anthropic API.';
  if (e instanceof Anthropic.APIError) return `the Anthropic API answered ${e.status ?? 'an error'}: ${String(e.message).slice(0, 200)}`;
  return String((e as Error)?.message ?? e).slice(0, 200);
}

/* ------------------------------------------------------------ model JSON */

const s = (v: unknown, max = 2000): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/** Turn the model's JSON into a draft, or throw why it is not a recipe. */
export function draftFromModel(obj: unknown, base: { source_url: string | null; source_type: 'url' | 'photo'; image_url?: string | null }): Draft {
  const o = (obj && typeof obj === 'object' ? obj : {}) as any;
  if (o.is_recipe !== true) {
    const why = s(o.reason, 300);
    throw new KitchenError(422, `No recipe found${base.source_type === 'photo' ? ' in that photo' : ' on that page'}${why ? `: ${why}` : '.'}`);
  }
  const lines = (v: unknown) => (Array.isArray(v) ? v : [])
    .map((x: any) => ({ text: s(typeof x === 'string' ? x : x?.text, 4000), grp: s(x?.group, 100) }))
    .filter((x): x is { text: string; grp: string | null } => !!x.text);
  const ingredients = lines(o.ingredients).map((l) => ({ ...parseIngredientLine(l.text.slice(0, 300)), grp: l.grp }));
  const title = s(o.title, 200);
  if (!title || ingredients.length === 0) {
    throw new KitchenError(422, `No recipe found${base.source_type === 'photo' ? ' in that photo' : ' on that page'}: no ${!title ? 'title' : 'ingredients'} could be read.`);
  }
  return {
    title,
    description: s(o.description),
    servings: n(o.servings),
    yield_text: s(o.yield_text, 100),
    source_url: base.source_url,
    source_type: base.source_type,
    image_url: base.image_url ?? null,
    tags: cleanTags(Array.isArray(o.tags) ? o.tags : []),
    prep_min: n(o.prep_min),
    cook_min: n(o.cook_min),
    total_min: n(o.total_min),
    ingredients,
    steps: lines(o.steps).map((l) => ({ text: l.text, grp: l.grp })),
    notes: s(o.notes, 4000),
  };
}

/* ------------------------------------------------------------- fetching */

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const PAGE_MAX = 3 * 1024 * 1024;
const IMAGE_MAX = 12 * 1024 * 1024;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export function checkUrl(raw: unknown): URL {
  let u: URL;
  try { u = new URL(String(raw ?? '').trim()); } catch { throw new KitchenError(400, 'That is not a web address (http or https).'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new KitchenError(400, 'That is not a web address (http or https).');
  return u;
}

async function readCapped(res: Response, max: number, what: string): Promise<Buffer> {
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > max) throw new KitchenError(413, `The ${what} is too large (${Math.round(len / 1048576)} MB).`);
  if (!res.body) return Buffer.from(await res.arrayBuffer());
  const chunks: Buffer[] = []; let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); throw new KitchenError(413, `The ${what} is too large (over ${Math.round(max / 1048576)} MB).`); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function fetchReason(e: unknown): string {
  const err = e as any;
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'it took too long to answer (15 s).';
  const code = err?.cause?.code ?? err?.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'the site name could not be found.';
  if (code === 'ECONNREFUSED') return 'the site refused the connection.';
  if (code) return `network error (${code}).`;
  return String(err?.message ?? e).slice(0, 200);
}

export async function fetchPage(url: URL, fetchImpl: FetchLike = fetch): Promise<{ html: string; finalUrl: string }> {
  let res: Response;
  try {
    res = await fetchImpl(url.toString(), {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'Accept-Language': 'en' },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new KitchenError(502, `Could not fetch the page: ${fetchReason(e)}`);
  }
  if (!res.ok) throw new KitchenError(502, `Could not fetch the page: the site answered ${res.status}${res.status === 403 ? ' (it blocks automated readers)' : ''}.`);
  const type = (res.headers.get('content-type') ?? '').toLowerCase();
  if (type && !/html|xml|text\/plain/.test(type)) throw new KitchenError(422, `That link is not a web page (it is ${type.split(';')[0]}).`);
  const body = await readCapped(res, PAGE_MAX, 'page');
  return { html: body.toString('utf8'), finalUrl: res.url || url.toString() };
}

/** og:image / twitter:image of a page, absolute. */
export function pageImage(html: string, base: string): string | null {
  const m = /<meta\b[^>]*(?:property|name)\s*=\s*["'](?:og:image|twitter:image)(?::url)?["'][^>]*>/i.exec(html);
  const c = m && /content\s*=\s*["']([^"']+)["']/i.exec(m[0]);
  if (!c) return null;
  try { return new URL(decodeEntities(c[1]!), base).toString(); } catch { return null; }
}

export interface ImportResult { draft: Draft; via: 'json-ld' | 'claude' | 'claude-vision'; warnings: string[] }

export async function importFromUrl(rawUrl: unknown, deps: { llm: RecipeLlm | null; fetch?: FetchLike }): Promise<ImportResult> {
  const url = checkUrl(rawUrl);
  const { html, finalUrl } = await fetchPage(url, deps.fetch);
  return importFromHtml(html, finalUrl, url, deps);
}

/** A fetched page (plain or by a real browser) → draft: JSON-LD first, then Claude on the text. */
export async function importFromHtml(html: string, finalUrl: string, url: URL, deps: { llm: RecipeLlm | null }): Promise<ImportResult> {
  const ld = extractJsonLdRecipe(html, url.toString());
  if (ld) {
    if (ld.image_url) { try { ld.image_url = new URL(ld.image_url, finalUrl).toString(); } catch { ld.image_url = null; } }
    ld.image_url ??= pageImage(html, finalUrl);
    const warnings = ld.steps.length ? [] : ['The page listed no steps; add them before saving.'];
    return { draft: ld, via: 'json-ld', warnings };
  }
  if (!deps.llm) {
    throw new KitchenError(503, 'This page has no recipe data and the Claude key (ANTHROPIC_API_KEY) is not set, so it cannot be read.');
  }
  const text = htmlToText(html);
  if (text.replace(/\s+/g, ' ').length < 200) {
    throw new KitchenError(422, 'No recipe found on that page: it has almost no text (it may need JavaScript or a login).');
  }
  const obj = await deps.llm({ kind: 'text', text, url: url.toString() });
  const draft = draftFromModel(obj, { source_url: url.toString(), source_type: 'url', image_url: pageImage(html, finalUrl) });
  return { draft, via: 'claude', warnings: ['Read by Claude from the page text: check the quantities before saving.'] };
}

/** A photo for vision: upright, at most 1568 px, JPEG. */
export async function visionJpeg(buf: Buffer): Promise<string> {
  try {
    const out = await sharp(buf).rotate().resize({ width: 1568, height: 1568, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
    return out.toString('base64');
  } catch {
    throw new KitchenError(400, 'That file could not be read as an image (use JPEG, PNG or WebP).');
  }
}

export async function importFromPhoto(buf: Buffer, deps: { llm: RecipeLlm | null }): Promise<ImportResult> {
  if (!deps.llm) throw new KitchenError(503, 'Photo import needs the Claude key (ANTHROPIC_API_KEY), which is not set.');
  if (!buf.length) throw new KitchenError(400, 'Send the photo as the request body.');
  const data = await visionJpeg(buf);
  const obj = await deps.llm({ kind: 'image', data, media_type: 'image/jpeg' });
  const draft = draftFromModel(obj, { source_url: null, source_type: 'photo' });
  return { draft, via: 'claude-vision', warnings: ['Read by Claude from the photo: check the quantities before saving.'] };
}

/* --------------------------------------------------------------- photos */

/** Store a recipe photo (upright, ≤1600 px JPEG) and return its file name. */
export async function storePhoto(dir: string, recipeId: number, buf: Buffer): Promise<string> {
  let out: Buffer;
  try {
    out = await sharp(buf).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
  } catch {
    throw new KitchenError(400, 'That file could not be read as an image (use JPEG, PNG or WebP).');
  }
  const file = `${recipeId}-${randomBytes(6).toString('hex')}.jpg`;
  writeFileSync(join(dir, file), out);
  return file;
}

/**
 * Turn a stored photo by 90/180/270 degrees (for a picture whose pixels are sideways
 * and carry no EXIF to say so). Writes a new file, never edits the old one, and keeps
 * the old file under `originals/` so nothing is lost. Returns the new file name.
 */
export async function rotateStoredPhoto(dir: string, recipeId: number, file: string, deg: number): Promise<string> {
  if (![90, 180, 270].includes(deg)) throw new KitchenError(400, 'deg must be 90, 180 or 270.');
  if (!/^[\w-]+\.jpg$/.test(file)) throw new KitchenError(404, 'No such photo.');
  let out: Buffer;
  try {
    out = await sharp(join(dir, file)).rotate().rotate(deg).jpeg({ quality: 88 }).toBuffer();
  } catch {
    throw new KitchenError(422, 'The photo file could not be read.');
  }
  mkdirSync(join(dir, 'originals'), { recursive: true });
  try { copyFileSync(join(dir, file), join(dir, 'originals', file)); } catch { /* keep going: the new file is what matters */ }
  const next = `${recipeId}-${randomBytes(6).toString('hex')}.jpg`;
  writeFileSync(join(dir, next), out);
  return next;
}

/** Download an imported recipe's picture. Throws a KitchenError with the reason. */
export async function fetchImage(rawUrl: string, fetchImpl: FetchLike = fetch): Promise<Buffer> {
  const url = checkUrl(rawUrl);
  let res: Response;
  try {
    res = await fetchImpl(url.toString(), { headers: { 'User-Agent': UA, Accept: 'image/*' }, redirect: 'follow', signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new KitchenError(502, `Could not fetch the picture: ${fetchReason(e)}`);
  }
  if (!res.ok) throw new KitchenError(502, `Could not fetch the picture: the site answered ${res.status}.`);
  return readCapped(res, IMAGE_MAX, 'picture');
}
