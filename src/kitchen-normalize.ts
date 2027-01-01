/**
 * The Claude step of the Kitchen normaliser (docs/kitchen.md "Matching
 * items"). Deterministic matching (KitchenCatalog.resolve) runs first; only
 * list rows it could not place reach here, in ONE batched call with each
 * row's fuzzy candidates (never the whole catalogue).
 *
 * A SURE answer is applied (`certain`: high confidence, no brand, and no
 * word that makes a different product on one side only), so nobody is asked
 * about routine things. Everything else stays a SUGGESTION a person confirms:
 * an unsure match is shown, never merged on a guess. An item id Claude names
 * that was not among the row's candidates is dropped.
 *
 * Answers are cached (kitchen_llm_cache), tokens are metered
 * (kitchen_api_usage, provider anthropic, endpoint normalize) and capped per
 * day: over the cap the rows stay free text and the list says why.
 */
import Anthropic from '@anthropic-ai/sdk';
import { createHash } from 'node:crypto';
import { CATEGORIES, KitchenError, nameKey, plainName } from './kitchen.js';
import { claudeErrorReason } from './kitchen-import.js';
import { sizedGoods } from './kitchen-names.js';
import { stripAmount, type Candidate, type KitchenCatalog } from './kitchen-catalog.js';

export interface NormalizeLine { index: number; text: string; candidates: Array<{ id: number; name: string }> }
export interface NormalizeAnswer {
  index: number;
  item_id: number | null;
  new_name: string | null;
  category: string | null;
  dimension: 'mass' | 'volume' | 'count' | null;
  confidence: number;
  brand: string | null;
  reason: string;
}
export interface NormalizeResult { answers: NormalizeAnswer[]; usage: { input_tokens: number; output_tokens: number }; model: string }

/** The model call, injected so tests never reach the API. Throws KitchenError with a reason. */
export type NormalizeLlm = (lines: NormalizeLine[]) => Promise<NormalizeResult>;

/** Bump when the prompt or schema changes: old cache entries stop matching. */
export const PROMPT_VERSION = 'n3';

const nullable = (type: string, extra: Record<string, unknown> = {}) => ({ anyOf: [{ type, ...extra }, { type: 'null' }] });

export const NORMALIZE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answers'],
  properties: {
    answers: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['index', 'item_id', 'new_name', 'category', 'dimension', 'confidence', 'brand', 'reason'],
        properties: {
          index: { type: 'integer' },
          item_id: nullable('integer'),
          new_name: nullable('string'),
          category: nullable('string', { enum: [...CATEGORIES] }),
          dimension: nullable('string', { enum: ['mass', 'volume', 'count'] }),
          confidence: { type: 'number' },
          brand: nullable('string'),
          reason: { type: 'string' },
        },
      },
    },
  },
} as const;

const SYSTEM = `You match shopping-list lines to a household's grocery catalogue.
For each line you get the words someone typed or said, and a few catalogue candidates (id and name) that look similar.
- If the line is the same thing to buy as a candidate (a synonym, a brand name for it, a spelling variant, singular/plural), answer that candidate's item_id and new_name null.
- It is NOT the same when a shopper would pick up another product: another cut (breasts, thighs), bone-in, salted or unsalted, brown or white or powdered sugar, canned or frozen or dried instead of fresh, ground instead of whole, smoked, low-sodium, whole or skim milk, another size of something that is not food (small or large, 13 or 30 gallon trash bags). Then do not answer that candidate.
- Otherwise item_id null and new_name the plain generic name of the thing to buy, lower case, no brand, no amount, no size (but keep the size of things that are not food: "small trash bags", "13 gallon trash bags", "9 volt battery"), no preparation (chopped, minced, boneless skinless on chicken), but with every word that makes it a different product (e.g. "all-purpose flour", "paper towels", "greek yogurt").
- category: the store aisle, one of the given values. dimension: how it is sold and compared: mass (by weight), volume (liquids), count (pieces, rolls, cans, eggs).
- brand: the brand if the line names one, else null.
- confidence 0 to 1: how sure you are the match or name is right. Use below 0.6 when the line is ambiguous, misspelt beyond certainty, or not a grocery/household item.
- reason: a few words.
Answer every line, by its index.`;

