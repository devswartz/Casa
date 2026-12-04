/*
 * Auto-resume after a usage limit (Devon, 2026-12-03): every session this
 * runner hosts — phone session, manager or worker, no opt-in — whose turn
 * ended because the subscription's limit was hit is sent a short "carry on"
 * message once the limit resets.
 *
 *   limited()   a turn ended on the limit (RunnerSession `limited`, from the
 *               assistant message's `error: 'rate_limit'` and the turn's
 *               rejected rate_limit_event's `resetsAt`)
 *                 -> 'scheduled'  resets at a known time: due at reset + margin + jitter
 *                 -> 'unknown'    no reset time came with it: NOT scheduled, and
 *                                 said so on the session's stream (never a guess)
 *                 -> 'capped'     already auto-resumed `cap` times in 24 h: NOT
 *                                 scheduled, said so
 *   tick()      due entries are checked (`check`, the runner's: still wanted?
 *               account has room?) and then resumed (`resume`), or skipped
 *               with the reason, or moved to a later reset
 *   clear()     Devon cancelled it, wrote to it, stopped/archived/closed it, or
 *               its next turn finished normally
 *
 * Every change rides the session's own stream as {k:'autoresume', state, ...},
 * which casa files on the session's row (resume_state / resume_at) and shows
 * as "Resumes at HH:MM". State is on disk, so a runner restart keeps it.
 * A resume that hits the limit again simply comes back through limited() with
 * the new reset: rescheduled, and counted against the cap, never a loop.
 *
 * Switching accounts (Devon, 2026-12-04): when the account the session ran
 * on is at its limit and another has room (`elsewhere`), the session is not
 * left waiting for the reset: it is resumed within SWITCH_DELAY_MS, and the
 * runner's launch carries it on under the other account. Still counted
 * against the cap, so two accounts at their limits can never loop.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export const RESUME_CAP = 3;
export const RESUME_WINDOW_MS = 24 * 3_600_000;
/** After the reset instant: a margin, so the first request is not refused on a clock skew, plus jitter so several sessions do not land together. */
export const RESUME_MARGIN_MS = 60_000;
export const RESUME_JITTER_MS = 60_000;
export const TICK_MS = 30_000;
/** A limited session with another account to go to resumes this soon (plus a little jitter). */
export const SWITCH_DELAY_MS = 5_000;
/** A WAITING entry is re-checked this often: another account may have room by now. */
export const RECHECK_MS = 60_000;

export const CONTINUE_TEXT = '[auto-resume] Your last turn stopped because the Claude usage limit was hit; the limit has reset now. '
  + 'Pick up where you left off. First check the current state (files, git status, running jobs, messages you were waiting on) '
  + 'and do not redo steps that are already finished.';
export const SWITCH_TEXT = '[auto-resume] Your last turn stopped because the Claude usage limit was hit on one subscription; '
  + 'this session now continues on another subscription that has room. Pick up where you left off. First check the current state '
  + '(files, git status, running jobs, messages you were waiting on) and do not redo steps that are already finished.';

