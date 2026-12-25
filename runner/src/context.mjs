/*
 * Context control: where each kind of session compacts, and when a manager is
 * told its context is large. docs/ops/token-economy.md has the why.
 *
 * Mechanism (verified on Claude Code 2.1.332/2.1.333, the CLI the SDK
 * bundles): the env var CLAUDE_CODE_AUTO_COMPACT_WINDOW sets the window
 * Claude Code's own auto-compaction measures against, and it compacts at
 *     window - min(model max output, 20000) - 13000
 * i.e. window - 33000 for every current model. On Opus 5.5 (1M window) the
 * default threshold is 967000, which is how one manager reached 966K. The
 * CLI clamps a window under 100000 up to 100000 (threshold 67000).
 * CLAUDE_AUTOCOMPACT_PCT_OVERRIDE was tried too and does NOT lower the
 * threshold reported by getContextUsage(), so it is not used.
 *
 * Claude Code compacts between model calls, after every tool result is in:
 * no tool call is cut short, and nothing on disk is touched.
 *
 * Settings (env wins over config.jsonc "compact": {...}; 0 = Claude Code's
 * own default, i.e. no runner override):
 *   CASA_COMPACT_WORKER_AT     workers and deploy workers   default 150000
 *   CASA_COMPACT_MANAGER_AT    managers (backstop)          default 300000
 *   CASA_COMPACT_PHONE_AT      plain phone sessions         default 0
 *   CASA_MANAGER_NUDGE_AT      a manager is told at         default 150000 (0 = never)
 *   CASA_MANAGER_NUDGE_EVERY   and again per this growth    default 50000
 *   CASA_MANAGER_IDLE_COMPACT_AT   a manager idle with this    default 80000 (0 = never)
 *                                  much CONVERSATION (context minus the
 *                                  fixed base, conversationOf) is compacted
 *   CASA_MANAGER_IDLE_COMPACT_MIN  after this many idle min    default 50 (under the 1 h cache life)
 *   CASA_MANAGER_ROTATE_HOURS      a manager this old is told  default 48 (0 = never)
 *                                  to rotate_self at its next phase end
 *   CASA_MANAGER_ROTATE_COMPACTIONS  or after this many         default 3 (0 = never)
 *                                  compactions
 * A CLAUDE_CODE_AUTO_COMPACT_WINDOW in config "extraEnv" wins over all of it.
 */

/** Tokens between the window Claude Code is given and where it compacts. */
export const COMPACT_MARGIN = 33_000;
/** Claude Code's smallest accepted window, and so the lowest threshold. */
export const MIN_WINDOW = 100_000;
export const MIN_AT = MIN_WINDOW - COMPACT_MARGIN;

export const CONTEXT_DEFAULTS = Object.freeze({
  workerAt: 150_000,
  managerAt: 300_000,
  phoneAt: 0,
  nudgeAt: 150_000,
  nudgeEvery: 50_000,
  idleCompactAt: 80_000,
  idleCompactMin: 50,
  rotateHours: 48,
  rotateCompactions: 3,
});

/** Settings that are not Claude Code compaction points (no MIN_AT clamp). */
const PLAIN = new Set(['nudgeAt', 'idleCompactAt', 'idleCompactMin', 'rotateHours', 'rotateCompactions']);

const ENV = Object.freeze({
  workerAt: 'CASA_COMPACT_WORKER_AT',
  managerAt: 'CASA_COMPACT_MANAGER_AT',
  phoneAt: 'CASA_COMPACT_PHONE_AT',
  nudgeAt: 'CASA_MANAGER_NUDGE_AT',
  nudgeEvery: 'CASA_MANAGER_NUDGE_EVERY',
  idleCompactAt: 'CASA_MANAGER_IDLE_COMPACT_AT',
  idleCompactMin: 'CASA_MANAGER_IDLE_COMPACT_MIN',
  rotateHours: 'CASA_MANAGER_ROTATE_HOURS',
  rotateCompactions: 'CASA_MANAGER_ROTATE_COMPACTIONS',
});

