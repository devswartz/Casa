/*
 * One Claude Code session, driven from the phone.
 *
 * Wraps the Agent SDK's `query()` in STREAMING INPUT mode, which is what makes
 * follow-ups, interrupts, permission-mode and model changes possible while it
 * runs. The SDK module is injected, so the tests drive this with a scripted
 * fake and spend nothing.
 *
 * Lifecycle and status (what the phone's badge shows):
 *   starting -> running -> idle (turn done, process kept warm)
 *            -> waiting  (a tool call or a question is waiting for Devon)
 *            -> done     (closed after `idleMs`, or by request; resumable)
 *                        never while background tasks it started still run:
 *                        the SDK resumes the session itself when one ends.
 *            -> error    (Claude Code ended badly; resumable)
 *            -> fault    (a BILLING GATE tripped; never auto-resumed)
 *
 * A pending approval keeps the process alive for as long as it takes. The
 * canUseTool promise simply stays unresolved; there is no timeout, because the
 * phone being in a pocket for an hour is the normal case.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import { makeKillGuard } from './killguard.mjs';
import { checkAccount, checkInit } from './safety.mjs';
import { clipInput, deltaText, normalize, overageOf, windowsOf } from './normalize.mjs';
import { unitsOfUsage } from './allowance.mjs';

/** A launch that fails is tried once more after this long. */
export const RETRY_MS = 2000;

export const MODES = Object.freeze(['default', 'acceptEdits', 'plan', 'bypassPermissions']);

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.html': 'text/html', '.htm': 'text/html',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
  '.csv': 'text/csv', '.log': 'text/plain',
};
const fmtK = (n) => (Number.isFinite(n) ? `${Math.round(n / 1000)}K` : '?');
export const mimeOf = (name) => MIME[extname(String(name)).toLowerCase()] ?? 'application/octet-stream';

/** Appended to Claude Code's own system prompt for every phone session. */
export function systemAppend(account, machine) {
  return [
    `This session is being driven from Devon's phone through casa (his home app), not a terminal.`,
    `It runs on ${machine} under his ${account} Claude subscription.`,
    `Devon sees your text, tool calls and results rendered on a small screen; keep replies tight.`,
    `To SHOW Devon something — a screenshot, a rendered page, a chart, an image, a PDF, an HTML file —`,
    `call the mcp__casa__show_user tool with the file's path (and a short caption). It appears inline on`,
    `his phone. Prefer it over describing a visual result in words. Files are uploaded from this machine.`,
    `Files Devon attaches from his phone land under .casa-uploads/ in the working directory.`,
  ].join(' ');
}

/**
 * @param {object} o
 * @param {string} o.sid                    session id (casa-assigned UUID; also the SDK session id)
 * @param {string} o.cwd
 * @param {string} [o.model]
 * @param {string} o.mode                   one of MODES
 * @param {string} [o.title]                new sessions only; skips Claude Code's own (LLM) title
 * @param {boolean} [o.resume]              resume an existing transcript
 * @param {object} o.sdk                    { query, createSdkMcpServer, tool }
 * @param {object} o.z                      zod
 * @param {() => Record<string,string>} o.makeEnv  builds the child env (safety.buildSdkEnv)
 * @param {(e:object) => void} o.emit       a persisted event
 * @param {(t:string) => void} o.delta      ephemeral live text
 * @param {(f:{name,mime,data:Buffer}) => string} o.upload  returns a file id
 * @param {number} [o.idleMs]
 * @param {number} [o.maxFileBytes]
 * @param {string} o.account
 * @param {string} o.machine
 * @param {number} [o.compactAt]  where this session should auto-compact (tokens; its env sets it); checked once after init
 * @param {object} [o.extras]   a team session's additions (src/team.mjs extrasFor):
 *        { tools, allowedTools, builtins, disallowedTools, systemAppend, keepBase,
 *          routeAsk, observe, preToolUse, hidesShowUser }
 */
