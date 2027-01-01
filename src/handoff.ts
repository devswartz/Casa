/**
 * Hand off: ONE procedure to reset or move a conversation (Devon, 2026-12-01;
 * memory project_casa_handoff_procedure.md). It replaces the usage phase's
 * Fresh start and a manager's rotate_self, and it is what moves a terminal
 * session into a fresh one.
 *
 *   1 quiesce   the session finishes its step, stops what it started, and
 *               confirms nothing is half-applied. A turn in progress is waited
 *               for, never interrupted; past the timeout the procedure stops.
 *   2 write     the session writes the handoff from TEMPLATE (below).
 *   3 check     one more turn: it re-reads the handoff against the
 *               conversation and fixes omissions.
 *   4 store     in casa (claude_handoffs) AND on disk on the TARGET machine
 *               (`~/handoffs/`), after a cheap secret-shape check that refuses,
 *               visibly, anything that looks like a key.
 *   5 archive   the old session leaves the list as "moved to <new>" and turns
 *               read-only. A terminal session is hidden by a casa-side flag
 *               keyed by runner + transcript id; its file is never touched.
 *   6 start     the new session, on the chosen target, with the handoff as its
 *               first prompt; its first reply confirms the key points back.
 *
 * Every turn runs inside Devon's own sessions on his subscription (a terminal
 * session's handoff is written by one short throwaway session on the light
 * model tier, with no tools). casa calls no model itself. Each step is shown
 * as a progress card in the session, and any failure stops the procedure with
 * the reason on that card; nothing after the failed step happens.
 */
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { DEFAULT_MANAGER_MODEL, successorModel, type ClaudeHub, type SessionRow } from './claude.js';
import { accountWords, otherAccount } from './account-view.js';
import { faultRefusal } from './claude-fault.js';

// ------------------------------------------------------------- template ---

/** The six steps, in order, as the progress card shows them. */
export const STEPS = [
  ['quiesce', 'Quiesce'],
  ['write', 'Write the handoff'],
  ['check', 'Self-check'],
  ['store', 'Store it'],
  ['archive', 'Archive the old session'],
  ['start', 'Start the new session'],
] as const;
export type StepKey = typeof STEPS[number][0];

/** The headings every handoff has, in order. Tested; the doc view relies on them. */
export const SECTIONS = [
  'Goal and status', 'Decisions and why', 'Done', 'In flight', 'Next steps',
  'Gotchas and what not to redo', 'Key references', 'Open questions for Devon',
] as const;

/**
 * THE TEMPLATE. The heart of the feature: the most value per token a fresh
 * session can get, in about 1–2K tokens. Each section answers one question
 * the next session would otherwise have to ask or rediscover.
 */
export const TEMPLATE = `<handoff>
# <one line: what this work is>

## Goal and status
<The goal in Devon's terms, and what "done" means. One line on where it stands: done, mid-way or blocked.>

## Decisions and why
- <decision> — <why> (rejected: <alternative>, if one was weighed)

## Done
- <finished item> — <how it was verified, or "unverified">

## In flight
- <anything started and not finished: uncommitted or unpushed work, a deploy, a running process, a question awaiting an answer. Or: "Nothing half-applied.">

## Next steps
1. <the very next action, concrete enough to start without asking>
2. <…>

## Gotchas and what not to redo
- <traps hit, dead ends already tried, things that look wrong but are intentional>

## Key references
- Files: <paths that matter>
- Repo / branch / commit: <repository, branch, latest commit; pushed or local only>
- Commands: <how to test, build, deploy, check>
- Machines and IDs: <hosts, containers, services, session/PR/issue ids>
- Memory: <memory files written or updated for this work>

## Open questions for Devon
- <only decisions Devon must make, or "None">
</handoff>`;

const RULES = [
  'Rules:',
  '- Most value per token: aim for 600–1,500 words. Point to files, commits and commands rather than pasting them. Leave out the story of how you got here; keep only what changes what the next session does.',
  '- Concrete over general: exact paths, branch names, commit SHAs, commands, hosts, IDs and numbers.',
  '- Mark what is VERIFIED (and how) and what is assumed or unverified.',
  '- Give every decision its reason, so it is not reopened.',
  '- NEVER include a secret: no tokens, keys, passwords, cookies or credentialed URLs. Say where a secret lives (a file path, a vault item name) instead. casa refuses a handoff containing anything shaped like a key.',
  '- Keep every heading. Write "None" under one with nothing to say.',
].join('\n');

export interface PromptCtx {
  /** The session is a team's top manager: its workers carry over and keep running. */
  manager?: boolean;
  /** Moving to another machine or account: name it. */
  cross?: { machine: string; account: string; otherAccount: boolean } | null;
  /** Devon asked for the work to be committed and pushed first. */
  commitPush?: boolean;
  /** Git warnings measured on the old machine (local-only work). */
  warnings?: string[];
}

export function quiescePrompt(c: PromptCtx = {}): string {
  const n = c.commitPush ? 5 : 4;
  return [
    '[Hand off · step 1 of 6: quiesce] Devon is handing this session off to a fresh one. Before anything is written:',
    '1. Finish the step you are on only if it takes a moment; otherwise stop at a clean point. Start nothing new.',
    c.manager
      ? '2. Your workers keep running and move to the new manager with their branches: do NOT stop, merge or message them now.'
      : '2. Stop every background process, watcher or loop YOU started in this session (not services that belong to the machine).',
    '3. Make sure nothing is half-applied: no edit, migration or deploy left mid-way. Finish or revert it.',
    c.commitPush
      ? `4. This work is moving to ${c.cross?.machine ?? 'another machine'}: commit everything on the current branch with a clear message and push it to its remote (set an upstream if there is none). Never force-push.`
      : '',
    `${n}. Write nothing else yet. Reply with ONE line: <quiesce>READY: what you stopped or finished</quiesce>, or <quiesce>BLOCKED: why</quiesce> if you cannot reach a clean point.`,
  ].filter(Boolean).join('\n');
}

