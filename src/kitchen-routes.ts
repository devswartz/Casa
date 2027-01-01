import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createWriteStream } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { CATEGORIES, Kitchen, KitchenError, cleanRecipe, isIsoDate, mondayOf, parseListLine, formatQty, type RecipeInput } from './kitchen.js';
import { fetchImage, importFromPhoto, importFromUrl, rotateStoredPhoto, storePhoto, type FetchLike, type RecipeLlm } from './kitchen-import.js';
import { NEEDS_PREFIX, NEEDS_TAG, CrumbError, DomainGate, RebuildFailed, compareDrafts, contentHash, croutonKey, ensureDir, knownRecipes, extractCrumbs, parseCrumb, rebuildOne, readPhotoRecipe, reviewStage, stageFiles, stageId, sweepStages, type CleanupLlm, type ClassifyLlm } from './kitchen-crouton.js';
import { FILE_MAX, fileForm, importFromFile } from './kitchen-file.js';
import type { KitchenCatalog } from './kitchen-catalog.js';
import { ImportFailed, duplicateReason, findDuplicates, formFields, importFromText, importLink, recipeRows, shareRedirect, suggestTitle, withDeadline, type BrowserFetch, type SocialReader } from './kitchen-add.js';
import { mergeMissing } from './kitchen-crouton.js';
import { recipePdf } from './kitchen-pdf.js';
import { registerCatalogRoutes, type CatalogRouteDeps } from './kitchen-catalog-routes.js';

const UPLOAD_MAX = 12 * 1024 * 1024;
const CROUTON_UPLOAD_MAX = 300 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'application/octet-stream'];

/**
 * The Kitchen API (docs/kitchen.md). One shared household set: anybody the
 * surface lets in reads and writes everything; the caller is recorded as
 * "added by" and owns only their favourites. A closed surface is a 404.
 */