export class AutoResume {
  /**
   * @param {object} o
   * @param {string|null} [o.statePath]
   * @param {() => number} [o.now]
   * @param {() => number} [o.random]
   * @param {number} [o.cap]
   * @param {(sid:string, e:object) => void} o.emit      an event on the session's stream
   * @param {(entry:object) => Promise<{go?:true, skip?:string, later?:number, wait?:string}>} o.check
   * @param {(entry:object) => void} o.resume            throws on failure
   * @param {(entry:object) => string|null} [o.elsewhere] another account with room to carry it on now, or null
   * @param {(m:string) => void} [o.log]
   */
  constructor(o) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
    this.cap = Number.isInteger(o.cap) && o.cap >= 0 ? o.cap : RESUME_CAP;
    this.log = o.log ?? (() => {});
    this.entries = new Map();   // sid -> { sid, state, resetsAt(ms|null), due(ms|null), type, cwd, mode, model, account, bare }
    this.history = new Map();   // sid -> [ts of each auto-resume]
    this.firing = new Set();
    this.timer = null;
    this.load();
  }

  // ------------------------------------------------------------ state ---
  load() {
    if (!this.o.statePath) return;
    let j;
    try { j = JSON.parse(readFileSync(this.o.statePath, 'utf8')); } catch { return; }
    for (const e of Array.isArray(j.entries) ? j.entries : []) if (e?.sid) this.entries.set(e.sid, e);
    for (const [sid, h] of Object.entries(j.history ?? {})) if (Array.isArray(h)) this.history.set(sid, h.filter(Number.isFinite));
  }

  save() {
    if (!this.o.statePath) return;
    const now = this.now();
    const history = {};
    for (const [sid, h] of this.history) { const r = h.filter((t) => t > now - RESUME_WINDOW_MS); if (r.length) history[sid] = r; }
    try {
      writeFileSync(`${this.o.statePath}.tmp`, JSON.stringify({ entries: [...this.entries.values()], history }), { mode: 0o600 });
      renameSync(`${this.o.statePath}.tmp`, this.o.statePath);
    } catch (e) { this.log(`auto-resume: state NOT saved: ${e.message}`); }
  }

  /** Auto-resumes of `sid` in the last 24 h. */
  recent(sid) {
    const now = this.now();
    return (this.history.get(sid) ?? []).filter((t) => t > now - RESUME_WINDOW_MS).length;
  }

  get(sid) { return this.entries.get(sid) ?? null; }
  has(sid) { return this.entries.has(sid); }

  /** What the stream says, from an entry. */
  frame(e, extra = {}) {
    return { k: 'autoresume', state: e.state, at: e.resetsAt ?? null, due: e.due ?? null, type: e.type ?? null, count: this.recent(e.sid), cap: this.cap, ...extra };
  }

  // ------------------------------------------------------------ input ---
  /**
   * A turn of `sid` ended on the usage limit.
   * @param {string} sid
   * @param {{resetsAt:number|null, type?:string|null}} lim   resetsAt in SECONDS (the SDK's unit), or null
   * @param {{cwd, mode, model, account, bare}} ctx            what a resume needs if the process has closed by then
   */
  limited(sid, lim, ctx) {
    const resetsAt = Number.isFinite(lim?.resetsAt) ? lim.resetsAt * 1000 : null;
    const e = { sid, type: lim?.type ?? null, resetsAt, due: null, ...ctx };
    let why = null;
    const to = this.recent(sid) < this.cap ? (this.o.elsewhere?.(e) ?? null) : null;
    if (to) {
      e.state = 'scheduled';
      e.switchTo = to;
      e.due = this.now() + SWITCH_DELAY_MS + Math.floor(this.random() * 5_000);
      why = `The usage limit was hit on the ${e.account ?? 'current'} account; continuing on ${to} now instead of waiting for the reset.`;
    } else if (resetsAt === null) {
      e.state = 'unknown';
      why = 'The usage limit was hit and no reset time came with it, so this session will not resume by itself. Send a message to continue.';
    } else if (this.recent(sid) >= this.cap) {
      e.state = 'capped';
      why = `The usage limit was hit again; this session has already been auto-resumed ${this.recent(sid)} times in 24 hours (the cap is ${this.cap}), so it will not resume by itself. Send a message to continue.`;
    } else {
      e.state = 'scheduled';
      e.due = Math.max(resetsAt, this.now()) + RESUME_MARGIN_MS + Math.floor(this.random() * RESUME_JITTER_MS);
    }
    this.entries.set(sid, e);
    this.save();
    this.log(`auto-resume: ${sid.slice(0, 8)} ${e.state}${e.due ? ` for ${new Date(e.due).toISOString()}` : ''}`);
    this.o.emit(sid, this.frame(e, why ? { why } : {}));
    return e;
  }

  /** Forget `sid`'s pending resume (said on its stream only if there was one). */
  clear(sid, why, by = 'runner') {
    const e = this.entries.get(sid);
    if (!e) return false;
    this.entries.delete(sid);
    this.save();
    this.log(`auto-resume: ${sid.slice(0, 8)} off (${why})`);
    this.o.emit(sid, { k: 'autoresume', state: 'off', count: this.recent(sid), cap: this.cap, why: String(why).slice(0, 300), by });
    return true;
  }

  // ------------------------------------------------------------- time ---
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch((e) => this.log(`auto-resume: tick failed: ${e.message}`)); }, TICK_MS);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  /**
   * A session WAITING for its account's reset (scheduled, not yet moving) is
   * moved as soon as another account has room (Devon, 2026-12-04: a Work PC
   * session waited hours for work's reset after personal got room). About
   * once a minute per entry: `elsewhere` names an account with KNOWN room
   * (availability only, no default) or null; the move is due now and counts
   * against the cap like any auto-resume. With no room anywhere it stays.
   */
  recheck() {
    const now = this.now();
    for (const e of this.entries.values()) {
      if (e.state !== 'scheduled' || e.switchTo || this.firing.has(e.sid) || e.due <= now) continue;
      if (Number.isFinite(e.checked) && now - e.checked < RECHECK_MS) continue;
      e.checked = now;
      if (this.recent(e.sid) >= this.cap) continue;
      const to = this.o.elsewhere?.(e) ?? null;
      if (!to) continue;
      e.switchTo = to;
      e.due = now;
      this.save();
      this.log(`auto-resume: ${e.sid.slice(0, 8)} moves to ${to} now`);
      this.o.emit(e.sid, this.frame(e, { why: `${to} has room now; continuing there instead of waiting for the ${e.account ?? 'current'} account's reset.` }));
    }
  }

  /** Resume whatever is due (after re-checking the waiting ones). Resolves with the sids resumed. */
  async tick() {
    this.recheck();
    const now = this.now();
    const due = [...this.entries.values()].filter((e) => e.state === 'scheduled' && e.due <= now && !this.firing.has(e.sid));
    const out = [];
    for (const e of due) if (await this.fire(e)) out.push(e.sid);
    return out;
  }

  async fire(e) {
    this.firing.add(e.sid);
    try {
      let c;
      try { c = await this.o.check(e); } catch (err) { c = { wait: String(err?.message ?? err) }; }
      if (this.entries.get(e.sid) !== e) return false;   // cleared or replaced meanwhile
      if (c.wait) { this.log(`auto-resume: ${e.sid.slice(0, 8)} waits: ${c.wait}`); return false; }
      if (c.skip) { this.clear(e.sid, c.skip, 'runner'); return false; }
      if (Number.isFinite(c.later)) {
        e.resetsAt = c.later;
        e.due = Math.max(c.later, this.now()) + RESUME_MARGIN_MS + Math.floor(this.random() * RESUME_JITTER_MS);
        this.save();
        this.o.emit(e.sid, this.frame(e, { why: c.why ?? 'its account is still at its limit; moved to the next reset' }));
        return false;
      }
      this.entries.delete(e.sid);
      const h = (this.history.get(e.sid) ?? []).filter((t) => t > this.now() - RESUME_WINDOW_MS);
      h.push(this.now());
      this.history.set(e.sid, h);
      this.save();
      try {
        this.o.resume(e);
      } catch (err) {
        const why = `auto-resume failed: ${String(err?.message ?? err).slice(0, 200)}`;
        this.log(`auto-resume: ${e.sid.slice(0, 8)} ${why}`);
        this.o.emit(e.sid, { k: 'note', level: 'error', text: `Could not auto-resume after the usage limit reset: ${String(err?.message ?? err).slice(0, 200)}` });
        this.o.emit(e.sid, { k: 'autoresume', state: 'off', count: h.length, cap: this.cap, why, by: 'runner' });
        return false;
      }
      this.log(`auto-resume: ${e.sid.slice(0, 8)} resumed (${h.length}/${this.cap} in 24 h)`);
      this.o.emit(e.sid, { k: 'autoresume', state: 'resumed', count: h.length, cap: this.cap, why: null, by: 'runner' });
      return true;
    } finally { this.firing.delete(e.sid); }
  }
}
