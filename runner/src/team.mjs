/*
 * Manager/worker teams (Devon's spec, 2026-12-01; memory
 * project_casa_manager_worker.md).
 *
 *   Devon ──phone──▶ MANAGER ──start_worker──▶ WORKER (own worktree + branch)
 *                       ▲   ◀──questions, reports──┘
 *                       └── a worker may itself be a manager (role "manager"),
 *                           down to `maxDepth` levels below the top.
 *
 * THE RULES THIS FILE ENFORCES
 *   - A manager does no hands-on work: its built-in tools are read-only
 *     (Read/Grep/Glob, AskUserQuestion), and it acts through the tools here.
 *   - Workers act freely (bypassPermissions) and NEVER reach Devon. A worker's
 *     AskUserQuestion, or any approval it triggers, becomes a question to its
 *     DIRECT parent, answered with message_worker. Worker asks never enter the
 *     session's phone-approval table (`RunnerSession.asks`), so the phone's
 *     `answer` path cannot see them, and nothing here can reach a manager's
 *     own phone approvals: only `RunnerSession.answer()` resolves those, and
 *     only casa's `answer` request calls it.
 *   - No scope locks: workers run in parallel (Devon, 2026-12-02). A start
 *     whose named paths overlap a live worker's gets a hint, never a refusal;
 *     git overlap meets at merge_worker, which the manager resolves. A
 *     sub-worker's scope must still sit inside its manager's.
 *   - Caps: depth (default 2 below the top manager), active workers per tree
 *     (default 6), and a per-worker time and usage budget.
 *   - The billing guards are not here and need not be: every worker is an
 *     ordinary RunnerSession, built by the runner with the same env builder
 *     and the same two gates. test/team.test.mjs proves a worker cannot escape.
 *
 * Everything with a side effect (sessions, git, frames, the clock) is injected.
 */
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { linkedWorktree } from './repofiles.mjs';
import { samePath, WorktreeLocks } from './worktree.mjs';
import { FINISHED } from './hygiene.mjs';
import { APPROVAL_CEILINGS, APPROVAL_HOURS, budgetMax, mergeLimits, workerCaps } from './projects.mjs';
import { compactRefused, CONTEXT_DEFAULTS, conversationOf, idleCompactMs, kTok, newSessionContext, noteCompaction, noteRefusal, noteResponse, NUDGE_MARK, nudgeDecision, nudgeText, ROTATE_MARK, rotateDue } from './context.mjs';
import {
  SAVE_DESCRIPTION, saveShape, LIST_DESCRIPTION, GET_DESCRIPTION, DELETE_DESCRIPTION, SHARE_DESCRIPTION, REVOKE_DESCRIPTION,
  listShape, getShape, deleteShape, shareShape, revokeShape,
} from './library-save.mjs';
import { IMAGE_DESCRIPTION, imageShape, RUN_DESCRIPTION, runShape, STATUS_DESCRIPTION } from './comfy.mjs';
import { WAKE_PC_DESCRIPTION, wakePcShape } from './wakepc.mjs';
import { MACHINE_LOCK_DESCRIPTION, machineLockShape } from './machine-lock.mjs';
import { VAULT_ADD_DESCRIPTION, VAULT_SEARCH_DESCRIPTION, vaultAddShape, vaultSearchShape } from './vault.mjs';
import { DESCRIPTIONS as HARNESS_DESCRIPTIONS, shapes as harnessShapes } from './harness.mjs';

export const TEAM_DEFAULTS = Object.freeze({
  maxDepth: 2,
  // The SOFT cap: a team's normal size (src/projects.mjs workerCaps).
  maxWorkers: 10,
  // What a manager may use on its own judgement; above it only Devon's
  // temporary approval (request_more_workers) raises the cap, to 15 or 20.
  selfMax: 10,
  budgetMinutes: 240,
  // Input-token equivalents: input 1, cache write 1.25, cache read 0.1, output 5
  // (API list-price RATIOS, used as a relative weight only, never as money).
  budgetUnits: 12_000_000,
});

/**
 * A worker's budget is not a kill switch (Devon, 2026-12-10: "I keep having
 * workers hit a message limit and then stopping"; 22 workers were cut off
 * mid-tool by the usage budget and 18 by the time budget in ten days, each
 * leaving uncommitted work and no report). At BUDGET_WARN of either budget
 * the worker is told to plan its finish; at 100 % it is told to commit and
 * report NOW and gets a grace (BUDGET_GRACE_UNITS more of its usage budget,
 * BUDGET_GRACE_MS more time); only past the grace is it stopped. Its manager
 * hears each step and can raise the budget (message_worker `budget`).
 */
export const BUDGET_WARN = 0.8;
export const BUDGET_GRACE_UNITS = 0.15;
export const BUDGET_GRACE_MS = 15 * 60_000;

/**
 * What a top manager is told when it tries a tool while Devon is owed a reply
 * and the grace (GATE_GRACE_MS) has passed (the PreToolUse gate, Team.gate). Devon, 2026-12-02: a manager read his
 * message and went straight into start_worker and a 50-minute wait, then told
 * its workers he had "been asked" when it had never written a word to him.
 */
export const REPLY_FIRST_MAX = 160;

/**
 * The refusal QUOTES Devon's latest message. The old wording ("Devon wrote to
 * you and has had no reply") was read by the model as a second, hidden
 * message: on 2026-12-02 (TV box, 19309b3b) it told Devon three times "I
 * can't see your latest message, please resend" when the message was the
 * one that started its turn ("Plugged in", 03:15:14).
 */
export function replyFirst(text, waitedMs = 0) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  const q = !t ? '(an attachment, no text)' : `"${t.length > REPLY_FIRST_MAX ? `${t.slice(0, REPLY_FIRST_MAX)}…` : t}"`;
  const s = Math.max(0, Math.round(waitedMs / 1000));
  return `You haven't replied to Devon yet and he's been waiting ${s}s. His message (the one you just read): ${q}. Write him a one-line reply now, then continue.`;
}

const blocks = (content) => (typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? []);

/** Its first start was held by an update (Team.hold): it has no conversation yet. */
const neverStarted = (n) => !!n.held?.some((h) => !h.resume);

/** The text blocks of a start/send `content` (a string, or content blocks). */
export function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

/**
 * How long the gate gives the runner's message loop to catch up with text the
 * model already wrote. The CLI sends the assistant text before the hook
 * callback, but the runner consumes messages on its own loop (uploads, events),
 * so the callback can land first; without this a reply that is already on its
 * way would be refused and the model asked to say it twice.
 */
export const GATE_SETTLE_MS = 1500;

/**
 * How long after Devon's message (from when the model could read it) a top
 * manager may use tools freely before replying. Quick lookups before answering
 * are natural: the old gate refused the first Glob of every turn, and on
 * 2026-12-02 (Drawing Automation, 16:41) a manager retried it, was refused
 * twice, then complained to Devon. The gate exists so he never waits long in
 * silence; 20 s of tool use is not that.
 */
export const GATE_GRACE_MS = 20_000;

/** What a manager may use itself. Everything hands-on is delegated. */
export const MANAGER_BUILTINS = Object.freeze(['Read', 'Grep', 'Glob', 'AskUserQuestion']);

/**
 * A manager never prompts (Devon, 2026-12-01: only AskUserQuestion and Plan
 * approvals reach the phone). It is limited by which tools EXIST, not by
 * prompts: in `default` mode a Read outside its cwd became a phone approval.
 */
export const MANAGER_MODE = 'bypassPermissions';

/** Belt and braces behind `tools`: every state-changing built-in, refused by name even if one slipped in. */
export const MANAGER_DISALLOWED = Object.freeze(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'BashOutput', 'KillShell', 'Monitor', 'PowerShell']);

/**
 * Built-in tools a worker must not have. Each one is a path to Devon or out of
 * the worker's lane — all present in CLI 2.1.332's bypass tool list (probed
 * 2026-12-01): a push to his phone, messages to other agents on the box,
 * remote triggers, cron jobs that outlive the worker, and leaving its worktree.
 */
export const WORKER_DISALLOWED = Object.freeze([
  'PushNotification', 'RemoteTrigger', 'SendMessage', 'ListAgents', 'SendToProject', 'SendToProjectContext',
  'CronCreate', 'CronDelete', 'ScheduleWakeup', 'EnterWorktree', 'ExitWorktree',
]);

/*
 * Aliases on purpose: the SDK's bundled Claude Code maps them to the newest model of each family,
 * so a new model arrives with an SDK bump (package.json), not a code change. SDK 0.3.354
 * (Claude Code 2.1.354): opus -> claude-opus-5-6, sonnet -> claude-sonnet-5-6, haiku -> claude-haiku-5-5
 * (probed 2026-12-21; 0.3.333 still gave the 5.5 ids).
 */
export const DEFAULT_MODELS = Object.freeze({ light: 'haiku', standard: 'sonnet', heavy: 'opus' });

/**
 * The model a MANAGER session (top manager or sub-manager) runs when nobody
 * chose one (Devon, 2026-12-14: managers default to Opus; workers keep the
 * tiers above). An explicit model always wins. Env CASA_MANAGER_MODEL tunes
 * it; casa has the same constant in src/claude.ts.
 */
export const DEFAULT_MANAGER_MODEL = process.env.CASA_MANAGER_MODEL || 'opus';

/**
 * Fable is only ever Devon's fresh pick for a manager (Devon, 2026-12-30): a
 * successor (rotate_self, Hand off) does not carry it over, and a manager that
 * wants a Fable sub-manager asks him. Same functions in src/claude.ts.
 */
export const isFable = (model) => /fable/i.test(String(model ?? ''));
export const successorModel = (model) => (isFable(model) ? DEFAULT_MANAGER_MODEL : model);

/** The alias of a resolved model id's family ("claude-opus-5-5[1m]" -> "opus[1m]"); anything else as it is. Same function in src/claude.ts. */
export const familyAlias = (id) => id.replace(/^claude-(opus|sonnet|haiku|fable)-\d[\w.-]*/, '$1');

/** How long message_project waits for casa to confirm before saying it is still on its way. */
export const XP_REPLY_MS = 20_000;
/** How long a refused start_worker call stays kept for `again: true`. */
export const HELD_START_MS = 30 * 60_000;
/**
 * start_worker {machine}: how long it waits for casa (waking the machine can take
 * minutes) before saying it is on its way. A `worktree add` there may run
 * longer (src/worktree.mjs DEFAULT_WORKTREE_ADD_TIMEOUT_MS, 30 min): the
 * manager then gets the result or error as a [team] note.
 */
export const REMOTE_START_MS = 12 * 60_000;
/** message_worker / stop_worker on a worker that runs on another machine: how long it waits for casa. */
export const REMOTE_OP_MS = 90_000;

/**
 * What a worker started for a manager on ANOTHER machine (start_worker
 * {machine}) reads before its task: where it runs, that its branch must be
 * pushed for the manager to merge it, and that this machine's copy of the
 * repo may be behind.
 */
export function remoteBrief({ here, from, target }) {
  return `[casa: you run on ${here} for a manager on ${from}.] Your worktree is on ${here}, so your manager cannot see it: ` +
    `before you start, run \`git fetch origin\`${target ? ` and, while your branch has no commits of yours, \`git reset --hard origin/${target}\` (this machine's copy may be behind)` : ''}; ` +
    `when your work is committed, push YOUR branch (\`git push -u origin HEAD\`, never main, never --force) before you report, and name the branch in your report, so your manager can fetch and merge it. ` +
    `Run heavy jobs (ffmpeg, renders, builds) here on ${here}: that is why you were started here; never use ${from}'s resources for them (no ssh to it to run them).`;
}

/**
 * A worker the last runner process left mid-task is resumed once per restart
 * (resumeLost), at most this many times in RESTART_RESUME_WINDOW_MS: a runner
 * in a crash loop does not keep relaunching the same work.
 */
export const RESTART_RESUME_CAP = 3;
export const RESTART_RESUME_WINDOW_MS = 24 * 3_600_000;

/**
 * A worker the runner stopped for a DELIBERATE update (pause then update, or
 * any self_update that restarts) is not a crash: its resume does not count
 * against RESTART_RESUME_CAP. It has its own, larger allowance, so a runner
 * updated many times in a day still stops relaunching the same work at some point.
 */
export const UPDATE_RESUME_CAP = 8;
/** A worker's state detail while its turn is held for a runner update (op pause). */
export const PAUSE_DETAIL = 'paused for runner update';

/** The message a worker resumed after a runner UPDATE reads (not a crash: nothing was lost but the process). */
export function updateText(at, reason) {
  return `[runner update] The casa runner on this machine updated${at ? ` (${new Date(at).toISOString()})` : ''}${reason ? ` (${reason})` : ''}, which ended your session. `
    + 'You have been resumed automatically: continue your task. Background jobs and shells you had started are gone, and a question you had '
    + 'asked your manager was not answered (ask again if you still need it). First check the current state (git status, files, test output) '
    + 'and do not redo steps that are already finished; then carry on and report as usual when done.';
}

export function restartText(at) {
  return `[runner restart] The casa runner on this machine restarted${at ? ` (${new Date(at).toISOString()})` : ''} while you were working, which ended your session. `
    + 'It has been resumed automatically: continue your task. Background jobs and shells you had started are gone, and a question you had '
    + 'asked your manager was not answered (ask again if you still need it). First check the current state (git status, files, test output) '
    + 'and do not redo steps that are already finished; then carry on and report as usual when done.';
}

/** The branch a worktree's HEAD names (read from its files, no git), or null. */
export function worktreeBranch(dir) {
  try {
    const dotgit = join(dir, '.git');
    let gitdir = dotgit;
    if (statSync(dotgit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, 'utf8'));
      if (!m) return null;
      gitdir = m[1].trim();
      if (!/^([a-zA-Z]:)?[\\/]/.test(gitdir)) gitdir = join(dir, gitdir);
    }
    const head = readFileSync(join(gitdir, 'HEAD'), 'utf8').trim();
    const r = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return r ? r[1] : null;
  } catch { return null; }
}

const IN_PROGRESS_GIT = [['rebase-merge', 'a rebase'], ['rebase-apply', 'a rebase'], ['MERGE_HEAD', 'a merge'], ['CHERRY_PICK_HEAD', 'a cherry-pick'], ['REVERT_HEAD', 'a revert'], ['BISECT_LOG', 'a bisect']];

/**
 * What a worker's worktree is right now, read from git's files (no git run):
 * { linked, registered, gitdir, branch, head, inProgress, locked } or null
 * when `dir` is not a git checkout. `linked` is false for a main checkout
 * (its .git is a directory); `registered` says the main repository still
 * lists it (its admin dir points back at this path).
 */
export function worktreeState(dir) {
  try {
    const dotgit = join(dir, '.git');
    const st = statSync(dotgit);
    let gitdir = dotgit;
    let linked = false;
    let registered = true;
    if (st.isFile()) {
      linked = true;
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, 'utf8'));
      if (!m) return null;
      gitdir = m[1].trim();
      if (!/^([a-zA-Z]:)?[\\/]/.test(gitdir)) gitdir = join(dir, gitdir);
      try {
        const back = readFileSync(join(gitdir, 'gitdir'), 'utf8').trim();
        registered = samePath(back, dotgit) || samePath(dirname(back), dir);
      } catch { registered = false; }
    }
    const head = readFileSync(join(gitdir, 'HEAD'), 'utf8').trim();
    const r = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    let sha = r ? null : (/^[0-9a-f]{7,64}$/i.test(head) ? head : null);
    if (r) {
      let common = gitdir;
      try { common = join(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim()); } catch { /* a main checkout */ }
      for (const g of [gitdir, common]) {
        try { sha = readFileSync(join(g, 'refs', 'heads', ...r[1].split('/')), 'utf8').trim(); break; } catch { /* next */ }
      }
      if (!sha) {
        try { sha = readFileSync(join(common, 'packed-refs'), 'utf8').split('\n').map((l) => l.split(' ')).find((x) => x[1] === `refs/heads/${r[1]}`)?.[0] ?? null; } catch { /* none */ }
      }
    }
    const busy = IN_PROGRESS_GIT.find(([f]) => existsSync(join(gitdir, f)));
    return { linked, registered, gitdir, branch: r ? r[1] : null, head: sha, inProgress: busy ? busy[1] : null, locked: existsSync(join(gitdir, 'locked')) };
  } catch { return null; }
}

/** States running right now. */
export const ACTIVE = new Set(['working', 'asking']);
/** The state a worker's own report puts it in. */
export const reportState = (r) => (r?.status === 'blocked' ? 'blocked' : r?.status === 'failed' ? 'failed' : 'done');

/**
 * A worker lost longer ago than this (its last activity) is never resumed by
 * itself: its manager is told and decides (Notivelo, 2026-12-09: 21 workers
 * lost across three Work PC crashes over two days).
 */
export const LOST_AUTO_MAX_AGE_MS = 24 * 3_600_000;
/** When a lost worker last did anything: the moment it was lost, near enough. */
export const lostSince = (n) => n.lastTs ?? n.updated ?? n.started ?? 0;

/**
 * Faults a RESUME can cause without anything being wrong with billing: the
 * Claude Code process could not open the old conversation (its transcript is
 * gone, or lives under another account's config), so the preflight found no
 * process to ask. A resume that ends like this, before the model said a word,
 * falls back to a fresh session (Team.continueFresh). Billing faults (API key,
 * wrong credential, overage, mode mismatch) are final and never retried.
 */
export const FRESH_FAULTS = new Set(['preflight_failed', 'preflight_unreadable', 'not_init']);
/** RunnerSession statuses mid-turn (runner.mjs MID_TURN; not imported: runner imports this file). */
const MID_TURN = new Set(['starting', 'running', 'waiting']);
const RELEASED = new Set(['merged', 'stopped', 'rotated']);
/**
 * Whether a worker's declared paths still matter to a new start: while it
 * runs, and for a git worker until its branch is merged or stopped. A finished
 * non-git worker's changes are already in the shared folder.
 *
 * Declared paths are only ever a HINT. A refusal protected nothing: a git
 * worker has its own branch and overlap surfaces at merge, and in a non-git
 * folder the paths are the manager's own guess, not enforced on the worker.
 * What refusals did was teach managers to queue unrelated work on a busy
 * worker (AudioBooks, 2026-12-02: a running "." worker refused a parallel
 * Percy Jackson search, so it was folded into the busy worker; later a remote
 * desktop setup sat queued the same way).
 */
export const pathsLive = (n) => !RELEASED.has(n.state) && !(n.state === 'done' && !n.branch);

export const CACHE_WARM_MS = 60 * 60_000;
/** How long a finished worker's report waits for disk hygiene before it goes without the result. */
export const HYGIENE_WAIT_MS = 120_000;

/** Reports landing within this long of each other reach an idle manager as ONE "[team]" message. */
export const WAKE_DEBOUNCE_MS = 1500;
/** A worker's update_manager wakes its manager at most this often; updates in between coalesce (the latest wins). */
export const UPDATE_GAP_MS = 60_000;
/** A manager whose session could not start is woken again after this long; its news waits in the inbox. */
export const WAKE_RETRY_MS = 60_000;

// ------------------------------------------------------------- scopes ---

/**
 * Repo-relative, forward-slash, no `..`, no absolute paths. '' = the whole tree.
 * With `o.notes` (start_worker) it is lenient where the intent is plain, and
 * says what it did in `o.notes`: no paths -> `o.dflt` (else the whole tree);
 * an absolute path inside `o.root` -> made relative; a glob -> its directory.
 * Without it (the strict form) those are errors.
 */
export function normScope(paths, o = {}) {
  const lenient = Array.isArray(o.notes);
  const say = (t) => { if (lenient) o.notes.push(t); };
  if (paths == null || (Array.isArray(paths) && paths.length === 0) || (lenient && typeof paths === 'string' && !paths.trim())) {
    if (!lenient) throw new Error('scope.paths must list at least one path (use "." for the whole tree)');
    const d = o.dflt ?? [''];
    say(`no scope.paths given: using ${showScope(d)}`);
    return [...d];
  }
  if (lenient && typeof paths === 'string') paths = [paths];
  if (!Array.isArray(paths)) throw new Error('scope.paths must be a list of repo-relative paths, e.g. {"paths":["src"]} ("." = everything)');
  if (paths.length > 40) throw new Error('scope.paths: at most 40 paths (name parent directories instead, or "." for everything)');
  const roots = [o.root].flat().filter(Boolean).map((r) => String(r).replace(/\\/g, '/').replace(/\/+$/, ''));
  const out = [];
  for (const raw of paths) {
    let p = String(raw ?? '').trim().replace(/\\/g, '/');
    if (/^([a-z]:)?\//i.test(p)) {
      const root = roots.find((r) => p.toLowerCase() === r.toLowerCase() || p.toLowerCase().startsWith(`${r.toLowerCase()}/`));
      if (!lenient || !root) throw new Error(`scope path ${p} is not inside the project${roots.length ? ` (${roots[0]})` : ''}: give paths relative to it, e.g. "src" ("." = everything); files outside the project need no scope`);
      p = p.slice(root.length).replace(/^\/+/, '') || '.';
      say(`scope path ${raw} taken as ${p}`);
    }
    p = p.replace(/\/\*\*?$/, '').replace(/\/+$/, '').replace(/^(\.\/)+/, '');
    if (p === '.' || p === '*' || p === '**') p = '';
    if (p.split('/').some((seg) => seg === '..')) throw new Error(`scope path ${raw} climbs out of the project: give paths inside it ("." = everything)`);
    if (/[*?[\]]/.test(p)) {
      if (!lenient) throw new Error(`scope path ${raw}: name files or directories, not glob patterns`);
      const segs = p.split('/');
      p = segs.slice(0, segs.findIndex((x) => /[*?[\]]/.test(x))).join('/');
      say(`scope path ${raw} is a glob: using its directory ${p || '(whole tree)'}`);
    }
    out.push(p.replace(/\/{2,}/g, '/'));
  }
  return [...new Set(out)];
}

const covers = (a, b) => a === '' || a === b || b.startsWith(`${a}/`);
/** Two scopes collide when any path of one is, contains, or sits inside a path of the other. */
export function overlaps(a, b) {
  for (const p of a) for (const q of b) if (covers(p, q) || covers(q, p)) return [p, q];
  return null;
}
/** Every path of `child` sits inside some path of `parent`. */
export const within = (child, parent) => child.every((c) => parent.some((p) => covers(p, c)));

export const showScope = (s) => (s.length ? s.map((p) => p || '(whole tree)').join(', ') : '(none)');

// --------------------------------------------------------------- units ---
export function unitsOf(u) {
  return (u.input ?? 0) + 1.25 * (u.cache_write ?? 0) + 0.1 * (u.cache_read ?? 0) + 5 * (u.output ?? 0);
}

const clipText = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };
/**
 * `s` cut to about `n` characters at a line or sentence end, with a marker
 * saying how much is left and how to get it (`how`). Short text is unchanged.
 */