/** The Anthropic-backed normaliser, or null when no key is configured. */
export function claudeNormalizeLlm(opts: { apiKey: string; model: string; client?: Anthropic }): NormalizeLlm | null {
  if (!opts.apiKey && !opts.client) return null;
  const client = opts.client ?? new Anthropic({ apiKey: opts.apiKey, maxRetries: 1, timeout: 60_000 });
  return async (lines) => {
    const body = lines.map((l) => ({ index: l.index, line: l.text, candidates: l.candidates }));
    let msg: Anthropic.Message;
    try {
      msg = await client.messages.create({
        model: opts.model,
        max_tokens: 4000,
        system: SYSTEM,
        output_config: { effort: 'low', format: { type: 'json_schema', schema: NORMALIZE_SCHEMA as unknown as Record<string, unknown> } },
        messages: [{ role: 'user', content: `Aisles: ${CATEGORIES.join(', ')}\n\nLines:\n${JSON.stringify(body)}` }],
      });
    } catch (e) {
      throw new KitchenError(502, `Claude could not match the items: ${claudeErrorReason(e)}`);
    }
    const usage = { input_tokens: msg.usage?.input_tokens ?? 0, output_tokens: msg.usage?.output_tokens ?? 0 };
    if (msg.stop_reason === 'refusal') throw Object.assign(new KitchenError(502, 'Claude could not match the items: it declined.'), { usage });
    if (msg.stop_reason === 'max_tokens') throw Object.assign(new KitchenError(502, 'Claude could not match the items: the answer was cut off.'), { usage });
    const text = msg.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text;
    let parsed: any;
    try { parsed = JSON.parse(text ?? ''); } catch { throw Object.assign(new KitchenError(502, 'Claude could not match the items: its answer was not valid JSON.'), { usage }); }
    return { answers: Array.isArray(parsed?.answers) ? parsed.answers : [], usage, model: opts.model };
  };
}

/**
 * Keep only what an answer may say: an item id from the line's own
 * candidates, a clean new name, a known aisle and dimension, confidence 0..1.
 * Null when the answer says nothing usable.
 */
export function checkAnswer(a: unknown, line: NormalizeLine): NormalizeAnswer | null {
  if (!a || typeof a !== 'object') return null;
  const x = a as Record<string, unknown>;
  const ids = new Set(line.candidates.map((c) => c.id));
  const itemId = typeof x.item_id === 'number' && ids.has(x.item_id) ? x.item_id : null;
  const newName = itemId === null && typeof x.new_name === 'string' && nameKey(x.new_name) ? plainName(x.new_name).name.toLowerCase().slice(0, 120) : null;
  if (itemId === null && !newName) return null;
  const conf = typeof x.confidence === 'number' && Number.isFinite(x.confidence) ? Math.min(1, Math.max(0, x.confidence)) : 0;
  return {
    index: line.index,
    item_id: itemId,
    new_name: newName,
    category: typeof x.category === 'string' && (CATEGORIES as readonly string[]).includes(x.category) ? x.category : null,
    dimension: x.dimension === 'mass' || x.dimension === 'volume' || x.dimension === 'count' ? x.dimension : null,
    confidence: Math.round(conf * 100) / 100,
    brand: typeof x.brand === 'string' && x.brand.trim() ? x.brand.trim().slice(0, 60) : null,
    reason: typeof x.reason === 'string' ? x.reason.slice(0, 200) : '',
  };
}

/** Claude is applied without asking from here up. */
export const LLM_AUTO = 0.9;
/** The same for a new item that keeps the very words typed: nothing is merged or renamed by it. */
export const LLM_AUTO_SAME_WORDS = 0.75;

const keys = (s: string) => new Set(s.replace(/\s+/g, ' ').split(' ').map(nameKey));
/** State words that make another product, whatever the rest says: on one side only, a person is asked. */
const STATE_APART = keys(`bone skin boneless skinless salted unsalted powdered confectioner canned can frozen dried dry sun ground whole skim smoked
  low reduced sodium fat free nonfat kosher cooked raw rotisserie diced crushed sliced chopped shredded grated minced decaf diet
  large small medium jumbo big mini extra family`);
/** Kind words: the same, but only between names that share a word ("onions" / "green onions", not "scallions" / "green onions"). */
const KIND_APART = keys(`brown dark light white red green yellow black sweet hot mild sharp sea heavy half sour gluten puree paste powder sauce juice broth stock
  extract oil seed flake breast thigh wing leg drumstick tenderloin loin baby cherry roma bread cake almond oat soy coconut vegetable beef chicken turkey pork`);

const MEASURE = keys('gallon quart pint cup oz liter ml lb inch foot cm mm volt watt');

/** Sure enough to apply without a person: see the header. */
export function certain(a: Pick<NormalizeAnswer, 'item_id' | 'confidence' | 'brand'>, text: string, name: string): boolean {
  if (a.brand) return false;
  if (a.item_id === null && nameKey(text) === nameKey(name)) return a.confidence >= LLM_AUTO_SAME_WORDS;
  if (a.confidence < LLM_AUTO) return false;
  const x = nameKey(text).split(' '); const y = nameKey(name).split(' ');
  const differ = [...x.filter((w) => !y.includes(w)), ...y.filter((w) => !x.includes(w))];
  // Another size, or a size on one side only, is another thing.
  if ((sizedGoods(text) || sizedGoods(name)) && differ.some((w) => /\d/.test(w) || MEASURE.has(w))) return false;
  const related = x.some((w) => y.includes(w));
  return !differ.some((w) => STATE_APART.has(w) || (related && KIND_APART.has(w)));
}

