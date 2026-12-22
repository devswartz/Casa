/**
 * "Needs you" on the Claude page (redesign chunk 2, Devon 2026-12-01).
 *
 * The overview carries `needs[]`: everything that is waiting on Devon, with
 * its real text, so the page can show the question itself and let him answer
 * in place instead of opening each project to find out.
 *
 *   question   a manager's AskUserQuestion (pending, answerable); this is
 *              also how request_more_workers asks for 15 or 20 workers
 *   plan       a manager's ExitPlanMode (pending, answerable)
 *   approval   a tool the manager wants to use (pending, answerable)
 *   fault      a session stopped by a fault or an error, until Devon has seen it
 *   team       a manager whose workers have all finished, until Devon has seen it
 *   notify     a manager's notify_devon (something Devon must DO), until he
 *              opens that chat; it does not go stale, he has to act on it
 *
 * Pending items come from claude_pending (the same rows the chat's approval
 * card reads) and are answered through the existing
 * POST /api/v1/claude/sessions/:id/answer. Fault and team items are cleared by
 * `seen_at`: the hub stamps it when Devon focuses the session (and while he
 * is looking at it), so an item is "unseen" while attention_at > seen_at.
 * Both are casa's clock. attention_at moves only on news (a turn finishing,
 * a fault, an error, a team newly finished), NOT on last_activity, which
 * every housekeeping event bumps (the runner's idle close, a reconcile, a
 * resume's init/account events, usage readings): comparing with that made a
 * card Devon had read come back minutes or hours later.
 * Workers never appear: they answer to their manager. Archived sessions and
 * hidden projects never appear. An agent's job (spawned_by) shows only its
 * pending asks and notify_devon, never a fault or a finished team.
 */
import type Database from 'better-sqlite3';
import { hiddenProjects } from './claude-archive.js';
import { topLeadOf } from './claude-groups.js';
import { TEAM_ACTIVE, teamSummary, type SessionRow } from './claude.js';

export type NeedKind = 'question' | 'plan' | 'approval' | 'notify' | 'fault' | 'team';

export interface NeedAsk {
  tool: string;
  input: Record<string, unknown>;
}

export interface Need {
  id: string;
  kind: NeedKind;
  sid: string;
  runner: string;
  machine: string;
  project: string;
  /** The session's title (a manager shows its project name). */
  title: string;
  at: number;
  headline: string;
  body: string;
  /** Present for question, plan and approval: what the Answer button posts for. */
  rid?: string;
  ask?: NeedAsk;
  /** notify only: the manager marked it urgent. */
  urgent?: boolean;
  /**
   * Set when this project is folded under a lead project (stored lead or name
   * prefix, src/claude-groups.ts) whose manager is live. The page merges a
   * `team` card into the lead's card and labels the others "Lead › Project",
   * unless "Show every project as its own card" is on (web/assets/needs-view.js).
   */
  lead?: string;
  /** The lead manager's session id (to open / to hang a merged card on). */
  lead_sid?: string;
  /** team only: the finished team's counts, so a lead's card can add its sub-managers up. */
  crew?: { total: number; done: number; lost: number; failed: number; stopped: number };
}

/** Fault and team-finished cards drop off after this long even if never opened. */
export const NEEDS_STALE_MS = 24 * 3_600_000;
const KIND_ORDER: Record<NeedKind, number> = { question: 0, plan: 0, approval: 0, notify: 0, fault: 1, team: 2 };

const clip = (v: unknown, n: number): string => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const parse = (s: string | null): any => { try { return s ? JSON.parse(s) : null; } catch { return null; } };

interface Pend { rid?: unknown; tool?: unknown; input?: any; ts?: number }