export class RunnerSession {
  constructor(o) {
    if (!MODES.includes(o.mode)) throw new Error(`unknown permission mode ${o.mode}`);
    this.o = o;
    this.killGuard = o.killGuard ?? makeKillGuard({ log: o.log ?? ((m) => console.log(`[runner] ${m}`)) });
    this.sid = o.sid;
    this.mode = o.mode;
    this.choice = o.model || null;  // what was asked for (alias, id or null): every resume and successor asks for this again
    this.model = this.choice;       // what it runs on: the resolved id once init says so
    this.status = 'starting';
    this.asks = new Map();          // rid -> { resolve, tool, input, ask }
    this.queue = [];                // pending user messages
    this.wake = null;               // resolves the input generator's wait
    this.closed = false;
    this.faulted = null;
    this.q = null;
    this.idleTimer = null;
    this.gateOpen = null;
    this.gate = new Promise((res, rej) => { this.gateOpen = res; this.gateShut = rej; });
    this.gate.catch(() => {});
    this.initSeen = false;
    this.attempt = 0;               // the launch attempt whose prompt stream is current (run)
    this.done = null;
    this.bg = new Set();            // live background task ids (SDK background_tasks_changed)
    // The last sign of life from Claude Code (any SDK message) or a status
    // change: keep-awake (src/awake.mjs sessionWork) tells a dead turn from a long one.
    this.lastActivityAt = Date.now();
    // Tool calls of the main thread in flight (tool_use seen, no tool_result
    // yet): a pause's deadline stop waits for these to finish (runner.mjs pauseStop).
    this.tools = new Set();
    // The usage limit, this turn: the rejected rate_limit_event's reset, and
    // whether the turn was actually stopped by it (assistant `error: 'rate_limit'`).
    this.rejected = null;           // { resetsAt (s) | null, type }
    this.hitLimit = false;
    this.limited = null;            // set when a turn ENDED on the limit; cleared by the next push
    // Context (src/context.mjs): the main thread's last prompt size, and the
    // compactions seen in this process. Carried on each turn event.
    this.ctx = null;
    this.compactions = 0;
    // Compaction is single-flight (compact()): one we queued and that has not
    // ended, Claude Code compacting right now (either trigger), and "just
    // compacted, no answer since", when there is nothing new to compact.
    this.compactQueued = false;
    this.compactRunning = false;
    this.compactedLast = false;
  }

  // ------------------------------------------------------------- status ---
  setStatus(status, detail = null) {
    if (this.status === status && !detail) return;
    if (this.status === 'fault' && status !== 'fault') return;   // a fault is final
    this.status = status;
    this.lastActivityAt = Date.now();
    this.statusDetail = detail;
    this.o.emit({ k: 'status', status, detail });
  }

  /** Abort with a visible, final fault. Used by the billing gates. */
  fault(f) {
    if (this.faulted) return;
    this.faulted = f;
    this.o.onFault?.(f);
    this.o.emit({ k: 'fault', code: f.code, detail: f.detail });
    this.setStatus('fault', f.detail);
    this.gateShut(new Error(f.code));
    this.shutdown();
  }

  // -------------------------------------------------------------- input ---
  async *input(attempt = 0) {
    // NOTHING is yielded until gate 1 has passed. Holding the generator here
    // is what makes the preflight free: no prompt exists to bill.
    await this.gate;
    // A launch that failed and was retried (run): its process is gone, and
    // its generator must not take the queued prompt from the retry's.
    if (attempt !== this.attempt) return;
    while (!this.closed) {
      if (this.queue.length) { yield this.queue.shift(); continue; }
      await new Promise((r) => { this.wake = r; });
      this.wake = null;
    }
  }

  /**
   * The only way a /compact enters a session (casa's Compact and "Compact
   * first", Devon typing it, compact_self, the idle timer). Single-flight:
   * returns null when it was queued, else the reason nothing was sent. `by`
   * puts the /compact in the chat log (casa logs its own).
   */
  compact({ text = '/compact', by = null } = {}) {
    if (this.compactQueued || this.compactRunning) return 'a compaction is already queued or running';
    if (this.compactedLast) return 'already compacted, and nothing was said since';
    if (by) this.o.emit({ k: 'user', text, by, command: true });
    this.push(text);
    this.compactQueued = true;
    return null;
  }

  /** Follow a compaction to its own end. The turn BEFORE a queued /compact also ends with a result: that one says nothing. */
  noteCompact(m) {
    if (m.type === 'system' && m.subtype === 'status') {
      if (m.status === 'compacting') this.compactRunning = true;
      else if (m.compact_result) this.compactRunning = false;
    } else if (m.type === 'system' && m.subtype === 'compact_boundary') {
      this.compactRunning = false;
      this.compactedLast = true;
      if (m.compact_metadata?.trigger === 'manual') this.compactQueued = false;
    } else if (m.type === 'result') {
      this.compactRunning = false;
      if (m.local_command === 'compact') this.compactQueued = false;   // done, or refused ("Not enough messages to compact.")
    }
  }