export function registerKitchenRoutes(app: FastifyInstance, deps: {
  kitchen: Kitchen;
  audit: Audit;
  surfaceAllowed: (role: string) => boolean;
  /** The Claude reader, or null when ANTHROPIC_API_KEY is unset (import then explains). */
  llm: () => RecipeLlm | null;
  fetch?: FetchLike;
  /** The catalogue (items, stores, prices, rich list rows); absent = the plain list of before. */
  catalog?: KitchenCatalog;
  /** After list changes: ask Claude about unmatched rows, nudge the Alexa mirror. */
  after?: { added: (ids: number[]) => void; changed: () => void };
  /** The Alexa mirror (null when no Alexa list is configured). */
  mirror?: CatalogRouteDeps['mirror'];
  /** Ask Claude about unmatched rows now; null when there is no key. */
  normalize?: CatalogRouteDeps['normalize'];
  /** Crouton "Rebuild" (docs/kitchen.md): the metered Claude readers, the day's token budget, politeness gap, parallelism. Absent = no rebuild. */
  rebuild?: { llm: RecipeLlm | null; cleanup: CleanupLlm | null; classify?: ClassifyLlm | null; budget: () => boolean; gapMs?: number; concurrency?: number };
  /** Add recipe fallbacks (docs/kitchen.md "Adding a recipe"): a real browser, a social caption reader, yt-dlp. Absent/null = not set up (the reasons say so). */
  add?: { browser?: BrowserFetch | null; post?: SocialReader; video?: SocialReader | null };
}): void {
  const { kitchen, audit } = deps;
  const who = (req: FastifyRequest) => (req as any).principal as Principal;
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not_found' });
  const log = (p: Principal, method: string, target: string, params?: Record<string, unknown>) => audit.log({
    user: p.user, role: p.role, device: p.device, source: 'ui', method, target, params, decision: 'allow', reason: 'kitchen',
  });
  const idOf = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

  /** Gate + KitchenError → its status and reason. */
  const guard = <T>(fn: (req: FastifyRequest & { body: any; params: any; query: any }, reply: FastifyReply, p: Principal) => Promise<T>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const p = who(req);
      if (!p || !deps.surfaceAllowed(p.role)) return notFound(reply);
      try {
        return await fn(req as any, reply, p);
      } catch (e) {
        if (e instanceof ImportFailed) return reply.code(e.status).send({ error: e.message, attempts: e.attempts, manual: ['text', 'photo'] });
        if (e instanceof KitchenError) return reply.code(e.status).send({ error: e.message });
        throw e;
      }
    };

  /* ---------------------------------------------------------- recipes */

  app.get('/api/v1/kitchen/recipes', guard(async (req, _reply, p) => {
    const q = req.query ?? {};
    return { recipes: kitchen.listRecipes(p.user, { q: q.q, tag: q.tag, fav: q.fav === '1' || q.fav === 'true' }, deps.catalog?.keysOf), tags: kitchen.tags() };
  }));

  app.get('/api/v1/kitchen/recipes/:id', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const r = id && kitchen.getRecipe(id, p.user);
    return r ? { recipe: r } : notFound(reply);
  }));

  /** Which of its ingredients are already on the shopping list (the picker's "On your list"). */
  app.get('/api/v1/kitchen/recipes/:id/on-list', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const on = id ? kitchen.onList(id, p.user, deps.catalog?.keysOf) : null;
    if (!on) return notFound(reply);
    const store = new Map((deps.catalog?.stores() ?? []).map((s) => [s.id, s.name]));
    return { on_list: on.map((o) => ({ ...o, rows: o.rows.map(({ store_id, ...r }) => ({ ...r, store: (store_id && store.get(store_id)) || null })) })) };
  }));

  /** The recipe as a PDF file to send (the page's Share), at `servings` if given. What it had to leave out is in X-Casa-Left-Out. */
  app.get('/api/v1/kitchen/recipes/:id/pdf', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const r = id && kitchen.getRecipe(id, p.user);
    if (!r) return notFound(reply);
    const servings = req.query?.servings === undefined ? null : Number(req.query.servings);
    if (servings !== null && !(servings > 0 && servings <= 10_000)) return reply.code(400).send({ error: 'servings must be a number above 0.' });
    const photo = r.photo ? await readFile(join(kitchen.photosDir, r.photo)).catch((e) => e as Error) : null;
    const out = await recipePdf(r, { servings, photo });
    return reply.header('Content-Type', 'application/pdf').header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', `attachment; filename="recipe.pdf"; filename*=UTF-8''${encodeURIComponent(out.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`)
      .header('X-Casa-Left-Out', out.leftOut.join(',')).send(out.pdf);
  }));

  /** Save the draft's picture (imports): best effort, the reason goes back as a warning. */
  const attachImage = async (id: number, imageUrl: unknown, p: Principal): Promise<string[]> => {
    if (typeof imageUrl !== 'string' || !imageUrl) return [];
    try {
      const buf = await fetchImage(imageUrl, deps.fetch);
      kitchen.setPhoto(id, await storePhoto(kitchen.photosDir, id, buf), p.user);
      return [];
    } catch (e) {
      return [`Saved without the picture: ${e instanceof KitchenError ? e.message : String((e as Error)?.message ?? e)}`];
    }
  };

  /** Recipes a new one would repeat, and a free "Title (2)". */
  const dupes = (title: unknown, url: unknown) => {
    if (typeof title !== 'string' || !title.trim()) return { duplicates: [], suggested_title: null };
    const rows = recipeRows(kitchen.db);
    const duplicates = findDuplicates(rows, title, typeof url === 'string' ? url : null);
    return { duplicates, suggested_title: duplicates.length ? suggestTitle(title.trim(), rows.map((r) => r.title)) : null };
  };

  app.post('/api/v1/kitchen/recipes', guard(async (req, reply, p) => {
    const b = req.body ?? {};
    // The Add flow asks first (on_duplicate "ask"); "allow" or no flag saves as before.
    if (b.on_duplicate === 'ask') {
      const d = dupes(b.title, b.source_url);
      if (d.duplicates.length) return reply.code(409).send({ error: duplicateReason(d.duplicates[0]!), ...d });
    }
    const id = kitchen.createRecipe(b, p.user);
    const warnings = await attachImage(id, b.image_url, p);
    log(p, 'POST /api/v1/kitchen/recipes', String(id), { title: b.title });
    return reply.code(201).send({ recipe: kitchen.getRecipe(id, p.user), warnings });
  }));

  app.put('/api/v1/kitchen/recipes/:id', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    if (!id || !kitchen.updateRecipe(id, req.body ?? {}, p.user)) return notFound(reply);
    log(p, 'PUT /api/v1/kitchen/recipes/:id', String(id));
    return { recipe: kitchen.getRecipe(id, p.user) };
  }));

  app.delete('/api/v1/kitchen/recipes/:id', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const title = id ? kitchen.getRecipe(id, p.user)?.title : null;
    if (!id || !kitchen.deleteRecipe(id)) return notFound(reply);
    log(p, 'DELETE /api/v1/kitchen/recipes/:id', String(id), { title });
    return { ok: true };
  }));

  app.put('/api/v1/kitchen/recipes/:id/favourite', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const on = req.body?.on;
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
    if (!id || !kitchen.setFavourite(p.user, id, on)) return notFound(reply);
    return { fav: on };
  }));

  app.delete('/api/v1/kitchen/recipes/:id/photo', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    if (!id || !kitchen.setPhoto(id, null, p.user)) return notFound(reply);
    log(p, 'DELETE /api/v1/kitchen/recipes/:id/photo', String(id));
    return { recipe: kitchen.getRecipe(id, p.user) };
  }));

  /** Turn a sideways photo (its pixels, not EXIF, are wrong). The old file is kept in photos/originals. */
  app.post('/api/v1/kitchen/recipes/:id/photo/rotate', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const r = id && kitchen.getRecipe(id, p.user);
    if (!r) return notFound(reply);
    if (!r.photo) return reply.code(404).send({ error: 'This recipe has no photo.' });
    const deg = Number((req.body as any)?.deg);
    kitchen.setPhoto(id, await rotateStoredPhoto(kitchen.photosDir, id, r.photo, deg), p.user);
    log(p, 'POST /api/v1/kitchen/recipes/:id/photo/rotate', String(id), { deg });
    return { recipe: kitchen.getRecipe(id, p.user) };
  }));

  app.get('/api/v1/kitchen/photos/:file', guard(async (req, reply) => {
    const file = String(req.params.file ?? '');
    if (!/^[\w-]+\.jpg$/.test(file)) return notFound(reply);
    let buf: Buffer;
    try { buf = await readFile(join(kitchen.photosDir, file)); } catch { return notFound(reply); }
    // The name changes whenever the photo does, so it can be cached for good.
    return reply.header('Content-Type', 'image/jpeg').header('Cache-Control', 'private, max-age=31536000, immutable').send(buf);
  }));

  /* ------------------------------------------- raw image bodies (scoped) */

  app.register(async (sub) => {
    sub.addContentTypeParser(IMAGE_TYPES, { parseAs: 'buffer', bodyLimit: UPLOAD_MAX }, (_req, body, done) => done(null, body));

    sub.put('/api/v1/kitchen/recipes/:id/photo', { bodyLimit: UPLOAD_MAX }, guard(async (req, reply, p) => {
      const id = idOf(req.params.id);
      if (!id || !kitchen.getRecipe(id, p.user)) return notFound(reply);
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) return reply.code(400).send({ error: 'Send the photo as the request body (JPEG, PNG or WebP).' });
      kitchen.setPhoto(id, await storePhoto(kitchen.photosDir, id, buf), p.user);
      log(p, 'PUT /api/v1/kitchen/recipes/:id/photo', String(id), { bytes: buf.length });
      return { recipe: kitchen.getRecipe(id, p.user) };
    }));

    sub.post('/api/v1/kitchen/import/photo', { bodyLimit: UPLOAD_MAX }, guard(async (req, reply, p) => {
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) return reply.code(400).send({ error: 'Send the photo as the request body (JPEG, PNG or WebP).' });
      const llm = deps.llm();
      const out = await importFromPhoto(buf, { llm: llm && withDeadline(llm) });
      // A screenshot of a page that refused the reader keeps its link (?url=).
      const src = typeof req.query?.url === 'string' && /^https?:\/\//i.test(req.query.url) ? req.query.url.slice(0, 2000) : null;
      if (src) { out.draft.source_url = src; out.draft.source_type = 'url'; }
      log(p, 'POST /api/v1/kitchen/import/photo', out.draft.title, { via: out.via });
      return { ...out, ...dupes(out.draft.title, out.draft.source_url) };
    }));
  });

  /** The Add recipe form with a file: multipart `file` (photo, PDF or text) plus the typed `text` and `url`. */
  app.register(async (sub) => {
    // Room for the form around the largest file; a bigger body gets the same plain reason.
    const bodyLimit = FILE_MAX + 3 * 1024 * 1024;
    sub.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit }, (_req, body, done) => done(null, body));
    sub.setErrorHandler((e: any, _req, reply) => (e?.statusCode === 413 ? reply.code(413).send({ error: `That file is too large (over ${FILE_MAX / 1048576} MB).` }) : reply.send(e)));
    sub.post('/api/v1/kitchen/import/file', { bodyLimit }, guard(async (req, _reply, p) => {
      if (!Buffer.isBuffer(req.body)) throw new KitchenError(400, 'Choose a photo or file first.');
      const f = await fileForm(req.body, String(req.headers['content-type'] ?? ''));
      const { kind, ...out } = await importFromFile(f.file, { llm: deps.llm(), text: f.text, url: f.url });
      log(p, 'POST /api/v1/kitchen/import/file', out.draft.title, { via: out.via, kind, bytes: f.file.length });
      return { ...out, ...dupes(out.draft.title, out.draft.source_url) };
    }));
  });

  /** A link through the fallback chain (page, real browser; caption, video). Failure = every reason + the manual ways in. */
  app.post('/api/v1/kitchen/import/url', guard(async (req, _reply, p) => {
    const target = String(req.body?.url ?? '').slice(0, 300);
    try {
      const out = await importLink(req.body?.url, { llm: deps.llm(), fetch: deps.fetch, browser: deps.add?.browser ?? null, post: deps.add?.post, video: deps.add?.video ?? null });
      log(p, 'POST /api/v1/kitchen/import/url', target, { via: out.via, attempts: out.attempts.length });
      return { ...out, ...dupes(out.draft.title, out.draft.source_url) };
    } catch (e) {
      if (e instanceof ImportFailed) log(p, 'POST /api/v1/kitchen/import/url', target, { failed: e.attempts.map((a) => a.step) });
      throw e;
    }
  }));

  /** Pasted text (or page source) → draft; `url` keeps the link it came from. */
  app.post('/api/v1/kitchen/import/text', { bodyLimit: 2 * 1024 * 1024 }, guard(async (req, _reply, p) => {
    const out = await importFromText(req.body?.text, { llm: deps.llm(), url: req.body?.url });
    log(p, 'POST /api/v1/kitchen/import/text', out.draft.title, { via: out.via, chars: String(req.body?.text ?? '').length });
    return { ...out, ...dupes(out.draft.title, out.draft.source_url) };
  }));

  /**
   * Fill only the empty parts of an existing recipe from a draft (ingredients, steps,
   * servings, times, description, source link, picture); text it has is never replaced.
   * For a "needs recipe" one the flag and its note line go.
   */
  app.post('/api/v1/kitchen/recipes/:id/fill', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const r = id ? kitchen.getRecipe(id, p.user) : null;
    if (!id || !r) return notFound(reply);
    const d = req.body?.draft;
    if (!d || typeof d !== 'object') return reply.code(400).send({ error: 'Send the draft to fill from.' });
    const read = cleanRecipe({ ...d, title: d.title || r.title }) as any;
    const m = mergeMissing(r as any, { ...read, image_url: null });
    const src = r.source_url ?? read.source_url ?? null;
    const changed = m.filled.length || (!r.source_url && src) || ['description', 'servings', 'prep_min', 'cook_min', 'total_min', 'yield_text'].some((k) => (r as any)[k] == null && (m.draft as any)[k] != null);
    if (!changed && (r.photo || !d.image_url)) return reply.code(409).send({ error: 'It already has everything this draft has; nothing was changed.' });
    // Complete now (ingredients and steps): a "needs recipe" flag and its note line go.
    const u = m.draft.ingredients.length && m.draft.steps.length ? unflag(r) : { tags: r.tags, notes: r.notes };
    kitchen.updateRecipe(id, { ...m.draft, source_url: src, source_type: src ? 'url' : r.source_type, tags: u.tags, notes: u.notes } as RecipeInput, p.user);
    const warnings = r.photo ? [] : await attachImage(id, d.image_url, p);
    log(p, 'POST /api/v1/kitchen/recipes/:id/fill', String(id), { filled: m.filled });
    return { filled: m.filled, recipe: kitchen.getRecipe(id, p.user), warnings };
  }));

  /* ----------------------------------------- Crouton import (docs/kitchen.md) */

  const stageRoot = join(dirname(kitchen.photosDir), 'import');
  const committing = new Set<string>();
  // What is already in the Kitchen; content is hashed only for recipes with no link (the ones a title cannot tell apart).
  const existingKeys = () => knownRecipes(
    kitchen.recipeSources().map((r) => ({ ...r, hash: r.source_url ? null : contentHash(kitchen.recipeContent(r.id)) })),
    kitchen.croutonMarks());
  const rbCfg = deps.rebuild;
  const gate = new DomainGate(rbCfg?.gapMs ?? 3000);
  const jobs = new Map<string, { queue: string[]; running: Set<string> }>();
  const rbPath = (dir: string, f: string) => join(dir, `${f}.rebuild.json`);
  const readRb = async (dir: string, f: string): Promise<any | null> => { try { return JSON.parse(await readFile(rbPath(dir, f), 'utf8')); } catch { return null; } };
  const fileOf = (v: unknown) => (typeof v === 'string' && /^c\d+\.crumb$/.test(v) ? v : null);
  const rbState = (session: string, f: string, saved: any) => {
    const j = jobs.get(session);
    return j?.running.has(f) ? 'running' : j?.queue.includes(f) ? 'queued' : (saved?.state ?? null);
  };
  const rbBrief = (session: string, f: string, saved: any) => saved || jobs.get(session)?.running.has(f) || jobs.get(session)?.queue.includes(f)
    ? { state: rbState(session, f, saved), via: saved?.via ?? null, error: saved?.error ?? null, flags: saved?.cmp?.flags ?? [], filled: saved?.filled ?? [], sane: !!saved?.cmp?.sane, cached: !!saved?.cached, image: saved?.image ?? null }
    : null;

  /** The picture classifier, cached by picture (null without Claude). */
  const cachedClassify = () => rbCfg?.classify
    ? async (small: string, original: string) => {
      const ck = `cls:v1:${createHash('sha256').update(original).digest('hex')}`;
      const hit = kitchen.cacheGet(ck);
      if (hit) return hit;
      const ans = await rbCfg!.classify!(small);
      kitchen.cachePut(ck, ans);
      return ans;
    } : null;
  const photoDeps = () => ({ llm: rbCfg?.llm ?? null, classify: cachedClassify(), budget: rbCfg?.budget ?? (() => true), cache: { get: (k: string) => kitchen.cacheGet(k), put: (k: string, v: unknown) => kitchen.cachePut(k, v) } });
  /** A recipe saved without its text: tagged, and the first line of the notes says why. */
  const flagNeeds = (input: RecipeInput, reason: string): RecipeInput => ({
    ...input, tags: [...new Set([...((input.tags as string[]) ?? []), NEEDS_TAG])],
    notes: `${NEEDS_PREFIX}${reason}${input.notes ? `\n\n${input.notes}` : ''}`.slice(0, 4000),
  });
  const unflag = (r: { tags: string[]; notes: string | null }) => ({
    tags: r.tags.filter((t) => t !== NEEDS_TAG),
    notes: (r.notes ?? '').replace(new RegExp(`^${NEEDS_PREFIX}.*(\\n\\n|$)`), '').trim() || null,
  });

  /** Rebuild one staged recipe and save the outcome beside it (cached by content, so repeats are free). */
  const rebuildFile = async (session: string, f: string) => {
    const dir = join(stageRoot, session);
    try {
      const raw = await readFile(join(dir, f));
      const parsed = parseCrumb(JSON.parse(raw.toString('utf8')));
      const key = `v1:${createHash('sha256').update(raw).digest('hex')}`;
      let res = kitchen.cacheGet(key) as any;
      const cached = !!res;
      if (!res) {
        const classify = cachedClassify();
        const r = await rebuildOne(parsed, { llm: rbCfg!.llm, cleanup: rbCfg!.cleanup, classify, fetch: deps.fetch, budget: rbCfg!.budget, gate });
        res = { via: r.via, draft: r.draft, warnings: r.warnings, attempts: r.attempts, image: r.image, filled: r.filled ?? [] };
        kitchen.cachePut(key, res);
      }
      const cmp = compareDrafts(parsed.recipe, res.draft, res.via);
      await writeFile(rbPath(dir, f), JSON.stringify({ state: 'done', ...res, cmp, cached }));
    } catch (e) {
      const attempts = e instanceof RebuildFailed ? e.attempts : [];
      await writeFile(rbPath(dir, f), JSON.stringify({ state: 'failed', error: e instanceof Error ? e.message.slice(0, 400) : String(e), attempts, image: e instanceof RebuildFailed ? e.image : null })).catch(() => {});
    }
  };
  const kick = (session: string) => {
    const j = jobs.get(session);
    if (!j) return;
    while (j.running.size < (rbCfg?.concurrency ?? 4) && j.queue.length) {
      const f = j.queue.shift()!;
      j.running.add(f);
      void rebuildFile(session, f).finally(() => { j.running.delete(f); if (!j.queue.length && !j.running.size) jobs.delete(session); else kick(session); });
    }
  };
  const summarise = (items: Awaited<ReturnType<typeof reviewStage>>) => {
    const n = (s: string) => items.filter((i) => i.status === s).length;
    return {
      recipes: items.length - n('failed'), new: n('new'), existing: n('existing'), duplicate: n('duplicate'), failed: n('failed'),
      with_photo: items.filter((i) => i.status === 'new' && i.has_photo).length,
      from_photo: items.filter((i) => i.status === 'new' && i.photo_fill.length).length,
    };
  };
  const previewOf = async (session: string) => {
    const dir = join(stageRoot, session);
    const items = await reviewStage(dir, existingKeys());
    const shown = await Promise.all(items.slice(0, 500).map(async ({ file, title, status, reason, warnings, photo_fill }) => ({
      file, title, status, reason, warnings, photo_fill, rebuild: rbBrief(session, file, await readRb(dir, file)),
    })));
    return { session, files: items.length, summary: summarise(items), items: shown, rebuild_available: !!rbCfg };
  };

  app.register(async (sub) => {
    // The body is streamed to disk, never buffered (a Crouton export is ~70 MB).
    sub.addContentTypeParser(['application/zip', 'application/x-zip-compressed', 'application/octet-stream'], (_req, payload, done) => done(null, payload));

    sub.post('/api/v1/kitchen/import/crouton', { bodyLimit: CROUTON_UPLOAD_MAX }, guard(async (req, reply, p) => {
      const session = req.query?.session === undefined ? randomBytes(12).toString('hex') : stageId(req.query.session);
      if (!session) return reply.code(400).send({ error: 'Unknown import session.' });
      const dir = join(stageRoot, session);
      await ensureDir(dir);
      void sweepStages(stageRoot);
      const tmp = join(dir, `upload-${randomBytes(4).toString('hex')}.tmp`);
      let size = 0;
      try {
        await pipeline(req.raw, new Transform({
          transform(chunk, _e, cb) { size += chunk.length; size > CROUTON_UPLOAD_MAX ? cb(new CrumbError('The upload is larger than 300 MB.')) : cb(null, chunk); },
        }), createWriteStream(tmp));
        if (!size) throw new CrumbError('Send the Crouton export (.zip) or a .crumb file as the request body.');
        const fh = await open(tmp, 'r');
        const head = Buffer.alloc(4);
        await fh.read(head, 0, 4, 0);
        await fh.close();
        const have = (await stageFiles(dir)).length;
        if (head.toString('latin1') === 'PK\u0003\u0004' || head.toString('latin1') === 'PK\u0005\u0006') {
          const r = await extractCrumbs(tmp, dir, have);
          if (!r.files) throw new CrumbError('That zip has no .crumb recipes in it.');
        } else {
          const file = join(dir, `c${have + 1}.crumb`);
          await rename(tmp, file);
          await writeFile(`${file}.name`, String(req.query?.name ?? 'recipe.crumb').slice(0, 200));
        }
      } catch (e) {
        await rm(tmp, { force: true });
        if (!(await stageFiles(dir)).length) await rm(dir, { recursive: true, force: true });
        if (e instanceof CrumbError) return reply.code(400).send({ error: e.message });
        throw e;
      }
      await rm(tmp, { force: true });
      const out = await previewOf(session);
      log(p, 'POST /api/v1/kitchen/import/crouton', session, { bytes: size, ...out.summary });
      return out;
    }));
  });

  app.get('/api/v1/kitchen/import/crouton/:session', guard(async (req, reply) => {
    const s = stageId(req.params.session);
    if (!s || !(await stageFiles(join(stageRoot, s)).catch(() => [])).length) return notFound(reply);
    return previewOf(s);
  }));

  app.delete('/api/v1/kitchen/import/crouton/:session', guard(async (req, reply) => {
    const s = stageId(req.params.session);
    if (!s) return notFound(reply);
    await rm(join(stageRoot, s), { recursive: true, force: true });
    return { ok: true };
  }));

  const rebuildProgress = async (session: string) => {
    const dir = join(stageRoot, session);
    const items: Array<Record<string, unknown>> = [];
    for (const f of await stageFiles(dir)) { const b = rbBrief(session, f, await readRb(dir, f)); if (b) items.push({ file: f, ...b }); }
    const n = (st: string) => items.filter((i) => i.state === st).length;
    return { progress: { total: items.length, done: n('done'), failed: n('failed'), running: n('running'), queued: n('queued') }, items };
  };

  /** Start rebuilding (all new recipes, or `files`); 4 at a time in the background. Poll GET for progress. */
  app.post('/api/v1/kitchen/import/crouton/:session/rebuild', guard(async (req, reply, p) => {
    const s = stageId(req.params.session);
    const dir = s ? join(stageRoot, s) : '';
    if (!s || !(await stageFiles(dir).catch(() => [])).length) return notFound(reply);
    if (!rbCfg) return reply.code(503).send({ error: 'Rebuild is not available on this server.' });
    const b = req.body ?? {};
    let want: string[];
    if (Array.isArray(b.files)) want = b.files.map(fileOf).filter((x: string | null): x is string => !!x);
    else want = (await reviewStage(dir, existingKeys())).filter((i) => i.status === 'new').map((i) => i.file);
    const job = jobs.get(s) ?? { queue: [], running: new Set<string>() };
    let queued = 0;
    for (const f of want) {
      if (job.running.has(f) || job.queue.includes(f)) continue;
      const saved = await readRb(dir, f);
      if (saved?.state === 'done' && !b.force) continue;
      await rm(rbPath(dir, f), { force: true });
      job.queue.push(f); queued++;
    }
    if (queued) { jobs.set(s, job); kick(s); }
    log(p, 'POST /api/v1/kitchen/import/crouton/:session/rebuild', s, { queued });
    return { queued, ...(await rebuildProgress(s)) };
  }));

  app.get('/api/v1/kitchen/import/crouton/:session/rebuild', guard(async (req, reply) => {
    const s = stageId(req.params.session);
    if (!s || !(await stageFiles(join(stageRoot, s)).catch(() => [])).length) return notFound(reply);
    return rebuildProgress(s);
  }));

  /** Both versions of one recipe for the side-by-side view. */
  app.get('/api/v1/kitchen/import/crouton/:session/item/:file', guard(async (req, reply) => {
    const s = stageId(req.params.session), f = fileOf(req.params.file);
    if (!s || !f) return notFound(reply);
    const dir = join(stageRoot, s);
    let parsed;
    try { parsed = parseCrumb(JSON.parse(await readFile(join(dir, f), 'utf8'))); } catch { return notFound(reply); }
    const saved = await readRb(dir, f);
    return { file: f, original: parsed.recipe, has_photo: !!parsed.photo_b64, missing: parsed.photo_b64 ? parsed.missing : [], filled: saved?.filled ?? [], rebuilt: saved?.state === 'done' ? saved.draft : null, rebuild: rbBrief(s, f, saved), warnings: saved?.warnings ?? [], attempts: saved?.attempts ?? [], image: saved?.image ?? null };
  }));

  /** Import what is new. Safe to repeat: the same title + source is never added twice. */
  app.post('/api/v1/kitchen/import/crouton/:session/commit', guard(async (req, reply, p) => {
    const s = stageId(req.params.session);
    const dir = s ? join(stageRoot, s) : '';
    if (!s || !(await stageFiles(dir).catch(() => [])).length) return notFound(reply);
    if (committing.has(s)) return reply.code(409).send({ error: 'That import is already running.' });
    if (jobs.has(s)) return reply.code(409).send({ error: 'The rebuild is still running: wait for it to finish (or import after).' });
    committing.add(s);
    try {
      const items = await reviewStage(dir, existingKeys(), true);
      const imported: Array<{ id: number; title: string }> = [];
      let rebuiltCount = 0;
      const failed: Array<{ title: string; reason: string }> = items.filter((i) => i.status === 'failed').map((i) => ({ title: i.title, reason: i.reason ?? 'unreadable' }));
      const warnings: string[] = [];
      for (const it of items) {
        if (it.status !== 'new' || !it.parsed) continue;
        let id: number;
        const rb = await readRb(dir, it.file);
        const choice = req.body?.choices?.[it.file] ?? (req.body?.accept_sane && rb?.state === 'done' && rb.cmp?.sane ? 'rebuilt' : 'original');
        let input: RecipeInput = it.parsed.recipe;
        let remotePhoto: string | null = null;
        const fillable = it.photo_fill.length > 0;
        if (choice === 'rebuilt') {
          if (rb?.state !== 'done') { failed.push({ title: it.title, reason: 'There is no rebuilt version of this recipe.' }); continue; }
          const d = rb.draft, o = it.parsed.recipe;
          input = { ...d, source_url: d.source_url ?? o.source_url, notes: [d.notes, o.notes].filter(Boolean).join('\n\n') || null, tags: [...new Set([...(d.tags ?? []), ...(o.tags as string[] ?? [])])] };
          // A picture of the recipe text is a source, never the recipe's picture (but a recipe the export had no text for keeps it).
          const textPic = rb.image?.type === 'recipe_text' && !fillable;
          if (textPic) it.parsed.photo_b64 = null;
          if (!it.parsed.photo_b64) remotePhoto = d.image_url ?? null;
          if (fillable && !(d.ingredients?.length && d.steps?.length)) input = flagNeeds(input, 'the rebuilt version is still missing ingredients or steps.');
        } else if (fillable) {
          // No text in the export, but a picture: read it (and say so when it cannot be, never refuse).
          let why: string | null = null;
          if (choice === 'original' && req.body?.choices?.[it.file] === 'original') why = 'you chose the Crouton original, which has no recipe text.';
          else {
            const rd = await readPhotoRecipe(it.parsed.photo_b64!, it.parsed.recipe, photoDeps());
            if (rd.state === 'filled') { input = { ...rd.draft }; warnings.push(`${it.title}: ${rd.filled.join(' and ')} read from the photo; check the quantities.`); }
            else why = rd.reason;
          }
          if (why) { input = flagNeeds(input, why); warnings.push(`${it.title}: saved as "${NEEDS_TAG}" (${why}) Open it and press Read the photo again to retry.`); }
        }
        try { id = kitchen.createRecipe(input, p.user); kitchen.markCrouton(croutonKey(it.parsed), id); if (choice === 'rebuilt') rebuiltCount++; } catch (e) {
          failed.push({ title: it.title, reason: e instanceof KitchenError ? e.message : String((e as Error)?.message ?? e).slice(0, 200) });
          continue;
        }
        imported.push({ id, title: it.title });
        for (const w of it.warnings) warnings.push(`${it.title}: ${w}`);
        if (remotePhoto) warnings.push(...(await attachImage(id, remotePhoto, p)).map((w) => `${it.title}: ${w}`));
        if (it.parsed.photo_b64) {
          try { kitchen.setPhoto(id, await storePhoto(kitchen.photosDir, id, Buffer.from(it.parsed.photo_b64, 'base64')), p.user); } catch (e) {
            warnings.push(`${it.title}: saved without the picture (${e instanceof KitchenError ? e.message : String((e as Error)?.message ?? e).slice(0, 100)})`);
          }
        }
      }
      // Kept for a retry only when something failed to save; a clean run clears it.
      if (!failed.length) await rm(dir, { recursive: true, force: true });
      const out = { imported: imported.length, rebuilt: rebuiltCount, existing: items.filter((i) => i.status === 'existing').length, duplicate: items.filter((i) => i.status === 'duplicate').length, failed, warnings, ids: imported.map((i) => i.id) };
      log(p, 'POST /api/v1/kitchen/import/crouton/:session/commit', s, { imported: out.imported, existing: out.existing, duplicate: out.duplicate, failed: failed.length });
      return out;
    } finally { committing.delete(s); }
  }));

  /**
   * "Read the photo again": for a recipe saved without ingredients or steps (tagged
   * "needs recipe"). Reads its picture; fills only the empty parts, never touching text.
   */
  app.post('/api/v1/kitchen/recipes/:id/read-photo', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const r = id ? kitchen.getRecipe(id, p.user) : null;
    if (!id || !r) return notFound(reply);
    if (r.ingredients.length && r.steps.length) return reply.code(400).send({ error: 'This recipe already has ingredients and steps; nothing to read.' });
    if (!r.photo || !/^[\w-]+\.jpg$/.test(r.photo)) return reply.code(400).send({ error: 'This recipe has no picture to read. Add a photo of the recipe first.' });
    let b64: string;
    try { b64 = (await readFile(join(kitchen.photosDir, r.photo))).toString('base64'); } catch { return reply.code(404).send({ error: 'The recipe picture file is missing.' }); }
    const rd = await readPhotoRecipe(b64, r as any, photoDeps());
    log(p, 'POST /api/v1/kitchen/recipes/:id/read-photo', String(id), { state: rd.state });
    if (rd.state === 'filled') {
      const u = unflag(r);
      kitchen.updateRecipe(id, { ...rd.draft, tags: u.tags, notes: u.notes } as RecipeInput, p.user);
      return { state: 'filled', filled: rd.filled, reason: null, recipe: kitchen.getRecipe(id, p.user) };
    }
    // Still not readable: keep it flagged, with the newest reason.
    const u = unflag(r);
    kitchen.updateRecipe(id, flagNeeds({ ...(r as any), tags: u.tags, notes: u.notes }, rd.reason), p.user);
    return { state: rd.state, filled: [], reason: rd.reason, recipe: kitchen.getRecipe(id, p.user) };
  }));

  /* --------------------------------------------------------- shopping */

  const listView = () => {
    const raw = kitchen.shopping();
    const cat = deps.catalog;
    if (!cat) return { items: raw, categories: CATEGORIES };
    return {
      items: cat.decorate(raw), categories: CATEGORIES,
      stores: cat.stores(), totals: cat.storeTotals(raw as any), mirror: deps.mirror?.state() ?? null,
      claude_notice: cat.spend.notice('kitchen-normalize'),
    };
  };
  /**
   * Rows were added: stamp their origin, match them, place them, and record
   * what was added into rows already there; then Claude and Alexa (in the background).
   */
  const added = (origin: string, user: string, folds: ReturnType<Kitchen['addToShopping']>['folds'] = []) => {
    if (!deps.catalog) return;
    const unmatched = deps.catalog.afterAdd(origin, user);
    for (const { id, ...detail } of folds) deps.catalog.event(id, user, origin, 'merged', detail);
    deps.after?.added(unmatched);
    deps.after?.changed();
  };
  const changed = () => deps.after?.changed();

  app.get('/api/v1/kitchen/shopping', guard(async () => listView()));

  app.post('/api/v1/kitchen/shopping', guard(async (req, reply, p) => {
    const b = req.body ?? {};
    let lines: Array<{ name: string; qty: number | null; unit: string | null; note: string | null; category?: string | null }>;
    if (typeof b.text === 'string') {
      // One item per line or comma-free line: "2 lb chicken thighs\nmilk".
      lines = b.text.split(/\n+/).map((t: string) => t.trim()).filter(Boolean).slice(0, 100)
        .map((t: string) => { const i = parseListLine(t.slice(0, 300)); return { name: i.name, qty: i.qty_max ?? i.qty, unit: i.unit, note: i.note }; });
    } else if (typeof b.name === 'string' && b.name.trim()) {
      const qty = b.qty === null || b.qty === undefined || b.qty === '' ? null : Number(b.qty);
      if (qty !== null && (!Number.isFinite(qty) || qty < 0)) return reply.code(400).send({ error: 'qty must be a number' });
      lines = [{ name: b.name.trim().slice(0, 200), qty, unit: typeof b.unit === 'string' && b.unit.trim() ? b.unit.trim() : null, note: null, category: b.category ?? null }];
    } else {
      return reply.code(400).send({ error: 'Type what to add.' });
    }
    if (!lines.length) return reply.code(400).send({ error: 'Type what to add.' });
    // Added while a store's list is open: it goes on that list.
    let to: { store_id: number } | null = null;
    if (b.store_id !== undefined && b.store_id !== null && b.store_id !== '') {
      const sid = idOf(b.store_id);
      if (!sid || !deps.catalog?.store(sid)) return reply.code(404).send({ error: 'That store is not on your list of stores any more.' });
      to = { store_id: sid };
    }
    const { folds, ...r } = kitchen.addToShopping(lines, p.user, null, to);
    added(b.origin === 'api' ? 'api' : 'ui', p.user, folds);
    log(p, 'POST /api/v1/kitchen/shopping', lines.map((l) => l.name).join(', ').slice(0, 300), r);
    return { ...listView(), ...r };
  }));

  app.patch('/api/v1/kitchen/shopping/:id', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const b = req.body ?? {};
    const before = id ? kitchen.getItem(id) : null;
    const it = id ? kitchen.patchItem(id, b, p.user) : null;
    if (!it || !before) return notFound(reply);
    const cat = deps.catalog;
    if (cat) {
      if (b.checked !== undefined && b.checked !== before.checked) cat.event(id!, p.user, 'ui', 'checked', { checked: it.checked });
      for (const k of ['name', 'qty', 'unit', 'note', 'category'] as const) {
        if (b[k] !== undefined && (it as any)[k] !== (before as any)[k]) cat.event(id!, p.user, 'ui', k === 'qty' || k === 'unit' ? 'qty' : 'edited', { field: k, from: (before as any)[k], to: (it as any)[k] });
      }
      if (b.name !== undefined && it.name !== before.name) cat.rematch(id!, p.user);
    }
    // Renamed to something already on that list, the row went into the one there.
    if (cat && kitchen.getItem(id!)) {
      if (b.store_id !== undefined) cat.setStore(id!, b.store_id, p.user);
      if (b.product_id !== undefined) cat.setProduct(id!, b.product_id, p.user);
      if (b.checked === false && before.checked) cat.assign(id!);
      if (b.qty !== undefined || b.unit !== undefined) cat.assign(id!);
    }
    changed();
    log(p, 'PATCH /api/v1/kitchen/shopping/:id', `${id} ${it.name}`, b);
    return listView();
  }));

  app.delete('/api/v1/kitchen/shopping/:id', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const it = id ? kitchen.getItem(id) : null;
    if (!id || !kitchen.removeItem(id)) return notFound(reply);
    deps.catalog?.event(id, p.user, 'ui', 'removed', { name: it?.name });
    changed();
    log(p, 'DELETE /api/v1/kitchen/shopping/:id', String(id));
    return listView();
  }));

  app.post('/api/v1/kitchen/shopping/clear-checked', guard(async (_req, _reply, p) => {
    const gone = kitchen.shopping().filter((i) => i.checked);
    const removed = kitchen.clearChecked();
    for (const i of gone) deps.catalog?.event(i.id, p.user, 'ui', 'removed', { name: i.name, cleared: true });
    changed();
    log(p, 'POST /api/v1/kitchen/shopping/clear-checked', 'list', { removed });
    return { ...listView(), removed };
  }));

  app.post('/api/v1/kitchen/shopping/from-recipe', guard(async (req, reply, p) => {
    const id = idOf(req.body?.recipe_id);
    const servings = req.body?.servings === undefined || req.body?.servings === null ? null : Number(req.body.servings);
    if (servings !== null && !(Number.isFinite(servings) && servings > 0)) return reply.code(400).send({ error: 'servings must be a positive number' });
    // Always an explicit choice: without one nothing is added (never "all of them" by default).
    const pick = req.body?.ingredients;
    if (!Array.isArray(pick) || !pick.length) return reply.code(400).send({ error: 'Choose which ingredients to add (reload the page if you were not asked).' });
    if (!pick.every((x: any) => Number.isInteger(x?.index) && x.index >= 0 && typeof x.raw === 'string')) return reply.code(400).send({ error: 'ingredients must be a list of {index, raw}' });
    const res = id ? kitchen.addRecipeToShopping(id, servings, p.user, pick) : null;
    if (!res) return notFound(reply);
    const { folds, ...r } = res;
    added('recipe', p.user, folds);
    log(p, 'POST /api/v1/kitchen/shopping/from-recipe', String(id), { servings, picked: pick.map((x: any) => x.raw).join(', ').slice(0, 300), ...r });
    return { ...listView(), ...r };
  }));

  /* ------------------------------------------------------------- plan */

  app.get('/api/v1/kitchen/plan', guard(async (req, reply) => {
    const w = req.query?.week;
    if (w !== undefined && !isIsoDate(w)) return reply.code(400).send({ error: 'week must be YYYY-MM-DD' });
    return kitchen.week(w ?? mondayOf(new Date().toISOString().slice(0, 10)));
  }));

  app.post('/api/v1/kitchen/plan', guard(async (req, reply, p) => {
    const b = req.body ?? {};
    const id = kitchen.addPlan(b, p.user);
    log(p, 'POST /api/v1/kitchen/plan', String(id), { date: b.date, slot: b.slot, recipe_id: b.recipe_id ?? null });
    return reply.code(201).send({ id, ...kitchen.week(String(b.date)) });
  }));

  app.delete('/api/v1/kitchen/plan/:id', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    if (!id || !kitchen.removePlan(id)) return notFound(reply);
    log(p, 'DELETE /api/v1/kitchen/plan/:id', String(id));
    return { ok: true };
  }));

  app.post('/api/v1/kitchen/plan/to-shopping', guard(async (req, reply, p) => {
    const w = req.body?.week;
    if (!isIsoDate(w)) return reply.code(400).send({ error: 'week must be YYYY-MM-DD' });
    const { folds, ...r } = kitchen.weekToShopping(w, p.user);
    if (r.recipes === 0) return reply.code(409).send({ error: 'No recipes are planned that week (free-text meals have no ingredients).' });
    added('plan', p.user, folds);
    log(p, 'POST /api/v1/kitchen/plan/to-shopping', mondayOf(w), r);
    return { ...listView(), ...r };
  }));


  if (deps.catalog) {
    registerCatalogRoutes(app, { catalog: deps.catalog, guard: guard as any, log, listView, changed: () => changed(), normalize: deps.normalize ?? null, mirror: deps.mirror ?? null });
  }
}