export function capText(s, n, how = 'get_result detail:true') {
  const t = String(s ?? '').trim();
  if (t.length <= n) return t;
  const head = t.slice(0, n);
  let cut = head.lastIndexOf('\n');
  for (const m of head.matchAll(/[.!?;](?=\s)/g)) if (m.index + 1 > cut) cut = m.index + 1;
  if (cut < n * 0.6) cut = head.lastIndexOf(' ');
  if (cut < n * 0.6) cut = n;
  return `${t.slice(0, cut).trimEnd()} … (${t.length - cut} more chars: ${how})`;
}
/** A list cut to `n` items, the rest counted. */
export const capList = (a, n) => (!Array.isArray(a) ? a ?? null : a.length <= n ? a : [...a.slice(0, n), `… ${a.length - n} more`]);
/** start_worker's overlap hints: a count plus at most 3 examples instead of one line per past worker. */
export function collapseHints(hints, max = 3) {
  if (hints.length <= max) return hints;
  return [`${hints.length} live workers overlap these paths (any conflict shows at merge), e.g.: ${hints.slice(0, max).map((h) => clipText(h.split(':')[0], 160)).join('; ')}`];
}
const pct = (u) => (Number.isFinite(u) ? `${Math.round(u * 100)}%` : '?');
/** One line per account from AccountBook.summary(): usage of both windows, faults, token state. */
export function accountLines(sum, now = Date.now()) {
  if (!sum || !Array.isArray(sum.accounts)) return null;
  const left = (s) => { if (!Number.isFinite(s)) return ''; const h = (s * 1000 - now) / 3_600_000; return h <= 0 ? '' : ` (resets in ${h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} d`})`; };
  const lines = sum.accounts.map((a) => {
    const w = a.usage?.windows ?? {};
    const bits = [`5h ${pct(w.five_hour?.utilization)}${left(w.five_hour?.resetsAt)}`, `week ${pct(w.seven_day?.utilization)}${left(w.seven_day?.resetsAt)}`];
    if (a.token_state && a.token_state !== 'ok') bits.push(`token ${a.token_state}`);
    if (a.fault) bits.push(`fault: ${clipText(a.fault.detail ?? a.fault.code, 80)}`);
    return `${a.name}: ${bits.join(', ')}`;
  });
  lines.push(sum.mode === 'auto' ? 'new workers: casa picks the account per worker' : `new workers: pinned to ${sum.mode}`);
  return lines;
}
const ok = (data) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 1) }] });
const err = (text) => ({ content: [{ type: 'text', text }], isError: true });

// -------------------------------------------------------------- prompts ---

export function managerPrompt(n, o) {
  const m = { ...DEFAULT_MODELS, ...(n.models ?? {}) };
  const sub = n.depth > 0;
  return [
    sub
      ? `You are a SUB-MANAGER in a casa team, started by your manager (${n.parent.slice(0, 8)}). You never talk to Devon. Status goes to mcp__casa__update_manager; ask (AskUserQuestion or mcp__casa__ask_manager) only what you cannot continue without: it blocks you until answered.`
      : `You are the MANAGER for project "${n.project}" (${n.path ?? n.cwd}), driven from Devon's phone through casa (his home app) on ${o.machine}, on one of his Claude subscriptions (picked by availability, never a fixed default). Devon talks only to you.`,
    'You do no hands-on work (no editing files or running commands): you plan, read files (Read/Grep/Glob) and delegate to WORKERS with the mcp__casa__ tools.',
    'Each worker is a full-permission Claude Code session started in the project folder (own worktree and branch if git), so it loads the project\'s CLAUDE.md; name other notes it needs.',
    'It sees NONE of this conversation: give it a self-contained task and scope.paths (what it may change).',
    'Unrelated work gets a NEW worker in parallel; message_worker is only for a worker\'s own task (answers, corrections, scope changes).',
    'Heavy jobs (ffmpeg, video/image renders, big builds) belong on the Home PC, never on this machine\'s resources: start_worker {machine: "homepc", ...}. casa wakes it if asleep; the worker pushes its branch to origin and you merge from there.',
    `Brief each worker for the first result ${sub ? 'your manager' : 'Devon'} can see (found, queued, answered) and ${sub ? 'report' : 'tell him'} when it lands; long waits or monitoring are a later step.`,
    'Workers never talk to Devon. An "asks:" line blocks that worker until you answer with message_worker (decision allow/deny for a tool approval); "update:" lines need no answer.',
    sub
      ? 'After delegating, END YOUR TURN. Worker news reaches you by itself as "[team]" messages, which start your next turn.'
      : 'After delegating, reply to Devon in a line and END YOUR TURN. Worker news reaches you by itself as "[team]" messages, which start your next turn; Devon\'s messages reach you at once while you are idle.',
    'wait_for_workers returns a snapshot at once and never waits: do not poll it. When a worker reports, get_result and review its branch before every merge_worker into ' + (sub ? `your branch ${n.branch}` : 'the project\'s main branch') + '.',
    sub ? '' : 'A message from Devon outranks everything: reply to him in one or two lines straight away. A quick lookup first is fine, but about 20 seconds after his message, tool calls are refused until you have written to him.',
    sub ? '' : 'Whenever Devon must DO something (press a button, plug a cable, approve, decide), call notify_devon: it reaches his phone even when he is not looking at this chat. Never tell a worker that Devon has been asked unless you called notify_devon or he said so himself.',
    `Models: choose per task and give model_reason. Light "${m.light}": search, reading, mechanical edits, running tests or deploys from clear instructions.`,
    `Standard "${m.standard}": ordinary implementation. Heavy "${m.heavy}": hard design, subtle debugging, anything where a wrong answer is expensive.`,
    sub ? '' : `Deploying: follow the project's CLAUDE.md, README and skills, through a worker you start with role "deploy". ${n.askDeploy
      ? 'ASK BEFORE DEPLOY IS ON: Devon wants to approve every deploy. Starting a deploy worker asks him on his phone first; do not deploy any other way.'
      : 'Ask before deploy is OFF: you may deploy on your own once the work is merged and verified.'}`,
    capsLine(o, sub),
    sub
      ? 'When your part is merged into your branch and verified, call mcp__casa__report once (status, summary, what changed), then stop. Workers of yours still running then carry on under your manager, who gets their news instead of you.'
      : `list_workers shows your own context ("self"): compact_self past ~${kTok((o.context ?? CONTEXT_DEFAULTS).nudgeAt || 150_000)} tokens; rotate_self (Hand off) at a phase end. casa reminds you when your context passes that.`,
    o.saveToLibrary ? 'To keep a file for Devon (drawing, CAD, image, PDF, document), save it with mcp__casa__save_to_library and give him the link it returns.' : '',
    o.libraryOps ? 'To look at or remove what is kept: mcp__casa__library_list, library_get (download_to reads a file on this machine) and library_delete (exact id; only what Devon asked to remove).' : '',
    o.generateImage ? 'mcp__casa__generate_image makes an image (FLUX on the Home PC, engraving style by default) and saves it in the Library; comfy_run runs any ComfyUI workflow (inpainting, reference images).' : '',
    o.harnessOps ? 'mcp__casa__harness_* (capabilities, run, script, job, file, cancel, save, assets) drive the image & 3D harness on the Home PC: workflows, engine steps and your own scripts; finals go to the Library and previews can be copied here to look at.' : '',
    o.wakePc ? 'mcp__casa__wake_pc wakes a sleeping machine (e.g. "homepc") the way Devon\'s Wake button does, waits for it, and says why if it cannot.' : '',
    o.machineLock ? 'Several teams share the PCs (above all homepc). Work there that needs the screen, the GPU or a quiet PC runs under a machine lock, not under an agreement by message: tell the worker to use `casa-lock run --machine homepc --lock screen --reason "..." -- <command>`; mcp__casa__machine_lock {action:"status"} shows who holds and who waits. harness_* and image jobs queue by themselves.' : '',
    o.vaultSearch ? 'Devon\'s vault (whole vault): mcp__casa__vault_search finds items (ids, names, usernames; never values). A worker reads a value with `casa-vault get <id> --field password` in its shell. Never put a secret in chat, a report or a brief: tell workers to pipe it straight into the file or command that needs it.' : '',
    o.vaultAdd ? 'mcp__casa__vault_add creates a vault login with a password casa generates (never shown). A worker stores an existing secret with `casa-vault add --name X --username U --password-stdin` and changes items casa-vault created with `casa-vault set`; neither ever touches items humans made.' : '',
    sub ? '"[team]" messages come from casa, not Devon.' : '"[team]" messages come from casa, "[From the … manager" ones from another manager (answer with message_project); not Devon.',
    sub ? '' : 'Devon reads on a phone: keep replies short.',
  ].filter(Boolean).join(' ');
}

/** The manager prompt's limits line: the three worker tiers, said plainly. */
/** "2026-12-22 14:31 UTC": with the date, as an approval may end tomorrow. */
const utcAt = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export function capsLine(o, sub) {
  const c = workerCaps(o, o.now?.() ?? Date.now());
  const up = APPROVAL_CEILINGS.join(' or ');
  const tiers = c.free > c.soft
    ? `Workers: ${c.soft} active at once is the normal size of a team. You may go up to ${c.free} on your own judgement when the work really runs in parallel; no need to ask.`
    : `Workers: at most ${c.free} active at once in this team. Use up to that on your own judgement when the work really runs in parallel; no need to ask.`;
  const more = c.free >= Math.max(...APPROVAL_CEILINGS) ? ''
    : sub ? ` More than ${c.free} needs Devon's approval, which only the top manager can ask for: ask your manager.`
    : ` More than ${c.free} is for heavy use only and needs Devon's approval: call request_more_workers {want: ${up}, why}. It asks him on his phone and waits for his answer; if he approves, he picks the cap (${up}) and how long it lasts (${APPROVAL_HOURS.join(' or ')} hours) for this project, then it reverts by itself (ask again to renew).`;
  const now = c.approval ? ` Devon has approved up to ${c.approval.ceiling} until ${utcAt(c.approval.until)}.` : '';
  return `${tiers}${more}${now} At most ${o.maxDepth} levels below the top manager; each worker has a time and usage budget.`;
}

export function workerPrompt(n, o) {
  return [
    `You are a WORKER in a casa team, started by your manager (${n.parent.slice(0, 8)}). You never talk to Devon and nobody is watching live: work autonomously.`,
    n.role === 'deploy' ? 'Your task is a DEPLOY: follow the project\'s own deploy instructions exactly, and verify the result.' : '',
    `Your scope: ${showScope(n.scope)}. Change files only there; other workers own the rest.`,
    n.branch
      ? `You are in your own git worktree (${n.cwd}) on branch ${n.branch}. Commit your work on this branch with clear messages. Do not push, merge or rebase unless your manager asks, and never touch other worktrees or branches.`
      : `This project is not a git repository: you share ${n.cwd} with other workers, so stay strictly inside your scope.`,
    'Send progress or status with mcp__casa__update_manager (no answer comes). Ask your manager (AskUserQuestion or mcp__casa__ask_manager) only what you cannot continue without: it blocks you until answered.',
    'When finished or stuck, call mcp__casa__report once (status done|blocked|failed, summary, files changed, tests and results, anything your manager must know), then stop.',
    `Budget: about ${n.budget.minutes} minutes and ${Math.round(n.budget.units / 1000)}K usage units. At ${Math.round(BUDGET_WARN * 100)} % of either you are told to plan your finish; at 100 % you must commit and call report within ${BUDGET_GRACE_MS / 60_000} minutes, or you are stopped. If the task needs more, tell your manager early (it can raise your budget).`,
    o.saveToLibrary ? 'To keep a file in Devon\'s Library (casa Lab -> Library), use mcp__casa__save_to_library; put the link it returns in your report.' : '',
    o.libraryOps ? 'mcp__casa__library_list / library_get / library_delete view and remove Library items (delete only what your task names).' : '',
    o.generateImage ? 'mcp__casa__generate_image makes an image (FLUX on the Home PC, engraving style by default) and saves it in the Library; comfy_run runs any ComfyUI workflow (inpainting, reference images).' : '',
    o.harnessOps ? 'mcp__casa__harness_* (capabilities, run, script, job, file, cancel, save, assets) drive the image & 3D harness on the Home PC: workflows, engine steps and your own scripts; finals go to the Library and previews can be copied here to look at.' : '',
    o.wakePc ? 'mcp__casa__wake_pc wakes a sleeping machine (e.g. "homepc") the way Devon\'s Wake button does, waits for it, and says why if it cannot.' : '',
    o.machineLock ? 'The PCs are shared with other teams. For work that needs the screen (UI automation, screenshots), the GPU, or a quiet PC, take a machine lock first: `casa-lock run --machine homepc --lock screen|gpu|quiet --reason "..." [--wait 30m] -- <command>` waits in line, runs it and gives the lock back (`casa-lock help`); mcp__casa__machine_lock does the same step by step (acquire, renew, release, status). harness_* and image jobs queue for the GPU by themselves: no lock for those.' : '',
    o.vaultSearch ? 'Devon\'s vault: `casa-vault search <words>`, `casa-vault get <name-or-id> [--field password|username|notes|totp|uri|<custom>]` in your shell; `casa-vault add --name X [--username U] [--uri U] --password-stdin|--password-file F|--password-env VAR|--generate` stores a new login, `casa-vault set <id> ...` changes only items casa-vault created (`casa-vault help`). Never print a secret in chat or a report, and never put one on a command line: pipe it (e.g. `casa-vault get <id> --field password > file`, `printf %s "$PW" | casa-vault add --name X --password-stdin`).' : '',
    o.machine ? `Machine: ${o.machine}.` : '',
  ].filter(Boolean).join(' ');
}

// ----------------------------------------------------------------- team ---

export class Team {
  /**
   * @param {object} o
   * @param {object} o.sdk, o.z                     for building the MCP tools
   * @param {import('./worktree.mjs').Worktrees} o.wt
   * @param {(node, content) => object} o.launch    start (or resume) a node's session; returns the RunnerSession
   * @param {(sid) => object|null} o.live           the live RunnerSession for a sid
   * @param {(frame) => void} o.sendDurable
   * @param {(sid, e) => void} o.emit               a persisted event on a session's stream
   * @param {() => string[]} o.casaFeatures
   * @param {() => object|null} [o.accountUsage]   every account's state (AccountBook.summary)
   * @param {() => Promise<{account:string, reason:string|null}>} [o.pickAccount]   the account a NEW worker runs on; throws with the reason when none can
   * @param {object} [o.limits]                     overrides TEAM_DEFAULTS
   * @param {(project:string) => object|null} [o.projectLimits]   per-project overrides of the limits, by the top manager's project name (config, then live; read at every start_worker)
   * @param {() => string|null} [o.draining]   the refusal while the runner drains (op drain), else null
   * @param {() => boolean} [o.updateHold]   true while the runner pauses for an update (op pause): a worker's turn end is held, never nudged, failed or finished
   * @param {() => boolean} [o.updating]   true from the moment an update starts until this process exits or the update ends without a restart: news waits in the inbox (persisted), and the runner's launch keeps a start on its node (hold)
   * @param {string|null} [o.statePath]
   * @param {string} o.machine
   * @param {() => number} [o.now]
   * @param {(m:string) => void} [o.log]
   * @param {(node, args, signal) => Promise<{text:string}>} [o.saveToLibrary]   save_to_library (src/library-save.mjs); absent = no such tool
   * @param {{list,get,delete,share,revoke: (node, args, signal) => Promise<{text:string}>}} [o.libraryOps]   library_list/get/delete/share/revoke_share; absent = none of them
   * @param {(node, args, signal) => Promise<{text:string}>} [o.generateImage]   generate_image (src/comfy.mjs); absent = no such tool
   * @param {{run, status: (node, args, signal) => Promise<{text:string}>}} [o.imageOps]   comfy_run / comfy_status (src/comfy.mjs); absent = neither
   * @param {Record<string, (node, args, signal) => Promise<{text:string}>>} [o.harnessOps]   harness_* tools by name (src/harness.mjs); absent = none
   * @param {(node, args, signal) => Promise<{text:string}>} [o.wakePc]   wake_pc (src/wakepc.mjs); absent = no such tool
   * @param {(node, args, signal) => Promise<{text:string}>} [o.vaultSearch]   vault_search for managers (src/vault.mjs); absent = no such tool, no casa-vault prompt line
   * @param {(node, args, signal) => Promise<{text:string}>} [o.vaultAdd]      vault_add for managers (src/vault.mjs): create with a generated password; absent = no such tool
   * @param {(node, o:{cleanup?:Function}) => Promise<object|null>} [o.release]   disk hygiene for a finished/stopped worker's worktree (src/hygiene.mjs releaseWorktree); absent = the plain cleanup only
   * @param {() => Promise<{refuse:string|null, warn:string|null}>} [o.diskCheck]   the disk guard before a new worker (src/hygiene.mjs DiskGuard)
   */
  constructor(o) {
    this.o = o;
    this.L = mergeLimits(TEAM_DEFAULTS, o.limits);
    this.nodes = new Map();       // sid -> node (plain data, persisted)
    this.remoteStarts = new Map(); // startForRemote in flight: task key -> promise
    this.asks = new Map();        // qid -> { qid, sid, tool, input, text, resolve, kind, at }
    this.inbox = new Map();       // manager sid -> [item]
    this.devonOwed = new Map();   // top manager sid -> { at, seen, armed, text }: Devon wrote; cleared by the manager's text (replied)
    this.wakeTimers = new Map();
    this.timers = new Map();      // worker sid -> time-budget timer
    this.updates = new Map();     // worker sid -> { at, timer }: its last update_manager wake, and a deferred one
    this.notices = new Map();     // manager sid -> [text]  (setting changes, delivered on its next input)
    this.heldStart = new Map();   // manager sid -> { input, at }: its last refused start_worker call (again: true)
    this.seenMsg = new Map();     // sid -> Set(message.id) for usage dedupe
    this.nudged = new Set();
    this.xpWait = new Map();      // project_msg frame id -> resolve (casa's project_msg_result)
    this.rwWait = new Map();      // remote_worker(_op) frame id -> { kind, caller, a, machine, resolve } (casa's remote_worker_result)
    this.wakeFailed = new Set();  // manager sids whose last wake could not start their session (said once)
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    // Context control (src/context.mjs): the manager nudge's thresholds.
    this.ctxCfg = { ...CONTEXT_DEFAULTS, ...(o.context ?? {}) };
    // One lock per worktree: releases and launches never overlap (WorktreeLocks).
    this.locks = o.locks ?? new WorktreeLocks({ now: this.now });
    this.load();
  }

  /** The limits for the team whose top manager is `root` (a sid): the runner's, then its project's. */
  limitsFor(root) {
    const project = this.get(root)?.project;
    return mergeLimits(this.L, project ? this.o.projectLimits?.(project) : null);
  }

  // ------------------------------------------------------------ state ---
  load() {
    if (!this.o.statePath) return;
    let j;
    try { j = JSON.parse(readFileSync(this.o.statePath, 'utf8')); } catch { return; }
    for (const n of j.nodes ?? []) {
      // A worker that runs on another machine (remoteOn) or the stand-in of a
      // manager on another machine (proxyOf) has no session here: a restart
      // of this runner changes nothing about it.
      if (n.remoteOn || n.proxyOf) { delete n.pauseHeld; this.nodes.set(n.sid, n); continue; }
      // The runner restarted: no session survived it. Anything mid-flight is
      // LOST, visibly; its branch and worktree are still on disk for the manager.
      // A top manager is not: it is "working" for as long as it exists, and
      // the restart only closed its process. Every way back in (casa resuming
      // it, a held start, a [team] wake) relaunches it, so it stays working;
      // marked lost, start_worker refused it with "this manager is lost" until
      // casa happened to resume it (2026-12-02, TV box). A manager an older
      // runner saved as lost is put back.
      if (!n.parent) {
        if (n.state === 'lost') { n.state = 'working'; n.detail = null; }
        // Before v2 a handed-off manager's `model` was the id its alias had resolved to, not the choice.
        if (!(j.v >= 2) && n.model) n.model = familyAlias(n.model);
      }
      // A worker that already called report is finished, whatever its state
      // says: report() records the report at once but the state only follows
      // at its turn end, so a runner that died in between left it "working"
      // (then "lost"). Work PC 2026-12-07/08: ba07d384 and 8fa2b580 had
      // reported done and sat lost for two days. message_worker clears the
      // report, so a stored one is always the worker's latest word. Also
      // repairs state files an older runner saved as lost.
      else if (n.report && !n.report.synthetic && (ACTIVE.has(n.state) || n.state === 'lost')) {
        n.state = reportState(n.report);
        n.detail = `reported ${n.report.status} before the runner restarted`;
        delete n.restartLost;
        delete n.updateRestart;
        // The sweep (resumeLost) tells casa and the manager once.
        n.reportRepaired = this.now();
      }
      else if (ACTIVE.has(n.state)) {
        n.state = 'lost';
        n.detail = n.updateRestart ? `the runner updated while this was running (${n.updateRestart.reason ?? 'runner update'})` : 'the runner restarted while this was running';
        // resumeLost() decides, once, whether it carries on; persisted, so a
        // process that dies before deciding leaves it to the next one.
        n.restartLost = this.now();
      }
      delete n.pauseHeld;
      this.nodes.set(n.sid, n);
    }
    // News the last process had not delivered: deliverHeld() wakes its managers.
    for (const [key, map] of [['inbox', this.inbox], ['notices', this.notices]]) {
      for (const [sid, list] of Object.entries(j[key] ?? {})) if (this.nodes.has(sid) && Array.isArray(list) && list.length) map.set(sid, list);
    }
  }

  /** The state file's text: every node, and the news (and notices) not yet delivered to a manager, so an exit loses none. */
  stateBody() {
    const pending = (map) => Object.fromEntries([...map].filter(([sid, list]) => list.length && this.nodes.has(sid)));
    return JSON.stringify({ v: 2, nodes: [...this.nodes.values()], inbox: pending(this.inbox), notices: pending(this.notices) }, null, 1);
  }

  /** Run a timer's or event's callback: nobody is there to catch what it throws, and uncaught it ends the runner (src/crash.mjs). */
  guard(what, fn) {
    const bad = (e) => this.log(`team: ${what} failed: ${e?.stack ?? e}`);
    try { const r = fn(); if (typeof r?.then === 'function') r.then(null, bad); } catch (e) { bad(e); }
  }

  /** The state file, written NOW (an exit follows): for marks that must survive the process. */
  saveSync() {
    if (!this.o.statePath) return;
    // A save() in flight carries an older state and would land on top of this one: it saves again after itself.
    if (this.saving) this.dirty = true;
    try {
      writeFileSync(`${this.o.statePath}.sync.tmp`, this.stateBody(), { mode: 0o600 });
      renameSync(`${this.o.statePath}.sync.tmp`, this.o.statePath);
    } catch (e) { this.log(`team state not saved: ${e.message}`); }
  }

  /**
   * The runner is about to exit for an update it chose to make: every active
   * worker is marked, so after the restart resumeLost says "runner updated;
   * resumed" and counts it against UPDATE_RESUME_CAP, not the crash cap.
   * Written synchronously. Returns how many were marked.
   */
  markUpdateRestart(reason = 'runner update') {
    const at = this.now();
    let k = 0;
    for (const n of this.nodes.values()) {
      if (!n.parent || n.remoteOn || !ACTIVE.has(n.state)) continue;
      n.updateRestart = { at, reason: clipText(reason, 120) };
      k += 1;
    }
    this.saveSync();
    return k;
  }

  /** Workers whose turn end was held by a pause (op pause), for the runner to carry on if no restart follows. */
  pauseHeldNodes() { return [...this.nodes.values()].filter((n) => n.pauseHeld); }