/** "150000", "150k", "150K", 150000 -> 150000; anything else -> NaN. */
export function parseTokens(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : NaN;
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/.exec(String(v ?? ''));
  if (!m) return NaN;
  const mult = m[2] === '' ? 1 : /k/i.test(m[2]) ? 1000 : 1_000_000;
  return Math.round(Number(m[1]) * mult);
}

/**
 * The runner's context settings: env > config.compact > defaults.
 * @returns {{workerAt:number, managerAt:number, phoneAt:number, nudgeAt:number, nudgeEvery:number,
 *   idleCompactAt:number, idleCompactMin:number, rotateHours:number, rotateCompactions:number}}
 */
export function contextConfig(env = {}, config = {}, warn = () => {}) {
  const c = config?.compact && typeof config.compact === 'object' ? config.compact : {};
  const out = {};
  for (const key of Object.keys(CONTEXT_DEFAULTS)) {
    let val = CONTEXT_DEFAULTS[key];
    for (const [raw, from] of [[c[key], `config "compact.${key}"`], [env[ENV[key]], ENV[key]]]) {
      if (raw == null || raw === '') continue;
      const n = parseTokens(raw);
      if (!Number.isFinite(n) || n < 0) { warn(`${from}=${raw} is not a token count; ignored`); continue; }
      val = n;
    }
    if (key.endsWith('At') && !PLAIN.has(key) && val > 0 && val < MIN_AT) {
      warn(`${key} ${val} is under Claude Code's lowest compaction point; using ${MIN_AT}`);
      val = MIN_AT;
    }
    if (key === 'nudgeEvery' && val < 1000) { if (val !== CONTEXT_DEFAULTS.nudgeEvery) warn(`nudgeEvery ${val} is too small; using ${CONTEXT_DEFAULTS.nudgeEvery}`); val = CONTEXT_DEFAULTS.nudgeEvery; }
    out[key] = val;
  }
  return out;
}

/**
 * Which setting a session falls under: 'manager' (any team node with role
 * manager, top or sub), 'worker' (a team node with a parent: worker or
 * deploy), else 'phone'. The handoff writer (WRITER_EXTRAS) is 'phone'.
 */
export function kindOf(node) {
  if (!node) return 'phone';
  if (node.role === 'manager') return 'manager';
  return node.parent ? 'worker' : 'phone';
}

/** The threshold (tokens) for a kind, or 0 for "leave Claude Code's default". */
export function compactAtFor(kind, cfg) {
  return (kind === 'manager' ? cfg.managerAt : kind === 'worker' ? cfg.workerAt : cfg.phoneAt) || 0;
}

/** The env additions that make Claude Code compact at `at` tokens ({} for 0). */
export function compactEnv(at) {
  return at > 0 ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(at + COMPACT_MARGIN) } : {};
}

export const kTok = (n) => `${Math.round(Number(n) / 1000)}K`;

/**
 * Should a manager at `ctx` tokens be told now? `last` is the context it was
 * last told at (null = never, or reset after its context fell below `at`).
 * Returns { nudge: boolean, last: number|null } (the new `last`).
 */
export function nudgeDecision(ctx, last, cfg) {
  if (!cfg.nudgeAt || !Number.isFinite(ctx)) return { nudge: false, last };
  if (ctx < cfg.nudgeAt) return { nudge: false, last: null };   // compacted or rotated: start over
  if (last == null || ctx >= last + cfg.nudgeEvery) return { nudge: true, last: ctx };
  return { nudge: false, last };
}

export const NUDGE_MARK = 'Your context is ';
export const nudgeText = (ctx, cfg) =>
  `${NUDGE_MARK}${kTok(ctx)} tokens (over ${kTok(cfg.nudgeAt)}): compact_self now, or rotate_self (Hand off) at the next phase end. Every turn re-reads all of it.`;

