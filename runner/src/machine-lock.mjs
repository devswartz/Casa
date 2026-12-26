/*
 * Machine locks on a runner (casa docs/ops/machine-lock.md): a manager or
 * worker takes a PC's screen, its GPU or the whole quiet PC, waits in line for
 * it, renews it and gives it back. casa keeps the locks and the line; this is
 * only the way in, over the runner's own link credential with the session's
 * sid (casa src/machine-lock-routes.ts):
 *
 *   - mcp__casa__machine_lock (every team session);
 *   - `scripts/casa-lock` (bash, on PATH beside casa-vault), through the same
 *     127.0.0.1 relay and per-session token (src/vault.mjs, POST /lock/<action>).
 *
 * casa answers one acquire within about 25 s: held, or still in line. Whoever
 * waits asks again with the rest of its wait; one that stops asking for
 * PLACE_KEPT_S leaves the line by itself. A runner restart fits in that: the
 * script waits it out, and a session resumed after it asks again.
 */
import { call } from './library-save.mjs';

export const LOCKS_PATH = '/api/v1/locks/agent';
export const LOCK_ACTIONS = Object.freeze(['acquire', 'renew', 'release', 'status']);
/** The tool's longest wait in one call. */
export const TOOL_WAIT_MAX_S = 20 * 60;
/** How long casa keeps a silent waiter's place (casa src/machine-lock.ts WAITER_GONE_MS). */
export const PLACE_KEPT_S = 180;
/** A poll is at most ~25 s, plus casa asking the harness for its GPU. */
const TIMEOUT_MS = 120_000;
const RETRY_MS = 3_000;

export const MACHINE_LOCK_DESCRIPTION =
  'Take a shared PC (e.g. "homepc") for work that others would disturb, instead of agreeing it by messages. Locks per machine: ' +
  'screen (windows, mouse, keyboard, screenshots), gpu (the graphics card), quiet (the whole PC alone: conflicts with everything). ' +
  'acquire stands in line up to wait_s, first come first served; ask for everything you need in ONE request. A hold ends by itself after ttl_s ' +
  '(default 15 min): renew before that, and release as soon as you are done. status shows who holds and who waits. ' +
  'Do not take gpu for harness_* or image jobs: they queue for the GPU by themselves. It is an agreement between agents, not a wall.';

export function machineLockShape(z) {
  return {
    action: z.enum([...LOCK_ACTIONS]).describe('acquire, renew, release or status'),
    machine: z.string().optional().describe('casa runner id or name: "homepc", "workpc", "ct105" (default: the machine you run on; status: all)'),
    locks: z.array(z.enum(['screen', 'gpu', 'quiet'])).optional().describe('acquire: which locks, all or none'),
    reason: z.string().optional().describe('acquire: what for, in a few words; those who wait see it'),
    wait_s: z.number().optional().describe(`acquire: how long to stand in line, 0-${TOOL_WAIT_MAX_S} s (default 0: refuse at once if taken). If a runner restart cuts the call off, make the same request again at once: your place is kept for ${PLACE_KEPT_S / 60} min`),
    ttl_s: z.number().optional().describe('acquire, renew: how long you may hold it from now, 60-7200 s (default 900)'),
  };
}

export const reasonOf = (r) => {
  if (r.status === 404 && (!r.body || (r.body.error === 'not_found' && !r.body.reason))) return 'casa does not offer machine locks yet (it needs updating, or this runner is unknown to it)';
  const b = r.body;
  return typeof b === 'object' && b ? `${b.reason ?? b.error ?? 'refused'} (HTTP ${r.status})` : `HTTP ${r.status}${b ? `: ${String(b).slice(0, 200)}` : ''}`;
};

/** One call to casa. A transport failure becomes a 502 with the reason; nothing is ever read as "free". */
export async function casaLock(o, action, json) {
  try {
    return await (o.call ?? call)(o.base, o.auth, 'POST', `${LOCKS_PATH}/${action}`, { json: { sid: o.sid, ...json }, timeoutMs: TIMEOUT_MS, signal: o.signal });
  } catch (e) {
    return { status: 502, body: { error: 'unreachable', reason: `could not reach casa: ${String(e?.message ?? e).slice(0, 200)}` } };
  }
}

// --------------------------------------------------------------- texts ---
const utc = (ms) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const span = (ms) => `${Math.max(1, Math.round(ms / 60_000))} min`;
const who = (e) => `${e.project}${e.title && e.title !== e.project ? ` · ${e.title}` : ''} (${String(e.sid).slice(0, 8)})`;

export function holdText(h, now = Date.now()) {
  return `${h.locks.join(' + ')} on ${h.machine} until ${utc(h.expires)} (${span(h.expires - now)})${h.warning ? `\nWarning: ${h.warning}` : ''}`;
}
export function waitingText(w) { return `waiting for ${w.locks.join(' + ')} on ${w.name}, place ${w.position} in line: ${w.blocked_by}`; }
export function releaseText(r) { return r.left_line ? `left the line on ${r.name}` : `released ${r.released.join(' + ')} on ${r.name}`; }
export function statusText(b, now = Date.now()) {
  const lines = b.problem ? [`PROBLEM: ${b.problem}`] : [];
  for (const m of b.machines) {
    lines.push(`${m.name} (${m.machine})`);
    for (const h of m.holds) lines.push(`  held: ${h.locks.join(' + ')} by ${who(h)}, "${h.reason}", since ${utc(h.since)}, until released or ${utc(h.expires)} (${span(h.expires - now)})${h.warning ? `; warning: ${h.warning}` : ''}`);
    for (const w of m.waiting) lines.push(`  waiting ${w.position}: ${w.locks.join(' + ')} for ${who(w)}, "${w.reason}": ${w.blocked_by}`);
  }
  if (!b.machines.length && !b.problem) lines.push('No lock is held and nobody waits.');
  return lines.join('\n');
}

