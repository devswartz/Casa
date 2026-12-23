/**
 * The Claude step of the Kitchen normaliser (docs/kitchen.md "Matching
 * items"). Deterministic matching (KitchenCatalog.resolve) runs first; only
 * list rows it could not place reach here, in ONE batched call with each
 * row's fuzzy candidates (never the whole catalogue).
 *
 * Claude's answer is always a SUGGESTION a person confirms: it never changes
 * what a row is on its own (Devon: never act on bad data). An item id Claude
 * names that was not among the row's candidates is dropped.
 *
 * Answers are cached (kitchen_llm_cache), tokens are metered
 * (kitchen_api_usage, provider anthropic, endpoint normalize) and capped per
 * day: over the cap the rows stay free text and the list says why.
 */
import Anthropic from '@anthropic-ai/sdk';
import { createHash } from 'node:crypto';
import { CATEGORIES, KitchenError, nameKey } from './kitchen.js';
import { claudeErrorReason } from './kitchen-import.js';
import { stripAmount, stripQualifiers, type Candidate, type KitchenCatalog } from './kitchen-catalog.js';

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
export const PROMPT_VERSION = 'n1';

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
- Otherwise item_id null and new_name the plain generic name of the thing to buy, lower case, no brand, no amount, no size (e.g. "all-purpose flour", "paper towels", "greek yogurt").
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
  const newName = itemId === null && typeof x.new_name === 'string' && nameKey(x.new_name) ? x.new_name.trim().toLowerCase().slice(0, 120) : null;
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

const cacheKey = (model: string, text: string, candidates: Array<{ id: number }>) =>
  createHash('sha256').update(JSON.stringify(['normalize', PROMPT_VERSION, model, nameKey(text), candidates.map((c) => c.id)])).digest('hex');

export interface NormalizeOutcome { asked: number; cached: number; suggested: number; error: string | null }

/**
 * Ask Claude about every open row still unmatched (and not asked before).
 * Each answer becomes a suggestion on the row; nothing is applied. Errors
 * and the daily cap are recorded on the rows so the list shows why.
 */
export async function normalizePending(catalog: KitchenCatalog, llm: NormalizeLlm | null, opts: { model: string; dailyTokenCap: number; ids?: number[] }): Promise<NormalizeOutcome> {
  const rows = catalog.pendingMatches().filter((r) => r.match_state === 'unmatched' && (!opts.ids || opts.ids.includes(r.id)) && !r.info.llm && !r.info.llm_error);
  const out: NormalizeOutcome = { asked: 0, cached: 0, suggested: 0, error: null };
  if (!rows.length) return out;
  const lines: Array<NormalizeLine & { id: number; key: string }> = rows.slice(0, 40).map((r, index) => {
    const cands: Candidate[] = r.info.candidates ?? [];
    const text = stripQualifiers(stripAmount(r.name)).name;
    const candidates = cands.map((c) => ({ id: c.item_id, name: c.name }));
    return { index, id: r.id, text, candidates, key: cacheKey(opts.model, text, candidates) };
  });
  const ask: typeof lines = [];
  for (const l of lines) {
    const hit = catalog.cacheGet(l.key) as NormalizeAnswer | null;
    if (hit) { catalog.suggest(l.id, { llm: { ...hit, index: undefined, cached: true } }); out.cached++; out.suggested++; } else ask.push(l);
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
    // A new name that is already in the catalogue (a synonym the fuzzy step
    // could not see, e.g. scallions → green onions) is a match, not a new item.
    if (ans && ans.item_id === null && ans.new_name) {
      const r = catalog.resolve(ans.new_name);
      if (r.state === 'exact' && r.via !== 'fuzzy') { ans.item_id = r.item_id; ans.new_name = null; }
    }
    if (!ans) { catalog.suggest(l.id, { llm_error: 'Claude had no usable answer for this one.' }, 'unmatched'); return; }
    catalog.cachePut(l.key, 'normalize', res.model, ans, ans.confidence);
    catalog.suggest(l.id, { llm: { ...ans, index: undefined } });
    out.suggested++;
  });
  return out;
}