const cacheKey = (model: string, text: string, candidates: Array<{ id: number }>) =>
  createHash('sha256').update(JSON.stringify(['normalize', PROMPT_VERSION, model, nameKey(text), candidates.map((c) => c.id)])).digest('hex');

export interface NormalizeOutcome { asked: number; cached: number; applied: number; suggested: number; error: string | null }

/**
 * Ask Claude about every open row still unmatched (and not asked before).
 * A sure answer is applied; any other becomes a suggestion on the row. Errors
 * and the daily cap are recorded on the rows so the list shows why.
 */
export async function normalizePending(catalog: KitchenCatalog, llm: NormalizeLlm | null, opts: { model: string; dailyTokenCap: number; ids?: number[] }): Promise<NormalizeOutcome> {
  const rows = catalog.pendingMatches().filter((r) => r.match_state === 'unmatched' && (!opts.ids || opts.ids.includes(r.id)) && !r.info.llm && !r.info.llm_error);
  const out: NormalizeOutcome = { asked: 0, cached: 0, applied: 0, suggested: 0, error: null };
  if (!rows.length) return out;
  const lines: Array<NormalizeLine & { id: number; name: string; key: string }> = rows.slice(0, 40).map((r, index) => {
    const cands: Candidate[] = r.info.candidates ?? [];
    const text = plainName(stripAmount(r.name)).name;
    const candidates = cands.map((c) => ({ id: c.item_id, name: c.name }));
    return { index, id: r.id, name: r.name, text, candidates, key: cacheKey(opts.model, text, candidates) };
  });
  /** One answer onto its row, unless the row was changed or settled while Claude thought. */
  const settle = (l: (typeof lines)[number], ans: NormalizeAnswer, cached: boolean) => {
    const row = catalog.pendingMatches().find((r) => r.id === l.id);
    if (!row || row.name !== l.name) return;
    // A new name that is already in the catalogue (a synonym the fuzzy step
    // could not see, e.g. scallions → green onions) is a match, not a new item.
    let near = false;
    if (ans.item_id === null && ans.new_name) {
      const r = catalog.resolve(ans.new_name);
      if (r.state === 'exact' && r.via !== 'fuzzy') { ans = { ...ans, item_id: r.item_id, new_name: null }; } else near = r.state === 'exact';
    }
    const name = ans.item_id !== null ? catalog.item(ans.item_id)?.name : ans.new_name;
    // A new item that is nearly the name of one already there is for a person to tell.
    if (name && !near && certain(ans, l.text, name) && catalog.applyLlm(l.id, ans, 'casa')) { out.applied++; return; }
    catalog.suggest(l.id, { llm: { ...ans, index: undefined, ...(cached ? { cached } : {}) } });
    out.suggested++;
  };
  const ask: typeof lines = [];
  for (const l of lines) {
    const hit = catalog.cacheGet(l.key) as NormalizeAnswer | null;
    // An answer that names an item since deleted or merged is asked again.
    if (hit && (hit.item_id === null || catalog.item(hit.item_id))) { out.cached++; settle(l, hit, true); } else ask.push(l);
  }
  if (!ask.length) return out;
  const fail = (reason: string) => {
    out.error = reason;
    for (const l of ask) catalog.suggest(l.id, { llm_error: reason }, 'unmatched');
    return out;
  };
  if (!llm) return fail('Claude is not set up (ANTHROPIC_API_KEY), so this stays as typed.');
  if (catalog.tokensToday('anthropic', 'normalize') >= opts.dailyTokenCap) return fail("Matching is over today's token budget, so this stays as typed.");
  const refused = catalog.spend.refuse({ area: 'kitchen-normalize', task: 'normalize', model: opts.model });
  if (refused) return fail(`${refused} This stays as typed.`);
  const batch = ask.map((l, index) => ({ index, text: l.text, candidates: l.candidates }));
  let res: NormalizeResult;
  try {
    res = await llm(batch);
  } catch (e) {
    const usage = (e as { usage?: { input_tokens: number; output_tokens: number } }).usage;
    catalog.meter('anthropic', 'normalize', { ...usage, model: opts.model, error: true });
    return fail(e instanceof KitchenError ? e.message : `Claude could not match the items: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  out.asked = ask.length;
  catalog.meter('anthropic', 'normalize', { ...res.usage, model: res.model });
  const byIndex = new Map<number, unknown>();
  for (const a of res.answers) if (a && typeof a === 'object' && typeof (a as any).index === 'number') byIndex.set((a as any).index, a);
  ask.forEach((l, index) => {
    const ans = checkAnswer(byIndex.get(index), { ...batch[index]! });
    if (!ans) { catalog.suggest(l.id, { llm_error: 'Claude had no usable answer for this one.' }, 'unmatched'); return; }
    catalog.cachePut(l.key, 'normalize', res.model, ans, ans.confidence);
    settle(l, ans, false);
  });
  return out;
}