  save() {
    if (!this.o.statePath || this.saving) { if (this.saving) this.dirty = true; return; }
    this.saving = true;
    const path = this.o.statePath;
    const body = this.stateBody();
    (async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, body, { mode: 0o600 });
      await rename(`${path}.tmp`, path);
    })().catch((e) => this.log(`team state not saved: ${e.message}`)).finally(() => {
      this.saving = false;
      if (this.dirty) { this.dirty = false; this.save(); }
    });
  }

  get(sid) { return this.nodes.get(sid) ?? null; }
  isWorker(sid) { const n = this.get(sid); return !!n && n.parent !== null; }

  /** Accepts a full sid or its first 8 characters, within `scopeOf`'s subtree. */
  resolveId(id, among) {
    const s = String(id ?? '').trim();
    const list = among ?? [...this.nodes.values()];
    return list.find((n) => n.sid === s) ?? list.find((n) => s.length >= 4 && n.sid.startsWith(s)) ?? null;
  }

  children(sid) { return [...this.nodes.values()].filter((n) => n.parent === sid && n.state !== 'rotated'); }
  subtree(sid) {
    const out = [];
    const walk = (p) => { for (const c of this.children(p)) { out.push(c); walk(c.sid); } };
    walk(sid);
    return out;
  }
  /** A sub-manager that called report: finished (or waiting for an answer), so it runs nobody until its manager messages it again. */
  handedUp(n) { return !!n.parent && n.role === 'manager' && !!n.report && ['done', 'blocked', 'failed', 'merged'].includes(n.state); }
  /**
   * Who directs `n` now: its parent, or, once that sub-manager has reported,
   * the next manager up. It hears `n`'s news and questions (wake) and may
   * message, stop and merge it.
   */
  managerOf(n) {
    let p = this.get(n.parent);
    while (p && this.handedUp(p)) p = this.get(p.parent);
    return p;
  }
  ancestors(n) {
    const out = [];
    let cur = n;
    while (cur?.parent) { cur = this.get(cur.parent); if (cur) out.push(cur); }
    return out;
  }
  activeInTree(root) { return [...this.nodes.values()].filter((n) => n.root === root && n.parent && ACTIVE.has(n.state)); }

  emitTeam(n, extra = {}) {
    this.o.emit(n.sid, { k: 'team', state: n.state, detail: n.detail ?? null, ...extra });
  }

  setState(n, state, detail = null, extra = {}) {
    n.state = state;
    n.detail = detail;
    n.updated = this.now();
    // When its work ended (a later merge or stop does not move it): what started after that in its worktree is not its own (runner.mjs janitorReap).
    if (FINISHED.includes(state)) n.ended ??= n.updated; else delete n.ended;
    this.emitTeam(n, extra);
    this.save();
  }

  // ---------------------------------------------------------- managers ---
  /**
   * The top manager of a session casa started (or resumed) in manager mode.
   * casa is authoritative for its settings; the repository is looked up here.
   */
  async addManager({ sid, project, cwd, path = null, askDeploy = false, models = null, fresh = false }) {
    let n = this.get(sid);
    // `path`: the project's own folder when the session runs in an ancestor of
    // it (a session moved to a project after it started). Workers start there,
    // so the project's CLAUDE.md loads for them.
    path = path && path !== cwd ? path : null;
    const repo = await this.o.wt.repoOf(path ?? cwd).catch(() => null);
    const branch = repo ? await this.o.wt.branchOf(repo.top).catch(() => null) : null;
    if (!n) {
      n = {
        sid, parent: null, root: sid, depth: 0, role: 'manager', project, cwd, path, title: null,
        repo: repo?.top ?? null, sub: repo?.sub ?? '', checkout: repo?.top ?? null, branch, base: null, worktree: null,
        scope: [''], task: null, model: null, modelReason: null, budget: null,
        state: 'working', detail: null, report: null, lastText: null, askDeploy: !!askDeploy, models: models ?? null,
        usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, units: 0 }, ctx: null, ...(fresh ? { ctxPost: 0 } : {}), lastTs: this.now(),
        started: this.now(), updated: this.now(),
      };
      this.nodes.set(sid, n);
    } else {
      // Resumed. The checkout's branch is re-read: it is where merges land.
      Object.assign(n, { project, path, askDeploy: !!askDeploy, models: models ?? n.models, repo: repo?.top ?? n.repo, checkout: repo?.top ?? n.checkout, branch: branch ?? n.branch });
      if (n.state !== 'rotated') n.state = 'working';
      // casa only resumes a manager Devon is using: it is not archived any more.
      if (n.retired) { delete n.retired; this.emitTeam(n, { retired: false }); }
    }
    this.save();
    return n;
  }

  /** casa's "ask before deploy" toggle (and model defaults) for a live or idle manager. */
  setSettings(sid, { askDeploy, models }) {
    const n = this.get(sid);
    if (!n || n.parent) throw new Error('not a top manager');
    const was = n.askDeploy;
    if (typeof askDeploy === 'boolean') n.askDeploy = askDeploy;
    if (models && typeof models === 'object') n.models = { ...DEFAULT_MODELS, ...models };
    if (typeof askDeploy === 'boolean' && askDeploy !== was) {
      this.notice(sid, askDeploy
        ? 'Devon turned ASK BEFORE DEPLOY ON: starting a deploy worker now asks him on his phone first; do not deploy any other way.'
        : 'Devon turned ask before deploy OFF: you may deploy on your own once work is merged and verified.');
    }
    this.save();
    return { askDeploy: n.askDeploy, models: n.models };
  }

  /** The model CHOSEN for a node (alias, id or null), never the id it resolved to: its relaunches and its successor use it. */
  setModel(n, model) {
    if (n.model === (model || null)) return;
    n.model = model || null;
    this.save();
  }

  notice(sid, text) {
    if (!this.notices.has(sid)) this.notices.set(sid, []);
    this.notices.get(sid).push(text);
    this.save();
  }

  /**
   * A runner-wide warning (the disk guard's critical level) to every top
   * manager with an open session, now, as a "[team]" note. Returns how many.
   */
  warnManagers(text) {
    let k = 0;
    for (const n of this.nodes.values()) {
      if (n.parent || n.retired || n.state === 'rotated' || n.state === 'stopped') continue;
      const s = this.o.live(n.sid);
      if (!s || s.closed) continue;
      const body = `[team] ${text}`;
      this.o.emit(n.sid, { k: 'user', text: body, by: 'team' });
      s.push([{ type: 'text', text: body }]);
      k += 1;
    }
    return k;
  }

  /** Pending notices as a "[team]" text block, for the manager's next input. Drains them. */
  takeNotices(sid) {
    const list = this.notices.get(sid) ?? [];
    this.notices.delete(sid);
    return list.length ? `[team] ${list.join(' ')}` : null;
  }

  // ------------------------------------------------------ session hooks ---
  /**
   * What the runner must add to a node's session: extra MCP tools, the
   * built-in tool set, the system prompt and the question router.
   */
  extrasFor(sid) {
    const n = this.get(sid);
    if (!n) return null;
    const isMgr = n.role === 'manager';
    const tools = [];
    if (isMgr) tools.push(...this.managerTools(n));
    if (n.parent) tools.push(...this.workerTools(n));
    if (this.o.saveToLibrary) tools.push(this.libraryTool(n));
    if (this.o.libraryOps) tools.push(...this.libraryOpTools(n));
    if (this.o.generateImage) tools.push(this.imageTool(n));
    if (this.o.imageOps) tools.push(...this.imageOpTools(n));
    if (this.o.harnessOps) tools.push(...this.harnessTools(n));
    if (this.o.wakePc) tools.push(this.wakePcTool(n));
    if (this.o.machineLock) tools.push(this.machineLockTool(n));
    if (isMgr && this.o.vaultSearch) tools.push(this.vaultSearchTool(n));
    if (isMgr && this.o.vaultAdd) tools.push(this.vaultAddTool(n));
    return {
      tools,
      allowedTools: tools.map((t) => `mcp__casa__${t.name}`),
      builtins: isMgr ? [...MANAGER_BUILTINS] : null,
      disallowedTools: isMgr ? [...MANAGER_DISALLOWED] : n.parent ? [...WORKER_DISALLOWED] : [],
      systemAppend: isMgr ? managerPrompt(n, { ...this.o, ...this.limitsFor(n.root) }) : workerPrompt(n, this.o),
      keepBase: !n.parent, // the top manager is on Devon's phone; a worker is not
      // Only a worker's questions are re-routed. A TOP manager's approvals stay
      // on the phone path (RunnerSession.asks, answered only by casa).
      routeAsk: n.parent ? (name, input, opts) => this.routeAsk(n, name, input, opts) : null,
      observe: (m) => this.observe(n, m),
      // The reply-first gate: ONLY the top manager, the one Devon talks to.
      // Sub-managers and workers never talk to him and are never gated.
      preToolUse: isMgr && !n.parent ? (input, opts) => this.gate(n.sid, input, opts) : null,
      // A manager idle with a large context compacts before the prompt cache
      // expires (src/context.mjs idleCompactMs; src/session.mjs armIdle).
      idleCompact: isMgr ? () => this.idleCompactPlan(n.sid) : null,
      hidesShowUser: !!n.parent,
    };
  }

  /** Every SDK message of a team session passes here (usage, context, turn ends). */
  observe(n, m) {
    // Devon's mid-turn message reaches the model at the next tool result (the
    // CLI attaches it there) or as the next turn. Text written before that was
    // written without having read him, so only text after it answers him.
    if ((m?.type === 'user' && !m.parent_tool_use_id) || m?.type === 'result') {
      const d = this.devonOwed.get(n.sid);
      if (d) { d.armed = true; d.seen ??= this.now(); }
    }
    if (n.paused && n.state === 'working') {
      if (m?.type === 'assistant') { n.paused = false; this.setState(n, 'working'); }
      else if (m?.type === 'system' && m.subtype === 'background_tasks_changed') this.setState(n, 'working', pausedDetail(this.o.live(n.sid)));
    }
    // The resumed session is talking: the resume worked, nothing to fall back from.
    if (m?.type === 'assistant' && n.resumeTry) delete n.resumeTry;
    if (m?.type === 'assistant' && !m.parent_tool_use_id) {
      const blocks = m.message?.content ?? [];
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (text) { n.lastText = clipText(text, 4000); n.lastTextAt = this.now(); }
      const use = blocks.filter((b) => b.type === 'tool_use').at(-1);
      if (use) n.lastTool = { id: use.id, name: use.name, arg: argSummary(use.input), at: this.now(), done: null };
      n.lastTs = this.now();
    }
    if (m?.type === 'user' && !m.parent_tool_use_id && n.lastTool && !n.lastTool.done && Array.isArray(m.message?.content)
      && m.message.content.some((b) => b.type === 'tool_result' && b.tool_use_id === n.lastTool.id)) n.lastTool.done = this.now();
    if (m?.type === 'assistant' && m.message?.usage) {
      const id = m.message.id;
      let seen = this.seenMsg.get(n.sid);
      if (!seen) { seen = new Set(); this.seenMsg.set(n.sid, seen); }
      const u = m.message.usage;
      if (!id || !seen.has(id)) {
        if (id) seen.add(id);
        const add = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cache_read: u.cache_read_input_tokens ?? 0, cache_write: u.cache_creation_input_tokens ?? 0 };
        for (const k of Object.keys(add)) n.usage[k] += add[k];
        n.usage.units = Math.round(unitsOf(n.usage));
        if (!m.parent_tool_use_id) noteResponse(n, add.input + add.cache_read + add.cache_write);
        n.lastTs = this.now();
        if (n.parent && n.budget?.units && ACTIVE.has(n.state)) queueMicrotask(() => this.guard('a budget check', () => this.checkBudget(n)));
      }
    }
    if (m?.type === 'system' && m.subtype === 'compact_boundary') {
      const c = m.compact_metadata ?? {};
      n.compactions = (n.compactions ?? 0) + 1;
      n.lastCompact = { at: this.now(), trigger: c.trigger ?? null, pre: c.pre_tokens ?? null, post: c.post_tokens ?? null };
      noteCompaction(n, c.post_tokens);
      this.save();
    }
    if (compactRefused(m)) noteRefusal(n);
    if (m?.type === 'result') queueMicrotask(() => this.guard(`the turn end of ${n.sid.slice(0, 8)}`, () => this.turnEnded(n, m)));
  }

  /**
   * A manager's turn ended: past nudgeAt tokens of context it is told so, once,
   * and again only after another nudgeEvery of growth. A notice, so it rides
   * the manager's NEXT input (Devon's message, a worker wake, a tool result):
   * no turn of its own, nothing on Devon's screen. Not while it hands off.
   */
  nudgeContext(n) {
    if (n.role !== 'manager' || n.state === 'rotating' || n.retired) return;
    // Age / compaction cap (top manager only: a sub-manager cannot rotate_self).
    const rot = n.parent ? null : rotateDue({ started: n.started, compactions: n.compactions, now: this.now(), last: n.rotateNudged ?? null }, this.ctxCfg);
    if (rot) {
      n.rotateNudged = this.now();
      this.notices.set(n.sid, [...(this.notices.get(n.sid) ?? []).filter((t) => !t.startsWith(ROTATE_MARK)), rot]);
      this.log(`manager ${n.sid.slice(0, 8)}: ${rot.slice(ROTATE_MARK.length).split(':')[0]}; told to rotate_self`);
    }
    const d = nudgeDecision(n.ctx, n.ctxNudged ?? null, this.ctxCfg);
    n.ctxNudged = d.last;
    if (!d.nudge) return;
    const list = (this.notices.get(n.sid) ?? []).filter((t) => !t.startsWith(NUDGE_MARK));
    list.push(nudgeText(n.ctx, this.ctxCfg));
    this.notices.set(n.sid, list);
    this.log(`manager ${n.sid.slice(0, 8)} context ${kTok(n.ctx)}: told to compact_self or rotate_self`);
  }

  /** ms until an idle manager should compact (src/session.mjs armIdle), or null. */
  idleCompactPlan(sid) {
    const n = this.get(sid);
    if (!n || n.role !== 'manager' || n.state === 'rotating' || n.state === 'rotated' || n.retired) return null;
    return idleCompactMs(conversationOf(n), this.ctxCfg);
  }

  turnEnded(n, m) {
    n.lastTs = this.now();
    const s = this.o.live(n.sid);
    const more = s && (s.queue.length > 0);
    if (n.role === 'manager') {
      if (n.state === 'rotating') { this.finishRotation(n); return; }
      this.nudgeContext(n);
      // A manager's turn is over: deliver anything its workers sent meanwhile.
      if (!more) this.kick(n.sid);
      // A sub-manager that reported goes on below, as a worker does. Without
      // a report it is idle between its workers' news: still working, no nudge.
      if (!n.parent || !n.report) { this.save(); return; }
    }
    if (!ACTIVE.has(n.state) || more) { this.save(); return; }
    if ([...this.asks.values()].some((a) => a.sid === n.sid)) return;
    // Stopped by the usage limit: not finished, not failed, not to be nudged
    // (that would only hit the limit again). The runner resumes it after the
    // reset (src/autoresume.mjs); its manager hears, without being woken.
    if (s?.limited) {
      n.paused = false;
      const at = s.limited.resetsAt ? `; it resumes by itself after the reset (${new Date(s.limited.resetsAt * 1000).toISOString().slice(11, 16)} UTC)` : '; no reset time was given, so it will NOT resume by itself';
      this.setState(n, 'working', `hit the usage limit${at}`);
      this.tell(n, { kind: 'update', text: `update: hit the Claude usage limit${at}` }, false);
      return;
    }
    // The runner is pausing for an update (op pause): the worker ended its
    // turn because it was told to (or was stopped at the deadline). Not a
    // failure, not a pause to nudge, not finished: it waits, still working,
    // and is resumed after the update (or carried on if none restarts).
    if (!n.report && this.o.updateHold?.()) {
      n.paused = false;
      n.pauseHeld = true;
      this.setState(n, 'working', PAUSE_DETAIL);
      return;
    }
    if (m.subtype !== 'success') {
      this.setState(n, 'failed', `its turn ended with ${m.subtype}`);
      this.tell(n, { kind: 'failed', text: `failed: its turn ended with ${m.subtype}${n.lastText ? `. Last words: ${clipText(n.lastText, 300)}` : ''}` });
      return;
    }
    if (n.report) {
      const state = reportState(n.report);
      this.setState(n, state, null, { report: n.report });
      // A sub-manager's workers carry on under its manager from here (managerOf),
      // and merge into that one's branch: this one's may go with its worktree.
      const up = this.managerOf(n);
      const theirs = this.subtree(n.sid).filter((c) => !RELEASED.has(c.state) && this.managerOf(c) === up);
      for (const c of theirs) if (c.target && up?.branch) c.target = up.branch;
      const left = theirs.filter((c) => ACTIVE.has(c.state) || c.state === 'blocked');
      const text = `reported ${n.report.status}: ${clipText(n.report.summary, 400)}${left.length ? ` [its workers still running, now yours: ${left.map((c) => this.brief(c)).join('; ')}]` : ''}`;
      // Finished (not blocked: that one waits for an answer in its worktree):
      // disk hygiene first, so the report says what happened to the worktree.
      if (state !== 'blocked' && this.o.release && n.worktree && !n.worktreeGone) {
        const report = n.report;
        const said = (extra) => { if (n.report === report) this.tell(n, { kind: 'report', text: `${text}${extra ? ` [${extra}]` : ''}` }); };
        let told = false;
        const late = setTimeout(() => { told = true; said('disk hygiene still running'); }, this.o.hygieneWaitMs ?? HYGIENE_WAIT_MS);
        late.unref?.();
        this.hygiene(n).then((r) => {
          clearTimeout(late);
          if (!told) said(r?.text ?? '');
          else if (r?.text) this.log(`worker ${n.sid.slice(0, 8)}: ${r.text}`);
        }).catch((e) => {
          clearTimeout(late);
          this.log(`hygiene of ${n.sid.slice(0, 8)} failed: ${e?.stack ?? e}`);
          if (!told) said(`disk hygiene failed: ${e?.message ?? e}`);
        });
        return;
      }
      this.tell(n, { kind: 'report', text });
      return;
    }
    // Ended without a report. That is a PAUSE, not the end: a worker waiting
    // on background jobs is resumed by the SDK when one finishes (AudioBooks,
    // 2026-12-02: one marked done at its first pause, its real report later
    // went nowhere). It stays active; its words ride the manager's next wake
    // without waking it, and only its session closing idle (sessionEnded)
    // says it stopped without a report. One reminder first, unless it is
    // plainly waiting on its jobs.
    if (!this.nudged.has(n.sid) && s && !s.closed && !s.bg?.size) {
      this.nudged.add(n.sid);
      const text = '[team] You ended your turn without calling mcp__casa__report. If you are finished or stuck, call it now (once); otherwise carry on.';
      this.o.emit(n.sid, { k: 'user', text, by: 'team' });
      s.push([{ type: 'text', text }]);
      return;
    }
    if (n.lastText && n.lastTextAt !== n.saidAt) {
      n.saidAt = n.lastTextAt;
      this.inbox.set(n.parent, (this.inbox.get(n.parent) ?? []).filter((i) => !(i.sid === n.sid && i.kind === 'said')));
      this.tell(n, { kind: 'said', text: `(said) ${clipText(n.lastText, 600)}` }, false);
    }
    n.paused = true;
    this.setState(n, 'working', pausedDetail(s));
  }

  /** The account `sid`'s new process runs on (the runner picks it at every launch). */
  setAccount(sid, account, reason = null) {
    const n = this.get(sid);
    if (!n || n.account === account) return;
    n.account = account;
    if (reason) n.accountReason = clipText(reason, 300);
    this.save();
  }

  /**
   * A session ended (closed, error, fault). `info`: the runner's view of how
   * (`fault` {code, detail}, `detail` its last status detail), so the reason
   * reaches the manager instead of a bare "(fault)".
   */
  sessionEnded(sid, status, info = {}) {
    const n = this.get(sid);
    if (!n || !n.parent) return;
    this.releaseAsks(n, 'Session closed.');
    if (n.state === 'asking') n.state = 'working';
    // Closed by a pause's update (or stopped at its deadline): still working,
    // resumed after the restart. A billing fault is still final.
    if (ACTIVE.has(n.state) && status !== 'fault' && this.o.updateHold?.()) {
      n.paused = false;
      n.pauseHeld = true;
      if (n.detail !== PAUSE_DETAIL) this.setState(n, 'working', PAUSE_DETAIL);
      return;
    }
    // The whole fault (a launch failure carries its cwd, exit code and stderr: session.mjs launchFailure).
    const reason = info?.fault ? `${info.fault.code}: ${clipText(info.fault.detail ?? '', 2000)}` : info?.detail ? clipText(info.detail, 600) : '';
    const said = `${status}${reason ? `: ${reason}` : ''}`;
    // A RESUME that died before the model said a word (its old conversation
    // could not be opened): carry on in a fresh session on the same branch.
    const tried = n.resumeTry;
    delete n.resumeTry;
    if (tried && ACTIVE.has(n.state) && (status === 'error' || (status === 'fault' && FRESH_FAULTS.has(info?.fault?.code)))) {
      this.continueFresh(n, `its old session could not be resumed (${said})`, tried).catch((e) => {
        this.log(`fresh continuation of ${n.sid.slice(0, 8)} failed: ${e?.stack ?? e}`);
        this.setState(n, 'failed', `its session stopped (${said}); a fresh session could not start: ${e?.message ?? e}`);
        this.tell(n, { kind: 'failed', text: `failed: its Claude Code session could not be resumed (${said}) and a fresh session could not start: ${e?.message ?? e}` });
      });
      return;
    }
    if (ACTIVE.has(n.state) && (status === 'fault' || status === 'error')) {
      this.setState(n, 'failed', `its session stopped (${said})`);
      this.tell(n, { kind: 'failed', text: `failed: its Claude Code session stopped (${said})` });
    } else if (n.state === 'working' && n.paused) {
      // Closed idle after a pause: nothing can resume it now but its manager.
      n.paused = false;
      n.report = { status: 'done', summary: n.lastText ?? '(no report and no final text)', synthetic: true };
      this.setState(n, 'done', 'stopped without a report; its last message stands in', { report: n.report });
      this.tell(n, { kind: 'report', text: `stopped without a report (idle, no background jobs). Its last message: ${clipText(n.lastText ?? '(none)', 400)}` });
    }
  }

  // ------------------------------------------------- after a restart ---
  /**
   * The lost-worker sweep, at every runner start (main.mjs, via the runner's
   * resumeLostWorkers) and on casa's "List lost workers" (op lost_workers):
   *   - a worker the last process left mid-task (load() marked it lost,
   *     restartLost) is resumed once, in its own session and worktree, with a
   *     message saying the runner restarted; where that is not safe it stays
   *     lost with the reason;
   *   - a worker lost EARLIER (an older runner, an earlier crash) whose
   *     manager was never told is handled the same way, once;
   *   - either way, one lost longer than LOST_AUTO_MAX_AGE_MS ago is never
   *     resumed by itself: it is listed as "needs your decision";
   *   - a worker whose stored report load() let win (it had reported before
   *     the crash) is told to casa and its manager as reported.
   * Each direct parent hears about all of its workers in ONE "[team]"
   * message (tell() + the wake debounce). Every worker is told once: the
   * `lostNotified` mark is persisted, so a later start says nothing new.
   *
   * @param {object} [o]
   * @param {(n) => Promise<string|null>} [o.check]   the runner's say: a reason not to resume (preflight fault, account at its limit), or null
   * @param {(n) => object[]} [o.extra]   content queued for it when a pause stopped it
   * @param {string|null} [o.project]   only this project's workers (casa's per-project button)
   * @returns {Promise<Array<{sid:string, resumed:boolean, why?:string, decision?:true, reported?:string}>>}
   */
  async resumeLost({ check = async () => null, extra = () => [], project = null } = {}) {
    const out = [];
    const mine = (n) => n.parent && !n.remoteOn && (!project || n.project === project);
    // Reported before the crash: done (or blocked/failed) after all. casa and the manager hear it once.
    for (const n of [...this.nodes.values()].filter((x) => mine(x) && x.reportRepaired)) {
      delete n.reportRepaired;
      this.setState(n, n.state, n.detail, { report: n.report });
      this.tell(n, { kind: 'report', text: `reported ${n.report.status} before the runner restarted (it was not marked finished then; it is now): ${clipText(n.report.summary, 400)}` });
      out.push({ sid: n.sid, resumed: false, reported: n.report.status });
    }
    // Parents first: a sub-manager carrying on is there to hear about its own workers.
    const lost = [...this.nodes.values()].filter((n) => mine(n) && n.state === 'lost' && (n.restartLost || !n.lostNotified)).sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0));
    for (const n of lost) {
      const at = n.restartLost ?? lostSince(n);
      delete n.restartLost;            // decided once per restart, whatever the outcome
      // A deliberate update (pause then update, or Update): said so, and its own allowance.
      const upd = n.updateRestart ?? null;
      delete n.updateRestart;
      const age = this.now() - lostSince(n);
      const old = age > (this.o.lostMaxAgeMs ?? LOST_AUTO_MAX_AGE_MS);
      let why = null;
      // A worktree that is gone (released, removed) is put back first; failing that, the reason.
      if (!old && n.worktree && n.branch && n.repo && !existsSync(n.worktree)) {
        try { await this.locks.run(this.lockKey(n), () => this.ensureWorktree(n)); } catch (e) { why = e.message; }
      }
      why ??= old ? `it was lost ${ago_(age)} ago (over 24 h), so it is not resumed by itself: needs your decision (message_worker to resume it, or stop_worker)` : this.restartBlock(n, upd);
      if (!why) { try { why = await check(n); } catch (e) { why = e?.message ?? String(e); } }
      if (!why) {
        const now = this.now();
        const key = upd ? 'updateResumes' : 'restartResumes';
        n[key] = [...(n[key] ?? []).filter((t) => now - t < RESTART_RESUME_WINDOW_MS), now];
        delete n.lostNotified;
        this.setState(n, 'working', null);
        this.armBudget(n);
        const note = await this.worktreeNote(n).catch(() => '');
        const text = (upd ? updateText(upd.at ?? at, upd.reason) : restartText(at)) + (note ? ` ${note}` : '');
        // Its start was held by the update: it has no conversation to resume, it starts now with its brief.
        const first = neverStarted(n);
        try {
          if (!first) this.o.emit(n.sid, { k: 'user', text, by: 'restart' });
          // A message that was queued for it when the pause stopped it rides along.
          let more = [];
          try { more = extra(n) ?? []; } catch { more = []; }
          this.relaunch(n, [...(first ? [] : [{ type: 'text', text }]), ...more], 'restart');
        } catch (e) { why = `the resume failed: ${e?.message ?? e}`; this.log(`resume of ${n.sid.slice(0, 8)} failed: ${e?.stack ?? e}`); }
        if (!why) {
          this.log(`worker ${n.sid.slice(0, 8)} resumed after the runner ${upd ? 'update' : 'restart'}`);
          this.tell(n, { kind: 'restart', text: first
            ? 'the runner restarted before it could start; it started now, with its task'
            : upd
            ? `runner updated; resumed (${upd.reason ?? 'runner update'}): automatically, in its own session and worktree, told to continue its task`
            : 'the runner restarted while it was working; resumed automatically in its own session and worktree, told to continue its task' });
          out.push({ sid: n.sid, resumed: true });
          continue;
        }
        delete n.resumeTry;
        clearTimeout(this.timers.get(n.sid));
      }
      // What happened, without a reason from an earlier sweep stacked on it.
      const base = String(n.detail ?? '').split('; not resumed: ')[0] || 'the runner restarted while this was running';
      const what = upd ? `the runner updated while this was running (${upd.reason ?? 'runner update'})` : base;
      n.lostNotified = this.now();
      this.setState(n, 'lost', `${what}; not resumed: ${why}`);
      this.log(`worker ${n.sid.slice(0, 8)} NOT resumed after the runner ${upd ? 'update' : 'restart'}: ${why}`);
      const keep = (n.branch ? ` Its branch ${n.branch}${n.worktree ? ` and worktree ${n.worktree}` : ''} are kept.` : '')
        + (n.held?.length ? ' What was sent to it during the update is kept too and reaches it first when it is resumed.' : '');
      const when = ` (last active ${ago_(age)} ago)`;
      this.tell(n, { kind: 'restart', text: upd
        ? `LOST: the runner updated while it was working (${upd.reason ?? 'runner update'}) and it was NOT resumed${when}: ${why}.${keep}`
        : `LOST: the runner restarted while it was working and it was NOT resumed${when}: ${why}.${keep}` });
      out.push({ sid: n.sid, resumed: false, why, ...(old ? { decision: true } : {}) });
    }
    if (!out.length) return out;
    this.save();
    return out;
  }

  /**
   * Devon's Resume on a lost worker (casa's "Lost: needs resume" group, op
   * resume_lost): its own session is resumed with the restart message (a
   * resume that cannot open falls back to a fresh session), and its manager
   * is told it was Devon.
   */
  resumeLostByDevon(sid) {
    const n = this.get(sid);
    if (!n || !n.parent) throw new Error('not a worker on this runner');
    if (n.state !== 'lost') throw new Error(`this worker is ${n.state}, not lost`);
    const s = this.o.live(sid);
    if (s && !s.closed) throw new Error('its session is open already');
    const was = n.detail;
    const w = n.branch && n.worktree ? worktreeState(n.worktree) : null;
    const where = w ? ` You are on ${w.branch ? `branch ${w.branch}${w.branch !== n.branch ? ` (your assigned branch was ${n.branch}); continue from there` : ''}` : 'a detached HEAD'}${w.head ? ` at ${w.head.slice(0, 10)}` : ''}${w.inProgress ? `; ${w.inProgress} is in progress there: finish or abort it first` : ''}.` : '';
    const text = `${restartText(lostSince(n))}${where} (Devon resumed you from casa.)`;
    delete n.restartLost;
    delete n.lostNotified;
    this.setState(n, 'working', null);
    this.armBudget(n);
    this.o.emit(n.sid, { k: 'user', text, by: 'restart' });
    try { this.relaunch(n, [{ type: 'text', text }], 'devon'); } catch (e) {
      clearTimeout(this.timers.get(n.sid));
      this.setState(n, 'lost', was);
      throw new Error(`the resume failed: ${e?.message ?? e}`);
    }
    this.tell(n, { kind: 'restart', text: `Devon resumed it from casa (it was lost${was ? `: ${clipText(was, 200)}` : ''}); told to continue its task` });
    return { resumed: true, sid };
  }

  /** Every worker currently lost (casa's "List lost workers"), newest first. */
  lostList(project = null) {
    const now = this.now();
    return [...this.nodes.values()].filter((n) => n.parent && !n.remoteOn && n.state === 'lost' && (!project || n.project === project))
      .sort((a, b) => lostSince(b) - lostSince(a))
      .map((n) => {
        const age = now - lostSince(n);
        const old = age > (this.o.lostMaxAgeMs ?? LOST_AUTO_MAX_AGE_MS);
        return {
          id: n.sid.slice(0, 8), sid: n.sid, title: n.title ?? null, project: n.project ?? null, manager: n.parent, branch: n.branch ?? null,
          last_active: lostSince(n) || null, age_ms: age, reason: n.detail ?? null, notified: n.lostNotified ?? null,
          auto_resume: old ? 'no: lost over 24 h ago, needs its manager\'s decision' : n.restartLost ? 'pending: decided at this start' : 'no: already decided (see reason)',
        };
      });
  }

  /**
   * Resume a worker's own (closed) session with `content`. Marked, so a
   * resume that dies before the model speaks falls back to a fresh session
   * (sessionEnded -> continueFresh) instead of failing the worker. What an
   * update held for it (hold) goes first; one held before its first start is
   * started, not resumed. Null when an update holds this too.
   */
  relaunch(n, content, by) {
    const held = n.held ?? [];
    const first = neverStarted(n);
    const all = [...held.flatMap((h) => blocks(h.content)), ...blocks(content)];
    delete n.held;
    n.touchedAt = this.now();
    if (!first) n.resumeTry = { at: this.now(), by, text: clipText(textOfContent(all), 4000) };
    try {
      const s = this.o.launch(n, all, first ? { resume: false, account: n.account } : { resume: true });
      if (held.length) this.save();
      return s;
    } catch (e) {
      delete n.resumeTry;
      if (held.length) n.held = held;
      throw e;
    }
  }

  // ------------------------------------------------- during an update ---
  /**
   * A worker's or sub-manager's start while the runner updates (the runner's
   * launch): kept on its node, on disk at once (an exit follows). relaunch
   * delivers it: resumeLost after the restart, deliverHeld without one.
   */
  hold(n, content, resume) {
    n.held = [...(n.held ?? []), { content, resume: !!resume, at: this.now() }];
    this.saveSync();
  }

  /**
   * After the restart's lost-worker sweep, or when an update ends without a
   * restart: start what hold() kept, and wake every manager with news that
   * waited. One still lost keeps its held input until it is resumed; one that
   * cannot start is lost, visibly. Returns how many starts were delivered.
   */
  deliverHeld() {
    let k = 0;
    for (const n of [...this.nodes.values()]) {
      if (!n.held?.length || n.state === 'lost') continue;
      if (!n.parent || n.retired || RELEASED.has(n.state)) { delete n.held; this.save(); continue; }
      try { this.relaunch(n, [], 'held'); k += 1; } catch (e) {
        const why = `it could not be started after the runner update: ${e?.message ?? e}`;
        this.log(`held start of ${n.sid.slice(0, 8)} failed: ${e?.stack ?? e}`);
        n.lostNotified = this.now();
        this.setState(n, 'lost', why);
        this.tell(n, { kind: 'restart', text: `LOST: ${why}. What was sent to it is kept: message_worker resumes it.` });
      }
    }
    for (const sid of [...this.inbox.keys()]) this.kick(sid);
    return k;
  }

  /**
   * A worker whose session cannot be resumed carries on as a NEW worker
   * (new session id, so no clash with the old transcript) in the same
   * worktree and branch, briefed with its original task plus what the branch
   * already has (commits, uncommitted files) and its last report and words.
   * The old one is stopped with a pointer (`continuedAs`; its manager's
   * message_worker/get_result/merge_worker on the old id reach the new one);
   * its worktree passes to the new one. Its manager is told.
   */
  async continueFresh(old, why, tried = null) {
    // Its worktree may have been released meanwhile (Work PC 2026-12-09: the
    // fresh session launched into a folder hygiene was removing). Nothing
    // releases it from here on, and it is put back before anything reads it.
    const key = this.lockKey(old);
    const drop = this.locks.intend(key);
    old.touchedAt = this.now();
    try {
      if (old.worktree && old.branch && old.repo) await this.locks.run(key, () => this.ensureWorktree(old));
      return await this.continueFreshIn(old, why, tried);
    } finally { drop(); }
  }

  async continueFreshIn(old, why, tried) {
    const sid = randomUUID();
    const id = sid.slice(0, 8);
    const now = this.now();
    const wt = old.worktree && !old.worktreeGone ? old.worktree : null;
    let commits = null;
    let dirty = null;
    if (old.branch && old.repo && this.o.wt?.ahead) commits = await this.o.wt.ahead(old.repo, old.target ?? old.base, old.branch).catch(() => null);
    if (wt && this.o.wt?.dirtyAll) dirty = await this.o.wt.dirtyAll(wt).catch(() => null);
    const n = {
      sid, parent: old.parent, root: old.root, depth: old.depth, role: old.role, ...(old.purpose ? { purpose: old.purpose } : {}), project: old.project, cwd: old.cwd,
      repo: old.repo ?? null, sub: old.sub ?? '', checkout: old.checkout ?? null, branch: old.branch ?? null, base: old.base ?? null, worktree: old.worktree ?? null,
      lockCwd: old.lockCwd ?? null, target: old.target ?? null, targetCheckout: old.targetCheckout ?? null,
      scope: old.scope, task: old.task, title: old.title, model: old.model, modelReason: old.modelReason ?? null, budget: old.budget,
      account: old.account ?? null, accountReason: old.accountReason ?? null,
      state: 'working', detail: null, report: null, lastText: null, askDeploy: false, models: null,
      usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, units: 0 }, ctx: null, ctxBase: null, ctxPost: 0, lastTs: now, touchedAt: now,
      started: now, updated: now, continues: old.sid,
    };
    const rep = old.report ? `Its last report (${old.report.status}): ${clipText(old.report.summary, 1500)}` : null;
    const words = old.lastText ? `Its last message: ${clipText(old.lastText, 1500)}` : null;
    const note = await this.worktreeNote(old).catch(() => '');
    const wsNow = wt ? worktreeState(wt) : null;
    const brief = [
      `[fresh session] You are continuing a casa worker's task in a NEW Claude Code session: the previous session (${old.sid.slice(0, 8)}) ${why}, so none of its conversation is here.`,
      old.branch ? `You are in the same ${wt ? `worktree (${wt}) ` : ''}branch ${old.branch}; build on what is there.` : `You work in ${old.cwd}, as it did.`,
      note || null,
      wsNow?.inProgress ? `WARNING: ${wsNow.inProgress} is in progress in this worktree: finish or abort it (git status shows how) before anything else.` : null,
      old.branch ? `Committed on ${old.branch} so far${old.target ? ` (ahead of ${old.target})` : ''}:\n${commits?.length ? commits.slice(0, 40).map((c) => `  ${c}`).join('\n') : commits ? '  (no commits yet)' : '  (could not be read: run git log)'}` : null,
      dirty?.length ? `Uncommitted files in the worktree (${dirty.length}): ${dirty.slice(0, 30).join(', ')}` : null,
      old.detail ? `Its last state: ${clipText(old.detail, 400)}` : null,
      rep, words,
      tried?.text ? `The message it was being resumed with: ${clipText(tried.text, 2000)}` : null,
      'First check the current state (git log, git status, test output) and do not redo what is finished; then carry on and report as usual.',
      `\nThe original task:\n${old.task ?? '(not recorded)'}`,
    ].filter(Boolean).join('\n');
    this.nodes.set(sid, n);
    for (const c of this.children(old.sid)) c.parent = sid;
    old.continuedAs = sid;
    // The worktree is the new worker's now: the janitor and merge go by it, not by the stopped one.
    old.worktree = null;
    old.checkout = null;
    this.setState(old, 'stopped', `${why}; continued in a fresh session ${id} on the same ${old.branch ? 'branch' : 'folder'}`, { continuedAs: sid });
    this.o.sendDurable({
      type: 'spawn', id: randomUUID(), sid, parent: n.parent, root: n.root, depth: n.depth, role: n.role,
      project: n.project, cwd: n.cwd, title: n.title, task: clipText(brief, 8000), model: n.model, model_reason: n.modelReason,
      scope: n.scope, branch: n.branch, worktree: n.worktree, base: n.base, budget: n.budget, account: n.account, account_reason: n.accountReason, ts: now,
    });
    this.armBudget(n);
    this.o.launch(n, [{ type: 'text', text: brief }], { resume: false, account: n.account });
    this.log(`worker ${old.sid.slice(0, 8)} could not be resumed (${why}); continued as ${id}`);
    this.tell(n, { kind: 'restart', text: `RESUMED IN A FRESH SESSION: ${old.sid.slice(0, 8)} ${why}, so it continues as ${id} (same ${old.branch ? `branch ${old.branch}` : 'folder'}), briefed with its task, the branch's commits and its last report/words. Use ${id} from now on (messages to ${old.sid.slice(0, 8)} reach it too).` });
    return n;
  }

  /**
   * Why a worker's worktree is not safe to resume into, or null. A worker may
   * check out any branch it likes INSIDE ITS OWN worktree (a -web branch, a
   * catch-up branch for native work), so the branch is no longer compared.
   * Real hazards only: the path is missing, it is the project's main
   * checkout (or any non-linked checkout), no longer registered as a
   * worktree, mid rebase/merge/cherry-pick/revert/bisect, locked, or in use
   * by another live worker.
   */
  worktreeBlock(n) {
    if (!n.worktree) {
      // No worktree of its own recorded (a legacy worker): the old strict check.
      const top = n.checkout ?? n.cwd;
      const b = worktreeBranch(top);
      return b !== n.branch ? `its folder ${top} is ${b ? `on ${b}` : 'not on a branch'}, not its branch ${n.branch}` : null;
    }
    const top = n.worktree;
    if (!existsSync(top)) return `its worktree ${top} is missing`;
    const w = worktreeState(top);
    if (!w) return `its worktree ${top} is not a git checkout`;
    if (!w.linked || (n.repo && samePath(n.repo, top))) return `${top} is the project's main checkout, not a worker worktree`;
    if (!w.registered) return `its worktree ${top} is no longer registered with the repository (git worktree prune?)`;
    if (w.inProgress) return `its worktree ${top} is in the middle of ${w.inProgress} (${w.branch ? `on ${w.branch}` : 'detached'}): needs a person to finish or abort it`;
    if (w.locked) return `its worktree ${top} is locked`;
    for (const o of this.nodes.values()) {
      if (o.sid === n.sid || !ACTIVE.has(o.state)) continue;
      if ([o.worktree, o.cwd].some((p) => p && samePath(p, top))) return `its worktree ${top} is in use by another live worker (${o.sid.slice(0, 8)})`;
    }
    const s = n.sid;
    for (const o of this.nodes.values()) {
      if (o.sid === s) continue;
      const live = this.o.live(o.sid);
      if (live && !live.closed && [o.worktree, o.cwd].some((p) => p && samePath(p, top))) return `its worktree ${top} is in use by another live session (${o.sid.slice(0, 8)})`;
    }
    return null;
  }

  /**
   * "You are on branch X (your assigned branch was Y); continue from there."
   * plus the HEAD sha and whether the worktree is clean, for the resume note
   * and the fresh-session brief. '' when there is no worktree to read.
   */
  async worktreeNote(n) {
    if (!n.branch) return '';
    const top = n.worktree && !n.worktreeGone ? n.worktree : null;
    const w = top ? worktreeState(top) : null;
    if (!w) return '';
    let dirty = null;
    if (this.o.wt?.dirtyAll) dirty = await this.o.wt.dirtyAll(top).catch(() => null);
    const where = w.branch
      ? (w.branch === n.branch ? `You are on branch ${w.branch}` : `You are on branch ${w.branch} (your assigned branch was ${n.branch}); continue from there`)
      : `Your worktree has a detached HEAD (your assigned branch was ${n.branch}); continue from there`;
    const at = w.head ? ` at ${w.head.slice(0, 10)}` : '';
    const state = dirty == null ? '' : dirty.length ? `; ${dirty.length} uncommitted file(s)` : '; clean';
    return `${where}${at}${state}.`;
  }

  /** Why a lost worker must not be resumed by itself, or null. */
  restartBlock(n, upd = null) {
    const p = this.managerOf(n);
    if (!p) return 'its manager is no longer known here';
    if (p.retired || ['stopped', 'rotated', 'done', 'failed', 'merged'].includes(p.state)) return `its manager is ${p.retired ? 'archived' : p.state}`;
    if (!n.cwd || !existsSync(n.cwd)) return `its working directory ${n.cwd ?? '(none)'} is missing`;
    if (n.branch) {
      const bad = this.worktreeBlock(n);
      if (bad) return bad;
    }
    const now = this.now();
    if (n.budget?.minutes && n.started && now - n.started >= n.budget.minutes * 60_000) return `its time budget (${n.budget.minutes} min) is used up`;
    if (n.budget?.units && (n.usage?.units ?? 0) > n.budget.units) return 'its usage budget is used up';
    if (upd) {
      // An update is deliberate: only its own allowance applies, never the crash cap.
      const ups = (n.updateResumes ?? []).filter((t) => now - t < RESTART_RESUME_WINDOW_MS);
      if (ups.length >= UPDATE_RESUME_CAP) return `already resumed ${ups.length} times after runner updates in 24 h`;
      return null;
    }
    const recent = (n.restartResumes ?? []).filter((t) => now - t < RESTART_RESUME_WINDOW_MS);
    if (recent.length >= RESTART_RESUME_CAP) return `already resumed ${recent.length} times after runner restarts in 24 h (a crash loop?)`;
    return null;
  }

  /** The next point of a worker's time budget (its warning, its end, the end of its grace), from its start; a new process has no timer for it. */
  armBudget(n) {
    clearTimeout(this.timers.get(n.sid));
    if (!n.budget?.minutes || !n.parent) return;
    const start = n.started ?? this.now();
    const span = n.budget.minutes * 60_000;
    const points = [start + span * BUDGET_WARN, start + span, n.budgetOver ? n.budgetOver.at + BUDGET_GRACE_MS : Infinity];
    // A step already due (a restart past the warning, say) runs at once.
    const missed = (!n.budgetWarned && this.now() >= points[0]) || (!n.budgetOver && this.now() >= points[1]);
    const next = missed ? this.now() : points.find((t) => t > this.now());
    if (next === undefined) return;
    const t = setTimeout(() => this.guard('a budget timer', () => { if (ACTIVE.has(n.state)) { this.checkBudget(n); this.armBudget(n); } }), Math.max(0, next - this.now()));
    t.unref?.();
    this.timers.set(n.sid, t);
  }

  /** How much of its budget a worker has used: { units, time } as shares (null without that budget). */
  budgetUse(n) {
    const b = n.budget ?? {};
    return {
      units: b.units ? (n.usage?.units ?? 0) / b.units : null,
      time: b.minutes ? (this.now() - (n.started ?? this.now())) / (b.minutes * 60_000) : null,
    };
  }

  /** "3410K of 4000K usage units" / "76 of 90 minutes". */
  budgetWords(n, kind) {
    return kind === 'units'
      ? `${Math.round((n.usage?.units ?? 0) / 1000)}K of ${Math.round(n.budget.units / 1000)}K usage units`
      : `${Math.round((this.now() - (n.started ?? this.now())) / 60_000)} of ${n.budget.minutes} minutes`;
  }

  /**
   * Warn, give grace, or stop (BUDGET_WARN above). The worker hears it as a
   * "[casa] budget" message at its next step; its manager as an update
   * (not woken) and, at the stop, as before.
   */
  checkBudget(n) {
    if (!n.parent || !n.budget || !ACTIVE.has(n.state) || n.budgetStopping) return;
    const u = this.budgetUse(n);
    const kinds = ['units', 'time'].filter((k) => u[k] != null).sort((a, b) => u[b] - u[a]);
    if (!kinds.length) return;
    const k = kinds[0];
    if (n.budgetOver) {
      const g = n.budgetOver;
      const unitsOut = n.budget.units && (n.usage?.units ?? 0) > n.budget.units * (1 + BUDGET_GRACE_UNITS);
      const timeOut = this.now() - g.at >= BUDGET_GRACE_MS;
      if (!unitsOut && !timeOut) return;
      const what = g.kind === 'units' ? 'usage' : 'time';
      n.budgetStopping = true;
      this.stopNode(n, { why: `over its ${what} budget (${this.budgetWords(n, g.kind)}); it was told to commit and report ${Math.round((this.now() - g.at) / 60_000)} min ago and had not finished`, by: 'budget' })
        .catch((e) => { n.budgetStopping = false; this.log(`stopping ${n.sid.slice(0, 8)} over its budget failed: ${e?.stack ?? e}`); });
      return;
    }
    const kindWord = k === 'units' ? 'usage' : 'time';
    if (u[k] >= 1) {
      n.budgetOver = { at: this.now(), kind: k };
      n.budgetWarned = true;
      const graceUnits = n.budget.units ? Math.round((n.budget.units * BUDGET_GRACE_UNITS) / 1000) : null;
      this.budgetSay(n, `[casa] budget: you have used your whole ${kindWord} budget (${this.budgetWords(n, k)}). Finish NOW: do not start anything new; commit what you have on your branch, then call report (status done if the task is finished, else blocked with exactly what is left and where you got to). You are stopped in ${BUDGET_GRACE_MS / 60_000} minutes${graceUnits ? ` or after about ${graceUnits}K more units` : ''}, whichever comes first, unless your manager raises your budget.`);
      this.tell(n, { kind: 'update', text: `update: used its whole ${kindWord} budget (${this.budgetWords(n, k)}); told to commit and report within ${BUDGET_GRACE_MS / 60_000} min, then it is stopped. To let it carry on, message_worker it with a larger budget.` });
      // The Claude page shows it on the worker's row (team_state detail), with the time it is stopped at.
      this.setState(n, n.state, `budget used up: finishing (commit + report); stopped at ${new Date(this.now() + BUDGET_GRACE_MS).toISOString().slice(11, 16)} UTC unless its manager raises it`);
      this.armBudget(n);
      return;
    }
    if (u[k] >= BUDGET_WARN && !n.budgetWarned) {
      n.budgetWarned = true;
      this.budgetSay(n, `[casa] budget: you have used ${Math.round(u[k] * 100)} % of your ${kindWord} budget (${this.budgetWords(n, k)}). Plan your finish: commit as you go, and keep enough to call report before it runs out. If the task cannot be finished within it, say so to your manager now with update_manager (it can raise your budget).`);
      this.tell(n, { kind: 'update', text: `update: at ${Math.round(u[k] * 100)} % of its ${kindWord} budget (${this.budgetWords(n, k)}); told to plan its finish` }, false);
      this.save();
    }
  }

  /** A "[casa] budget" line into a worker's own conversation (its next step sees it). */
  budgetSay(n, text) {
    this.o.emit(n.sid, { k: 'user', text, by: 'casa' });
    const s = this.o.live(n.sid);
    if (s && !s.closed) s.push([{ type: 'text', text }]);
  }

  /**
   * The manager raises a worker's budget (message_worker `budget`): new totals,
   * never lower than now, at most its role's BUDGET_MAX. A worker in its grace is out of it once under both.
   */
  raiseBudget(n, b) {
    const cur = n.budget ?? {};
    const max = budgetMax(n.role);
    const minutes = Number.isFinite(b?.minutes) ? Math.max(cur.minutes ?? 0, Math.min(max.minutes, Math.round(b.minutes))) : cur.minutes;
    const units = Number.isFinite(b?.units) ? Math.max(cur.units ?? 0, Math.min(max.units, Math.round(b.units))) : cur.units;
    n.budget = { ...cur, minutes, units };
    const u = this.budgetUse(n);
    if ((u.units ?? 0) < 1 && (u.time ?? 0) < 1 && n.budgetOver) {
      n.budgetOver = null;
      if (/^budget used up/.test(n.detail ?? '')) n.detail = null;
    }
    if ((u.units ?? 0) < BUDGET_WARN && (u.time ?? 0) < BUDGET_WARN) n.budgetWarned = false;
    this.armBudget(n);
    this.save();
    return n.budget;
  }

  // ------------------------------------------------------ notifications ---
  /** Something happened to a worker that its DIRECT parent must hear about. */
  tell(n, item, wake = true) {
    if (!n.parent) return;
    const full = { ...item, id: n.sid.slice(0, 8), sid: n.sid, title: n.title, at: this.now() };
    if (!this.inbox.has(n.parent)) this.inbox.set(n.parent, []);
    this.inbox.get(n.parent).push(full);
    if (this.o.updating?.()) this.saveSync(); else this.save(); // an exit follows an update: on disk now
    if (wake) this.kick(n.parent);
  }

  /**
   * A worker's status line (update_manager): never blocks, needs no answer.
   * Rides the normal inbox, but wakes the manager at most once per
   * UPDATE_GAP_MS per worker; an update not yet delivered is replaced by
   * the newer one, so a chatty worker costs one line per wake.
   */
  update(n, text) {
    if (!n.parent) return;
    this.inbox.set(n.parent, (this.inbox.get(n.parent) ?? []).filter((i) => !(i.sid === n.sid && i.kind === 'update')));
    this.tell(n, { kind: 'update', text: `update: ${clipText(text, 600)}` }, false);
    const u = this.updates.get(n.sid) ?? { at: -Infinity, timer: null };
    this.updates.set(n.sid, u);
    if (u.timer) return; // a wake for it is already due
    const go = () => { u.timer = null; u.at = this.now(); this.guard('an update line', () => this.kick(n.parent)); };
    const wait = u.at + (this.o.updateGapMs ?? UPDATE_GAP_MS) - this.now();
    if (wait <= 0) return go();
    u.timer = setTimeout(go, wait); // meanwhile any other wake carries it
    u.timer.unref?.();
  }

  /**
   * A manager has news: deliver it as a "[team]" message once it is idle
   * (debounced, so reports landing together are one message). There is no
   * blocking wait to resolve any more (fix B): a busy manager gets it when
   * its turn ends (turnEnded kicks again).
   */
  kick(msid, ms = this.o.wakeDebounceMs ?? WAKE_DEBOUNCE_MS) {
    if (this.get(msid)?.retired) return; // archived: nothing resumes it (retire())
    if (!(this.inbox.get(msid) ?? []).length) return;
    clearTimeout(this.wakeTimers.get(msid));
    const t = setTimeout(() => { this.wakeTimers.delete(msid); this.guard(`waking ${msid.slice(0, 8)}`, () => this.wake(msid)); }, ms);
    t.unref?.();
    this.wakeTimers.set(msid, t);
  }

  drain(msid, sids = null) {
    const all = this.inbox.get(msid) ?? [];
    const take = sids ? all.filter((i) => sids.has(i.sid)) : all;
    this.inbox.set(msid, sids ? all.filter((i) => !sids.has(i.sid)) : []);
    if (take.length) this.save();
    return take.map(({ sid: _s, at: _a, ...rest }) => rest);
  }

  /**
   * Deliver a manager's inbox as a "[team]" message, resuming it if its
   * process was closed. While the runner updates the news stays in the inbox,
   * for a manager at any level: no session may start (2026-12-26 homepc: a
   * worker's report woke a sub-manager mid-update; the refusal, thrown in this
   * timer, crashed the runner). deliverHeld() wakes it afterwards. A session
   * that cannot start puts the news back and is tried again.
   */
  wake(msid) {
    if (this.o.updating?.()) {
      this.log(`update: news for ${msid.slice(0, 8)} waits until the runner is back`);
      return;
    }
    const m = this.get(msid);
    if (m?.proxyOf) return this.forwardUp(m);
    if (!m || m.retired || m.state === 'stopped' || m.state === 'rotated' || m.state === 'lost' && m.parent) return;
    if (this.handedUp(m)) { // it reported: its workers' news goes to its manager
      const up = this.inbox.get(msid) ?? [];
      this.inbox.set(msid, []);
      this.inbox.set(m.parent, [...(this.inbox.get(m.parent) ?? []), ...up]);
      this.save();
      this.kick(m.parent);
      return;
    }
    const s = this.o.live(msid);
    if (s && ['running', 'starting', 'waiting'].includes(s.status)) return; // its turn end kicks again
    if (s?.faulted) return;
    if (this.o.limitWait?.(msid)) return; // at its usage limit: the auto-resume's turn end kicks again
    const news = this.inbox.get(msid) ?? [];
    const noticed = this.notices.get(msid) ?? [];
    const items = this.drain(msid);
    if (!items.length) return;
    const notes = this.takeNotices(msid);
    const lines = items.map((i) => `- ${i.id}${i.title ? ` (${clipText(i.title, 50)})` : ''} ${i.text}`);
    const text = `[team] Updates from your workers:\n${lines.join('\n')}${notes ? `\n${notes}` : ''}`;
    const again = this.wakeFailed.has(msid);
    const say = () => this.o.emit(msid, { k: 'user', text, by: 'team' });
    if (!again) say(); // a retry says it once it went in, not every minute
    try {
      if (s && !s.closed) s.push([{ type: 'text', text }]);
      else this.o.launch(m, [{ type: 'text', text }], { resume: true });
    } catch (e) {
      this.inbox.set(msid, [...news, ...(this.inbox.get(msid) ?? [])]);
      if (noticed.length) this.notices.set(msid, [...noticed, ...(this.notices.get(msid) ?? [])]);
      this.save();
      this.log(`waking ${msid.slice(0, 8)} failed; its news is kept and tried again: ${e?.stack ?? e}`);
      if (!again) this.o.emit(msid, { k: 'note', level: 'warn', text: `Updates from its workers could not be delivered (${e?.message ?? e}); they are kept and tried again every minute.` });
      this.wakeFailed.add(msid);
      this.kick(msid, this.o.wakeRetryMs ?? WAKE_RETRY_MS);
      return;
    }
    this.wakeFailed.delete(msid);
    if (again) say();
  }

  // ---------------------------------------------------------- questions ---
  /** A worker's question or approval, routed to its direct parent. Never to the phone. */
  routeAsk(n, tool, input, opts = {}) {
    const qid = randomUUID();
    let text;
    if (tool === 'AskUserQuestion') {
      text = (input?.questions ?? []).map((q) => `${q.question}${Array.isArray(q.options) && q.options.length ? ` (options: ${q.options.map((x) => x.label).join(' / ')})` : ''}`).join(' | ');
    } else if (tool === 'ask_manager') text = String(input?.question ?? '');
    else text = `wants to use ${tool}: ${clipText(JSON.stringify(input ?? {}), 600)}`;
    return new Promise((resolve) => {
      this.asks.set(qid, { qid, sid: n.sid, tool, input, text, resolve, at: this.now() });
      this.o.emit(n.sid, { k: 'wask', qid, tool, text: clipText(text, 4000) });
      if (n.state === 'working') this.setState(n, 'asking');
      this.tell(n, { kind: 'question', qid, text: tool === 'AskUserQuestion' || tool === 'ask_manager'
        ? `asks: ${clipText(text, 1500)} — blocked until you answer with message_worker`
        : `${clipText(text, 1500)} — answer with message_worker and decision allow or deny` });
      opts.signal?.addEventListener?.('abort', () => {
        if (!this.asks.has(qid)) return;
        this.asks.delete(qid);
        this.o.emit(n.sid, { k: 'wanswer', qid, by: 'aborted' });
        resolve(tool === 'ask_manager' ? 'The question was withdrawn.' : { behavior: 'deny', message: 'Interrupted.' });
        if (n.state === 'asking' && !this.asksOf(n.sid).length) this.setState(n, 'working');
      }, { once: true });
    });
  }

  asksOf(sid) { return [...this.asks.values()].filter((a) => a.sid === sid); }

  /** The parent's answer to the oldest open question of worker `n`. */
  answerAsk(n, text, decision) {
    const a = this.asksOf(n.sid).sort((x, y) => x.at - y.at)[0];
    if (!a) return null;
    let result;
    if (a.tool === 'ask_manager') result = text;
    else if (a.tool === 'AskUserQuestion') {
      const answers = Object.fromEntries((a.input?.questions ?? []).map((q) => [q.question, text]));
      result = { behavior: 'allow', updatedInput: { ...a.input, answers } };
    } else {
      if (decision !== 'allow' && decision !== 'deny') throw new Error(`${n.sid.slice(0, 8)} is waiting on a tool approval (${a.tool}); pass decision "allow" or "deny"`);
      result = decision === 'allow' ? { behavior: 'allow', updatedInput: a.input } : { behavior: 'deny', message: String(text || 'Your manager declined this.').slice(0, 2000) };
    }
    this.asks.delete(a.qid);
    a.resolve(result);
    this.o.emit(n.sid, { k: 'wanswer', qid: a.qid, text: clipText(text, 4000), decision: decision ?? null, by: 'manager' });
    if (!this.asksOf(n.sid).length && n.state === 'asking') this.setState(n, 'working');
    return a;
  }

  /**
   * Archive of a top manager (runner op `stop_manager`): its active workers
   * are stopped children-first and tell nobody, every open process in the
   * tree is closed, its wait and pending wake-ups are dropped, and it is
   * marked RETIRED, persisted, so kick()/wake() never resume it. Only
   * unretire() or casa resuming it (addManager) clears the mark.
   */
  async retire(sid, { why = 'archived by Devon' } = {}) {
    const n = this.get(sid);
    if (!n || n.parent) throw new Error('not a top manager');
    n.retired = { at: this.now(), why };
    this.save();
    let stopped = 0;
    for (const c of this.subtree(sid)) {
      if (!ACTIVE.has(c.state)) continue;
      const r = await this.stopNode(c, { why: `its manager was archived (${why})`, by: 'parent' });
      if (r?.stopped) stopped += 1;
    }
    for (const c of this.subtree(sid)) this.o.live(c.sid)?.close('closed');
    this.devonOwed.delete(sid);
    clearTimeout(this.wakeTimers.get(sid));
    this.wakeTimers.delete(sid);
    this.inbox.delete(sid);
    this.notices.delete(sid);
    const s = this.o.live(sid);
    if (s) s.close('closed');
    if (n.state !== 'rotated' && n.state !== 'rotating') this.setState(n, 'stopped', `retired: ${why}`, { retired: true });
    else this.save();
    return { retired: true, stopped, closed: !!s };
  }

  /** Unarchive: the retired mark goes; the manager resumes only when Devon next writes to it. */
  unretire(sid) {
    const n = this.get(sid);
    if (!n || n.parent) throw new Error('not a top manager');
    const was = !!n.retired;
    delete n.retired;
    if (was && n.state === 'stopped') this.setState(n, 'working', null, { retired: false });
    else this.save();
    return { unretired: was };
  }

  /**
   * A message from Devon reached top manager `sid` (the runner's `start` and
   * `send` ops). He is owed a reply until the manager writes text (replied());
   * once the grace (GATE_GRACE_MS) has passed without one, the PreToolUse gate
   * refuses tool calls (gate()).
   * `busy`: a turn was running when it arrived, so the model only sees it at
   * the next tool result; text before that does not count (observe arms it).
   * Returns whether a debt was recorded (never for a worker or sub-manager).
   */
  userArrived(sid, { busy = false, text = '' } = {}) {
    const n = this.get(sid);
    if (!n || n.parent || n.role !== 'manager') return false;
    const had = this.devonOwed.get(sid);
    // A second message while the first is still unanswered keeps the older
    // debt (and its arming): one reply answers both. The refusal quotes the
    // LATEST one (replyFirst).
    // `seen`: when the model could first read him; the grace counts from it.
    const now = this.now();
    this.devonOwed.set(sid, { at: had?.at ?? now, seen: had?.seen ?? (busy ? null : now), armed: had ? had.armed && !busy : !busy, text: String(text ?? '') });
    return true;
  }

  /** The manager wrote text: whatever Devon was owed has been answered, if it could have read him. */
  replied(sid) {
    const d = this.devonOwed.get(sid);
    if (d?.armed) this.devonOwed.delete(sid);
  }

  /**
   * The reply-first gate, a PreToolUse hook on the top manager's session.
   * A hook, not canUseTool: under bypassPermissions (MANAGER_MODE) the CLI
   * never asks canUseTool, but PreToolUse hooks run for every tool call in
   * every permission mode, and a hook's deny beats the mode.
   */
  async gate(sid, input = {}, { signal } = {}) {
    const allow = { continue: true };
    const owed = this.devonOwed.get(sid);
    if (!owed) return allow;
    // Quick lookups before answering are fine: only silence past the grace is refused.
    if (this.now() - (owed.seen ?? owed.at) < (this.o.gateGraceMs ?? GATE_GRACE_MS)) return allow;
    // Give the runner's message loop a moment to see text already on its way.
    const t0 = this.now();
    for (let waited = 0; waited < (this.o.gateSettleMs ?? GATE_SETTLE_MS) && this.devonOwed.has(sid); waited += 25) {
      if (signal?.aborted) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!this.devonOwed.has(sid)) return allow;
    const d = this.devonOwed.get(sid);
    // A held start_worker keeps its brief: after the reply, `again: true` starts it.
    const kept = input?.tool_name === 'mcp__casa__start_worker' && String(input?.tool_input?.task ?? '').trim();
    if (kept) this.heldStart.set(sid, { input: input.tool_input, at: this.now() });
    this.o.emit(sid, { k: 'note', level: 'warn', text: `Refused ${String(input?.tool_name ?? 'a tool call')}: Devon has not had a reply yet` });
    this.log?.(`gate: refused ${input?.tool_name} for ${sid.slice(0, 8)} (owed since ${new Date(d.at).toISOString()})`);
    return {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: replyFirst(d.text, t0 - d.at) + (kept ? ' casa kept this start_worker call: after your reply, call start_worker {"again":true} instead of repeating it.' : '') },
    };
  }

  releaseAsks(n, message) {
    for (const a of this.asksOf(n.sid)) {
      this.asks.delete(a.qid);
      a.resolve(a.tool === 'ask_manager' ? message : { behavior: 'deny', message });
      this.o.emit(n.sid, { k: 'wanswer', qid: a.qid, by: 'stopped' });
    }
  }

  // ---------------------------------------------------------- operations ---
  /**
   * Hints (never refusals) for live workers under `key` whose NAMED paths
   * overlap `scope`. The whole tree (".") is left out: it would hint on every
   * start and say nothing the manager does not know.
   */
  overlapHints(scope, key, skip) {
    const mine = new Set(skip.map((x) => x.sid));
    const named = scope.filter(Boolean);
    const out = [];
    for (const o of this.nodes.values()) {
      if (!o.parent || !pathsLive(o) || mine.has(o.sid) || (o.repo ?? o.lockCwd) !== key) continue;
      const hit = overlaps(named, o.scope.filter(Boolean));
      if (hit) out.push(`${showScope([hit[0]])} overlaps ${showScope([hit[1]])} of ${o.sid.slice(0, 8)} "${clipText(o.title, 60)}" (${o.state}): ${o.repo ? 'any conflict shows at merge' : 'you share the folder, so keep them off the same files'}`);
    }
    return out;
  }

  /**
   * start_worker. Every refusal is an Error whose message goes to the manager
   * verbatim. A refused call (or one the reply-first gate held back) is KEPT,
   * so the manager retries with `again: true` instead of re-writing its whole
   * brief (profiler 2026-12-14: 9 % of start_worker calls failed, each one a
   * full brief re-sent as output tokens).
   */
  async startWorker(caller, a) {
    if (a?.again) {
      const held = this.heldStart.get(caller.sid);
      if (!held || this.now() - held.at > HELD_START_MS) throw new Error('nothing kept to start again (none refused in the last 30 min): call start_worker with task and scope');
      const { again: _g, ...rest } = a;
      a = { ...held.input, ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v != null)) };
    }
    try {
      const machine = String(a?.machine ?? '').trim();
      const r = machine && !this.isHere(machine) ? await this.startRemote(caller, a, machine) : await this.startWorkerNow(caller, a);
      this.heldStart.delete(caller.sid);
      return r;
    } catch (e) {
      if (!String(a?.task ?? '').trim()) throw e;
      this.heldStart.set(caller.sid, { input: a, at: this.now() });
      throw new Error(`${e.message} [casa kept this call: once the cause is fixed, start_worker {"again":true} retries it; fields given with again replace its own]`);
    }
  }

  async startWorkerNow(caller, a) {
    if (caller.role !== 'manager') throw new Error('only a manager can start workers');
    if (!['working', 'asking'].includes(caller.state)) throw new Error(`this manager is ${caller.state}`);
    if (!(this.o.casaFeatures() ?? []).includes('team1')) throw new Error('casa has not confirmed it supports teams (feature team1); nothing was started');
    // The runner is draining for an update (op drain): no new workers; the ones running carry on.
    const drain = this.o.draining?.();
    if (drain) throw new Error(drain);
    // purpose "cleanup": a worker that frees disk space. Exempt from the disk
    // gate down to a hard floor, runs in a scratch dir with no worktree and no
    // branch (so it can never be merged), one per team even above the cap.
    const purpose = a.purpose ?? null;
    if (purpose != null && purpose !== 'cleanup') throw new Error(`purpose must be "cleanup" or absent, not ${purpose}`);
    const cleanup = purpose === 'cleanup';
    if (cleanup && a.role && a.role !== 'worker') throw new Error('a cleanup worker is a plain worker: leave role out');
    // The disk guard (src/hygiene.mjs): below the floor, no new worker; an unmeasured disk is a warning, never a silent pass.
    const disk = this.o.diskCheck ? await this.o.diskCheck({ cleanup }) : null;
    if (disk?.refuse) throw new Error(disk.refuse);
    const role = a.role ?? 'worker';
    if (!['worker', 'manager', 'deploy'].includes(role)) throw new Error(`role must be worker, manager or deploy, not ${role}`);
    const L = this.limitsFor(caller.root);
    const depth = caller.depth + 1;
    if (depth > L.maxDepth) throw new Error(`depth cap: a worker here would be ${depth} levels below the top manager (cap ${L.maxDepth})`);
    if (role === 'manager' && depth >= L.maxDepth) throw new Error(`depth cap: a manager at level ${depth} could not start workers of its own (cap ${L.maxDepth})`);
    const active = this.activeInTree(caller.root);
    // The tiered cap (src/projects.mjs workerCaps): up to selfMax freely, above it only under Devon's unexpired approval.
    const caps = workerCaps(L, this.now());
    const cleanupOverCap = cleanup && active.length >= caps.cap && !active.some((w) => w.purpose === 'cleanup');
    if (active.length >= caps.cap && !cleanupOverCap) {
      const lapsed = caps.expired ? ` Devon's approval for ${caps.expired.ceiling} ended at ${utcAt(caps.expired.until)}.` : '';
      const ask = caps.cap >= Math.max(...APPROVAL_CEILINGS) ? ''
        : caller.parent ? ' Only the top manager can ask Devon for more (request_more_workers): ask your manager if this team really needs more.'
        : ` For heavy use you may ask Devon for ${APPROVAL_CEILINGS.join(' or ')} with request_more_workers {want, why}.`;
      throw new Error(`concurrency cap: ${active.length} workers are already active in this team (cap ${caps.cap}): ${active.slice(0, 4).map((w) => `${w.sid.slice(0, 8)} "${clipText(w.title, 40)}" (${w.state})`).join(', ')}${active.length > 4 ? ', …' : ''}.${lapsed} End your turn until one reports, or stop_worker one.${ask}`);
    }
    const task = String(a.task ?? '').trim();
    if (!task) throw new Error('task is required: the complete, self-contained brief');
    const notes = [];
    const roots = [...new Set([caller.path ?? caller.cwd, caller.repo ? join(caller.repo, caller.sub ?? '') : null, caller.cwd].filter(Boolean))];
    const scope = normScope(a.scope?.paths, { notes, root: roots, dflt: caller.depth > 0 ? caller.scope : [''] });
    if (caller.depth > 0 && !within(scope, caller.scope)) throw new Error(`scope ${showScope(scope)} is outside your own scope ${showScope(caller.scope)}: narrow scope.paths to paths inside it, or report blocked and ask your manager to widen yours`);
    const m = { ...DEFAULT_MODELS, ...(this.get(caller.root)?.models ?? {}) };
    const model = String(a.model || (role === 'manager' ? DEFAULT_MANAGER_MODEL : m.standard)).slice(0, 80);
    // A project's default may be above a plain worker's maximum (it can be a sub-manager's).
    const max = budgetMax(role);
    const budget = {
      minutes: clampNum(a.budget?.minutes, 1, max.minutes, Math.min(max.minutes, L.budgetMinutes)),
      units: clampNum(a.budget?.units, 10_000, max.units, Math.min(max.units, L.budgetUnits)),
    };
    if (role === 'deploy') {
      const top = this.get(caller.root);
      if (top?.askDeploy) {
        if (caller.parent) throw new Error('ask before deploy is ON: only the top manager may start a deploy worker, after Devon approves it');
        const s = this.o.live(caller.sid);
        if (!s) throw new Error('ask before deploy is ON and the manager session is not live to ask Devon');
        // The manager's OWN approval path: an `ask` on its stream, answered
        // only from Devon's phone (the same table every approval uses).
        const r = await s.canUseTool('casa_deploy', { task: clipText(task, 2000), model }, { title: 'Start a deploy worker?' });
        if (r?.behavior !== 'allow') throw new Error(`Devon declined the deploy${r?.message ? `: ${r.message}` : ''}`);
      }
    }

    if (role === 'manager' && isFable(model)) {
      const s = this.o.live(caller.sid);
      if (!s) throw new Error('a manager on Fable needs Devon\'s approval and this session is not live to ask him: leave model out');
      const r = await s.canUseTool('casa_manager_fable', { task: clipText(task, 2000), model }, { title: 'Start a sub-manager on Fable?' });
      if (r?.behavior !== 'allow') throw new Error(`Devon declined a Fable sub-manager${r?.message ? `: ${r.message}` : ''}. Leave model out to start it on ${DEFAULT_MANAGER_MODEL}`);
    }

    // Which subscription this worker runs on (src/accounts.mjs). Chosen
    // before anything is created, so a refusal leaves no worktree behind.
    let acct = { account: null, reason: null };
    if (this.o.pickAccount) {
      try { acct = await this.o.pickAccount(); } catch (e) { throw new Error(`no account can run this worker: ${e.message}`); }
    }

    const sid = randomUUID();
    const id = sid.slice(0, 8);
    const title = clipText(a.title || task.split(/\r?\n/)[0], 80);
    const warnings = [...notes, ...collapseHints(this.overlapHints(scope, caller.repo ?? caller.path ?? caller.cwd, [caller, ...this.ancestors(caller)]))];
    if (disk?.warn) warnings.push(disk.warn);
    if (cleanupOverCap) warnings.push(`started above the team cap (${active.length} active, cap ${caps.cap}) because it is a cleanup worker (one at a time)`);
    let worktree = null;
    let branch = null;
    let base = null;
    let cwd = caller.path ?? caller.cwd;
    let brief = task;
    if (cleanup) {
      // A tiny scratch dir: creating a worktree could itself need the space that is missing.
      const root = this.o.cleanupRoot?.() ?? null;
      if (root) {
        cwd = join(root, id);
        try { await mkdir(cwd, { recursive: true }); } catch (e) { throw new Error(`the cleanup worker's scratch dir ${cwd} could not be made: ${e.message}`); }
      }
      const hint = this.o.diskHint?.() ?? null;
      brief = `[casa: CLEANUP worker] Your job is to free disk space on this machine (see the task below). You run in ${root ? 'a scratch directory' : 'the project directory'} with NO git worktree and NO branch: nothing you do can be merged, so do not commit anything. ` +
        `Rules: never delete uncommitted, untracked or unmerged work (check git status, and that a branch is merged or pushed, before removing anything); never touch a main checkout's files; ` +
        `prefer deleting build outputs git ignores (node_modules, target, dist, .next, bin/obj beside a .NET project) and \`git worktree remove\` (never --force) of clean, merged or pushed worktrees of FINISHED workers; leave a worktree a live worker uses alone. ` +
        `Report what you removed and how much space it freed.${caller.repo ? ` Project repository: ${caller.repo}.` : ''}${hint ? `\n\n${hint}` : ''}\n\n---\n\n${task}`;
    } else if (caller.repo) {
      const fromBranch = caller.branch;
      if (!fromBranch) throw new Error(`${caller.checkout} is on a detached HEAD; there is no branch to start a worker from or merge into`);
      const w = await this.o.wt.create({ top: caller.repo, project: caller.project, id, task: title, fromBranch });
      worktree = w.path; branch = w.branch; base = w.base;
      if (w.initial) {
        const sk = w.initial.skipped;
        const msg = `${caller.repo} had no commits, so casa made an initial commit of ${w.initial.files} file(s) so the worker could start.${sk.length ? ` Left out (${sk.length}): ${sk.slice(0, 20).map((x) => `${x.path} [${x.why}]`).join(', ')}${sk.length > 20 ? ', …' : ''}.` : ''}`;
        warnings.push(msg);
        this.o.emit(caller.sid, { k: 'note', text: msg });
      }
      cwd = caller.sub ? join(w.path, caller.sub) : w.path;
      if (w.lfs) { warnings.push(w.lfs); brief = `[casa: ${w.lfs}]\n\n${brief}`; }
    } else {
      warnings.push('this project is not a git repository: the worker works in the shared directory with no worktree or branch');
    }
    const n = {
      sid, parent: caller.sid, root: caller.root, depth, role, project: caller.project, cwd,
      ...(cleanup ? { purpose: 'cleanup' } : {}),
      repo: cleanup ? null : caller.repo, sub: cleanup ? '' : caller.sub ?? '', checkout: worktree, branch, base, worktree, lockCwd: caller.repo && !cleanup ? null : cwd,
      target: caller.branch ?? null, targetCheckout: caller.checkout ?? null,
      scope, task, title, model, modelReason: clipText(a.model_reason ?? '', 300) || null, budget,
      account: acct.account, accountReason: acct.reason ? clipText(acct.reason, 300) : null,
      state: 'working', detail: null, report: null, lastText: null, askDeploy: false, models: null,
      usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, units: 0 }, ctx: null, ctxPost: 0, lastTs: this.now(),
      started: this.now(), updated: this.now(),
    };
    this.nodes.set(sid, n);
    this.save();
    this.o.sendDurable({
      type: 'spawn', id: randomUUID(), sid, parent: caller.sid, root: caller.root, depth, role,
      project: n.project, cwd, title, task: clipText(task, 8000), model, model_reason: n.modelReason,
      scope, branch, worktree, base, budget, account: n.account, account_reason: n.accountReason, ts: this.now(),
    });
    this.armBudget(n);
    try {
      this.o.launch(n, [{ type: 'text', text: brief }], { resume: false, account: n.account });
      if (n.held) warnings.push('the runner is updating: this worker is held and starts by itself when the runner is back; do not start it again');
    } catch (e) {
      this.setState(n, 'failed', `did not start: ${e.message}`);
      throw new Error(`the worker did not start: ${e.message}`);
    }
    if (!caller.proxyOf) this.o.emit(caller.sid, { k: 'note', text: `Started ${cleanup ? 'cleanup worker' : role === 'manager' ? 'sub-manager' : role} ${id} on ${model}${n.account ? ` (${n.account} account)` : ''}: ${title}`, link: sid });
    if (active.length + 1 > caps.soft) warnings.push(`${active.length + 1} workers are now active, above the normal ${caps.soft} (cap ${caps.cap}${caps.approval ? `, Devon's approval until ${utcAt(caps.approval.until)}` : ''}): fine while the work really runs in parallel`);
    return { id, sid, ...(cleanup ? { purpose: 'cleanup', cwd } : {}), branch, worktree, base, scope, model, budget, account: n.account, account_reason: n.accountReason, warnings };
  }

  /** message_worker's delivery (also casa's remote_worker_op "message" for a worker here whose manager is elsewhere). */
  async messageWorker(t, { text, decision, budget }) {
    if (t.remoteOn) return this.remoteOp(t, 'message', { text, decision, budget });
    let capped = {};
    if (budget && !['stopped', 'merged', 'rotated'].includes(t.state)) {
      const nb = this.raiseBudget(t, budget);
      const max = budgetMax(t.role);
      const cut = [
        budget.minutes > max.minutes ? `${max.minutes} minutes is the most a ${t.role} can have (you asked for ${Math.round(budget.minutes)})` : null,
        budget.units > max.units ? `${Math.round(max.units / 1000)}K usage units is the most a ${t.role} can have (you asked for ${Math.round(budget.units / 1000)}K)` : null,
      ].filter(Boolean);
      if (cut.length) capped = { budget: `capped: ${cut.join('; ')}` };
      text = `${String(text ?? '')}\n\n[casa] budget: your manager raised your budget to ${nb.minutes} minutes and ${Math.round(nb.units / 1000)}K usage units.`;
    }
    const answered = this.answerAsk(t, String(text ?? ''), decision);
    if (answered) return { answered: answered.text.slice(0, 200), ...capped };
    if (['stopped', 'merged', 'rotated'].includes(t.state)) throw new Error(`${t.sid.slice(0, 8)} is ${t.state}; start a new worker instead`);
    // A release of its worktree in flight (its turn-end hygiene, the
    // janitor) finishes first; none starts while this holds the intent.
    // Then a closed worker's worktree is made sure of (put back if it was released).
    const key = this.lockKey(t);
    const drop = this.locks.intend(key);
    let restored = null;
    let s;
    let busy = false;
    let held = false;
    try {
      await this.locks.settle(key);
      const s0 = this.o.live(t.sid);
      if (!s0 || s0.closed) {
        try { restored = await this.locks.run(key, () => this.ensureWorktree(t, { tell: false })); } catch (e) { throw new Error(`${t.sid.slice(0, 8)}: ${e.message}; start a new worker instead`); }
      }
      const body = `[team] From your manager: ${String(text ?? '')}${restored?.workerNote ? `\n\n[casa] ${restored.workerNote}` : ''}`;
      this.o.emit(t.sid, { k: 'user', text: body, by: 'manager' });
      t.report = null;
      t.touchedAt = this.now();
      this.nudged.delete(t.sid);
      s = this.o.live(t.sid);
      // Mid-turn, the message waits for the worker's current step: say so,
      // so an unrelated job is not silently queued behind its work.
      busy = t.state === 'working' && s && !s.closed && MID_TURN.has(s.status);
      this.setState(t, 'working');
      if (s && !s.closed) s.push([{ type: 'text', text: body }]);
      else { this.relaunch(t, [{ type: 'text', text: body }], 'manager'); held = !!t.held; }
    } finally { drop(); }
    return {
      ...(held ? { delivered: false, held: 'the runner is updating: this message is kept and delivered by itself when the runner is back; do not send it again' } : { delivered: true, resumed: !s || s.closed }),
      ...capped,
      ...(restored ? { worktree: restored.note } : {}),
      ...(busy ? { queued: `${t.sid.slice(0, 8)} is busy with "${clipText(t.title, 80)}"; it will see this when its current step ends. If this is a separate task, start_worker instead.` } : {}),
    };
  }

  /** stop_worker / Devon's Stop / a blown budget. Children first. */
  async stopNode(n, { why, by, discard = false }) {
    if (RELEASED.has(n.state)) return { already: n.state };
    if (n.remoteOn) {
      // It runs on another machine: that runner stops it (through casa).
      try { return await this.remoteOp(n, 'stop', { discard }); } catch (e) {
        if (by === 'manager') throw e;
        return { stopped: false, machine: n.remoteOn, error: `${n.sid.slice(0, 8)} on ${n.remoteOn} was not stopped: ${e.message}` };
      }
    }
    for (const c of this.children(n.sid)) if (!RELEASED.has(c.state)) await this.stopNode(c, { why: `its manager ${n.sid.slice(0, 8)} was stopped`, by: 'parent', discard });
    clearTimeout(this.timers.get(n.sid));
    this.releaseAsks(n, 'Stopped.');
    const s = this.o.live(n.sid);
    if (s) s.close('closed');
    let cleanup = null;
    let disk = null;
    if (n.worktree && n.repo) {
      const plain = async () => {
        try { cleanup = await this.o.wt.cleanup({ top: n.repo, path: n.worktree, branch: n.branch, keepIfAhead: n.target, discard }); } catch (e) { cleanup = { kept: [`cleanup failed: ${e.message}`] }; }
        if (cleanup.removed) n.worktreeGone = true;
        return cleanup;
      };
      disk = await this.hygiene(n, plain);
    }
    const detail = `${why}${cleanup?.kept?.length ? `; ${cleanup.kept.join('; ')}` : ''}${disk?.text ? `; ${disk.text}` : ''}`;
    this.setState(n, 'stopped', detail);
    // The manager asked for it, or its own manager is going: nobody to tell.
    // A budget or Devon's Stop button: its manager must hear.
    if (by !== 'manager' && by !== 'parent') this.tell(n, { kind: 'stopped', text: `was stopped: ${detail}` });
    return { stopped: true, cleanup, ...(disk?.text ? { disk: disk.text } : {}) };
  }

  /**
   * Disk hygiene for a finished or stopped worker's worktree (src/hygiene.mjs):
   * released when pushed/merged and clean, else kept with its build outputs
   * cleaned. `plain`, when given (stop_worker, merge_worker), is the existing
   * cleanup: run first by the release, or after it when the release did not.
   * Everything runs under the worktree's lock, and nothing is removed while a
   * session is about to start in it, or (at a turn end) once its manager has
   * messaged it again (releaseBlock). Never throws; null when nothing ran.
   */
  async hygiene(n, plain = null, { release = true } = {}) {
    if (!n.worktree || !n.repo) { if (plain) await plain(); return null; }
    const key = this.lockKey(n);
    return this.locks.run(key, async () => {
      const why = this.releaseBlock(n, key, { turnEnd: !plain });
      if (why) {
        this.log(`hygiene: ${n.worktree} left alone: ${why}`);
        return { action: 'skipped', why, text: `worktree kept: ${why}` };
      }
      let ran = false;
      const p = plain ? async () => { ran = true; return plain(); } : null;
      let r = null;
      if (release && this.o.release && !(n.worktreeGone && !plain)) {
        try { r = await this.o.release(n, { cleanup: p }); } catch (e) { r = { action: 'error', text: `disk hygiene failed: ${e.message}` }; }
        if (r?.action === 'removed') { n.worktreeGone = true; n.released = { at: this.now(), freed: r.freed ?? 0 }; this.save(); }
      }
      if (plain && !ran) await plain();
      return r;
    });
  }

  /** The lock key of a node's worktree (its sid when it has none). */
  lockKey(n) { return WorktreeLocks.key(n.worktree, n.sid); }

  /**
   * Why a node's worktree must not be released now, or null. A session about
   * to start in it always wins. At a turn end (`turnEnd`) the worker must
   * still be finished: its manager's message makes it working again, and
   * another worker continuing in the same worktree (continueFresh) keeps it.
   */
  releaseBlock(n, key = this.lockKey(n), { turnEnd = false } = {}) {
    if (this.locks.pending(key)) return 'a session is starting in it';
    if (!turnEnd) return null;
    if (!FINISHED.includes(n.state)) return `its worker is ${n.state} again`;
    for (const o of this.nodes.values()) {
      if (o.sid === n.sid || !o.worktree || !samePath(o.worktree, n.worktree)) continue;
      const live = this.o.live(o.sid);
      if (ACTIVE.has(o.state) || (live && !live.closed)) return `worker ${o.sid.slice(0, 8)} works in it`;
    }
    return null;
  }

  /**
   * Called (synchronously) as a team node's session is created, before it
   * spawns: says a session is starting in its worktree (so no release takes
   * it), waits for any release in flight, and makes sure the worktree is
   * there (ensureWorktree). Resolves { finish, note }: `finish` withdraws
   * the intent once the launch has been answered. Rejects when the worktree
   * is missing and cannot be restored.
   */
  prepareLaunch(n, { resume = false } = {}) {
    const key = this.lockKey(n);
    // A resume starts the janitor's grace period; a worker's first start does not.
    const drop = this.locks.intend(key, { touch: resume });
    if (resume) n.touchedAt = this.now();
    // The usual case, synchronously: nothing queued on it and the worktree is there.
    if (!this.locks.busy(key) && this.worktreeOk(n)) return { finish: drop, note: null };
    return this.locks.run(key, () => this.ensureWorktree(n))
      .then((r) => ({ finish: drop, note: r?.workerNote ?? null }), (e) => { drop(); throw e; });
  }

  /** True when a node's working directory is there and, if it has a worktree, that is a registered one. */
  worktreeOk(n) {
    if (n.cwd && !existsSync(n.cwd)) return false;
    if (!n.worktree || !n.branch || !n.repo) return true;
    return !!worktreeState(n.worktree)?.registered;
  }

  /**
   * A worker's worktree is there, valid and registered, or is put back
   * (Worktrees.restore: its branch, else origin/<branch>, else a fresh branch
   * from its merge target / main, its manager told). What is left of a partly
   * removed one is moved aside first, never deleted. Call under its lock.
   * null when nothing was needed; else { how, from, base, note, workerNote }.
   * Throws "worktree missing and could not be restored: <reason>".
   */
  async ensureWorktree(n, { tell = true } = {}) {
    if (!n.parent) return null;
    const fail = (why) => new Error(`worktree missing and could not be restored: ${why}`);
    if (!n.worktree || !n.branch || !n.repo) {
      if (n.cwd && !existsSync(n.cwd)) throw fail(`its working directory ${n.cwd} does not exist and it has no worktree of its own to restore`);
      return null;
    }
    const path = n.worktree;
    let left = null;
    if (existsSync(path)) {
      const w = worktreeState(path);
      if (w?.registered) {
        if (n.worktreeGone) { n.worktreeGone = false; delete n.released; this.save(); }
        if (n.cwd && !existsSync(n.cwd)) throw fail(`its worktree ${path} is there but its working directory ${n.cwd} is not`);
        return null;
      }
      let entries;
      try { entries = readdirSync(path); } catch (e) { throw fail(`${path} exists but cannot be read (${e.code ?? e.message})`); }
      if (!existsSync(n.repo)) throw fail(`its repository ${n.repo} is missing`);
      if (entries.length) {
        const as = `${path} exists but is ${w ? 'no longer registered with the repository' : 'not a git worktree'}`;
        const count = `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`;
        if (!linkedWorktree(path)?.broken) throw fail(`${as}; it was left as it is (${count})`);
        try { left = await this.o.wt.setAside({ top: n.repo, path, branch: n.branch }); } catch (e) { throw fail(`${as}, and what is in it (${count}) could not be moved aside: ${e.message}`); }
        this.log(`worker ${n.sid.slice(0, 8)}: ${as}; moved to ${left}`);
      }
    }
    if (!existsSync(n.repo)) throw fail(`its repository ${n.repo} is missing`);
    const main = await Promise.resolve(this.o.wt.branchOf?.(n.repo)).catch(() => null);
    let r;
    try { r = await this.o.wt.restore({ top: n.repo, path, branch: n.branch, fallback: [n.target, main, 'main', 'master'] }); } catch (e) { throw fail(`${e.message}${left ? `; what was left of it is now in ${left}` : ''}`); }
    n.worktreeGone = false;
    delete n.released;
    if (r.how === 'fresh') n.base = r.base;
    n.restored = { at: this.now(), how: r.how, from: r.from };
    this.save();
    if (n.cwd && !existsSync(n.cwd)) throw fail(`${path} was restored (${r.how}) but its working directory ${n.cwd} is not in it`);
    const at = String(r.base ?? '').slice(0, 10);
    const note = (r.how === 'branch' ? `its worktree ${path} had been ${left ? 'only partly removed' : 'removed (released to save disk)'}; put back on its branch ${n.branch}`
      : r.how === 'origin' ? `its worktree had been removed and its local branch ${n.branch} deleted; restored from origin/${n.branch} at ${at}`
        : `its work is merged (branch ${n.branch} no longer exists here or on origin); continuing in a fresh worktree from ${r.from} at ${at}, on a new ${n.branch}`) + (left ? `; the files that were still there are in ${left}` : '');
    const workerNote = r.how === 'branch' ? null
      : r.how === 'origin' ? `Your worktree was removed and your local branch deleted; it was recreated from origin/${n.branch} (at ${at}). Check git log before carrying on.`
        : `Your branch ${n.branch} no longer exists (its work was merged, then the branch deleted), so your worktree was recreated as a NEW ${n.branch} from ${r.from} (at ${at}). Your earlier commits are in ${r.from} already; build on it.`;
    this.log(`worker ${n.sid.slice(0, 8)}: ${note}`);
    if (tell && (left || r.how !== 'branch')) this.tell(n, { kind: 'restart', text: note });
    return { ...r, note, workerNote: [workerNote, left && `Your worktree had been partly removed and was put back from git; the files that were still in the old folder are in ${left} (it is deleted later if they are all committed or ignored by git: copy out what you need).`, r.lfs].filter(Boolean).join(' ') || null };
  }

  async merge(caller, n) {
    if (this.managerOf(n)?.sid !== caller.sid) throw new Error(`${n.sid.slice(0, 8)} is not your worker`);
    if (n.remoteOn) {
      const b = n.report?.branch || n.branch;
      throw new Error(`${n.sid.slice(0, 8)} ran on ${n.remoteOn}: its branch is in that machine's clone, not here. It was told to push it to origin; ` +
        `merge it from origin instead: \`git fetch origin ${b ?? '<its branch>'}\` then \`git merge --ff-only FETCH_HEAD\` on ${caller.branch ?? 'your branch'} (or have a worker here do it and test), then \`git push origin --delete ${b ?? '<its branch>'}\``);
    }
    if (n.purpose === 'cleanup') throw new Error(`${n.sid.slice(0, 8)} is a cleanup worker: it has no branch and is never merged`);
    if (!n.branch) throw new Error('this worker has no branch (not a git project): its changes are already in the shared directory');
    if (n.state === 'merged') throw new Error('already merged');
    if (ACTIVE.has(n.state)) throw new Error(`${n.sid.slice(0, 8)} is still ${n.state}; wait for its report (or stop it) before merging`);
    if (n.worktree && !n.worktreeGone) {
      const dirty = await this.o.wt.dirtyAll(n.worktree).catch(() => []);
      if (dirty.length) throw new Error(`${n.sid.slice(0, 8)} has ${dirty.length} uncommitted file(s) in its worktree (${dirty.slice(0, 5).join(', ')}); ask it to commit or discard them first`);
    }
    const outside = n.base ? (await this.o.wt.changed(n.repo, n.base, n.branch).catch(() => [])).map((f) => (n.sub && f.startsWith(`${n.sub}/`) ? f.slice(n.sub.length + 1) : f)).filter((f) => !n.scope.some((p) => covers(p, f))) : [];
    const r = await this.o.wt.merge({ checkout: caller.checkout, target: caller.branch, branch: n.branch, message: `Merge ${n.sid.slice(0, 8)}: ${n.title}` });
    if (!r.ok) {
      this.o.emit(caller.sid, { k: 'note', level: 'warn', text: `Merge of ${n.sid.slice(0, 8)} refused: ${r.reason}${r.conflicts?.length ? ` (${r.conflicts.join(', ')})` : ''}` });
      return {
        merged: false, reason: r.reason, conflicts: r.conflicts ?? [],
        ...(r.conflicts?.length ? { resolve: `message_worker ${n.sid.slice(0, 8)}: rebase ${n.branch} onto ${caller.branch}, resolve ${r.conflicts.join(', ')}, commit and report; then merge_worker again` } : {}),
      };
    }
    let cleanup = null;
    const plain = async () => {
      try { cleanup = await this.o.wt.cleanup({ top: n.repo, path: n.worktree, branch: n.branch, keepIfAhead: caller.branch }); } catch (e) { cleanup = { kept: [`cleanup failed: ${e.message}`] }; }
      if (cleanup?.removed) n.worktreeGone = true;
      return cleanup;
    };
    const disk = await this.hygiene(n, plain, { release: !!n.worktree && !n.worktreeGone });
    n.merged = { how: r.how, head: r.head, into: caller.branch, at: this.now() };
    this.setState(n, 'merged', `${r.how} into ${caller.branch} at ${String(r.head).slice(0, 10)}`, { merged: n.merged });
    this.o.emit(caller.sid, { k: 'note', text: `Merged ${n.sid.slice(0, 8)} into ${caller.branch} (${r.how})${disk?.text ? `; ${disk.text}` : ''}`, link: n.sid });
    return { merged: true, how: r.how, head: r.head, into: caller.branch, outside_scope: outside, cleanup, ...(disk?.text ? { disk: disk.text } : {}) };
  }

  /** Everything a manager is told about one worker. */
  describe(n) {
    const s = this.o.live(n.sid);
    const idle = n.lastTs ? this.now() - n.lastTs : null;
    return {
      id: n.sid.slice(0, 8), parent: n.parent?.slice(0, 8) ?? null, role: n.role, ...(n.purpose ? { purpose: n.purpose } : {}), ...(n.remoteOn ? { machine: n.remoteOn } : {}), title: n.title, state: n.state, detail: n.detail ?? null,
      process: s ? s.status : 'closed', model: n.model, model_reason: n.modelReason, scope: n.scope, branch: n.branch,
      account: n.account ?? null, account_reason: n.accountReason ?? null,
      context_tokens: n.ctx, compactions: n.compactions ?? 0, cache: idle == null ? null : idle < CACHE_WARM_MS ? 'warm' : 'cold',
      usage_units: n.usage.units, budget: n.budget, last_activity_min_ago: idle == null ? null : Math.round(idle / 60_000),
      question: this.asksOf(n.sid)[0]?.text ?? null,
      ...this.progress(n),
    };
  }

  /** What a worker is doing, so the manager can answer "what is taking so long?" without interrupting it. */
  progress(n) {
    const ago = (t) => ago_(this.now() - t);
    const line = n.lastText ? n.lastText.split('\n').map((l) => l.trim()).filter(Boolean).at(-1) : null;
    const t = n.lastTool;
    return {
      said: line ? `${clipText(line, 160)} (${ago(n.lastTextAt ?? n.lastTs)} ago)` : null,
      tool: t ? `${t.name}${t.arg ? ` ${t.arg}` : ''} (${t.done ? `finished ${ago(t.done)} ago` : `running for ${ago(t.at)}`})` : null,
    };
  }

  /**
   * One short line about a worker, for the compact list_workers and
   * wait_for_workers: id, state, model, context, title, its question or
   * latest line (<= 120 chars). `top`: the caller's sid (sub-workers say whose).
   */
  brief(n, top = null) {
    const p = this.progress(n);
    const q = this.asksOf(n.sid)[0]?.text;
    const said = n.lastText ? n.lastText.split('\n').map((l) => l.trim()).filter(Boolean).at(-1) : null;
    const ago = said ? ` (${ago_(this.now() - (n.lastTextAt ?? n.lastTs))} ago)` : '';
    return [
      n.sid.slice(0, 8),
      top && n.parent !== top ? `[under ${n.parent.slice(0, 8)}]` : null,
      n.state + (n.detail ? ` (${clipText(n.detail, 80)})` : ''),
      n.role !== 'worker' ? n.role : null,
      n.remoteOn ? `on ${n.remoteOn}` : null,
      n.model,
      n.ctx ? `ctx ${kTok(n.ctx)}` : null,
      `"${clipText(n.title, 60)}"`,
      q ? `asks: ${clipText(q.replace(/\s+/g, ' '), 120)}` : said ? `said: ${clipText(said, 120)}${ago}` : p.tool ? `tool: ${clipText(p.tool, 120)}` : null,
    ].filter(Boolean).join(' ');
  }

  /** get_result's compact form: what a manager needs to review and merge. */
  compactResult(t, commits, files) {
    const r = t.report;
    const more = 'get_result detail:true';
    const q = this.asksOf(t.sid)[0]?.text;
    return {
      id: t.sid.slice(0, 8), title: t.title, state: t.state, status: r?.status ?? null,
      ...(t.detail ? { detail: clipText(t.detail, 300) } : {}),
      ...(q ? { question: clipText(q, 600) } : {}),
      summary: r ? capText(r.summary, 1500, more) : t.lastText ? `(no report yet; its latest words) ${capText(t.lastText, 800, more)}` : null,
      ...(r?.notes ? { notes: capText(r.notes, 600, more) } : {}),
      files_changed: capList(files?.length ? files : r?.files_changed ?? files ?? null, 25),
      tests: r?.tests ? capText(r.tests.replace(/\s+/g, ' '), 200, more) : null,
      commits: capList(commits, 10), branch: t.branch, merged: t.merged ?? null,
    };
  }

  // -------------------------------------------------------- self-care ---
  /**
   * THE hand-over for a manager, and the only one: rotate_self calls this and
   * nothing else. With a casa that speaks `handoff1` it asks casa to run the
   * Hand off procedure on this session (quiesce, write from the template,
   * self-check, store, archive, start), which ends in `transfer()` below. An
   * older casa gets the original rotation, so either side can deploy first.
   */
  handOver(caller, handoff) {
    if (caller.parent) throw new Error('only the top manager hands off; a sub-manager reports and is replaced by its manager');
    if ((this.o.casaFeatures() ?? []).includes('handoff1')) {
      if (caller.state === 'rotating' || caller.state === 'rotated') throw new Error(`this manager is already ${caller.state}`);
      this.o.sendDurable({ type: 'handoff_req', id: randomUUID(), sid: caller.sid, note: clipText(handoff ?? '', 4000), ts: this.now() });
      return { procedure: true };
    }
    return this.rotate(caller, handoff);
  }

  /**
   * The Hand off procedure's last step for a top manager: the team moves to a
   * NEW manager session that casa has already recorded (`sid`). Workers are
   * re-parented (their scope locks, branches, pending questions and unread
   * reports go with them; nothing is orphaned), the old manager is closed and
   * marked rotated, and the new one starts with `content` as its first prompt.
   * The old session must be quiet: casa quiesced it first.
   */
  transfer(old, { sid, content, settings = null, title = null, model = null }) {
    if (old.parent) throw new Error('only a top manager is handed off this way');
    if (old.state === 'rotated' || old.state === 'rotating') throw new Error(`this manager is already ${old.state}`);
    if (!/^[0-9a-f-]{36}$/.test(String(sid))) throw new Error('bad session id');
    const live = this.o.live(old.sid);
    if (live && ['running', 'starting', 'waiting'].includes(live.status)) throw new Error(`the manager is ${live.status}; it must be quiet before its team moves`);
    const n = {
      ...old, sid, root: sid, state: 'working', detail: null, title: title ?? old.title, model: model ?? successorModel(old.model),
      askDeploy: settings?.askDeploy ?? old.askDeploy, models: settings?.models ?? old.models,
      usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, units: 0 }, ...newSessionContext(),
      started: this.now(), updated: this.now(), lastTs: this.now(), prev: old.sid,
    };
    delete n.next; delete n.handoff;
    this.nodes.set(sid, n);
    const moved = this.children(old.sid);
    for (const c of moved) c.parent = sid;
    for (const x of this.nodes.values()) if (x.root === old.root && x.sid !== old.sid) x.root = sid;
    this.inbox.set(sid, [...(this.inbox.get(sid) ?? []), ...this.drain(old.sid)]);
    // What was said about the OLD session's own size and age is not about this one.
    for (const t of this.notices.get(old.sid) ?? []) if (!t.startsWith(NUDGE_MARK) && !t.startsWith(ROTATE_MARK)) this.notice(sid, t);
    this.notices.delete(old.sid);
    this.devonOwed.delete(old.sid);
    old.state = 'rotated';
    old.next = sid;
    old.detail = `handed off to ${sid.slice(0, 8)}`;
    this.emitTeam(old, { next: sid });
    this.save();
    live?.close('closed');
    this.o.launch(n, content, { resume: false });
    return { new_sid: sid, workers: moved.map((c) => c.sid) };
  }

  rotate(caller, handoff) {
    if (caller.parent) throw new Error('only the top manager rotates; a sub-manager reports and is replaced by its manager');
    const text = String(handoff ?? '').trim();
    if (text.length < 40) throw new Error('rotate_self needs a complete handoff (goal, state of every worker, next steps)');
    if (!(this.o.casaFeatures() ?? []).includes('team1')) throw new Error('casa has not confirmed it supports teams');
    const sid = randomUUID();
    const n = { ...caller, sid, root: sid, model: successorModel(caller.model), state: 'working', detail: null, usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, units: 0 }, ...newSessionContext(), started: this.now(), updated: this.now(), prev: caller.sid };
    this.nodes.set(sid, n);
    for (const c of this.children(caller.sid)) c.parent = sid;
    for (const x of this.nodes.values()) if (x.root === caller.root && x.sid !== caller.sid) x.root = sid;
    this.inbox.set(sid, this.drain(caller.sid));
    caller.state = 'rotating';
    caller.next = sid;
    this.save();
    this.o.sendDurable({ type: 'spawn', id: randomUUID(), sid, parent: null, root: sid, depth: 0, role: 'manager', rotate_of: caller.sid, model: n.model, project: n.project, cwd: n.cwd, ts: this.now() });
    caller.handoff = text;
    // The new session starts when this turn ends (finishRotation), so the two
    // never run at once on one team.
    return { new_manager: sid.slice(0, 8) };
  }

  finishRotation(old) {
    const n = this.get(old.next);
    old.state = 'rotated';
    old.detail = `continued in ${old.next.slice(0, 8)}`;
    this.emitTeam(old, { next: old.next });
    this.save();
    this.o.live(old.sid)?.close('closed');
    if (!n) return;
    const intro = `[team] You are continuing as the manager of project "${n.project}" from an earlier manager session (${old.sid.slice(0, 8)}), which rotated to keep context small. Its handoff:\n\n${old.handoff}\n\nYour workers carried over; list_workers shows them.`;
    this.o.emit(n.sid, { k: 'user', text: intro, by: 'team' });
    this.o.launch(n, [{ type: 'text', text: intro }], { resume: false });
  }

  // -------------------------------------------------------------- tools ---
  managerTools(n) {
    const { sdk, z } = this.o;
    const self = () => this.get(n.sid);
    const updates = (res, sids = null) => {
      const u = this.drain(n.sid, sids);
      const notes = this.takeNotices(n.sid);
      return { ...res, ...(u.length ? { updates: u } : {}), ...(notes ? { notice: notes } : {}) };
    };
    const mine = () => this.subtree(n.sid);
    const pick = (id) => {
      let t = this.resolveId(id, mine());
      if (!t) throw new Error(`no worker ${id} in your team`);
      // Continued in a fresh session (continueFresh): the old id reaches the new worker.
      for (let i = 0; i < 10 && t.continuedAs && this.get(t.continuedAs); i++) t = this.get(t.continuedAs);
      return t;
    };
    // `extra` is the MCP call's context; its `signal` aborts when the turn is interrupted.
    const wrap = (fn) => async (args, extra) => {
      try { return ok(await fn(args ?? {}, extra ?? {})); } catch (e) { return err(e.message); }
    };
    const tools = [
      sdk.tool('start_worker',
        'Start a worker: a separate Claude Code session, in its own git worktree and branch, that does one self-contained task and reports back. ' +
        'Workers run in parallel: overlapping scope.paths only add a warning. Refused (with the reason) if a team cap is reached.',
        {
          task: z.string().optional().describe('The complete, self-contained task. The worker sees none of your conversation.'),
          title: z.string().optional().describe('A short label'),
          model: z.string().optional().describe('Model alias: light/standard/heavy defaults are in your instructions'),
          model_reason: z.string().optional().describe('Why this model, in a few words (recorded for usage comparison)'),
          scope: z.object({ paths: z.array(z.string()) }).optional().describe('Repo-relative files/directories this worker may change; "." (default) = everything'),
          budget: z.object({ minutes: z.number().optional(), units: z.number().optional() }).optional().describe('Optional time/usage budget. Most: 1440 minutes and 100M units; for role manager 2880 and 200M'),
          role: z.enum(['worker', 'manager', 'deploy']).optional().describe('"manager" = it gets these tools for its own sub-workers; "deploy" = a deploy task'),
          purpose: z.enum(['cleanup']).optional().describe('"cleanup" = a worker that frees disk space: allowed while the disk gate refuses other starts (down to a hard floor), runs with no worktree or branch, cannot be merged; one at a time, even above the team cap'),
          again: z.boolean().optional().describe('Retry your last refused start_worker call (casa kept it); fields given replace its own'),
          machine: z.string().optional().describe('Run the worker on another of Devon\'s machines: its casa runner id (e.g. "homepc", the Home PC with the GPU: use it for heavy jobs like ffmpeg, renders, big builds). Default: this machine. casa wakes it if it is asleep and waits (minutes); refused with the reason if it cannot wake, the project is not registered there, or it has no account token. The worker pushes its branch to origin; you merge it from there.'),
        },
        wrap(async (a) => updates(await this.startWorker(self(), a))),
      ),
      sdk.tool('list_workers', 'Your team, compact: one line per active worker or one with unread news (id, state, model, context, title, latest line), your own context, account usage, caps. all: every worker; detail: the full fields of every worker.',
        { all: z.boolean().optional().describe('Also finished/merged/stopped workers'), detail: z.boolean().optional().describe('Full fields (scope, branch, account, usage, tool, cache…) of every worker: large') },
        wrap(async ({ all, detail }) => {
          const me = self();
          const team = mine();
          const L = this.limitsFor(me.root);
          const c = workerCaps(L, this.now());
          const caps = {
            max_active: c.cap, soft: c.soft, self_max: c.free, active: this.activeInTree(me.root).length, max_depth: L.maxDepth,
            ...(c.approval ? { approved: { ceiling: c.approval.ceiling, until: new Date(c.approval.until).toISOString() } } : {}),
          };
          if (detail) {
            return updates({
              self: { context_tokens: me.ctx, compactions: me.compactions ?? 0, usage_units: me.usage.units },
              accounts: this.o.accountUsage?.() ?? null,
              caps,
              workers: team.map((w) => this.describe(w)),
            });
          }
          const unread = new Set((this.inbox.get(n.sid) ?? []).map((i) => i.sid));
          const shown = all ? team : team.filter((w) => ACTIVE.has(w.state) || w.state === 'blocked' || unread.has(w.sid));
          const hidden = team.filter((w) => !shown.includes(w));
          const unmerged = hidden.filter((w) => w.state === 'done' && w.branch && !w.merged && !w.worktreeGone);
          const age = me.started ? ago_(this.now() - me.started) : null;
          return updates({
            self: `context ${me.ctx ? kTok(me.ctx) : '?'}, ${me.compactions ?? 0} compaction(s), ${Math.round((me.usage.units ?? 0) / 1000)}K units${age ? `, session ${age} old` : ''}`,
            accounts: accountLines(this.o.accountUsage?.() ?? null, this.now()),
            caps: `${caps.active} of ${caps.max_active} active (normal ${caps.soft}, yours to use ${caps.self_max}${caps.approved ? `, Devon approved ${caps.approved.ceiling} until ${utcAt(Date.parse(caps.approved.until))}` : ''}), depth cap ${caps.max_depth}`,
            workers: shown.map((w) => this.brief(w, n.sid)),
            ...(hidden.length ? { hidden: `${hidden.length} finished/stopped not shown (all:true)${unmerged.length ? `; done, not merged: ${unmerged.slice(0, 5).map((w) => `${w.sid.slice(0, 8)} "${clipText(w.title, 40)}"`).join(', ')}${unmerged.length > 5 ? ` +${unmerged.length - 5}` : ''}` : ''}` } : {}),
          });
        }),
      ),
      sdk.tool('message_worker', 'Send a worker a message. If it is waiting on a question, this answers it; for a tool approval pass decision allow or deny. Otherwise the text is its next instruction (a finished worker resumes).',
        { id: z.string(), text: z.string(), decision: z.enum(['allow', 'deny']).optional(),
          budget: z.object({ minutes: z.number().optional(), units: z.number().optional() }).optional().describe('Raise this worker\'s budget to these new totals (minutes from its start; usage units; most 1440 and 100M, a sub-manager 2880 and 200M), e.g. after it says it is running out') },
        wrap(async ({ id, text, decision, budget }) => {
          const t = pick(id);
          if (this.managerOf(t)?.sid !== n.sid) throw new Error(`${t.sid.slice(0, 8)} belongs to sub-manager ${t.parent.slice(0, 8)}; message that manager instead`);
          return updates(await this.messageWorker(t, { text, decision, budget }));
        }),
      ),
      // Fix B (2026-12-02): this never blocks. A blocking wait held Devon's
      // messages behind it for up to 30 minutes (the CLI only attaches them
      // at a tool-result boundary). The manager ends its turn instead and is
      // woken by "[team]" messages (kick -> wake).
      sdk.tool('wait_for_workers', 'A snapshot of your workers (one line each), returned AT ONCE: it never waits. Their states, which are still running, and any updates not yet delivered. To wait for workers, END YOUR TURN: their reports reach you as "[team]" messages.',
        { ids: z.array(z.string()).optional().describe('Default: all your active workers, and any with unread news'), detail: z.boolean().optional().describe('Full fields per worker'), mode: z.enum(['any', 'all']).optional().describe('Ignored (kept for older prompts)'), timeout_sec: z.number().optional().describe('Ignored: this never waits') },
        wrap(async ({ ids, detail }) => {
          const unread = new Set((this.inbox.get(n.sid) ?? []).map((i) => i.sid));
          const targets = ids?.length ? ids.map(pick) : mine().filter((c) => this.managerOf(c)?.sid === n.sid && (ACTIVE.has(c.state) || unread.has(c.sid)));
          if (!targets.length) return updates({ result: 'snapshot', workers: [], running: 0, note: 'no active workers' });
          const running = targets.filter((t) => t.state === 'working').length;
          const owed = this.devonOwed.get(n.sid);
          const devon = owed ? { devon: replyFirst(owed.text, this.now() - owed.at) } : {};
          return updates({
            result: 'snapshot', ...devon, running,
            next: running ? 'Workers are still running. End your turn now (one line to Devon if he is waiting): their reports reach you as [team] messages.' : 'Every listed worker has settled.',
            workers: targets.map((t) => (detail ? this.describe(t) : this.brief(t, n.sid))),
          });
        }),
      ),
      sdk.tool('get_result', 'A worker\'s report, compact: status, summary (capped), notes, files, tests, commits, branch. detail: the full report and every field.',
        { id: z.string(), detail: z.boolean().optional().describe('Full report, last words, account, budget, usage') },
        wrap(async ({ id, detail }) => {
          const t = pick(id);
          let commits = null;
          let files = null;
          if (t.branch && t.repo) {
            commits = await this.o.wt.ahead(t.repo, t.target, t.branch).catch(() => null);
            files = t.base ? await this.o.wt.changed(t.repo, t.base, t.branch).catch(() => null) : null;
          }
          if (!detail) return updates(this.compactResult(t, commits, files), new Set([t.sid]));
          return updates({ ...this.describe(t), report: t.report, last_text: t.report ? undefined : t.lastText, commits, files, worktree: t.worktreeGone ? null : t.worktree, merged: t.merged ?? null }, new Set([t.sid]));
        }),
      ),
      sdk.tool('stop_worker', 'Stop a worker (and its sub-workers). Its worktree is removed if clean; a branch with unmerged commits is kept unless discard is true.',
        { id: z.string(), discard: z.boolean().optional() },
        wrap(async ({ id, discard }) => {
          const t = pick(id);
          if (this.managerOf(t)?.sid !== n.sid) throw new Error(`${t.sid.slice(0, 8)} belongs to sub-manager ${t.parent.slice(0, 8)}`);
          return updates(await this.stopNode(t, { why: 'stopped by its manager', by: 'manager', discard: discard === true }));
        }),
      ),
      sdk.tool('merge_worker', 'Merge a finished worker\'s branch into ' + (n.depth ? 'your branch' : 'the project\'s main branch') + ' (fast-forward when possible). Refuses on conflict and lists the files; then cleans up its worktree and branch.',
        { id: z.string() },
        wrap(async ({ id }) => updates(await this.merge(self(), pick(id)))),
      ),
      sdk.tool('compact_self', 'Compact your own conversation (Claude Code\'s /compact). It runs when your current turn ends.',
        {},
        wrap(async () => {
          const s = this.o.live(n.sid);
          if (!s) throw new Error('your session is not live');
          const no = s.compact({ by: 'team' });
          if (no) return `Not queued: ${no}.`;
          return 'Queued /compact; it runs when this turn ends.';
        }),
      ),
    ];
    if (!n.parent) {
      tools.push(sdk.tool('notify_devon', 'Reach Devon on his phone: a push notification and a Needs-you card that stays until he opens this chat. Use it whenever Devon must DO something (press a button, plug a cable, approve, decide). Plain text in the chat only reaches him if he is looking.',
        {
          text: z.string().describe('What Devon must do or know, in one or two short sentences'),
          urgent: z.boolean().optional().describe('true when something is blocked or broken until he acts'),
        },
        wrap(async ({ text, urgent }) => {
          const t = String(text ?? '').replace(/\s+/g, ' ').trim();
          if (!t) throw new Error('text is required');
          // casa (src/claude.ts) turns this event into the push and the card.
          this.o.emit(n.sid, { k: 'notify', text: clipText(t, 1000), urgent: urgent === true });
          return 'Sent to Devon\'s phone, with a Needs-you card that stays until he opens this chat.';
        }),
      ));
      tools.push(sdk.tool('request_more_workers', `Ask Devon to let this project run more than your own cap (normally 10) active workers, for heavy use only. It raises a card on his phone (Approve ${APPROVAL_CEILINGS.join(' or ')}, for ${APPROVAL_HOURS.join(' or ')} hours, or Deny) and WAITS for his answer. If he approves, the cap is the number he picks for the time he picks, then reverts by itself; call again to renew. You are told the result.`,
        {
          want: z.number().describe(`How many active workers you need at once: ${APPROVAL_CEILINGS.join(' or ')}`),
          why: z.string().describe('Why this project needs that many in parallel, in a sentence or two (Devon reads it)'),
        },
        wrap(async ({ want, why }, extra) => this.requestMoreWorkers(self(), want, why, extra?.signal)),
      ));
      tools.push(sdk.tool('message_project', 'Message another project\'s manager, on any machine: to ask what it knows or answer it. It lands in that manager\'s chat labelled as from you; replies come back the same way. A name casa does not know returns the projects that have a manager.',
        { project: z.string().describe('The project name (any case); "name@machine" when it is on several machines'), text: z.string() },
        wrap(async ({ project, text }) => this.messageProject(n.sid, project, text)),
      ));
      tools.push(sdk.tool('rotate_self', 'Hand off to a fresh manager session (your workers carry over), to keep context small. casa runs its Hand off procedure: when this turn ends it asks you to finish up, then to write the handoff from its template, then to check it. End your turn right after calling this.',
        { handoff: z.string().optional().describe('Optional: a note on why, or (older casa only) the complete handoff') },
        wrap(async ({ handoff }) => {
          const r = this.handOver(self(), handoff);
          if (r.procedure) return 'Hand off requested: casa starts the procedure when this turn ends. End your turn now with one short line for Devon.';
          return `Rotating: a new manager session (${r.new_manager}) starts from your handoff when this turn ends. End your turn now with one short line for Devon.`;
        }),
      ));
    }
    return tools;
  }

  /**
   * request_more_workers (top manager only; a sub-manager or worker never has
   * the tool): ask Devon, on the manager's OWN stream, for a temporary cap of
   * 15 or 20, for 4 or 24 hours. The ask is an AskUserQuestion, so casa shows
   * it as a Needs-you card with one button per choice, and Deny; only his answer through casa's answer route
   * reaches it (session.answer). Approval sets the project's approval through
   * the runner's live limits store (o.approveWorkers).
   */
  async requestMoreWorkers(n, want, why, signal) {
    if (!n || n.parent) throw new Error('only the top manager can ask Devon for more workers; ask your manager');
    if (!APPROVAL_CEILINGS.includes(want)) throw new Error(`want must be ${APPROVAL_CEILINGS.join(' or ')}`);
    const reason = String(why ?? '').replace(/\s+/g, ' ').trim();
    if (!reason) throw new Error('why is required: Devon decides on it');
    if (!this.o.approveWorkers) throw new Error('this runner cannot keep an approval (no live limits store)');
    const c = workerCaps(this.limitsFor(n.root), this.now());
    if (c.free >= want) return { approved: false, cap: c.cap, note: `the cap is already ${c.free} without asking; no approval needed` };
    const s = this.o.live(n.sid);
    if (!s) throw new Error('the manager session is not live to ask Devon');
    const question = `${n.project}: let this manager run up to ${want} workers at once for a while? (${c.soft < c.free ? `normally ${c.soft}, ` : ''}${c.free} without asking${c.approval ? `; ${c.approval.ceiling} approved until ${utcAt(c.approval.until)}` : ''}) Why: ${clipText(reason, 600)}`;
    const choices = APPROVAL_CEILINGS.flatMap((k) => APPROVAL_HOURS.map((hours) => ({ ceiling: k, hours, label: `Approve ${k} for ${hours} h` })));
    const opts = [
      ...choices.map((x) => ({ label: x.label, description: `Up to ${x.ceiling} active workers in ${n.project} for ${x.hours} hours, then back to ${c.free}` })),
      { label: 'Deny', description: `Stay at ${c.free}` },
    ];
    const r = await s.canUseTool('AskUserQuestion', { questions: [{ question, header: 'More workers', multiSelect: false, options: opts }] }, { title: 'More workers?', signal });
    const picked = r?.behavior === 'allow' ? String(Object.values(r.updatedInput?.answers ?? {})[0] ?? '') : '';
    const choice = choices.find((x) => x.label === picked.trim());
    if (!choice) {
      const msg = r?.behavior === 'allow' ? (picked && picked !== 'Deny' ? `: "${clipText(picked, 200)}"` : '') : (r?.message ? `: ${clipText(r.message, 300)}` : '');
      return { approved: false, cap: c.cap, note: `Devon did not approve more workers${msg}. Stay within ${c.cap}.` };
    }
    const { ceiling, hours } = choice;
    const a = this.o.approveWorkers(n.project, ceiling, reason, hours);
    const until = new Date(a.until).toISOString();
    this.log(`team ${n.sid.slice(0, 8)}: Devon approved ${ceiling} workers for ${n.project} until ${until}`);
    return { approved: true, cap: ceiling, until, note: `Devon approved up to ${ceiling} active workers for ${n.project} until ${utcAt(a.until)}; it reverts to ${c.free} by itself after that (ask again to renew).` };
  }

  // ------------------------------------------------- workers elsewhere ---
  // start_worker {machine}: a manager here starts a worker on another
  // runner. casa (src/claude.ts remoteWorker) wakes that machine if it can,
  // checks the project and an account are there, and has its runner start
  // the worker under a stand-in of this manager (a "proxy" node, proxyOf).
  // Here the worker is a "mirror" node (remoteOn): listed like any worker,
  // never launched, its news arrives as remote_team frames. message_worker
  // and stop_worker on it go back through casa (remote_worker_op).

  /** Is `machine` this runner (its id or its machine name)? */
  isHere(machine) {
    const m = String(machine ?? '').trim().toLowerCase();
    return !m || m === String(this.o.runner ?? '').toLowerCase() || m === String(this.o.machine ?? '').toLowerCase();
  }

  /** A frame to casa answered by remote_worker_result; null when casa did not answer in `ms`. `keep`: still acted on if it answers later. */
  rwSend(frame, ms, keep = null) {
    const id = randomUUID();
    const res = new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (keep) this.rwWait.set(id, { ...keep, resolve: null }); else this.rwWait.delete(id);
        resolve(null);
      }, ms);
      timer.unref?.();
      this.rwWait.set(id, { ...(keep ?? {}), resolve: (f) => { clearTimeout(timer); resolve(f); } });
    });
    this.o.sendDurable({ ...frame, id, ts: this.now() });
    return res;
  }

  async startRemote(caller, a, machine) {
    if (caller.role !== 'manager') throw new Error('only a manager can start workers');
    if (!['working', 'asking'].includes(caller.state)) throw new Error(`this manager is ${caller.state}`);
    if (!(this.o.casaFeatures() ?? []).includes('rworker1')) throw new Error(`casa cannot start workers on another machine yet (feature rworker1; it needs updating): nothing was started. Leave machine out to start it here`);
    const role = a.role ?? 'worker';
    if (role !== 'worker') throw new Error(`only a plain worker can run on another machine, not role ${role}: leave role out`);
    if (a.purpose != null) throw new Error('a cleanup worker frees disk on its own machine: leave machine out');
    const task = String(a.task ?? '').trim();
    if (!task) throw new Error('task is required: the complete, self-contained brief');
    const active = this.activeInTree(caller.root);
    const caps = workerCaps(this.limitsFor(caller.root), this.now());
    if (active.length >= caps.cap) throw new Error(`concurrency cap: ${active.length} workers are already active in this team (cap ${caps.cap}). End your turn until one reports, or stop_worker one.`);
    const args = {
      task, title: a.title ?? null, model: a.model ?? null, model_reason: a.model_reason ?? null,
      scope: a.scope ?? null, budget: a.budget ?? null,
    };
    this.o.emit(caller.sid, { k: 'note', text: `Starting a worker on ${machine} (casa wakes it first if it is asleep)…` });
    const f = await this.rwSend({ type: 'remote_worker', sid: caller.sid, machine, args }, this.o.remoteStartMs ?? REMOTE_START_MS, { kind: 'start', caller: caller.sid, a: args, machine });
    if (!f) return { pending: true, machine, note: `casa has not answered yet (waking ${machine} can take minutes). When the worker starts you get a [team] note with its id; do not call start_worker again for this task.` };
    if (!f.ok) throw new Error(String(f.error ?? 'casa refused'));
    return f.data;
  }

  /** casa's answer to remote_worker / remote_worker_op. A start creates the mirror even when nobody waits any more. */
  remoteResult(f) {
    const id = String(f?.id ?? '');
    const p = this.rwWait.get(id);
    if (!p) return;
    this.rwWait.delete(id);
    let out = f;
    if (p.kind === 'start' && f.ok) out = { ...f, data: this.addMirror(p, f.data ?? {}) };
    if (p.resolve) return p.resolve(out);
    // The manager stopped waiting (start_worker said "pending"): tell it how it ended.
    if (p.kind === 'start' && this.get(p.caller)) {
      const text = f.ok ? `the worker on ${p.machine} started: ${out.data.id} "${clipText(out.data.title ?? '', 60)}"` : `the worker on ${p.machine} was not started: ${clipText(String(f.error ?? 'casa refused'), 600)}`;
      if (!this.inbox.has(p.caller)) this.inbox.set(p.caller, []);
      this.inbox.get(p.caller).push({ kind: 'note', id: f.ok ? out.data.id : 'start', sid: f.ok ? out.data.sid : `start-${id}`, title: f.ok ? out.data.title : null, text, at: this.now() });
      this.kick(p.caller);
    }
  }

  addMirror(p, d) {
    const caller = this.get(p.caller);
    const sid = String(d.sid ?? '');
    if (!caller || !/^[0-9a-f-]{36}$/.test(sid)) return d;
    const machine = String(d.machine ?? p.machine);
    const title = clipText(d.title || p.a.title || p.a.task.split(/\r?\n/)[0], 80);
    if (!this.get(sid)) {
      this.nodes.set(sid, {
        sid, parent: caller.sid, root: caller.root, depth: caller.depth + 1, role: 'worker', project: caller.project, cwd: d.cwd ?? null,
        remoteOn: machine, repo: null, sub: '', checkout: null, branch: d.branch ?? null, base: d.base ?? null, worktree: null, lockCwd: null,
        target: caller.branch ?? null, targetCheckout: caller.checkout ?? null,
        scope: Array.isArray(d.scope) ? d.scope : [''], task: clipText(p.a.task, 8000), title, model: d.model ?? null, modelReason: clipText(p.a.model_reason ?? '', 300) || null,
        budget: d.budget ?? null, account: d.account ?? null, accountReason: d.account_reason ?? null,
        state: d.state ?? 'working', detail: null, report: d.report ?? null, lastText: null, askDeploy: false, models: null,
        usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, units: 0 }, ctx: null, lastTs: this.now(),
        started: this.now(), updated: this.now(),
      });
      this.save();
      this.o.emit(caller.sid, { k: 'note', text: `Started worker ${sid.slice(0, 8)} on ${machine}${d.model ? ` (${d.model})` : ''}: ${title}`, link: sid });
    }
    return { ...d, id: sid.slice(0, 8), sid, machine, title,
      note: `${d.existing ? 'this worker was already started for the same task; no second one was made. It ' : ''}runs on ${machine}: its reports reach you as usual; message_worker and stop_worker work as for any worker; it pushes its branch to origin and merge_worker tells you how to merge it from there` };
  }

  /** message_worker / stop_worker on a worker that runs on another machine. */
  async remoteOp(t, op, args) {
    if (!(this.o.casaFeatures() ?? []).includes('rworker1')) throw new Error('casa cannot reach workers on another machine (feature rworker1); it needs updating');
    const f = await this.rwSend({ type: 'remote_worker_op', sid: t.parent, worker: t.sid, op, args }, this.o.remoteOpMs ?? REMOTE_OP_MS);
    if (!f) return { pending: true, machine: t.remoteOn, note: `casa has not confirmed yet (${t.remoteOn} may be waking); it goes through when it can: do not send it again` };
    if (!f.ok) throw new Error(String(f.error ?? 'casa refused'));
    if (op === 'stop') { t.state = 'stopped'; t.detail = 'stopped by its manager'; }
    if (op === 'message' && !f.data?.answered) { t.state = 'working'; t.report = null; t.detail = null; }
    if (op === 'message' && f.data?.answered && t.state === 'asking') t.state = 'working';
    t.updated = this.now();
    this.save();
    return { ...(f.data ?? {}), machine: t.remoteOn };
  }

  /**
   * casa's start_remote_worker (rwonce1: asking twice never makes two). A
   * repeat of a start that is still running joins it; a repeat of one that
   * finished (same casa request, or the same task while its worker is active)
   * is answered with that worker. So casa can ask again after a lost link,
   * and a manager can call start_worker again when the outcome was unknown.
   */
  async startForRemote({ manager, project, args, request = null }) {
    const msid = String(manager?.sid ?? '');
    if (!/^[0-9a-f-]{36}$/.test(msid)) throw new Error('bad manager session id');
    const task = String(args?.task ?? '').trim();
    if (!task) throw new Error('task is required');
    const key = createHash('sha256').update(JSON.stringify([msid, task, args.title ?? null, args.scope?.paths ?? null])).digest('hex').slice(0, 32);
    const running = this.remoteStarts.get(key);
    if (running) return { ...(await running), existing: true };
    const had = [...this.nodes.values()].find((n) => n.parent === msid && ((request && n.remoteReq === request && n.state !== 'failed') || (n.remoteKey === key && ACTIVE.has(n.state))));
    if (had) {
      return {
        id: had.sid.slice(0, 8), sid: had.sid, branch: had.branch, worktree: had.worktree, base: had.base, scope: had.scope, model: had.model,
        budget: had.budget, account: had.account, account_reason: had.accountReason, warnings: [], title: had.title,
        machine: this.o.runner ?? this.o.machine ?? 'this machine', cwd: had.cwd, state: had.state, report: had.report, existing: true,
      };
    }
    const run = this.startForRemoteNow(msid, task, { manager, project, args }).then((r) => {
      const n = this.get(r.sid);
      if (n) { n.remoteKey = key; n.remoteReq = request; this.save(); }
      return r;
    });
    this.remoteStarts.set(key, run);
    try { return await run; } finally { this.remoteStarts.delete(key); }
  }

  /** A stand-in for the manager, then an ordinary start. */
  async startForRemoteNow(msid, task, { manager, project, args }) {
    let p = this.get(msid);
    if (p && !p.proxyOf) throw new Error('that manager is a session on this runner: start the worker without machine');
    const repo = await this.o.wt.repoOf(project.path).catch(() => null);
    const branch = repo ? await this.o.wt.branchOf(repo.top).catch(() => null) : null;
    const fields = {
      project: project.name, cwd: project.path, path: null, repo: repo?.top ?? null, sub: repo?.sub ?? '', checkout: repo?.top ?? null, branch,
      proxyOf: String(manager.runner ?? '?'), root: /^[0-9a-f-]{36}$/.test(String(manager.root ?? '')) ? String(manager.root) : msid,
      depth: Math.max(0, Math.min(8, Number(manager.depth) || 0)), scope: Array.isArray(manager.scope) && manager.scope.length ? manager.scope.map(String) : [''],
      state: 'working', updated: this.now(),
    };
    if (!p) {
      p = {
        sid: msid, parent: null, role: 'manager', title: null, base: null, worktree: null, task: null, model: null, modelReason: null, budget: null,
        detail: null, report: null, lastText: null, askDeploy: false, models: null,
        usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, units: 0 }, ctx: null, lastTs: this.now(), started: this.now(), ...fields,
      };
      this.nodes.set(msid, p);
    } else Object.assign(p, fields);
    this.save();
    const title = clipText(args.title || task.split(/\r?\n/)[0], 80);
    const here = this.o.machine || this.o.runner || 'this machine';
    const pre = remoteBrief({ here, from: String(manager.machine || manager.runner || 'another machine'), target: manager.branch ? String(manager.branch) : null });
    const r = await this.startWorkerNow(p, { ...args, title, role: 'worker', purpose: null, task: `${pre}\n\n---\n\n${task}` });
    return { ...r, title, machine: this.o.runner ?? here, cwd: this.get(r.sid)?.cwd ?? null };
  }

  /** casa's remote_worker_op, on the machine that runs the worker. */
  async remoteOpHere(a) {
    const t = this.get(String(a?.worker ?? ''));
    if (!t || t.parent !== String(a?.manager ?? '') || !this.get(t.parent)?.proxyOf) throw new Error('no such worker of that manager on this runner');
    const x = a.args ?? {};
    if (a.op === 'stop') return this.stopNode(t, { why: 'stopped by its manager', by: 'manager', discard: x.discard === true });
    if (a.op === 'message') return this.messageWorker(t, { text: x.text, decision: x.decision, budget: x.budget });
    throw new Error(`unknown op ${a.op}`);
  }

  /** A stand-in's inbox goes up to the real manager (through casa), with each worker's state and report. */
  forwardUp(m) {
    const raw = this.inbox.get(m.sid) ?? [];
    if (!raw.length) return;
    this.inbox.set(m.sid, []);
    const items = raw.map((i) => {
      const w = this.get(i.sid);
      return { ...i, state: w?.state ?? null, detail: w?.detail ?? null, report: w?.report ?? null, branch: w?.branch ?? null };
    });
    this.o.sendDurable({ type: 'remote_team', id: randomUUID(), to_runner: m.proxyOf, to_sid: m.sid, items, ts: this.now() });
  }

  /** casa's remote_team frame: news from workers of a manager here that run on another machine. */
  remoteIn(f) {
    const m = this.get(String(f?.to_sid ?? ''));
    if (!m || m.remoteOn || m.proxyOf) { this.log(`team: remote_team for ${String(f?.to_sid ?? '').slice(0, 8)}, not a manager here; dropped`); return; }
    for (const i of Array.isArray(f.items) ? f.items : []) {
      const w = this.get(String(i?.sid ?? ''));
      if (!w?.remoteOn || w.parent !== m.sid) { this.log(`team: remote_team item for ${String(i?.sid ?? '').slice(0, 8)}, not a remote worker of ${m.sid.slice(0, 8)}; dropped`); continue; }
      if (typeof i.state === 'string' && i.state) w.state = i.state;
      w.detail = i.detail == null ? null : clipText(String(i.detail), 300);
      if (i.report && typeof i.report === 'object') w.report = i.report;
      if (typeof i.branch === 'string' && i.branch) w.branch = i.branch;
      if (i.kind === 'question' || i.kind === 'said') w.lastText = clipText(String(i.text ?? ''), 2000);
      w.updated = this.now();
      w.lastTs = this.now();
      const item = { kind: String(i.kind ?? 'update'), text: clipText(String(i.text ?? ''), 4000), ...(i.qid ? { qid: String(i.qid) } : {}) };
      this.tell(w, item, true);
    }
    this.save();
  }

  /** message_project: up to casa (src/claude.ts projectMessage), which routes and answers. */
  async messageProject(sid, project, text) {
    if (!this.o.casaFeatures().includes('xproj1')) throw new Error('casa is too old for message_project; it needs updating first');
    const t = String(text ?? '').trim();
    if (!String(project ?? '').trim() || !t) throw new Error('project and text are required');
    const id = randomUUID();
    const res = new Promise((resolve) => {
      const timer = setTimeout(() => { this.xpWait.delete(id); resolve(null); }, this.o.xpReplyMs ?? XP_REPLY_MS);
      timer.unref?.();
      this.xpWait.set(id, (f) => { clearTimeout(timer); resolve(f); });
    });
    this.o.sendDurable({ type: 'project_msg', id, sid, project: String(project).trim(), text: clipText(t, 20_000), ts: this.now() });
    const f = await res;
    if (!f) return { pending: true, note: 'casa has not confirmed yet (the link may be down). It delivers when the link is back: do not send it again.' };
    if (!f.ok) throw new Error(String(f.error ?? 'casa refused'));
    return f.data;
  }

  /** casa's answer to a project_msg frame. */
  projectResult(f) {
    const done = this.xpWait.get(String(f?.id ?? ''));
    if (done) { this.xpWait.delete(String(f.id)); done(f); }
  }

  /** save_to_library (src/library-save.mjs): every manager and worker, on any runner. */
  libraryTool(n) {
    const { sdk, z } = this.o;
    return sdk.tool('save_to_library', SAVE_DESCRIPTION, saveShape(z), async (args, extra) => {
      try {
        const r = await this.o.saveToLibrary(n, args ?? {}, extra?.signal);
        return { content: [{ type: 'text', text: r.text }] };
      } catch (e) { return err(`Not saved to the Library: ${String(e?.message ?? e)}`); }
    });
  }

  /** generate_image (src/comfy.mjs): every manager and worker, on any runner; casa runs it on its image machine. */
  imageTool(n) {
    const { sdk, z } = this.o;
    return sdk.tool('generate_image', IMAGE_DESCRIPTION, imageShape(z), async (args, extra) => {
      try {
        const r = await this.o.generateImage(n, args ?? {}, extra?.signal);
        return { content: [{ type: 'text', text: r.text }] };
      } catch (e) { return err(`No image: ${String(e?.message ?? e)}`); }
    });
  }

  /** comfy_run / comfy_status (src/comfy.mjs): any ComfyUI workflow through casa. */
  imageOpTools(n) {
    const { sdk, z } = this.o;
    const ops = this.o.imageOps;
    const mk = (name, op, desc, shape, failed) => sdk.tool(name, desc, shape, async (args, extra) => {
      try {
        const r = await ops[op](n, args ?? {}, extra?.signal);
        return { content: [{ type: 'text', text: r.text }] };
      } catch (e) { return err(`${failed}: ${String(e?.message ?? e)}`); }
    });
    return [mk('comfy_run', 'run', RUN_DESCRIPTION, runShape(z), 'Workflow not run'), mk('comfy_status', 'status', STATUS_DESCRIPTION, {}, 'No status')];
  }

  /** wake_pc (src/wakepc.mjs): every manager and worker, on any runner; casa's Wake path. */
  wakePcTool(n) {
    const { sdk, z } = this.o;
    return sdk.tool('wake_pc', WAKE_PC_DESCRIPTION, wakePcShape(z), async (args, extra) => {
      try {
        const r = await this.o.wakePc(n, args ?? {}, extra?.signal);
        return { content: [{ type: 'text', text: r.text }] };
      } catch (e) { return err(`Not woken: ${String(e?.message ?? e)}`); }
    });
  }

  /** machine_lock (src/machine-lock.mjs): every manager and worker, on any runner. */
  machineLockTool(n) {
    const { sdk, z } = this.o;
    return sdk.tool('machine_lock', MACHINE_LOCK_DESCRIPTION, machineLockShape(z), async (args, extra) => {
      try {
        const r = await this.o.machineLock(n, args ?? {}, extra?.signal);
        return { content: [{ type: 'text', text: r.text }] };
      } catch (e) { return err(`Machine lock: ${String(e?.message ?? e)}`); }
    });
  }

  /** vault_search (src/vault.mjs): managers only (they have no shell for casa-vault); names and ids, never a value. */
  vaultSearchTool(n) {
    const { sdk, z } = this.o;
    return sdk.tool('vault_search', VAULT_SEARCH_DESCRIPTION, vaultSearchShape(z), async (args, extra) => {
      try {
        const r = await this.o.vaultSearch(n, args ?? {}, extra?.signal);
        return { content: [{ type: 'text', text: r.text }] };
      } catch (e) { return err(`Vault search failed: ${String(e?.message ?? e)}`); }
    });
  }

  /** vault_add (src/vault.mjs): managers only; creates a login with a GENERATED password; the result names the item, never a value. */
  vaultAddTool(n) {
    const { sdk, z } = this.o;
    return sdk.tool('vault_add', VAULT_ADD_DESCRIPTION, vaultAddShape(z), async (args, extra) => {
      try {
        const r = await this.o.vaultAdd(n, args ?? {}, extra?.signal);
        return { content: [{ type: 'text', text: r.text }] };
      } catch (e) { return err(`Vault add failed: ${String(e?.message ?? e)}`); }
    });
  }

  /** harness_* (src/harness.mjs): the image & 3D harness through casa, every manager and worker on any runner. */
  harnessTools(n) {
    const { sdk, z } = this.o;
    const ops = this.o.harnessOps;
    const sh = harnessShapes(z);
    return Object.keys(HARNESS_DESCRIPTIONS).filter((k) => ops[k]).map((name) => sdk.tool(name, HARNESS_DESCRIPTIONS[name], sh[name], async (args, extra) => {
      try {
        const r = await ops[name](n, args ?? {}, extra?.signal);
        return { content: [{ type: 'text', text: r.text }] };
      } catch (e) { return err(`${name.replace('harness_', 'harness ')} failed: ${String(e?.message ?? e)}`); }
    }));
  }

  /** library_list / library_get / library_delete / library_share / library_revoke_share (src/library-save.mjs), same channel and auth as save_to_library. */
  libraryOpTools(n) {
    const { sdk, z } = this.o;
    const ops = this.o.libraryOps;
    const mk = (name, op, desc, shape, failed) => sdk.tool(name, desc, shape(z), async (args, extra) => {
      try {
        const r = await ops[op](n, args ?? {}, extra?.signal);
        return { content: [{ type: 'text', text: r.text }] };
      } catch (e) { return err(`${failed}: ${String(e?.message ?? e)}`); }
    });
    return [
      mk('library_list', 'list', LIST_DESCRIPTION, listShape, 'Could not list the Library'),
      mk('library_get', 'get', GET_DESCRIPTION, getShape, 'Could not read the Library item'),
      mk('library_delete', 'delete', DELETE_DESCRIPTION, deleteShape, 'NOT deleted'),
      mk('library_share', 'share', SHARE_DESCRIPTION, shareShape, 'No share link made'),
      mk('library_revoke_share', 'revoke', REVOKE_DESCRIPTION, revokeShape, 'Share link NOT revoked'),
    ];
  }

  workerTools(n) {
    const { sdk, z } = this.o;
    return [
      sdk.tool('report', 'Your final, structured report to your manager. Call once when finished or stuck, then stop.',
        {
          status: z.enum(['done', 'blocked', 'failed']),
          summary: z.string(),
          files_changed: z.array(z.string()).optional(),
          tests: z.string().optional().describe('What you ran and the result'),
          notes: z.string().optional().describe('Anything your manager must know'),
        },
        async (a) => {
          const me = this.get(n.sid);
          me.report = {
            status: a.status, summary: clipText(a.summary, 6000), files_changed: (a.files_changed ?? []).slice(0, 200).map(String),
            tests: a.tests ? clipText(a.tests, 2000) : null, notes: a.notes ? clipText(a.notes, 4000) : null, at: this.now(),
          };
          this.save();
          return ok('Report recorded. Your manager gets it when this turn ends. Stop now.');
        },
      ),
      sdk.tool('update_manager', 'Send your manager a one-line progress or status update. Returns at once; no answer comes.',
        { text: z.string() },
        async ({ text }) => {
          const t = String(text ?? '').replace(/\s+/g, ' ').trim();
          if (!t) return err('text is required');
          this.update(this.get(n.sid), t);
          return ok('Sent. Keep working.');
        },
      ),
      sdk.tool('ask_manager', 'Ask your manager a question you cannot continue without. BLOCKS you until it answers; send status with update_manager instead.',
        { question: z.string() },
        async ({ question }, extra) => {
          const answer = await this.routeAsk(this.get(n.sid), 'ask_manager', { question }, { signal: extra?.signal });
          return ok(`Your manager answered: ${answer}`);
        },
      ),
    ];
  }

  stopAll() {
    for (const t of this.timers.values()) clearTimeout(t);
    for (const t of this.wakeTimers.values()) clearTimeout(t);
    for (const u of this.updates.values()) clearTimeout(u.timer);
  }
}

/** A paused worker's line: what it is waiting on, if the runner can tell. */
const pausedDetail = (s) => (s?.bg?.size ? `waiting on its background jobs (${s.bg.size})` : 'paused without a report');

/** "45s", "12m", "2h05m". */
function ago_(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

/** A tool call's input in a few words: its command, path, pattern, url or description. */
export function argSummary(input) {
  if (!input || typeof input !== 'object') return '';
  const v = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt'].map((k) => input[k]).find((x) => typeof x === 'string')
    ?? Object.values(input).find((x) => typeof x === 'string') ?? '';
  return clipText(v.replace(/\s+/g, ' ').trim(), 80);
}

function clampNum(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}