/** One pending ask as a card: the real text, and just the input the Answer UI needs. */
export function pendingNeed(row: SessionRow, p: Pend, at: number): Need | null {
  const rid = String(p.rid ?? '');
  if (!rid) return null;
  const tool = String(p.tool ?? '');
  const input = (p.input ?? {}) as Record<string, any>;
  const base = { sid: row.id, runner: row.runner, machine: row.machine, project: row.project, title: row.title, at, rid };
  if (tool === 'AskUserQuestion') {
    const qs = (Array.isArray(input.questions) ? input.questions : []) as Record<string, any>[];
    const first = qs[0] ?? {};
    const opts = (Array.isArray(first.options) ? first.options : []) as { label?: unknown }[];
    return {
      ...base, id: `question:${row.id}:${rid}`, kind: 'question',
      headline: clip(first.question, 160) || 'Claude has a question',
      body: qs.length > 1 ? `${qs.length} questions` : opts.map((o) => clip(o.label, 40)).filter(Boolean).slice(0, 5).join(' · '),
      ask: {
        tool,
        input: {
          questions: qs.slice(0, 6).map((q) => ({
            question: clip(q.question, 600), header: q.header ? clip(q.header, 60) : undefined, multiSelect: !!q.multiSelect,
            options: (Array.isArray(q.options) ? q.options : []).slice(0, 8).map((o: any) => ({ label: clip(o.label, 120), description: o.description ? clip(o.description, 300) : undefined })),
          })),
        },
      },
    };
  }
  if (tool === 'ExitPlanMode') {
    const plan = String(input.plan ?? '');
    const lines = plan.split('\n').map((l) => l.replace(/^[#>*\-\s\d.]+/, '').trim()).filter(Boolean);
    return {
      ...base, id: `plan:${row.id}:${rid}`, kind: 'plan',
      headline: clip(lines[0], 140) || 'Claude has a plan',
      body: clip(lines.slice(1, 3).join(' · '), 220),
      ask: { tool, input: { plan: plan.slice(0, 6000) } },
    };
  }
  const what = typeof input.command === 'string' ? input.command
    : typeof input.file_path === 'string' ? input.file_path
    : typeof input.description === 'string' ? input.description : '';
  return {
    ...base, id: `approval:${row.id}:${rid}`, kind: 'approval',
    headline: `Wants to use ${tool || 'a tool'}`,
    body: clip(what, 220),
    ask: { tool, input: { command: input.command ? clip(input.command, 1500) : undefined, file_path: input.file_path ? clip(input.file_path, 300) : undefined, description: input.description ? clip(input.description, 300) : undefined } },
  };
}

/** Everything waiting on Devon, most urgent first (answerable, then faults, then finished teams). */
export function needsView(db: Database.Database, now = Date.now()): Need[] {
  const hidden = new Set(hiddenProjects(db).map((h) => `${h.runner}\u0000${h.project}`));
  const rows = db.prepare(`SELECT s.*, CASE WHEN s.role = 'manager' AND s.parent_id IS NULL AND s.title_custom = 0 THEN s.project ELSE s.title END AS title
    FROM claude_sessions s WHERE s.archived = 0 AND s.parent_id IS NULL AND s.kind != 'handoff_writer' AND s.moved_to IS NULL`).all() as SessionRow[];
  const out: Need[] = [];
  const live = new Map<string, Set<string>>();
  const mgrOf = new Map<string, string>();
  for (const r of rows) {
    if (r.role !== 'manager') continue;
    if (!live.has(r.runner)) live.set(r.runner, new Set());
    live.get(r.runner)!.add(r.project);
    const k = `${r.runner}\u0000${r.project}`;
    const o = rows.find((x) => x.id === mgrOf.get(k));
    if (!o || r.created_at < o.created_at) mgrOf.set(k, r.id);
  }
  const pendQ = db.prepare('SELECT body, ts FROM claude_pending WHERE session_id = ? ORDER BY ts');
  const teamQ = db.prepare('SELECT team_state, team_wait FROM claude_sessions WHERE root_id = ? AND parent_id IS NOT NULL');
  for (const row of rows) {
    if (hidden.has(`${row.runner}\u0000${row.project}`)) continue;
    const seen = row.seen_at ?? 0;
    for (const p of pendQ.all(row.id) as { body: string; ts: number }[]) {
      const n = pendingNeed(row, parse(p.body) ?? {}, p.ts);
      if (n) out.push(n);
    }
    if (row.notify_at && row.notify_at > seen && row.notify_text) {
      out.push({
        id: `notify:${row.id}:${row.notify_at}`, kind: 'notify', sid: row.id, runner: row.runner, machine: row.machine, project: row.project, title: row.title,
        at: row.notify_at, headline: clip(row.notify_text, 160), body: row.notify_text.length > 160 ? clip(row.notify_text, 600) : '', urgent: !!row.notify_urgent,
      });
    }
    // An agent's job (spawned_by) is its agent's to read: only what needs Devon himself shows.
    // News is attention_at (casa's clock, bumped only by what needs Devon), never last_activity.
    const news = row.attention_at ?? 0;
    const fresh = news > seen && now - news < NEEDS_STALE_MS;
    if (!fresh || row.spawned_by) continue;
    if (row.status === 'fault' || row.status === 'error') {
      const why = String(row.fault ?? row.detail ?? '');
      out.push({
        id: `fault:${row.id}`, kind: 'fault', sid: row.id, runner: row.runner, machine: row.machine, project: row.project, title: row.title,
        at: news, headline: row.status === 'fault' ? 'Stopped by a fault' : 'Stopped with an error',
        body: clip(why, 220) || 'Open the chat to see why.',
      });
    } else if (row.role === 'manager' && (row.status === 'idle' || row.status === 'done') && !pendQ.all(row.id).length) {
      const members = teamQ.all(row.id) as Pick<SessionRow, 'team_state' | 'team_wait'>[];
      if (!members.length || members.some((m) => (TEAM_ACTIVE as readonly string[]).includes(String(m.team_state)))) continue;
      const c = teamSummary(members);
      const lost = c.lost;
      const bits = [c.done ? `${c.done} done` : '', lost ? `${lost} lost (needs resume)` : '', c.failed ? `${c.failed} failed` : '', c.stopped ? `${c.stopped} stopped` : ''].filter(Boolean);
      out.push({
        id: `team:${row.id}`, kind: 'team', sid: row.id, runner: row.runner, machine: row.machine, project: row.project, title: row.title,
        at: news, headline: 'Team finished',
        crew: { total: members.length, done: c.done, lost, failed: c.failed, stopped: c.stopped },
        body: `${members.length} ${members.length === 1 ? 'worker' : 'workers'}: ${bits.join(' · ') || 'all finished'}`,
      });
    }
  }
  for (const n of out) {
    const lead = topLeadOf(db, n.runner, n.project, live.get(n.runner) ?? new Set());
    const lsid = lead ? mgrOf.get(`${n.runner}\u0000${lead}`) : undefined;
    if (lead && lsid && lsid !== n.sid) { n.lead = lead; n.lead_sid = lsid; }
  }
  return out.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.at - a.at);
}