  push(content) {
    const msg = {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      session_id: this.sid,
    };
    this.queue.push(msg);
    this.limited = null;
    this.idleCompacted = false;   // real input: a later long idle may compact again (armIdle)
    clearTimeout(this.idleTimer);
    this.setStatus(this.asks.size ? 'waiting' : 'running');
    this.wake?.();
  }

  // ------------------------------------------------------------ the run ---
  start(firstContent) {
    if (firstContent) this.push(firstContent);
    this.done = this.run().catch((e) => {
      if (!this.faulted) {
        this.o.emit({ k: 'note', level: 'error', text: `Claude Code stopped: ${String(e?.message ?? e).slice(0, 400)}` });
        this.setStatus('error', String(e?.message ?? e).slice(0, 200));
      }
    }).finally(() => this.cleanup());
    return this.done;
  }

  options() {
    const { sdk, z } = this.o;
    const show = sdk.tool(
      'show_user',
      'Show a file to Devon on his phone, inline in this session: images (png/jpg/gif/webp/svg), HTML ' +
        '(rendered in a sandbox), PDF, or anything else as a download. Use it for screenshots, renderings ' +
        'and anything visual. Path may be absolute or relative to the working directory.',
      { path: z.string().describe('File to show'), caption: z.string().optional().describe('One short line') },
      (args) => this.showUser(args),
    );
    const x = this.o.extras ?? null;
    const tools = [...(x?.hidesShowUser ? [] : [show]), ...(x?.tools ?? [])];
    const casaMcp = sdk.createSdkMcpServer({ name: 'casa', version: '0.1.0', tools });
    const base = systemAppend(this.o.account, this.o.machine);
    const append = x?.systemAppend ? (x.keepBase ? `${base} ${x.systemAppend}` : x.systemAppend) : base;
    return {
      cwd: this.o.cwd,
      env: this.o.makeEnv(),
      ...(this.choice ? { model: this.choice } : {}),
      permissionMode: this.mode,
      // Required for the phone's "bypass" option to be selectable mid-session.
      // The init gate verifies the mode actually in effect, so this cannot
      // silently inherit this box's settings-file default.
      allowDangerouslySkipPermissions: true,
      // The real ~/.claude: the guard hook, CLAUDE.md and skills apply to a
      // session started from the phone exactly as to one started in tmux.
      settingSources: ['user', 'project', 'local'],
      includePartialMessages: true,
      canUseTool: (name, input, opts) => this.canUseTool(name, input, opts),
      mcpServers: { casa: casaMcp },
      allowedTools: [...(x?.hidesShowUser ? [] : ['mcp__casa__show_user']), ...(x?.allowedTools ?? [])],
      // A manager's built-in tools are read-only; a worker's exclude every
      // route to Devon (see team.mjs WORKER_DISALLOWED).
      ...(x?.builtins ? { tools: x.builtins } : {}),
      ...(x?.disallowedTools?.length ? { disallowedTools: x.disallowedTools } : {}),
      systemPrompt: { type: 'preset', preset: 'claude_code', append },
      // A top manager's reply-first gate (team.mjs Team.gate). A PreToolUse
      // hook because canUseTool is never consulted under bypassPermissions;
      // hooks run before the permission mode is applied, and a deny wins.
      // (Not onFailure 'block': on a CLI without it the whole query would
      // fail at startup. The gate does not throw.)
      // Every session also carries the kill guard (src/killguard.mjs): no
      // shell command may kill the runner by name or pid. Same group as the
      // gate; a deny from either wins.
      hooks: this.hooks(x),
      // A worker's process at lower priority, its pid known for the reaper (src/procguard.mjs).
      ...(this.o.spawner ? { spawnClaudeCodeProcess: this.o.spawner } : {}),
      // The CLI's stderr tail, for a launch failure's detail (launchFailure).
      stderr: (d) => { this.stderrTail = (String(this.stderrTail ?? '') + String(d)).slice(-4000); },
      ...(this.o.resume ? { resume: this.sid } : { sessionId: this.sid, ...(this.o.title ? { title: this.o.title } : {}) }),
    };
  }