/**
 * The share sheet's way in (docs/kitchen.md "Sharing to casa"): the web app
 * manifest's share_target posts here, and a Shortcut or a plain link may GET it.
 * It stores nothing and needs no session: it only turns the shared title/text/url
 * into the #kitchen/add deep link, where the signed-in page does the import. A
 * shared picture is caught by the service worker before it gets here; one that
 * arrives anyway (no worker yet) is reported as lost, so the page asks for it.
 */
export function registerKitchenShare(app: FastifyInstance): void {
  app.get('/share/kitchen', async (req, reply) => reply.code(303).header('Cache-Control', 'no-store').redirect(shareRedirect((req.query ?? {}) as Record<string, unknown>), 303));
  app.register(async (sub) => {
    // The demo's sign-in form (server.ts) registers a urlencoded parser app-wide, which
    // this scope inherits; adding a second one throws at boot. Drop the inherited one here.
    sub.removeContentTypeParser(['multipart/form-data', 'application/x-www-form-urlencoded']);
    sub.addContentTypeParser(['multipart/form-data', 'application/x-www-form-urlencoded'], { parseAs: 'buffer', bodyLimit: 25 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    sub.post('/share/kitchen', { bodyLimit: 25 * 1024 * 1024 }, async (req, reply) => {
      const { fields, files } = Buffer.isBuffer(req.body) ? formFields(req.body, String(req.headers['content-type'] ?? '')) : { fields: (req.body ?? {}) as Record<string, string>, files: 0 };
      return reply.code(303).header('Cache-Control', 'no-store').redirect(shareRedirect(fields, files ? { photo: 'lost' } : {}), 303);
    });
  });
}
