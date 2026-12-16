import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createWriteStream } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { CATEGORIES, Kitchen, KitchenError, isIsoDate, mondayOf, parseIngredientLine, formatQty } from './kitchen.js';
import { fetchImage, importFromPhoto, importFromUrl, storePhoto, type FetchLike, type RecipeLlm } from './kitchen-import.js';
import { CrumbError, dedupeKey, ensureDir, extractCrumbs, reviewStage, stageFiles, stageId, sweepStages } from './kitchen-crouton.js';
import type { KitchenCatalog } from './kitchen-catalog.js';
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
  /** "Send to Alexa list": the HA todo entity and a service caller; null hides it. */
  alexa: { entity: string; call: (domain: string, service: string, data: Record<string, unknown>) => Promise<{ status: number; body: unknown }> } | null;
  /** The catalogue (items, stores, prices, rich list rows); absent = the plain list of before. */
  catalog?: KitchenCatalog;
  /** After list changes: ask Claude about unmatched rows, nudge the Alexa mirror. */
  after?: { added: (ids: number[]) => void; changed: () => void };
  /** The Alexa mirror (null when no Alexa list is configured). */
  mirror?: CatalogRouteDeps['mirror'];
  /** Ask Claude about unmatched rows now; null when there is no key. */
  normalize?: CatalogRouteDeps['normalize'];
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
        if (e instanceof KitchenError) return reply.code(e.status).send({ error: e.message });
        throw e;
      }
    };

  /* ---------------------------------------------------------- recipes */

  app.get('/api/v1/kitchen/recipes', guard(async (req, _reply, p) => {
    const q = req.query ?? {};
    return { recipes: kitchen.listRecipes(p.user, { q: q.q, tag: q.tag, fav: q.fav === '1' || q.fav === 'true' }), tags: kitchen.tags() };
  }));

  app.get('/api/v1/kitchen/recipes/:id', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const r = id && kitchen.getRecipe(id, p.user);
    return r ? { recipe: r } : notFound(reply);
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

  app.post('/api/v1/kitchen/recipes', guard(async (req, reply, p) => {
    const b = req.body ?? {};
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
      const out = await importFromPhoto(buf, { llm: deps.llm() });
      log(p, 'POST /api/v1/kitchen/import/photo', out.draft.title, { via: out.via });
      return out;
    }));
  });

  app.post('/api/v1/kitchen/import/url', guard(async (req, _reply, p) => {
    const out = await importFromUrl(req.body?.url, { llm: deps.llm(), fetch: deps.fetch });
    log(p, 'POST /api/v1/kitchen/import/url', String(req.body?.url ?? '').slice(0, 300), { via: out.via });
    return out;
  }));

  /* ----------------------------------------- Crouton import (docs/kitchen.md) */

  const stageRoot = join(dirname(kitchen.photosDir), 'import');
  const committing = new Set<string>();
  const existingKeys = () => new Set(kitchen.recipeSources().map((r) => dedupeKey(r.title, r.source_url)));
  const summarise = (items: Awaited<ReturnType<typeof reviewStage>>) => {
    const n = (s: string) => items.filter((i) => i.status === s).length;
    return {
      recipes: items.length - n('failed'), new: n('new'), existing: n('existing'), duplicate: n('duplicate'), failed: n('failed'),
      with_photo: items.filter((i) => i.status === 'new' && i.has_photo).length,
    };
  };
  const previewOf = async (session: string) => {
    const items = await reviewStage(join(stageRoot, session), existingKeys());
    return {
      session, files: items.length, summary: summarise(items),
      items: items.slice(0, 500).map(({ title, status, reason, warnings }) => ({ title, status, reason, warnings })),
    };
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

  /** Import what is new. Safe to repeat: the same title + source is never added twice. */
  app.post('/api/v1/kitchen/import/crouton/:session/commit', guard(async (req, reply, p) => {
    const s = stageId(req.params.session);
    const dir = s ? join(stageRoot, s) : '';
    if (!s || !(await stageFiles(dir).catch(() => [])).length) return notFound(reply);
    if (committing.has(s)) return reply.code(409).send({ error: 'That import is already running.' });
    committing.add(s);
    try {
      const items = await reviewStage(dir, existingKeys(), true);
      const imported: Array<{ id: number; title: string }> = [];
      const failed: Array<{ title: string; reason: string }> = items.filter((i) => i.status === 'failed').map((i) => ({ title: i.title, reason: i.reason ?? 'unreadable' }));
      const warnings: string[] = [];
      for (const it of items) {
        if (it.status !== 'new' || !it.parsed) continue;
        let id: number;
        try { id = kitchen.createRecipe(it.parsed.recipe, p.user); } catch (e) {
          failed.push({ title: it.title, reason: e instanceof KitchenError ? e.message : String((e as Error)?.message ?? e).slice(0, 200) });
          continue;
        }
        imported.push({ id, title: it.title });
        for (const w of it.warnings) warnings.push(`${it.title}: ${w}`);
        if (it.parsed.photo_b64) {
          try { kitchen.setPhoto(id, await storePhoto(kitchen.photosDir, id, Buffer.from(it.parsed.photo_b64, 'base64')), p.user); } catch (e) {
            warnings.push(`${it.title}: saved without the picture (${e instanceof KitchenError ? e.message : String((e as Error)?.message ?? e).slice(0, 100)})`);
          }
        }
      }
      // Kept for a retry only when something failed to save; a clean run clears it.
      if (!failed.length) await rm(dir, { recursive: true, force: true });
      const out = { imported: imported.length, existing: items.filter((i) => i.status === 'existing').length, duplicate: items.filter((i) => i.status === 'duplicate').length, failed, warnings, ids: imported.map((i) => i.id) };
      log(p, 'POST /api/v1/kitchen/import/crouton/:session/commit', s, { imported: out.imported, existing: out.existing, duplicate: out.duplicate, failed: failed.length });
      return out;
    } finally { committing.delete(s); }
  }));

  /* --------------------------------------------------------- shopping */

  const listView = () => {
    const raw = kitchen.shopping();
    const cat = deps.catalog;
    if (!cat) return { items: raw, categories: CATEGORIES, alexa: !!deps.alexa };
    return {
      items: cat.decorate(raw), categories: CATEGORIES, alexa: !!deps.alexa,
      stores: cat.stores(), totals: cat.storeTotals(raw as any), mirror: deps.mirror?.state() ?? null,
    };
  };
  /** Rows were added: stamp their origin, match them, place them; then Claude and Alexa (in the background). */
  const added = (origin: string, user: string) => {
    if (!deps.catalog) return;
    const unmatched = deps.catalog.afterAdd(origin, user);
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
        .map((t: string) => { const i = parseIngredientLine(t.slice(0, 300)); return { name: i.name, qty: i.qty_max ?? i.qty, unit: i.unit, note: i.note }; });
    } else if (typeof b.name === 'string' && b.name.trim()) {
      const qty = b.qty === null || b.qty === undefined || b.qty === '' ? null : Number(b.qty);
      if (qty !== null && (!Number.isFinite(qty) || qty < 0)) return reply.code(400).send({ error: 'qty must be a number' });
      lines = [{ name: b.name.trim().slice(0, 200), qty, unit: typeof b.unit === 'string' && b.unit.trim() ? b.unit.trim() : null, note: null, category: b.category ?? null }];
    } else {
      return reply.code(400).send({ error: 'Type what to add.' });
    }
    if (!lines.length) return reply.code(400).send({ error: 'Type what to add.' });
    const r = kitchen.addToShopping(lines, p.user);
    added(b.origin === 'api' ? 'api' : 'ui', p.user);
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
    const r = id ? kitchen.addRecipeToShopping(id, servings, p.user) : null;
    if (!r) return notFound(reply);
    added('recipe', p.user);
    log(p, 'POST /api/v1/kitchen/shopping/from-recipe', String(id), { servings, ...r });
    return { ...listView(), ...r };
  }));

  app.post('/api/v1/kitchen/shopping/send-alexa', guard(async (_req, reply, p) => {
    if (!deps.alexa) return reply.code(409).send({ error: 'The Alexa list is not set up (CASA_KITCHEN_ALEXA_TODO).' });
    if (deps.mirror?.state().on) return reply.code(409).send({ error: 'The Alexa mirror is on and keeps the Alexa list up to date by itself.' });
    const todo = kitchen.shopping().filter((i) => !i.checked && !i.alexa_sent_at);
    const sent: number[] = [];
    let failure: string | null = null;
    for (const i of todo) {
      const amount = [formatQty(i.qty), i.unit && i.unit !== 'piece' ? i.unit : ''].filter(Boolean).join(' ');
      const item = amount ? `${i.name} (${amount})` : i.name;
      try {
        const r = await deps.alexa.call('todo', 'add_item', { entity_id: deps.alexa.entity, item });
        if (r.status < 200 || r.status >= 300) { failure = `Home Assistant answered ${r.status}`; break; }
        sent.push(i.id);
      } catch (e) {
        failure = `Home Assistant could not be reached (${String((e as Error)?.message ?? e).slice(0, 120)})`;
        break;
      }
    }
    kitchen.markAlexaSent(sent);
    log(p, 'POST /api/v1/kitchen/shopping/send-alexa', 'alexa list', { sent: sent.length, failure });
    if (failure) return reply.code(502).send({ error: `${failure}; ${sent.length} of ${todo.length} items were sent.`, sent: sent.length });
    return { ...listView(), sent: sent.length };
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
    const r = kitchen.weekToShopping(w, p.user);
    if (r.recipes === 0) return reply.code(409).send({ error: 'No recipes are planned that week (free-text meals have no ingredients).' });
    added('plan', p.user);
    log(p, 'POST /api/v1/kitchen/plan/to-shopping', mondayOf(w), r);
    return { ...listView(), ...r };
  }));


  if (deps.catalog) {
    registerCatalogRoutes(app, { catalog: deps.catalog, guard: guard as any, log, listView, changed: () => changed(), normalize: deps.normalize ?? null, mirror: deps.mirror ?? null });
  }
}