/*
 * How big the CONVERSATION is. A response's prompt size (`ctx`) also counts
 * what every request carries (system prompt, tool schemas, CLAUDE.md: ~110K for
 * a manager), which no compaction removes; `post_tokens` counts only the
 * conversation. Comparing `ctx` with a threshold therefore finds a freshly
 * compacted manager "too big" again, for ever. So a node keeps
 *   ctxPost  the conversation's size when it was last known exactly (0 for a new
 *            session, `post_tokens` after a compaction) until the next response;
 *   ctxBase  that response's prompt size minus ctxPost: the fixed part.
 * Both are kept in the team state, so a resumed session knows them. A session
 * whose base was never seen (older state) counts its whole context, until its
 * next compaction.
 */

/** A main-thread response with a prompt of `ctx` tokens. A synthetic one (no usage) says nothing. */
export function noteResponse(n, ctx) {
  if (!(ctx > 0)) return;
  if (n.ctxPost != null) { n.ctxBase = Math.max(0, ctx - n.ctxPost); n.ctxPost = null; }
  n.ctx = ctx;
}

/** A compaction left a conversation of `post` tokens. */
export function noteCompaction(n, post) {
  n.ctxPost = Number.isFinite(post) ? post : 0;
  if (Number.isFinite(post)) n.ctx = post;
}

/** Claude Code refused a /compact because there is next to no conversation (in the status, or only in the result's text). */
export const compactRefused = (m) => /not enough messages to compact/i.test(
  m?.type === 'system' && m.subtype === 'status' ? m.compact_error ?? '' : m?.type === 'result' && m.local_command === 'compact' ? m.result ?? '' : '');

/** Such a refusal is how a session whose base was never seen learns it: all of its context is base. */
export function noteRefusal(n) {
  if (n.ctxBase == null) n.ctxPost = 0;
}

/** Everything a node knows about ITS session's context and words; a new session taking over a team starts here. */
export const newSessionContext = () => ({
  ctx: null, ctxBase: null, ctxPost: 0, ctxNudged: null, compactions: 0, lastCompact: null, rotateNudged: null, lastText: null, lastTextAt: null, lastTool: null,
});

/** Tokens a compaction could still shrink, or null when nothing is known. */
export function conversationOf(n) {
  if (n.ctxPost != null) return n.ctxPost;
  return Number.isFinite(n.ctx) ? Math.max(0, n.ctx - (n.ctxBase ?? 0)) : null;
}

/**
 * Idle compaction (docs/ops/token-economy.md "Manager idle"): a manager whose
 * turn ended with at least `idleCompactAt` tokens of conversation (`size`,
 * conversationOf: not the fixed base) is kept open past
 * the ordinary idle close and, still idle after `idleCompactMin` minutes (the
 * prompt cache lives 1 h), is sent /compact, so the next message after a long
 * gap rewrites a summary instead of the whole conversation. Returns the delay
 * in ms, or null (leave the session to the ordinary idle close).
 */
export function idleCompactMs(size, cfg) {
  if (!cfg.idleCompactAt || !cfg.idleCompactMin || !Number.isFinite(size) || size < cfg.idleCompactAt) return null;
  return cfg.idleCompactMin * 60_000;
}

export const ROTATE_MARK = 'This manager session ';
/**
 * Should a manager be told to rotate (age or compactions over the cap)? `last`
 * is when it was last told (null = never); once, then again every 24 h.
 * Returns the reason text, or null.
 */
export function rotateDue({ started, compactions, now, last }, cfg) {
  if (last != null && now - last < 24 * 3_600_000) return null;
  const h = Number.isFinite(started) ? (now - started) / 3_600_000 : 0;
  const old = cfg.rotateHours > 0 && h >= cfg.rotateHours;
  const many = cfg.rotateCompactions > 0 && (compactions ?? 0) >= cfg.rotateCompactions;
  if (!old && !many) return null;
  const why = [old ? `is ${Math.floor(h)} h old` : null, many ? `has compacted ${compactions} times` : null].filter(Boolean).join(' and ');
  return `${ROTATE_MARK}${why}: rotate_self (Hand off) at your next phase end, so a fresh session carries on with a small context. Not now if you are mid-task.`;
}
