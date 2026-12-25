/**
 * What casa spends on Claude for the Kitchen and Receipts, and the limits on
 * it (docs/receipts.md "What Claude costs"). `meter()` is the one place a call
 * is written down: a row in `llm_spend`, and the day's roll-up in
 * `kitchen_api_usage`. `refuse()` is asked before a call; at a limit there is
 * no call, the refusal is recorded, and `notice()` is shown until the period
 * ends or an admin raises the limit.
 *
 * Money is whole millionths of a dollar. Days and months are UTC, like the
 * roll-up. A call's cost is known only afterwards, so the last call before a
 * limit may go slightly over it.
 */
import type Database from 'better-sqlite3';
import { weightFor } from './usage.js';

/** The date the prices below were checked; bump it with any change so old rows still say what they were priced with. */
export const PRICE_VERSION = '2026-12-10';

/** $ per million tokens, which is also millionths of a dollar per token. `long` applies to the whole call when its prompt is larger than `over`. */
interface Price { model: string; input: number; output: number; cache_read: number; long?: { over: number; input: number; output: number; cache_read: number } }
const PRICES: readonly Price[] = [
  { model: 'claude-fable-5-2', input: 8, output: 40, cache_read: 0.2 },
  { model: 'claude-fable-5', input: 10, output: 50, cache_read: 1 },
  { model: 'claude-opus-5-6', input: 4, output: 20, cache_read: 0.2 },
  { model: 'claude-opus-5-5', input: 4, output: 20, cache_read: 0.2 },
  { model: 'claude-opus-5', input: 5, output: 25, cache_read: 0.5 },
  { model: 'claude-opus-4-8', input: 5, output: 25, cache_read: 0.5 },
  { model: 'claude-opus-4-7', input: 5, output: 25, cache_read: 0.5 },
  { model: 'claude-opus-4-6', input: 5, output: 25, cache_read: 0.5 },
  { model: 'claude-sonnet-5-6', input: 2, output: 10, cache_read: 0.1 },
  { model: 'claude-sonnet-5-5', input: 2, output: 10, cache_read: 0.1 },
  { model: 'claude-sonnet-5', input: 2, output: 10, cache_read: 0.2 },
  { model: 'claude-sonnet-4-6', input: 3, output: 15, cache_read: 0.3 },
  { model: 'claude-haiku-5-5', input: 0.1, output: 0.5, cache_read: 0.01, long: { over: 100_000, input: 0.5, output: 2.5, cache_read: 0.05 } },
  { model: 'claude-haiku-4-5', input: 1, output: 5, cache_read: 0.1 },
];
/** A model with no price here is charged like the dearest one, never as free. */
const DEAREST = PRICES.reduce((a, b) => (b.output > a.output ? b : a));

export interface Tokens { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }

/** What a call cost, rounded up, and the price version it was worked out with. */
export function costOf(model: string, u: Tokens): { micro: number; version: string } {
  const known = weightFor(model, PRICES);
  const p = known ?? DEAREST;
  const [input, output, read, write] = [u.input_tokens ?? 0, u.output_tokens ?? 0, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0];
  const rate = p.long && input + read + write > p.long.over ? p.long : p;
  // Cache writes at the dearer one-hour rate (2x input): casa does not cache today, so this only has to be safe.
  const micro = Math.ceil(Math.round((input * rate.input + output * rate.output + read * rate.cache_read + write * rate.input * 2) * 1000) / 1000);
  return { micro, version: known ? PRICE_VERSION : `${PRICE_VERSION}:unknown-model-at-${p.model}` };
}

/** One piece of work for Claude. `area`: receipts | kitchen-normalize | kitchen-rebuild | email | capture | backfill. */
export interface SpendCall { area: string; task: string; model: string; ref_kind?: string | null; ref_id?: number | null; user?: string | null; redaction_version?: string | null }
export interface Cap { scope: string; period: string; cap_microusd: number; spent_microusd: number; reached: boolean; proposed: boolean; updated_by: string | null; updated_at: string }

/** Thrown instead of calling Claude at a limit; the message is for people. */
export class LimitReached extends Error {}

export const dollars = (micro: number) => `$${(micro / 1e6).toFixed(2)}`;

const PROPOSED = 'casa (proposed)';
/** Proposed limits, until an admin sets their own. */
const SEEDS: Array<[scope: string, period: string, cap: number]> = [
  ['all', 'day', 500_000], ['all', 'month', 5_000_000], ['all', 'oneoff:backfill', 3_000_000],
];

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS kitchen_api_usage (
    day TEXT NOT NULL, provider TEXT NOT NULL, endpoint TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER, output_tokens INTEGER, limit_calls INTEGER,
    PRIMARY KEY (day, provider, endpoint)
  );
  CREATE TABLE IF NOT EXISTS llm_spend (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
    area TEXT NOT NULL, task TEXT NOT NULL, model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cost_microusd INTEGER NOT NULL, price_version TEXT NOT NULL,
    ref_kind TEXT, ref_id INTEGER,
    redaction_version TEXT,             -- NULL when the input was not redacted
    user TEXT,
    outcome TEXT NOT NULL               -- ok | error | refused_cap
  );
  CREATE INDEX IF NOT EXISTS llm_spend_at ON llm_spend(at);
  CREATE TABLE IF NOT EXISTS llm_budget (
    scope TEXT NOT NULL,                -- all, or an area
    period TEXT NOT NULL,               -- day | month | oneoff:<area>
    cap_microusd INTEGER NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL,
    PRIMARY KEY (scope, period)
  );
