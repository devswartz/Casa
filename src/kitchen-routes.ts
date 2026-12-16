import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { CATEGORIES, Kitchen, KitchenError, isIsoDate, mondayOf, parseIngredientLine, formatQty } from './kitchen.js';
import { fetchImage, importFromPhoto, importFromUrl, storePhoto, type FetchLike, type RecipeLlm } from './kitchen-import.js';

const UPLOAD_MAX = 12 * 1024 * 1024;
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

  /* --------------------------------------------------------- shopping */

  const listView = () => ({ items: kitchen.shopping(), categories: CATEGORIES, alexa: !!deps.alexa });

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
    log(p, 'POST /api/v1/kitchen/shopping', lines.map((l) => l.name).join(', ').slice(0, 300), r);
    return { ...listView(), ...r };
  }));

  app.patch('/api/v1/kitchen/shopping/:id', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    const it = id ? kitchen.patchItem(id, req.body ?? {}, p.user) : null;
    if (!it) return notFound(reply);
    log(p, 'PATCH /api/v1/kitchen/shopping/:id', `${id} ${it.name}`, req.body ?? {});
    return listView();
  }));

  app.delete('/api/v1/kitchen/shopping/:id', guard(async (req, reply, p) => {
    const id = idOf(req.params.id);
    if (!id || !kitchen.removeItem(id)) return notFound(reply);
    log(p, 'DELETE /api/v1/kitchen/shopping/:id', String(id));
    return listView();
  }));

  app.post('/api/v1/kitchen/shopping/clear-checked', guard(async (_req, _reply, p) => {
    const removed = kitchen.clearChecked();
    log(p, 'POST /api/v1/kitchen/shopping/clear-checked', 'list', { removed });
    return { ...listView(), removed };
  }));

  app.post('/api/v1/kitchen/shopping/from-recipe', guard(async (req, reply, p) => {
    const id = idOf(req.body?.recipe_id);
    const servings = req.body?.servings === undefined || req.body?.servings === null ? null : Number(req.body.servings);
    if (servings !== null && !(Number.isFinite(servings) && servings > 0)) return reply.code(400).send({ error: 'servings must be a positive number' });
    const r = id ? kitchen.addRecipeToShopping(id, servings, p.user) : null;
    if (!r) return notFound(reply);
    log(p, 'POST /api/v1/kitchen/shopping/from-recipe', String(id), { servings, ...r });
    return { ...listView(), ...r };
  }));

  app.post('/api/v1/kitchen/shopping/send-alexa', guard(async (_req, reply, p) => {
    if (!deps.alexa) return reply.code(409).send({ error: 'The Alexa list is not set up (CASA_KITCHEN_ALEXA_TODO).' });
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
    log(p, 'POST /api/v1/kitchen/plan/to-shopping', mondayOf(w), r);
    return { ...listView(), ...r };
  }));

}