/** casa's answer as { ok, text } plus, for acquire, state: held | already | waiting. A 200 that is not what casa sends is a failure. */
export function answerOf(action, r) {
  const b = r.body;
  const bad = { ok: false, status: r.status >= 400 ? r.status : 502, text: r.status === 200 ? 'casa sent an answer this runner does not understand' : reasonOf(r) };
  if (r.status !== 200 || !b || typeof b !== 'object') return bad;
  if (action === 'acquire') {
    if (b.state === 'held' && b.hold) return { ok: true, state: b.already ? 'already' : 'held', text: holdText(b.hold) };
    return b.state === 'waiting' ? { ok: true, state: 'waiting', text: waitingText(b) } : bad;
  }
  if (action === 'renew') return b.hold ? { ok: true, text: holdText(b.hold) } : bad;
  if (action === 'release') return Array.isArray(b.released) ? { ok: true, text: releaseText(b) } : bad;
  return Array.isArray(b.machines) ? { ok: true, text: statusText(b) } : bad;
}

// ---------------------------------------------------------------- tool ---
const nap = (ms, signal) => new Promise((done) => {
  const t = setTimeout(done, ms);
  signal?.addEventListener?.('abort', () => { clearTimeout(t); done(); }, { once: true });
});

/**
 * mcp__casa__machine_lock. Resolves { text }, throws Error(reason).
 * @param {{base:string, auth:string, sid:string, args:object, signal?:AbortSignal, call?:Function, now?:() => number, sleep?:Function}} o
 */
export async function machineLock(o) {
  const a = o.args ?? {};
  if (!LOCK_ACTIONS.includes(a.action)) throw new Error(`action must be one of ${LOCK_ACTIONS.join(', ')}`);
  const at = { ...(a.machine ? { machine: a.machine } : {}) };
  if (a.action !== 'acquire') {
    const r = answerOf(a.action, await casaLock(o, a.action, { ...at, ...(a.action === 'renew' && a.ttl_s !== undefined ? { ttl_s: a.ttl_s } : {}) }));
    if (!r.ok) throw new Error(r.text);
    return { text: a.action === 'renew' ? `Renewed: ${r.text}` : r.text };
  }

  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? nap;
  const wait = Number(a.wait_s ?? 0);
  if (!Number.isFinite(wait) || wait < 0 || wait > TOOL_WAIT_MAX_S) throw new Error(`wait_s must be 0 to ${TOOL_WAIT_MAX_S}; to wait longer, ask again (you then stand at the back of the line) or use casa-lock --wait in a shell`);
  const t0 = now();
  const until = t0 + wait * 1000;
  let inLine = false;
  for (;;) {
    const left = Math.max(0, Math.ceil((until - now()) / 1000));
    const raw = await casaLock(o, 'acquire', { ...at, locks: a.locks, reason: a.reason, wait_s: left, ...(a.ttl_s !== undefined ? { ttl_s: a.ttl_s } : {}) });
    const r = answerOf('acquire', raw);
    if (o.signal?.aborted) {
      // Cancelled: whatever this call got or asked for goes back, unless it was held before.
      if (inLine || r.state !== 'already') await casaLock({ ...o, signal: undefined }, 'release', at);
      throw new Error('cancelled; nothing is held by this call');
    }
    if (r.ok && r.state !== 'waiting') {
      const before = r.state === 'already' && !inLine;
      return { text: `${before ? 'You already held this; time limit extended' : 'You hold'}: ${r.text}\nRelease it (action "release") as soon as you are done; renew before the time is up.` };
    }
    if (r.ok) { inLine = true; continue; }
    // In line and casa went away (a deploy): ask again for as long as this call may wait.
    if (inLine && raw.status >= 500) {
      if (now() < until) { await sleep(RETRY_MS, o.signal); continue; }
      throw new Error(`${r.text}. You may still be in line for up to ${PLACE_KEPT_S / 60} min`);
    }
    throw new Error(r.text);
  }
}

// --------------------------------------------------------------- relay ---
/**
 * POST /lock/<action> of the 127.0.0.1 relay, for scripts/casa-lock: a form
 * body (machine, locks, reason, wait_s, ttl_s) in, plain text out. An acquire's
 * first line is held | already | waiting, the text follows. One casa call per
 * request; the script asks again while it waits.
 */
export async function relayLock(o, action, form) {
  const json = {};
  for (const k of ['machine', 'locks', 'reason', 'wait_s', 'ttl_s']) if (form.get(k)) json[k] = form.get(k);
  const r = answerOf(action, await casaLock(o, action, json));
  return r.ok ? { status: 200, text: `${r.state ? `${r.state}\n` : ''}${r.text}\n` } : { status: r.status, text: `${r.text}\n` };
}
