/**
 * Two small things behind "Hide agents that report to a manager" (Devon,
 * 2026-12-10: "All the suite agents are still visible").
 *
 *   lead        a project can name another project ON THE SAME RUNNER as its
 *               lead ("Suite Files" -> "Suite"). Managers are top-level
 *               sessions per project, so before this nothing in the data said
 *               that the five Suite part managers work for the Suite manager.
 *               With the setting on, a project whose lead has a live manager
 *               folds into the lead's row like any other agent. Kept in
 *               claude_projects.lead; a cycle is refused.
 *   view prefs  the setting itself, per USER on the server (it used to be
 *               localStorage only, so a phone never saw the choice made on
 *               the desktop). Unset = on.
 */
import type Database from 'better-sqlite3';

export interface ProjectLead { runner: string; project: string; lead: string }
export interface HideAgentsPref { on: boolean; scope: 'all' | 'selected'; projects: string[]; flat?: true }

export function migrateGroups(db: Database.Database): void {
  const pc = new Set((db.prepare('PRAGMA table_info(claude_projects)').all() as { name: string }[]).map((c) => c.name));
  for (const [n, t] of [['lead', 'TEXT'], ['lead_at', 'INTEGER'], ['lead_by', 'TEXT']]) if (!pc.has(n!)) db.exec(`ALTER TABLE claude_projects ADD COLUMN ${n} ${t}`);
  db.exec(`CREATE TABLE IF NOT EXISTS claude_view_prefs (
    user TEXT PRIMARY KEY, hide_agents TEXT, updated_at INTEGER
  )`);
}

export function projectLeads(db: Database.Database): ProjectLead[] {
  return db.prepare("SELECT runner, project, lead FROM claude_projects WHERE lead IS NOT NULL AND lead <> '' ORDER BY runner, project").all() as ProjectLead[];
}

/** Why `lead` cannot lead `project` on `runner`, or null when it can. */
export function leadProblem(db: Database.Database, runner: string, project: string, lead: string | null): string | null {
  if (lead === null) return null;
  if (lead === project) return 'a project cannot lead itself';
  const of = new Map(projectLeads(db).filter((l) => l.runner === runner).map((l) => [l.project, l.lead]));
  of.set(project, lead);
  for (let p: string | undefined = lead, n = 0; p !== undefined; p = of.get(p), n += 1) {
    if (p === project || n > 50) return `${lead} already reports to ${project}`;
  }
  return null;
}

/** Sets (or with null clears) a project's lead. Never touches its other settings. */
export function setProjectLead(db: Database.Database, runner: string, project: string, lead: string | null, by: string): void {
  db.prepare(`INSERT INTO claude_projects (runner, project, lead, lead_at, lead_by) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (runner, project) DO UPDATE SET lead = excluded.lead, lead_at = excluded.lead_at, lead_by = excluded.lead_by`)
    .run(runner, project, lead, Date.now(), by);
}

/** The stored setting, normalised; null when this user never chose (the page then uses its default, on). */
export function hideAgentsPref(db: Database.Database, user: string): HideAgentsPref | null {
  const r = db.prepare('SELECT hide_agents FROM claude_view_prefs WHERE user = ?').get(user) as { hide_agents: string | null } | undefined;
  if (!r?.hide_agents) return null;
  try { return normaliseHideAgents(JSON.parse(r.hide_agents)); } catch { return null; }
}

export function normaliseHideAgents(v: unknown): HideAgentsPref | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.on !== 'boolean') return null;
  const projects = Array.isArray(o.projects) ? o.projects.filter((p): p is string => typeof p === 'string' && p.length <= 200).slice(0, 200) : [];
  return { on: o.on, scope: o.scope === 'selected' ? 'selected' : 'all', projects, ...(o.flat === true ? { flat: true as const } : {}) };
}

export function setHideAgentsPref(db: Database.Database, user: string, p: HideAgentsPref): void {
  db.prepare(`INSERT INTO claude_view_prefs (user, hide_agents, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (user) DO UPDATE SET hide_agents = excluded.hide_agents, updated_at = excluded.updated_at`).run(user, JSON.stringify(p), Date.now());
}

/**
 * The top lead of `project` on `runner` among `live` (project names that have a
 * live manager on that runner), or null. Same rule as foldLeads in
 * web/assets/agent-visibility.js: the stored lead (claude_projects.lead) or,
 * with none, the longest other live project whose name plus a space starts
 * this one's ("Suite Documents" -> "Suite"); follows a chain to its top; a
 * cycle or a lead with no live manager folds nothing.
 */
export function topLeadOf(db: Database.Database, runner: string, project: string, live: ReadonlySet<string>): string | null {
  const stored = new Map(projectLeads(db).filter((l) => l.runner === runner).map((l) => [l.project, l.lead]));
  const leadFor = (p: string): string => {
    const s = stored.get(p);
    if (s) return s;
    let best = '';
    for (const n of live) if (n !== p && p.startsWith(`${n} `) && n.length > best.length) best = n;
    return best;
  };
  let cur = project;
  const seen = new Set([cur]);
  for (;;) {
    const l = leadFor(cur);
    if (!l || !live.has(l)) return cur === project ? null : cur;
    if (seen.has(l)) return null;
    seen.add(l); cur = l;
  }
}