`;

export class LlmSpend {
  constructor(private db: Database.Database, private clock: () => number = Date.now) {
    db.exec(SCHEMA);
    const have = db.prepare('PRAGMA table_info(kitchen_api_usage)').all() as Array<{ name: string }>;
    if (!have.some((c) => c.name === 'cost_microusd')) db.exec('ALTER TABLE kitchen_api_usage ADD COLUMN cost_microusd INTEGER');
    const seed = db.prepare('INSERT OR IGNORE INTO llm_budget (scope, period, cap_microusd, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)');
    for (const [scope, period, cap] of SEEDS) seed.run(scope, period, cap, PROPOSED, this.now());
  }

  private now() { return new Date(this.clock()).toISOString(); }

  /** Write a finished call down, also a failed one: a refused or cut-off answer is billed too. */
  meter(c: SpendCall & { usage?: Tokens | null; error?: boolean }): void {
    const u = c.usage ?? {};
    const cost = costOf(c.model, u);
    this.db.transaction(() => {
      this.write(c, u, cost, c.error ? 'error' : 'ok');
      this.db.prepare(`INSERT INTO kitchen_api_usage (day, provider, endpoint, calls, errors, input_tokens, output_tokens, cost_microusd) VALUES (?, 'anthropic', ?, 1, ?, ?, ?, ?)
        ON CONFLICT(day, provider, endpoint) DO UPDATE SET calls = calls + 1, errors = errors + excluded.errors,
          input_tokens = coalesce(input_tokens, 0) + excluded.input_tokens, output_tokens = coalesce(output_tokens, 0) + excluded.output_tokens,
          cost_microusd = coalesce(cost_microusd, 0) + excluded.cost_microusd`)
        .run(this.now().slice(0, 10), c.area.replace(/^kitchen-/, ''), c.error ? 1 : 0, u.input_tokens ?? 0, u.output_tokens ?? 0, cost.micro);
    })();
  }

  private write(c: SpendCall, u: Tokens, cost: { micro: number; version: string }, outcome: 'ok' | 'error' | 'refused_cap') {
    this.db.prepare(`INSERT INTO llm_spend (at, area, task, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_microusd, price_version, ref_kind, ref_id, redaction_version, user, outcome)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(this.now(), c.area, c.task, c.model, u.input_tokens ?? 0, u.output_tokens ?? 0, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0,
        cost.micro, cost.version, c.ref_kind ?? null, c.ref_id ?? null, c.redaction_version ?? null, c.user ?? null, outcome);
  }

  /** Every limit with what has been spent against it. A one-off limit counts its own area, over all time. */
  caps(): Cap[] {
    const rows = this.db.prepare('SELECT * FROM llm_budget ORDER BY scope != \'all\', scope, period').all() as Array<Omit<Cap, 'spent_microusd' | 'reached' | 'proposed'>>;
    return rows.map((b) => {
      const oneoff = b.period.startsWith('oneoff:') ? b.period.slice(7) : null;
      const since = b.period === 'day' ? this.now().slice(0, 10) : b.period === 'month' ? this.now().slice(0, 7) : '';
      const area = oneoff ?? (b.scope === 'all' ? null : b.scope);
      const spent = (this.db.prepare('SELECT coalesce(sum(cost_microusd), 0) AS n FROM llm_spend WHERE at >= ? AND (? IS NULL OR area = ?)').get(since, area, area) as { n: number }).n;
      return { ...b, spent_microusd: spent, reached: spent >= b.cap_microusd, proposed: b.updated_by === PROPOSED };
    });
  }

  /** The first limit in the way of work in this area, in words, or null. */
  private reached(area: string): string | null {
    const c = this.caps().find((b) => b.reached && (b.scope === 'all' || b.scope === area) && (!b.period.startsWith('oneoff:') || b.period === `oneoff:${area}`));
    if (!c) return null;
    const what = c.period === 'day' ? "today's" : c.period === 'month' ? "this month's" : 'the one-off';
    return `${what} Claude limit (${dollars(c.cap_microusd)}${c.scope === 'all' ? '' : ` for ${c.scope}`}) is used up`;
  }

  /** Ask before a call: null = go ahead, else why not (recorded as refused; nothing is sent). */
  refuse(c: SpendCall): string | null {
    const why = this.reached(c.area);
    if (!why) return null;
    this.write(c, {}, { micro: 0, version: PRICE_VERSION }, 'refused_cap');
    return `Claude was not asked: ${why}.`;
  }

  /** The banner while a limit is stopping work in this area, else null. */
  notice(area: string): string | null {
    const why = this.reached(area);
    return why && `${why[0]!.toUpperCase()}${why.slice(1)}, so casa is not asking Claude until it starts again or an admin raises it (Kitchen, Receipts, Claude budget). ${['receipts', 'email', 'backfill'].includes(area) ? 'Receipts and emails it could not read are kept and marked "Needs review".' : 'New list items stay as typed.'}`;
  }

  /** An admin sets one of the existing limits. Zero stops all calls it covers. */
  setCap(scope: string, period: string, micro: number, user: string): void {
    if (!Number.isInteger(micro) || micro < 0 || micro > 1_000_000_000) throw new RangeError('A limit is between $0 and $1000.');
    const r = this.db.prepare('UPDATE llm_budget SET cap_microusd = ?, updated_by = ?, updated_at = ? WHERE scope = ? AND period = ?').run(micro, user, this.now(), scope, period);
    if (!r.changes) throw new RangeError('There is no such limit.');
  }
}