export function writePrompt(c: PromptCtx = {}): string {
  return [
    '[Hand off · step 2 of 6: write] Write the handoff a NEW session will start from. It gets none of this conversation: only this document, the files on disk, and memory. Do not continue the task.',
    c.manager
      ? 'You are a manager: under In flight list EVERY worker (id, task, state, branch, scope) and what you were waiting on from each. You cannot write files, so put durable facts under Key references as "Memory: to save: …" for the new manager to delegate.'
      : 'Durable facts (true beyond this task: how a system works, a trap, a preference of Devon\'s) also belong in memory. Save or update them now, following this machine\'s memory conventions (CLAUDE.md), and list the files under Key references. That is the only tool use allowed in this step.',
    c.cross
      ? `This work moves to ${c.cross.machine}${c.cross.otherAccount ? ` (the ${c.cross.account} account, which cannot see this machine's files or memory)` : ''}. Under Key references give the repository URL and branch, and say plainly what exists only on this machine.`
      : '',
    c.warnings?.length ? `casa measured this on the old machine, put it under In flight: ${c.warnings.join('; ')}.` : '',
    RULES,
    'Fill this template exactly, keeping the <handoff> tags:',
    TEMPLATE,
  ].filter(Boolean).join('\n\n');
}

export const CHECK_PROMPT = [
  '[Hand off · step 3 of 6: self-check] Re-read your handoff against this whole conversation, as the new session will: it has nothing else.',
  'Look for: a changed file not listed; a process left running; a decision without its reason; a claim not marked verified or unverified;',
  'the branch and commit state; anything Devon asked for that is neither done nor a next step; anything not needed (cut it); anything secret (remove it).',
  'Reply with the complete corrected handoff between <handoff> and </handoff>, then one line: <changes>what you changed, or none</changes>.',
].join(' ');

/** A terminal session's handoff is written by a throwaway session from its transcript. */
export function writerPrompt(digest: string, meta: { title: string; machine: string; cwd: string; omitted: number }, c: PromptCtx = {}): string {
  return [
    `[Hand off · step 2 of 6: write] Below is the transcript of a Claude Code session that ran in a terminal on ${meta.machine} in ${meta.cwd} ("${meta.title}").`,
    `It is being handed off to a fresh session, which will start from the handoff you write and none of the transcript.${meta.omitted ? ` ${meta.omitted} lines in the middle were left out to fit; say so where it matters.` : ''}`,
    'You have no tools: write only from the transcript. If something is unclear from it, say so rather than guess. Under Key references, put durable facts the next session should save to memory as "Memory: to save: …".',
    c.cross ? `The work moves to ${c.cross.machine}${c.cross.otherAccount ? ` (the ${c.cross.account} account)` : ''}: give the repository URL and branch, and say what exists only on ${meta.machine}.` : '',
    c.warnings?.length ? `casa measured this on ${meta.machine}, put it under In flight: ${c.warnings.join('; ')}.` : '',
    RULES,
    'Fill this template exactly, keeping the <handoff> tags:',
    TEMPLATE,
    '<transcript>',
    digest,
    '</transcript>',
  ].filter(Boolean).join('\n\n');
}

export const WRITER_CHECK_PROMPT = CHECK_PROMPT.replace('against this whole conversation', 'against the transcript above');

/** The new session's first prompt. Its first reply confirms the key points back. */
/** Where a project's code lives: every project is a GitHub repository (Devon's rule, 2026-12-01). */
export interface RepoRef { url: string | null; branch: string | null; head: string | null }

export function firstPrompt(o: { doc: string; oldTitle: string; oldId: string; machine: string; path: string | null; manager?: boolean; crossFrom?: string | null; repo?: RepoRef | null; targetPath?: string | null }): string {
  // Moving machines = push on the old one, pull on the new one; the handoff carries the context.
  const bring = o.crossFrom
    ? (o.repo?.url
      ? `FIRST, before anything else: bring the code over. If ${o.targetPath ?? 'the project directory'} is not yet a checkout of ${o.repo.url}, clone it there; otherwise fetch. Then check out ${o.repo.branch ?? 'the branch named in Key references'} and pull${o.repo.head ? ` (it should include commit ${o.repo.head})` : ''}. If that fails, or the tree has changes of its own, stop and tell Devon.`
      : `FIRST: casa found no git remote for this work on ${o.crossFrom}. Check Key references for where the code is; if it cannot be fetched, stop and tell Devon.`)
    : '';
  return [
    `[Hand off] You are continuing work from an earlier session, "${o.oldTitle}" (${o.oldId.slice(0, 8)} on ${o.machine}), which Devon handed off to you. That session is archived and read-only; do not try to resume it.`,
    `The handoff below is your whole context${o.path ? ` (also saved at ${o.path})` : ''}.${o.crossFrom ? ` It was written on ${o.crossFrom}; check Key references for what must be fetched or pushed before you start.` : ''}`,
    bring,
    `Your ${bring ? 'first reply, once the code is in place' : 'FIRST reply, before using any tool'}: confirm the key points back to Devon in at most 8 short bullets: the goal, where it stands, what is in flight, the very next step you will take, and any open questions.`,
    o.manager
      ? 'Then carry on as the manager: list_workers shows your team, which carried over. Save any "Memory: to save" items through a worker.'
      : 'If it lists "Memory: to save" items, save them. Then stop and wait for Devon\'s go-ahead.',
    '',
    o.doc,
  ].join('\n');
}

/** The document as stored: a two-line provenance header, then the handoff itself. */
export function renderDoc(body: string, m: { at: number; oldTitle: string; oldId: string; from: string; newId: string; to: string; warnings?: string[]; repo?: RepoRef | null }): string {
  const when = new Date(m.at).toISOString().replace('T', ' ').slice(0, 16);
  const lines = [
    `> casa hand off · ${when} UTC · from “${m.oldTitle}” (${m.oldId.slice(0, 8)}, ${m.from}) → ${m.newId.slice(0, 8)} (${m.to})`,
    ...(m.repo?.url ? [`> Repo: ${m.repo.url} · branch ${m.repo.branch ?? '(detached)'}${m.repo.head ? ` · ${m.repo.head}` : ''}`] : []),
    ...(m.warnings ?? []).map((w) => `> ⚠ ${w}`),
    '',
    body.trim(),
    '',
  ];
  return lines.join('\n');
}

/** The handoff between its tags, or null when there is none. The LAST block wins (the corrected one). */
export function extractDoc(text: string): string | null {
  const all = [...String(text ?? '').matchAll(/<handoff>([\s\S]*?)<\/handoff>/gi)];
  const body = all.at(-1)?.[1]?.trim();
  return body ? body.slice(0, 60_000) : null;
}

export function parseQuiesce(text: string): { ok: boolean; detail: string } | null {
  const m = /<quiesce>\s*(READY|BLOCKED)\s*:?\s*([\s\S]*?)<\/quiesce>/i.exec(String(text ?? ''));
  if (!m) return null;
  return { ok: m[1]!.toUpperCase() === 'READY', detail: m[2]!.trim().slice(0, 500) };
}

/** Headings of TEMPLATE the document is missing. A missing one is a warning on the card, not a refusal. */
export function missingSections(doc: string): string[] {
  return SECTIONS.filter((s) => !new RegExp(`^##\\s+${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'mi').test(doc));
}

// -------------------------------------------------------------- secrets ---

/**
 * Cheap shapes of credentials. A hit refuses the handoff before it is stored
 * anywhere or sent to a new session; the card names the kind and the line,
 * never the value. False positives are fine (Devon taps Hand off again after
 * the session rewrites the line); a missed key in a document on disk is not.
 */
export const SECRET_SHAPES: [string, RegExp][] = [
  ['an Anthropic key or token', /\bsk-ant-[A-Za-z0-9]{2,8}-[A-Za-z0-9_-]{16,}/],
  ['an API key (sk-…)', /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['an AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['a Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['a Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a JWT', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['a casa runner credential', /\bcasarun1\.[a-z0-9-]+\.\S{32,}/],
  ['a URL with a password in it', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@/i],
  // Case is spelled out (no /i) so the ALL_CAPS check below means what it says:
  // `token: CLAUDE_CODE_OAUTH_TOKEN` names a variable, it is not a value.
  ['a password or key assigned a value', /\b(?:[Pp]assw(?:or)?d|PASSW(?:OR)?D|pwd|PWD|[Ss]ecret|SECRET|[Tt]oken|TOKEN|[Aa]pi[_-]?[Kk]ey|API[_-]?KEY|[Aa]ccess[_-]?[Kk]ey|ACCESS[_-]?KEY|[Cc]lient[_-]?[Ss]ecret|CLIENT[_-]?SECRET|[Bb]earer)\b["']?\s*[:=]\s*["']?(?![/~.<{$])(?![A-Z0-9_]+\b)[^\s"'`<>]{12,}/],
  ['a long random-looking string', /(?<![\w/.-])(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[A-Za-z0-9_-]{40,}(?![\w/.-])/],
];

export interface SecretHit { kind: string; line: number; preview: string }

export function scanSecrets(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  String(text ?? '').split('\n').forEach((line, i) => {
    for (const [kind, re] of SECRET_SHAPES) {
      const m = re.exec(line);
      if (!m) continue;
      const v = m[0];
      hits.push({ kind, line: i + 1, preview: `${v.slice(0, 4)}…(${v.length} chars)` });
      break;
    }
  });
  return hits;
}

// ------------------------------------------------------------------ git ---

export interface GitState { repo: string | null; branch: string | null; head: string | null; upstream: string | null; remote: string | null; ahead: number | null; dirty: string[] }

/** What a move to another machine would leave behind, in words. Empty = nothing local-only. */
export function gitWarnings(g: GitState | null, machine: string, cwd: string): string[] {
  if (!g) return [`could not read git state on ${machine}: check by hand what exists only there`];
  if (!g.repo) return [`${cwd} is not a git repository: its files exist only on ${machine}`];
  const out: string[] = [];
  if (g.dirty.length) out.push(`${g.dirty.length} uncommitted file${g.dirty.length === 1 ? '' : 's'} on ${machine} (${g.dirty.slice(0, 4).join(', ')}${g.dirty.length > 4 ? ', …' : ''})`);
  if (!g.branch) out.push(`${g.repo} is on a detached HEAD on ${machine}`);
  else if (!g.upstream) out.push(`branch ${g.branch} has no upstream: its commits exist only on ${machine}`);
  else if ((g.ahead ?? 0) > 0) out.push(`${g.ahead} commit${g.ahead === 1 ? '' : 's'} on ${g.branch} not pushed to ${g.upstream}`);
  return out;
}

// ---------------------------------------------------------------- store ---

export interface HandoffRow {
  id: number; old_id: string; new_id: string | null; state: string; requested_at: number; by: string | null; detail: string | null;
  kind: string | null; src_runner: string | null; src_kind: string | null; src_title: string | null; target: string | null;
  steps: string | null; doc: string | null; doc_path: string | null; writer_id: string | null; card_id: string | null;
  warnings: string | null; updated_at: number | null; repo: string | null;
}

/** Columns added to the usage phase's claude_handoffs table, in place. */
const HANDOFF_COLUMNS: [string, string][] = [
  ['kind', "TEXT NOT NULL DEFAULT 'fresh'"], ['src_runner', 'TEXT'], ['src_kind', 'TEXT'], ['src_title', 'TEXT'],
  ['target', 'TEXT'], ['steps', 'TEXT'], ['doc', 'TEXT'], ['doc_path', 'TEXT'], ['writer_id', 'TEXT'],
  ['card_id', 'TEXT'], ['warnings', 'TEXT'], ['updated_at', 'INTEGER'], ['repo', 'TEXT'],
];

export interface HiddenRow { runner: string; tid: string; archived_at: number; by: string; moved_to: string | null; title: string | null; cwd: string | null }

export class HandoffStore {
  constructor(readonly db: Database.Database) {
    // claude_handoffs itself is created by UsageStore (usage.ts); this only extends it.
    const have = new Set((db.prepare('PRAGMA table_info(claude_handoffs)').all() as { name: string }[]).map((c) => c.name));
    for (const [n, t] of HANDOFF_COLUMNS) if (!have.has(n)) db.exec(`ALTER TABLE claude_handoffs ADD COLUMN ${n} ${t}`);
    db.exec(`
      -- Terminal sessions casa has archived: a flag keyed by runner + transcript
      -- id. The transcript file itself is never moved or deleted.
      CREATE TABLE IF NOT EXISTS claude_hidden (
        runner TEXT NOT NULL, tid TEXT NOT NULL, archived_at INTEGER NOT NULL, by TEXT NOT NULL,
        moved_to TEXT, title TEXT, cwd TEXT, PRIMARY KEY (runner, tid)
      );
    `);
  }

  create(r: { old_id: string; by: string; src_runner: string; src_kind: 'casa' | 'terminal'; src_title: string; target: unknown; new_id: string; card_id: string | null; kind?: string }): number {
    const steps = STEPS.map(([key, label]) => ({ key, label, state: 'todo', detail: null as string | null }));
    return Number(this.db.prepare(`INSERT INTO claude_handoffs (old_id, new_id, state, requested_at, after_seq, by, kind, src_runner, src_kind, src_title, target, steps, card_id, updated_at)
      VALUES (?, NULL, 'running', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.old_id, Date.now(), r.by, r.kind ?? 'handoff', r.src_runner, r.src_kind, r.src_title,
      JSON.stringify({ ...(r.target as object), new_id: r.new_id }), JSON.stringify(steps), r.card_id, Date.now()).lastInsertRowid);
  }

  get(id: number): HandoffRow | null { return (this.db.prepare('SELECT * FROM claude_handoffs WHERE id = ?').get(id) as HandoffRow | undefined) ?? null; }

  patch(id: number, p: Partial<Omit<HandoffRow, 'id'>>): void {
    const keys = Object.keys(p);
    if (!keys.length) return;
    this.db.prepare(`UPDATE claude_handoffs SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @__now WHERE id = @__id`).run({ ...p, __now: Date.now(), __id: id });
  }

  /** The procedure running for a source session, if any. */
  active(oldId: string): HandoffRow | null {
    return (this.db.prepare("SELECT * FROM claude_handoffs WHERE old_id = ? AND state = 'running' ORDER BY id DESC LIMIT 1").get(oldId) as HandoffRow | undefined) ?? null;
  }

  /** Anything still `running` after a casa restart lost its driver: failed, visibly. */
  orphans(): HandoffRow[] { return this.db.prepare("SELECT * FROM claude_handoffs WHERE state = 'running' AND kind = 'handoff'").all() as HandoffRow[]; }

  hide(r: { runner: string; tid: string; by: string; moved_to?: string | null; title?: string | null; cwd?: string | null }): void {
    this.db.prepare(`INSERT INTO claude_hidden (runner, tid, archived_at, by, moved_to, title, cwd) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (runner, tid) DO UPDATE SET archived_at = excluded.archived_at, by = excluded.by, moved_to = COALESCE(excluded.moved_to, moved_to),
      title = COALESCE(excluded.title, title), cwd = COALESCE(excluded.cwd, cwd)`).run(r.runner, r.tid, Date.now(), r.by, r.moved_to ?? null, r.title ?? null, r.cwd ?? null);
  }
  /** Fills a hidden row's missing title/cwd. Never overwrites what is already there. */
  fillHidden(runner: string, tid: string, title: string | null, cwd: string | null): void {
    this.db.prepare('UPDATE claude_hidden SET title = COALESCE(title, ?), cwd = COALESCE(cwd, ?) WHERE runner = ? AND tid = ?').run(title, cwd, runner, tid);
  }
  /** Hidden rows still lacking a title (archived by an API call with no body). */
  untitled(runner?: string): HiddenRow[] {
    return (runner ? this.db.prepare('SELECT * FROM claude_hidden WHERE runner = ? AND title IS NULL').all(runner)
      : this.db.prepare('SELECT * FROM claude_hidden WHERE title IS NULL').all()) as HiddenRow[];
  }
  unhide(runner: string, tid: string): boolean { return this.db.prepare('DELETE FROM claude_hidden WHERE runner = ? AND tid = ?').run(runner, tid).changes > 0; }
  hidden(runner?: string): HiddenRow[] {
    return (runner ? this.db.prepare('SELECT * FROM claude_hidden WHERE runner = ? ORDER BY archived_at DESC').all(runner)
      : this.db.prepare('SELECT * FROM claude_hidden ORDER BY archived_at DESC LIMIT 300').all()) as HiddenRow[];
  }
  isHidden(runner: string, tid: string): HiddenRow | null { return (this.db.prepare('SELECT * FROM claude_hidden WHERE runner = ? AND tid = ?').get(runner, tid) as HiddenRow | undefined) ?? null; }
}

// ------------------------------------------------------------ procedure ---

export interface Target { runner: string; project: string; model?: string | null }
export type Source =
  | { kind: 'casa'; id: string }
  | { kind: 'terminal'; runner: string; id: string; cwd: string; title?: string | null };

export interface HandoffTimeouts {
  /** How long to wait for a turn already in progress before quiescing. */
  busyMs: number;
  /** How long any one handoff turn (quiesce, write, check) may take. */
  turnMs: number;
}
export const DEFAULT_TIMEOUTS: HandoffTimeouts = { busyMs: 15 * 60_000, turnMs: 20 * 60_000 };

export class HandoffError extends Error {
  constructor(readonly code: string, msg: string) { super(msg); }
}

type Step = { key: StepKey; label: string; state: 'todo' | 'run' | 'ok' | 'fail' | 'skip' | 'warn'; detail: string | null };

interface Waiter { resolve: (e: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }

const slugOf = (s: string) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'session';

export class Handoffs {
  readonly store: HandoffStore;
  private waiters = new Map<string, Waiter>();
  readonly t: HandoffTimeouts;
  /** Runs in flight, for tests to await. */
  readonly runs = new Map<number, Promise<void>>();

  constructor(readonly hub: ClaudeHub, t: Partial<HandoffTimeouts> = {}) {
    this.store = new HandoffStore(hub.store.db);
    this.t = { ...DEFAULT_TIMEOUTS, ...t };
    for (const h of this.store.orphans()) {
      this.store.patch(h.id, { state: 'failed', detail: 'casa restarted during the hand off; nothing after the last finished step happened' });
      const card = h.card_id ? hub.store.get(h.card_id) : null;
      if (card) hub.ingest(card, null, Date.now(), { k: 'note', level: 'error', text: 'Hand off stopped: casa restarted while it ran. Nothing after the last finished step happened; tap Hand off to start again.' });
    }
  }

  /** A procedure is running for this session (its own sends are refused meanwhile). */
  busy(id: string): boolean { return !!this.store.active(id); }

  // ------------------------------------------------------------ events ---
  /** Every stored event passes here (ClaudeHub.ingest). */
  onEvent(row: SessionRow, e: Record<string, unknown>): void {
    const w = this.waiters.get(row.id);
    if (!w) return;
    if (e.k === 'turn') { this.waiters.delete(row.id); clearTimeout(w.timer); w.resolve(e); return; }
    if (e.k === 'fault' || (e.k === 'status' && ['error', 'lost', 'fault'].includes(String(e.status)))) {
      this.waiters.delete(row.id); clearTimeout(w.timer);
      w.reject(new HandoffError('session_stopped', `the session stopped (${String(e.status ?? e.code)}${e.detail ? `: ${String(e.detail).slice(0, 160)}` : ''})`));
    }
  }

  /** Resolves with the next `turn` event of `sid`. Registered BEFORE anything is sent. */
  private nextTurn(sid: string, ms: number, what: string): Promise<Record<string, unknown>> {
    const prev = this.waiters.get(sid);
    if (prev) { clearTimeout(prev.timer); prev.reject(new HandoffError('superseded', 'superseded')); }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(sid); reject(new HandoffError('timeout', `${what} did not finish within ${Math.round(ms / 60_000) || `${ms} ms`}${ms >= 60_000 ? ' min' : ''}`)); }, ms);
      timer.unref?.();
      this.waiters.set(sid, { resolve, reject, timer });
    });
  }

  /** A procedure prompt into a session: recorded in its log, sent to its runner, the reply awaited. */
  private async turn(row: SessionRow, text: string, what: string): Promise<string> {
    const seq = this.hub.ingest(row, null, Date.now(), { k: 'user', text, by: 'handoff', command: true });
    const wait = this.nextTurn(row.id, this.t.turnMs, what);
    const team = this.hub.teamArg(row);
    try {
      await this.hub.request(row.runner, 'send', {
        sid: row.id, cwd: row.cwd, mode: row.mode, model: row.model_choice, content: [{ type: 'text', text }], takeover: false, from: 'handoff',
        ...(team ? { team } : {}), ...(row.kind === 'handoff_writer' ? { bare: true } : {}),
      });
    } catch (err) {
      this.waiters.get(row.id)?.reject(new HandoffError('not_delivered', `not delivered: ${(err as Error).message}`));
      this.waiters.delete(row.id);
    }
    const t = await wait;
    if (t.subtype !== 'success') throw new HandoffError('turn_failed', `${what} ended with ${String(t.subtype)}`);
    return this.hub.store.events(row.id, seq).filter((x) => x.e.k === 'text' && !x.e.parent).map((x) => String(x.e.text ?? '')).join('\n');
  }

  // -------------------------------------------------------- the card ---
  private card(hid: number, steps: Step[], extra: Record<string, unknown> = {}): void {
    const h = this.store.get(hid)!;
    this.store.patch(hid, { steps: JSON.stringify(steps) });
    const row = h.card_id ? this.hub.store.get(h.card_id) : null;
    if (!row) return;
    const target = h.target ? JSON.parse(h.target) : null;
    this.hub.ingest(row, null, Date.now(), {
      k: 'handoff', hid, state: extra.state ?? 'running', steps, target, src: { kind: h.src_kind, id: h.old_id, title: h.src_title },
      new_id: target?.new_id ?? null, doc_path: h.doc_path, warnings: h.warnings ? JSON.parse(h.warnings) : [], ...extra,
    });
  }

  // --------------------------------------------------------- checks ---
  /** Where it is going, checked; plus whether that is another machine or account. */
  resolveTarget(srcRunner: string, t: Target) {
    const runners = this.hub.runnerList();
    const src = runners.find((r) => r.id === srcRunner);
    const dst = runners.find((r) => r.id === t.runner);
    if (!dst) throw new HandoffError('bad_target', `unknown machine ${t.runner}`);
    if (!dst.online) throw new HandoffError('offline', `${dst.machine ?? dst.id} is offline`);
    if (dst.fault) throw new HandoffError('bad_target', `${dst.machine ?? dst.id} has a preflight fault: ${dst.fault.code}`);
    if (!(dst.features ?? []).includes('handoff1')) throw new HandoffError('old_runner', `${dst.machine ?? dst.id}'s runner is too old for Hand off; update it first`);
    const project = dst.projects.find((p) => p.name === t.project);
    if (!project) throw new HandoffError('bad_target', `${dst.machine ?? dst.id} has no project ${t.project}`);
    const cross = t.runner !== srcRunner ? { machine: dst.machine ?? dst.id, account: accountWords(dst), otherAccount: otherAccount(src, dst) } : null;
    return { dst, project, cross, srcMachine: src?.machine ?? srcRunner };
  }

  /** Git facts on the OLD machine and what they would leave behind. Only for a move to another machine. */
  async localOnly(runner: string, cwd: string, machine: string, project?: string | null): Promise<{ git: GitState | null; warnings: string[]; repo: RepoRef | null }> {
    let g: GitState | null = null;
    try { g = await this.hub.request<GitState>(runner, 'git_state', { cwd }, 30_000); } catch { g = null; }
    const repo = g?.repo ? { url: g.remote, branch: g.branch, head: g.head } : null;
    // The project -> repository mapping, kept with the project's defaults for the coming "Move project" flow.
    if (project && repo?.url) this.hub.store.setProjectRepo(runner, project, { url: repo.url, branch: repo.branch });
    return { git: g, warnings: gitWarnings(g, machine, cwd), repo };
  }

  // ---------------------------------------------------------- begin ---
  /**
   * Validates, records the procedure and returns at once; the steps run in
   * the background and report on the card. For a terminal session the quiesce
   * step (is anything still writing it?) and the digest run before this
   * returns, so a refusal comes straight back to the sheet.
   */
  async begin(src: Source, target: Target, o: { by: string; commitPush?: boolean; why?: string }): Promise<{ hid: number; card: string | null; new_id: string }> {
    if (src.kind === 'casa') return this.beginCasa(src.id, target, o);
    return this.beginTerminal(src, target, o);
  }

  private async beginCasa(id: string, target: Target, o: { by: string; commitPush?: boolean; why?: string }) {
    const row = this.hub.store.get(id);
    if (!row) throw new HandoffError('not_found', 'no such session');
    if (row.parent_id) throw new HandoffError('worker', 'worker sessions answer only to their manager');
    if (row.kind === 'handoff_writer') throw new HandoffError('writer', 'a handoff writer is not handed off');
    if (row.moved_to) throw new HandoffError('moved', 'this session was already handed off');
    if (row.status === 'fault') throw new HandoffError('fault', faultRefusal(row.fault));
    if (!this.hub.online(row.runner)) throw new HandoffError('offline', `runner ${row.runner} is offline — nothing was sent`);
    if (this.busy(row.id)) throw new HandoffError('busy', 'a hand off is already running for this session');
    const manager = row.role === 'manager' && !row.parent_id;
    const { cross, srcMachine, dst } = this.resolveTarget(row.runner, target);
    if (manager && (target.runner !== row.runner || target.project !== row.project)) {
      throw new HandoffError('manager_target', `a manager's team lives on ${srcMachine} in ${row.project}: hand it off within that project`);
    }
    const newId = randomUUID();
    const hid = this.store.create({
      old_id: row.id, by: o.by, src_runner: row.runner, src_kind: 'casa', src_title: row.title, new_id: newId, card_id: row.id,
      target: { runner: target.runner, project: target.project, model: target.model ?? null, machine: dst.machine ?? dst.id, account: accountWords(dst), cross: !!cross },
    });
    this.hub.useStore.setHandoff(hid, { state: 'running' });
    const run = this.runCasa(hid, row, { manager, cross, srcMachine, commitPush: !!o.commitPush, why: o.why ?? null })
      .catch((err) => this.hub.deps.log(`claude: hand off ${hid} crashed: ${(err as Error).message}`))
      .finally(() => this.runs.delete(hid));
    this.runs.set(hid, run);
    return { hid, card: row.id, new_id: newId };
  }

  private async beginTerminal(src: Extract<Source, { kind: 'terminal' }>, target: Target, o: { by: string }) {
    if (this.hub.store.get(src.id)) throw new HandoffError('in_casa', 'that session is already in casa: hand it off from its own page');
    if (this.store.isHidden(src.runner, src.id)?.moved_to) throw new HandoffError('moved', 'that session was already handed off');
    if (this.busy(src.id)) throw new HandoffError('busy', 'a hand off is already running for that session');
    const sr = this.hub.runnerList().find((r) => r.id === src.runner);
    if (!sr?.online) throw new HandoffError('offline', `runner ${src.runner} is offline`);
    if (!(sr.features ?? []).includes('handoff1')) throw new HandoffError('old_runner', `${sr.machine ?? sr.id}'s runner is too old for Hand off; update it first`);
    const srcProject = sr.projects.filter((p) => src.cwd === p.path || src.cwd.startsWith(p.path.endsWith('/') ? p.path : `${p.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
    if (!srcProject) throw new HandoffError('bad_source', `${src.cwd} is not inside any of ${src.runner}'s projects`);
    const { cross, srcMachine, dst } = this.resolveTarget(src.runner, target);
    const title = String(src.title || 'Terminal session').slice(0, 120);
    const newId = randomUUID();
    const steps = STEPS.map(([key, label]) => ({ key, label, state: 'todo', detail: null })) as Step[];

    // 1 QUIESCE: nothing may still be writing the transcript. The runner checks
    // its own registry and the file's mtime, and refuses (with why) if it is live.
    let d: { text: string; omitted: number; lines: number; messages: number };
    try {
      d = await this.hub.request(src.runner, 'transcript_digest', { id: src.id, cwd: src.cwd }, 60_000);
    } catch (err) {
      throw new HandoffError('quiesce', (err as Error).message);
    }
    const lo = cross ? await this.localOnly(src.runner, src.cwd, srcMachine, srcProject.name) : null;
    const warnings = lo?.warnings ?? [];
    // The throwaway writer: an ordinary casa session (same billing gates),
    // archived from the start, with no tools, on the project's light tier.
    const light = this.hub.store.projectSettings(src.runner, srcProject.name).models.light;
    const writerId = randomUUID();
    const hid = this.store.create({
      old_id: src.id, by: o.by, src_runner: src.runner, src_kind: 'terminal', src_title: title, new_id: newId, card_id: writerId,
      target: { runner: target.runner, project: target.project, model: target.model ?? null, machine: dst.machine ?? dst.id, account: accountWords(dst), cross: !!cross },
    });
    this.store.patch(hid, { writer_id: writerId, warnings: JSON.stringify(warnings), repo: lo?.repo ? JSON.stringify(lo.repo) : null });
    steps[0]!.state = 'ok';
    steps[0]!.detail = `not running in a terminal; read ${d.messages} messages${d.omitted ? ` (${d.omitted} lines left out to fit)` : ''}`;
    const prompt = writerPrompt(d.text, { title, machine: srcMachine, cwd: src.cwd, omitted: d.omitted }, { cross, warnings });
    const run = (async () => {
      let writer: SessionRow;
      try {
        const wait = this.nextTurn(writerId, this.t.turnMs, 'the handoff writer');
        writer = await this.hub.start({
          id: writerId, runner: src.runner, project: srcProject.name, text: prompt, model: light, mode: 'default', owner: o.by,
          title: `Handoff writer: ${title}`.slice(0, 120), kind: 'handoff_writer', archived: true, bare: true, from: 'handoff',
          firstEvent: { k: 'note', text: `Writing a handoff for the terminal session “${title}” (${src.id.slice(0, 8)} on ${srcMachine}).` },
        });
        steps[1]!.state = 'run';
        this.card(hid, steps);
        const t = await wait;
        if (t.subtype !== 'success') throw new HandoffError('turn_failed', `the writer's turn ended with ${String(t.subtype)}`);
      } catch (err) {
        steps[1]!.state = 'fail'; steps[1]!.detail = (err as Error).message;
        return this.fail(hid, steps, (err as Error).message);
      }
      const draft = extractDoc(this.hub.store.events(writerId).filter((x) => x.e.k === 'text').map((x) => String(x.e.text ?? '')).join('\n'));
      if (!draft) { steps[1]!.state = 'fail'; steps[1]!.detail = 'the reply had no <handoff>…</handoff> block'; return this.fail(hid, steps, steps[1]!.detail); }
      steps[1]!.state = 'ok'; steps[1]!.detail = `${draft.length} characters`;
      await this.afterWrite(hid, steps, this.hub.store.get(writerId)!, draft, WRITER_CHECK_PROMPT, {
        oldId: src.id, oldTitle: title, srcRunner: src.runner, srcMachine, cross, warnings, manager: false,
        archive: () => this.store.hide({ runner: src.runner, tid: src.id, by: o.by, moved_to: newId, title, cwd: src.cwd }),
        unarchive: () => { this.store.unhide(src.runner, src.id); },
        mode: 'default', model: null, closeOld: null,
      });
      void this.hub.request(src.runner, 'close', { sid: writerId }).catch(() => {});
    })().catch((err) => this.hub.deps.log(`claude: hand off ${hid} crashed: ${(err as Error).message}`)).finally(() => this.runs.delete(hid));
    this.runs.set(hid, run);
    return { hid, card: writerId, new_id: newId };
  }

  // ------------------------------------------------------------ runs ---
  private fail(hid: number, steps: Step[], why: string, state = 'failed'): void {
    for (const s of steps) if (s.state === 'run') { s.state = 'fail'; s.detail ??= why; }
    this.store.patch(hid, { state, detail: why.slice(0, 1000) });
    this.hub.useStore.setHandoff(hid, { state, detail: why.slice(0, 1000) });
    this.card(hid, steps, { state, why });
    this.hub.broadcastOverview();
  }

  private async runCasa(hid: number, row0: SessionRow, c: { manager: boolean; cross: PromptCtx['cross']; srcMachine: string; commitPush: boolean; why: string | null }): Promise<void> {
    const steps = STEPS.map(([key, label]) => ({ key, label, state: 'todo', detail: null })) as Step[];
    const h = this.store.get(hid)!;
    const target = JSON.parse(h.target!);
    const set = (i: number, state: Step['state'], detail: string | null = null) => { steps[i]!.state = state; steps[i]!.detail = detail; this.card(hid, steps); };
    this.card(hid, steps);
    if (c.why) this.hub.ingest(this.hub.store.get(row0.id)!, null, Date.now(), { k: 'note', text: `Hand off requested by the manager${c.why ? `: ${c.why.slice(0, 300)}` : ''}` });

    // 1 QUIESCE. A turn in progress is waited for, never interrupted.
    set(0, 'run');
    let row = this.hub.store.get(row0.id)!;
    try {
      if (['starting', 'running', 'waiting'].includes(row.status)) {
        set(0, 'run', row.status === 'waiting' ? 'waiting for you to answer its question first' : 'waiting for the current turn to end');
        await this.nextTurn(row.id, this.t.busyMs, 'the turn in progress');
      }
      let warnings: string[] = [];
      if (c.cross) warnings = (await this.localOnly(row.runner, row.cwd, c.srcMachine, row.project)).warnings;
      const reply = await this.turn(this.hub.store.get(row.id)!, quiescePrompt({ manager: c.manager, cross: c.cross, commitPush: c.commitPush && warnings.length > 0 }), 'the quiesce turn');
      const q = parseQuiesce(reply);
      if (!q) throw new HandoffError('quiesce', 'it did not confirm it is at a clean point (no <quiesce> line)');
      if (!q.ok) throw new HandoffError('quiesce', `it cannot reach a clean point: ${q.detail}`);
      if (c.cross) {
        // Measured again AFTER quiescing (and any commit and push it did).
        const lo = await this.localOnly(row.runner, row.cwd, c.srcMachine, row.project);
        warnings = lo.warnings;
        this.store.patch(hid, { warnings: JSON.stringify(warnings), repo: lo.repo ? JSON.stringify(lo.repo) : null });
      }
      set(0, warnings.length ? 'warn' : 'ok', [q.detail, ...warnings.map((w) => `⚠ ${w}`)].filter(Boolean).join(' · ').slice(0, 600));
    } catch (err) {
      steps[0]!.state = 'fail'; steps[0]!.detail = (err as Error).message;
      return this.fail(hid, steps, `could not quiesce: ${(err as Error).message}`);
    }
    const warnings: string[] = JSON.parse(this.store.get(hid)!.warnings ?? '[]');

    // 2 WRITE.
    set(1, 'run');
    let draft: string | null;
    try {
      draft = extractDoc(await this.turn(this.hub.store.get(row.id)!, writePrompt({ manager: c.manager, cross: c.cross, warnings }), 'the write turn'));
    } catch (err) {
      steps[1]!.state = 'fail'; steps[1]!.detail = (err as Error).message;
      return this.fail(hid, steps, (err as Error).message);
    }
    if (!draft) { steps[1]!.state = 'fail'; steps[1]!.detail = 'the reply had no <handoff>…</handoff> block'; return this.fail(hid, steps, steps[1]!.detail); }
    set(1, 'ok', `${draft.length} characters`);
    row = this.hub.store.get(row.id)!;
    await this.afterWrite(hid, steps, row, draft, CHECK_PROMPT, {
      oldId: row.id, oldTitle: row.title, srcRunner: row.runner, srcMachine: c.srcMachine, cross: c.cross, warnings, manager: c.manager,
      archive: () => this.hub.store.update(row.id, { archived: 1, moved_to: target.new_id }),
      unarchive: () => this.hub.store.update(row.id, { archived: 0, moved_to: null }),
      mode: row.mode, model: row.model_choice, closeOld: row,
    });
  }

  /** Steps 3–6, shared by both sources. `checker` is the session that wrote the draft. */
  private async afterWrite(hid: number, steps: Step[], checker: SessionRow, draft: string, checkPrompt: string, c: {
    oldId: string; oldTitle: string; srcRunner: string; srcMachine: string; cross: PromptCtx['cross']; warnings: string[]; manager: boolean;
    archive: () => void; unarchive: () => void; mode: string; model: string | null; closeOld: SessionRow | null;
  }): Promise<void> {
    const set = (i: number, state: Step['state'], detail: string | null = null) => { steps[i]!.state = state; steps[i]!.detail = detail; this.card(hid, steps); };
    const h = this.store.get(hid)!;
    const target = JSON.parse(h.target!);
    const newId: string = target.new_id;

    // A draft with a key in it goes no further, not even to the self-check.
    const early = scanSecrets(draft);
    if (early.length) { set(1, 'fail', secretWhy(early)); return this.fail(hid, steps, `refused: ${secretWhy(early)}`, 'refused'); }

    // 3 SELF-CHECK.
    set(2, 'run');
    let doc = draft;
    try {
      const reply = await this.turn(checker, checkPrompt, 'the self-check turn');
      const fixed = extractDoc(reply);
      const changes = /<changes>([\s\S]*?)<\/changes>/i.exec(reply)?.[1]?.trim() ?? null;
      if (fixed) doc = fixed;
      const missing = missingSections(doc);
      set(2, missing.length ? 'warn' : 'ok', [fixed ? `changes: ${changes || 'not stated'}` : 'no corrected handoff in the reply; the draft stands', missing.length ? `missing: ${missing.join(', ')}` : ''].filter(Boolean).join(' · '));
    } catch (err) {
      steps[2]!.state = 'fail'; steps[2]!.detail = (err as Error).message;
      return this.fail(hid, steps, (err as Error).message);
    }

    // 4 STORE: the secret check, then casa, then the target machine's disk.
    set(3, 'run');
    const hits = scanSecrets(doc);
    if (hits.length) { set(3, 'fail', secretWhy(hits)); return this.fail(hid, steps, `refused: ${secretWhy(hits)}`, 'refused'); }
    const now = Date.now();
    const repo: RepoRef | null = h.repo ? JSON.parse(h.repo) : (this.store.get(hid)!.repo ? JSON.parse(this.store.get(hid)!.repo!) : null);
    const full = renderDoc(doc, {
      at: now, oldTitle: c.oldTitle, oldId: c.oldId, from: `${c.srcMachine}`, newId, to: `${target.machine}/${target.project}`, warnings: c.warnings, repo,
    });
    this.store.patch(hid, { doc: full });
    let path: string | null = null;
    try {
      const date = new Date(now).toISOString().slice(0, 10);
      path = (await this.hub.request<{ path: string }>(target.runner, 'handoff_save', { name: `${slugOf(c.oldTitle)}-${date}-${newId.slice(0, 8)}`, text: full }, 30_000)).path;
      this.store.patch(hid, { doc_path: path });
      set(3, 'ok', `in casa and at ${path} on ${target.machine}`);
    } catch (err) {
      steps[3]!.state = 'fail'; steps[3]!.detail = `saved in casa; not saved on ${target.machine}: ${(err as Error).message}`;
      return this.fail(hid, steps, steps[3]!.detail);
    }

    // 5 ARCHIVE (undone if the start fails, so nothing is ever left with no live successor).
    set(4, 'run');
    c.archive();
    set(4, 'ok', `moved to ${newId.slice(0, 8)}; read-only, under Archived`);

    // 6 START.
    set(5, 'run');
    const targetPath = this.hub.runnerList().find((r) => r.id === target.runner)?.projects.find((p) => p.name === target.project)?.path ?? null;
    const prompt = firstPrompt({ doc: full, oldTitle: c.oldTitle, oldId: c.oldId, machine: c.srcMachine, path, manager: c.manager, crossFrom: c.cross ? c.srcMachine : null, repo, targetPath });
    let fresh: SessionRow;
    try {
      if (c.manager) fresh = await this.startManager(c.closeOld!, newId, prompt, h.by ?? 'devon');
      else {
        fresh = await this.hub.start({
          id: newId, runner: target.runner, project: target.project, text: prompt, owner: h.by ?? 'devon',
          model: target.model ?? (target.runner === c.srcRunner ? c.model : null), mode: (target.runner === c.srcRunner ? c.mode : 'default') as any,
          title: c.oldTitle, from: 'handoff',
        });
      }
    } catch (err) {
      c.unarchive();
      steps[4]!.state = 'skip'; steps[4]!.detail = 'undone: the new session did not start';
      steps[5]!.state = 'fail'; steps[5]!.detail = (err as Error).message;
      return this.fail(hid, steps, `the new session did not start: ${(err as Error).message}`);
    }
    this.store.patch(hid, { state: 'started', new_id: fresh.id });
    this.hub.useStore.setHandoff(hid, { state: 'started', new_id: fresh.id });
    steps[5]!.state = 'ok'; steps[5]!.detail = `${fresh.machine}/${fresh.project}`;
    this.card(hid, steps, { state: 'done' });
    const old = this.hub.store.get(c.oldId);
    if (old) this.hub.ingest(old, null, Date.now(), { k: 'note', text: `Moved to a new session: “${fresh.title}”`, link: fresh.id });
    this.hub.ingest(this.hub.store.get(fresh.id)!, null, Date.now(), { k: 'note', text: `Continued from “${c.oldTitle}”`, link: old ? c.oldId : null, doc: hid });
    // The old process is done: close it so it cannot be typed into by mistake.
    if (c.closeOld && !c.manager && this.hub.online(c.closeOld.runner)) void this.hub.request(c.closeOld.runner, 'close', { sid: c.closeOld.id }).catch(() => {});
    this.hub.broadcastOverview();
  }

  /** A top manager: casa records the new row and moves the team rows; the runner moves its own team and starts it. */
  private async startManager(old: SessionRow, newId: string, prompt: string, by: string): Promise<SessionRow> {
    const now = Date.now();
    const model = successorModel(old.model_choice) || DEFAULT_MANAGER_MODEL;
    this.hub.store.create({
      id: newId, runner: old.runner, account: this.hub.initialAccount(old.runner), machine: old.machine, project: old.project, cwd: old.cwd,
      title: old.title, status: 'starting', mode: old.mode, model, owner: by, created_at: now, last_activity: now,
      fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0,
      role: 'manager', root_id: newId, ask_deploy: old.ask_deploy, team_state: 'working',
    });
    this.hub.ingest(this.hub.store.get(newId)!, null, now, { k: 'user', text: prompt, by: 'handoff' });
    const db = this.hub.store.db;
    const tx = db.transaction(() => {
      db.prepare('UPDATE claude_sessions SET parent_id = ? WHERE parent_id = ?').run(newId, old.id);
      db.prepare('UPDATE claude_sessions SET root_id = ? WHERE root_id = ? AND id != ?').run(newId, old.id, old.id);
      db.prepare('UPDATE claude_sessions SET rotated_to = ? WHERE id = ?').run(newId, old.id);
    });
    tx();
    try {
      await this.hub.request(old.runner, 'handoff_team', { sid: old.id, new_sid: newId, content: [{ type: 'text', text: prompt }], team: this.hub.teamArg(this.hub.store.get(newId)!), title: old.title, model }, 60_000);
    } catch (err) {
      // Put the team back exactly as it was, then report.
      db.transaction(() => {
        db.prepare('UPDATE claude_sessions SET parent_id = ? WHERE parent_id = ?').run(old.id, newId);
        db.prepare('UPDATE claude_sessions SET root_id = ? WHERE root_id = ? AND id != ?').run(old.id, newId, newId);
        db.prepare('UPDATE claude_sessions SET rotated_to = NULL WHERE id = ?').run(old.id);
        db.prepare('UPDATE claude_sessions SET archived = 1, status = ?, detail = ? WHERE id = ?').run('error', 'the team did not move', newId);
      })();
      throw err;
    }
    return this.hub.store.get(newId)!;
  }
}

function secretWhy(hits: SecretHit[]): string {
  const h = hits.slice(0, 3).map((x) => `${x.kind} on line ${x.line} (${x.preview})`).join('; ');
  return `the handoff contains something shaped like a secret: ${h}${hits.length > 3 ? `, and ${hits.length - 3} more` : ''}. Nothing was stored or sent. Ask the session to point to where the secret lives instead, then hand off again.`;
}