  /**
   * PreToolUse: the kill guard and the top manager's gate in one group; the
   * memory guard (src/memcap.mjs: a third run of a twice cap-killed command
   * is denied; a media command gets its own job scope via updatedInput) and
   * a worker's heavy guard (src/heavy.mjs) in their own, with a timeout
   * longer than the heavy wait. The heavy guard judges the command as
   * written, never the job-scope wrapper. PostToolUse(Failure): the heavy
   * guard releases its slot; the memory guard tells the model about a kill.
   */
  hooks(x) {
    const h = this.o.heavy;
    const m = this.o.mem;
    const pre = [{ hooks: [this.killGuard, ...(x?.preToolUse ? [(input, _id, opts) => x.preToolUse(input, opts)] : [])] }];
    if (!h && !m) return { PreToolUse: pre };
    const guarded = async (input, id, opts) => {
      let mr = null;
      if (m) {
        try { mr = m.pre(input, id); } catch (e) { this.log(`memory guard failed: ${e.message}`); }
        if (mr?.hookSpecificOutput?.permissionDecision === 'deny') return mr;
      }
      const hr = h ? await h.pre(input, id, opts) : { continue: true };
      if (hr?.hookSpecificOutput?.permissionDecision === 'deny' || !mr?.hookSpecificOutput) return hr;
      return mr;
    };
    const post = [{
      hooks: [async (input, id) => {
        if (h) { try { h.post(input, id); } catch (e) { this.log(`heavy guard post failed: ${e.message}`); } }
        if (!m) return { continue: true };
        try { return m.post(input, id); } catch (e) { this.log(`memory guard post failed: ${e.message}`); return { continue: true }; }
      }],
    }];
    return {
      PreToolUse: [...pre, { hooks: [guarded], timeout: Math.ceil((h?.waitMs ?? 0) / 1000) + 60 }],
      PostToolUse: post,
      PostToolUseFailure: post,
    };
  }

  log(m) { (this.o.log ?? ((x) => console.log(`[runner] ${x}`)))(m); }

  /**
   * A launch that failed before Claude Code answered, in full: the SDK's
   * message (never clipped short: "native binary ... exists but failed to
   * launch" is how the SDK words a spawn ENOENT, and a missing working
   * directory gives exactly that), the error's code/syscall, the process's
   * exit code and stderr tail when known, and whether the cwd exists.
   * Returns { detail (for the fault; the cause first), full (for runner.log) }.
   */
  async launchFailure(e) {
    const msg = String(e?.message ?? e);
    // The process's exit lands just after the SDK's error; give it a moment.
    if (this.proc && this.proc.exitCode === undefined && !this.proc.error) await new Promise((r) => { const t = setTimeout(r, 250); t.unref?.(); });
    const cwd = this.o.cwd;
    const cwdOk = !!cwd && existsSync(cwd);
    const p = this.proc ?? {};
    const code = e?.code ?? p.error?.code ?? null;
    const facts = [
      code ? `code ${code}` : null,
      e?.syscall ? `syscall ${e.syscall}` : null,
      p.exitCode != null ? `exit code ${p.exitCode}` : p.signal ? `killed by ${p.signal}` : p.pid ? null : 'no process started',
      `cwd ${cwd ?? '(none)'} ${cwdOk ? 'exists' : 'is MISSING'}`,
    ].filter(Boolean);
    const tail = String(p.stderr || this.stderrTail || '').trim().slice(-1500);
    const extra = `${facts.join('; ')}${tail ? `; stderr: ${tail}` : '; no stderr'}`;
    const missing = !cwdOk && (/failed to launch|ENOENT|spawn/i.test(msg) || code === 'ENOENT');
    const detail = missing
      ? `working directory missing: ${cwd} does not exist, so Claude Code could not start in it (the SDK said: ${msg}) [${extra}]`
      : `could not read Claude Code's account state: ${msg} [${extra}]`;
    return { detail: detail.slice(0, 4000), full: detail };
  }

  async run() {
    // GATE 1 — free, before any prompt leaves. Before it, a worker's
    // worktree is made sure of (team.mjs prepareLaunch: waits for an
    // in-flight release, restores a released worktree). One retry after
    // RETRY_MS for a launch that fails (Work PC 2026-12-09): the retry runs
    // the preparation again, so a worktree removed meanwhile is put back.
    let info;
    let finish = null;
    try {
      for (let attempt = 0; ; attempt++) {
        if (this.o.prepare) {
          let p;
          // Synchronous when nothing needs doing (no wait, no restore): the process spawns at once.
          try { p = this.o.prepare(); if (typeof p?.then === 'function') p = await p; } catch (e) {
            return this.fault({ code: 'worktree_missing', detail: String(e?.message ?? e).slice(0, 4000) });
          }
          if (p?.finish) { finish?.(); finish = p.finish; }
          if (p?.note) {
            this.o.emit({ k: 'note', level: 'warn', text: p.note });
            this.queue.unshift({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `[casa] ${p.note}` }] }, parent_tool_use_id: null, session_id: this.sid });
          }
        }
        if (this.closed) { this.setStatus('done'); return; }
        this.attempt = attempt;
        this.proc = null;
        this.stderrTail = '';
        const q = this.o.sdk.query({ prompt: this.input(attempt), options: this.options() });
        this.q = q;
        try {
          info = await q.accountInfo();
          break;
        } catch (e) {
          const why = await this.launchFailure(e);
          this.log(`session ${String(this.sid).slice(0, 8)} preflight failed (attempt ${attempt + 1}): ${why.full}`);
          // Not retried: a transcript that does not exist (the team falls back to a fresh session).
          if (attempt === 0 && !this.closed && !/no conversation found/i.test(why.full)) {
            try { if (q.close) q.close(); else q.return?.(); } catch { /* gone */ }
            await new Promise((r) => { const t = setTimeout(r, this.o.retryMs ?? RETRY_MS); t.unref?.(); });
            if (this.closed) { this.setStatus('done'); return; }
            continue;
          }
          return this.fault({ code: 'preflight_failed', detail: why.detail });
        }
      }
    } finally { finish?.(); }
    const f1 = checkAccount(info);
    if (f1) return this.fault(f1);
    // `name`: the account this session ACTUALLY runs on, at every launch and
    // resume. casa files the session's usage under it, and corrects its row
    // when it differs (a session moved off an account at its limit).
    // `reason`: why it was picked (by availability), when there was a choice.
    this.o.emit({ k: 'account', name: this.o.account ?? null, reason: this.o.accountReason ?? null, tokenSource: info.tokenSource, apiKeySource: info.apiKeySource ?? 'none', provider: info.apiProvider ?? null, subscription: info.subscriptionType ?? null });
    this.gateOpen();

    for await (const m of this.q) {
      if (this.faulted) break;
      await this.handle(m);
    }
    if (!this.faulted && this.status !== 'error') this.setStatus('done');
  }

  async handle(m) {
    this.lastActivityAt = Date.now();
    await this.handleOne(m);
    // A team session's bookkeeping (usage, context, turn ends) sees every
    // message, after the session's own status has been updated.
    if (!this.faulted) this.o.extras?.observe?.(m);
  }

  async handleOne(m) {
    if (m.type === 'system' && m.subtype === 'init') {
      // GATE 2 — what Claude Code says it is actually using.
      const f2 = checkInit(m, this.initSeen ? null : this.mode);
      this.initSeen = true;
      if (f2) return this.fault(f2);
      this.o.emit({
        k: 'init', model: m.model, mode: m.permissionMode, apiKeySource: m.apiKeySource,
        cwd: m.cwd, version: m.claude_code_version, tools: (m.tools ?? []).length,
      });
      this.model = m.model;
      this.loadCommands();
      this.checkCompact();
      return;
    }
    this.noteCompact(m);
    if (m.type === 'system' && m.subtype === 'compact_boundary') {
      const c = m.compact_metadata ?? {};
      this.compactions += 1;
      if (Number.isFinite(c.post_tokens)) this.ctx = c.post_tokens;
      this.log(`session ${String(this.sid).slice(0, 8)} compacted (${c.trigger ?? '?'}): ${fmtK(c.pre_tokens)} -> ${fmtK(c.post_tokens)} tokens; compaction ${this.compactions} of this process`);
    }
    if (m.type === 'assistant' && m.message?.usage && this.o.spent) {
      // What this response cost the account (subagents' too), once per message id: the measured allowance (src/allowance.mjs).
      const id = m.message.id;
      this.spentIds ??= new Set();
      if (!id || !this.spentIds.has(id)) {
        if (id) { this.spentIds.add(id); if (this.spentIds.size > 5000) this.spentIds.delete(this.spentIds.values().next().value); }
        try { this.o.spent(unitsOfUsage(m.message.usage, m.message.model ?? this.model)); } catch { /* bookkeeping only */ }
      }
    }
    if (m.type === 'assistant' && !m.parent_tool_use_id && m.message?.usage) {
      const u = m.message.usage;
      const ctx = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      if (ctx > 0) { this.ctx = ctx; this.compactedLast = false; }   // a synthetic message carries no usage
    }
    if (m.type === 'rate_limit_event') {
      // GATE 3 — overage. A subscription session that has spilled onto paid
      // overage is billing money, which is exactly what this runner exists
      // not to do. Same treatment as an API key: stop now, visibly.
      if (overageOf(m.rate_limit_info)) {
        return this.fault({ code: 'overage_in_use', detail: `the subscription reports paid overage in use${m.rate_limit_info?.rateLimitType ? ` (${m.rate_limit_info.rateLimitType} limit)` : ''}; stopped` });
      }
      const w = windowsOf(m.rate_limit_info);
      if (w) this.o.usage?.(w);
      if (m.rate_limit_info?.status === 'rejected') {
        const i = m.rate_limit_info;
        this.rejected = { resetsAt: Number.isFinite(i.resetsAt) ? i.resetsAt : null, type: i.rateLimitType ?? null };
      }
    }
    // The turn was refused for the subscription's usage limit (the CLI's
    // synthetic "You've hit your limit · resets …" message carries it).
    if (m.type === 'assistant' && m.error === 'rate_limit' && !m.parent_tool_use_id) this.hitLimit = true;
    if (m.type === 'system' && m.subtype === 'background_tasks_changed') {
      // A level signal: replace the set. Ambient tasks (watchers) are not work.
      this.bg = new Set((m.tasks ?? []).filter((t) => !t.ambient).map((t) => t.task_id));
      try { this.o.heavy?.bgTasks((m.tasks ?? []).map((t) => t.task_id)); } catch { /* bookkeeping only */ }
      if (!this.bg.size && this.status === 'idle') this.armIdle();
      // Background work keeps the PC awake (src/awake.mjs): the runner looks again now.
      try { this.o.workChanged?.(); } catch { /* bookkeeping only */ }
      return;
    }
    // A turn nobody pushed: the SDK resumed the session itself (a background
    // task finished). It is running again, and must not be idle-closed.
    if (this.status === 'idle' && ['assistant', 'stream_event', 'user'].includes(m.type)) {
      clearTimeout(this.idleTimer);
      this.setStatus('running');
    }
    this.noteTools(m);
    const d = deltaText(m);
    if (d) { this.o.delta(d); return; }
    const events = await normalize(m, (img, hint) => this.o.upload({
      name: `${hint || 'image'}${img.mime === 'image/jpeg' ? '.jpg' : '.png'}`,
      mime: img.mime, data: Buffer.from(img.data, 'base64'),
    }));
    for (const e of events) {
      // Per-turn context size and compactions, for the next usage analysis.
      if (e.k === 'turn') { e.context = this.ctx; e.compactions = this.compactions; if (this.hitLimit) e.limited = true; }
      this.o.emit(e);
    }
    if (m.type === 'result') {
      try { this.o.heavy?.turnEnded(); } catch { /* bookkeeping only */ }
      // Before the status change: auto-resume (src/autoresume.mjs) and the
      // team (turnEnded) both read `limited`.
      if (this.hitLimit) {
        this.limited = { resetsAt: this.rejected?.resetsAt ?? null, type: this.rejected?.type ?? null };
        this.o.limited?.(this.limited);
      } else this.o.turnOk?.();
      this.hitLimit = false;
      this.rejected = null;
      if (!this.asks.size && !this.queue.length) this.setStatus(m.subtype === 'success' ? 'idle' : 'error', m.subtype === 'success' ? null : m.subtype);
      this.armIdle();
    }
  }

  /** Keeps `tools` current: the main thread's tool_use ids until their tool_result, cleared at the turn's end. */
  noteTools(m) {
    if (m.parent_tool_use_id) return;
    const blocks = Array.isArray(m.message?.content) ? m.message.content : [];
    if (m.type === 'assistant') for (const b of blocks) { if (b?.type === 'tool_use' && b.id) this.tools.add(b.id); }
    else if (m.type === 'user') for (const b of blocks) { if (b?.type === 'tool_result') this.tools.delete(b.tool_use_id); }
    else if (m.type === 'result') this.tools.clear();
  }

  /**
   * Once per process: does Claude Code's own auto-compact threshold match
   * what this session's env asked for? getContextUsage 'summary' answers
   * locally (no model call, no token-count calls). A log line either way.
   */
  async checkCompact() {
    const want = this.o.compactAt;
    if (!want || this.compactChecked || typeof this.q?.getContextUsage !== 'function') return;
    this.compactChecked = true;
    const id = String(this.sid).slice(0, 8);
    try {
      const u = await this.q.getContextUsage({ detail: 'summary' });
      const got = u?.autoCompactThreshold;
      this.compactSeen = Number.isFinite(got) ? got : null;
      if (u?.isAutoCompactEnabled === false) this.log(`WARNING session ${id}: auto-compaction is DISABLED in Claude Code (settings or DISABLE_AUTO_COMPACT); wanted ${fmtK(want)}`);
      else if (!Number.isFinite(got)) this.log(`session ${id}: Claude Code reported no auto-compact threshold; wanted ${fmtK(want)}`);
      else if (Math.abs(got - want) > 2000) this.log(`WARNING session ${id}: Claude Code compacts at ${fmtK(got)}, not the ${fmtK(want)} asked for (window ${fmtK(u.rawMaxTokens ?? u.maxTokens)}, model ${u.model ?? '?'})`);
      else this.log(`session ${id} auto-compacts at ${fmtK(got)} (model ${u.model ?? '?'})`);
    } catch (e) { this.log(`session ${id}: could not read the auto-compact threshold: ${String(e?.message ?? e).slice(0, 200)}`); }
  }

  async loadCommands() {
    try {
      const list = await this.q.supportedCommands();
      this.o.emit({ k: 'commands', list: list.map((c) => ({ name: c.name, description: String(c.description ?? '').slice(0, 200), hint: c.argumentHint ?? '' })) });
    } catch { /* optional */ }
  }

  /**
   * The idle close, or for a manager with a large context the idle COMPACT
   * (src/context.mjs idleCompactMs): kept open past the ordinary idle close,
   * then sent /compact while the prompt cache is still warm, so the next
   * message after a long gap rewrites a summary, not the whole conversation.
   * Only when nothing is in flight (no turn, question, queued input or
   * background job), and once: the compaction's own turn end arms the
   * ordinary close. Same session id, nothing lost.
   */
  armIdle() {
    clearTimeout(this.idleTimer);
    let plan = null;
    if (!this.idleCompacted) { try { plan = this.o.extras?.idleCompact?.() ?? null; } catch { plan = null; } }
    const ms = plan ?? this.o.idleMs ?? 20 * 60_000;
    this.idleTimer = setTimeout(() => {
      if (this.closed || this.asks.size || this.queue.length || this.bg.size) return;
      if (plan != null && this.status === 'idle') {
        if (this.compactQueued || this.compactRunning || this.compactedLast) { this.close('idle'); return; }
        this.log(`session ${String(this.sid).slice(0, 8)}: idle ${Math.round(ms / 60_000)} min with ${fmtK(this.ctx)} of context: compacting before the prompt cache expires`);
        this.o.emit({ k: 'note', text: `Idle with ${fmtK(this.ctx)} of context: compacting before the prompt cache expires` });
        this.compact({ by: 'team' });
        this.idleCompacted = true;
        return;
      }
      this.close('idle');
    }, ms);
    this.idleTimer.unref?.();
  }

  // ------------------------------------------------------- permissions ---
  canUseTool(name, input, opts = {}) {
    // A WORKER's questions and approvals go to its manager, never to the
    // phone: they are not entered in `asks`, so `answer()` cannot reach them.
    if (this.o.extras?.routeAsk) return this.o.extras.routeAsk(name, input, opts);
    const rid = randomUUID();
    const ask = {
      k: 'ask', rid, tool: name, input: clipInput(input),
      title: opts.title ?? null, reason: opts.decisionReason ?? null,
      blockedPath: opts.blockedPath ?? null,
      parent: opts.agentID ?? null,
      tool_use_id: opts.toolUseID ?? null,
    };
    return new Promise((resolveAsk) => {
      this.asks.set(rid, { resolve: resolveAsk, tool: name, input, ask });
      this.o.emit(ask);
      this.setStatus('waiting');
      opts.signal?.addEventListener?.('abort', () => {
        if (!this.asks.has(rid)) return;
        this.asks.delete(rid);
        this.o.emit({ k: 'answered', rid, behavior: 'deny', by: 'aborted' });
        resolveAsk({ behavior: 'deny', message: 'Interrupted.' });
        if (!this.asks.size && this.status === 'waiting') this.setStatus('running');
      }, { once: true });
    });
  }

  /**
   * Devon's answer. The ONLY caller is the runner's `answer` request, which
   * only casa can send, and casa only sends it from POST
   * /api/v1/claude/sessions/:id/answer — a cookie-authenticated admin request
   * from the phone. No tool, and no message from another session, has a path
   * here; keep it that way when agent-to-agent messaging arrives.
   *  { behavior: 'allow'|'deny', message?, answers?, then_mode? }
   * There is no "always": the SDK's suggested rules are exact commands
   * (`Bash(python3 -)`), so a session rule from them never matched the next,
   * different command. Sessions default to bypassPermissions instead.
   * `answers` is AskUserQuestion's: question text -> chosen label(s).
   */
  answer(rid, a) {
    const p = this.asks.get(rid);
    if (!p) return false;
    this.asks.delete(rid);
    let result;
    if (a.behavior === 'allow') {
      result = { behavior: 'allow', updatedInput: p.input };
      if (p.tool === 'AskUserQuestion' && a.answers && typeof a.answers === 'object') {
        result.updatedInput = { ...p.input, answers: a.answers };
      }
    } else {
      result = { behavior: 'deny', message: String(a.message || 'Devon declined this from his phone.').slice(0, 2000) };
    }
    p.resolve(result);
    this.o.emit({ k: 'answered', rid, behavior: result.behavior, by: 'phone', message: a.behavior === 'allow' ? null : result.message, answers: a.answers ?? null });
    if (a.behavior === 'allow' && a.then_mode && MODES.includes(a.then_mode)) this.setMode(a.then_mode).catch(() => {});
    if (!this.asks.size) this.setStatus('running');
    return true;
  }

  pendingAsks() { return [...this.asks.values()].map((p) => p.ask); }

  // ---------------------------------------------------------- controls ---
  async interrupt() {
    for (const [rid, p] of this.asks) {
      p.resolve({ behavior: 'deny', message: 'Interrupted from the phone.', interrupt: true });
      this.o.emit({ k: 'answered', rid, behavior: 'deny', by: 'interrupt' });
    }
    this.asks.clear();
    this.queue.length = 0;
    this.compactQueued = false;
    this.compactRunning = false;
    try { await this.q?.interrupt(); } catch { /* not running */ }
    this.o.emit({ k: 'note', text: 'Interrupted' });
    if (this.status !== 'fault') this.setStatus('idle');
    this.armIdle();
  }

  async setMode(mode) {
    if (!MODES.includes(mode)) throw new Error(`unknown permission mode ${mode}`);
    const r = await this.q.setPermissionMode(mode);
    this.mode = r?.mode ?? mode;
    this.o.emit({ k: 'mode', mode: this.mode });
    return this.mode;
  }

  async setModel(model) {
    await this.q.setModel(model || undefined);
    this.choice = this.model = model || null;
    this.o.emit({ k: 'model', model: this.model });
  }

  close(why = 'closed') {
    if (this.closed) return;
    this.o.emit({ k: 'note', text: why === 'idle' ? 'Closed after being idle; send a message to resume' : 'Closed' });
    this.shutdown();
  }

  shutdown() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    for (const [, p] of this.asks) p.resolve({ behavior: 'deny', message: 'Session closed.' });
    this.asks.clear();
    this.wake?.();
    // Ends the CLI process. interrupt() first so a mid-flight turn stops now.
    Promise.resolve(this.q?.interrupt?.()).catch(() => {}).finally(() => { try { this.q?.return?.(); } catch { /* gone */ } });
  }

  cleanup() {
    clearTimeout(this.idleTimer);
    this.closed = true;
    try { this.o.heavy?.ended(); } catch { /* bookkeeping only */ }
    try { this.o.mem?.ended(); } catch { /* bookkeeping only */ }
  }

  // --------------------------------------------------------- show_user ---
  async showUser({ path, caption }) {
    const abs = isAbsolute(path) ? path : resolve(this.o.cwd, path);
    let st;
    try { st = await stat(abs); } catch { return { content: [{ type: 'text', text: `No such file: ${abs}` }], isError: true }; }
    if (!st.isFile()) return { content: [{ type: 'text', text: `Not a file: ${abs}` }], isError: true };
    const max = this.o.maxFileBytes ?? 25 * 1024 * 1024;
    if (st.size > max) return { content: [{ type: 'text', text: `Too large to show (${st.size} bytes, limit ${max})` }], isError: true };
    const data = await readFile(abs);
    const name = basename(abs);
    const fid = this.o.upload({ name, mime: mimeOf(name), data });
    this.o.emit({ k: 'show', fid, name, mime: mimeOf(name), size: st.size, caption: caption ? String(caption).slice(0, 300) : null });
    return { content: [{ type: 'text', text: `Shown to Devon on his phone: ${name}` }] };
  }
}
