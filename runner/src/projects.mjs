/*
 * Adding a project LIVE (feature `projects1`, op `add_project {name, path}`):
 * no restart, so no running session is touched.
 *
 * The runner checks the request, writes it into its own config file and only
 * then changes the list it advertises. The file is JSONC with Devon's
 * comments in it, so it is never re-serialised: one project is inserted into the
 * "projects" array (found with a JSONC-aware tokenizer, any layout), the whole file is parsed again and must give exactly the
 * expected list (else nothing is written and the reason is returned), the old
 * file is kept as `<config>.bak`, and the new one replaces it atomically.
 *
 * Order matters (casa's take-over picks the FIRST project containing a cwd):
 * a new project goes just before the first existing one that contains it, so
 * "home" (/home/agent, the parent of the others) stays last. Otherwise it is
 * appended.
 */
import { copyFileSync, readFileSync, renameSync, statSync, writeFileSync, openSync, fsyncSync, closeSync, realpathSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { parseConfig, withinProjects } from './config.mjs';
import { findArray } from './jsonc.mjs';

export const PROJECT_NAME_MAX = 60;

/** Same name, as casa matches them (case-insensitively). */
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Checks a request against the current list. Throws with the reason.
 * @param {{name?: unknown, path?: unknown}} input
 * @param {{name: string, path: string}[]} projects   the current list
 * @param {{roots: string[], avoid?: string[]}} o   roots: where a project may live (the runner user's home, plus config "projectRoots"); avoid: runner-owned folders (worktrees, the config's own) a project may not be inside
 * @returns {{name: string, path: string}}
 */
export function checkProject(input, projects, o) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  const raw = typeof input?.path === 'string' ? input.path.trim() : '';
  if (!name) throw new Error('a project needs a name');
  if (name.length > PROJECT_NAME_MAX) throw new Error(`project name is longer than ${PROJECT_NAME_MAX} characters`);
  // "@" is how message_project picks a machine (name@machine).
  if (/[\u0000-\u001f\u007f@]/.test(name)) throw new Error('project name may not contain "@" or control characters');
  if (!raw) throw new Error('a project needs a folder path');
  if (!isAbsolute(raw)) throw new Error(`${raw} is not an absolute path`);
  const path = normalize(raw).replace(/(.)[\\/]+$/, '$1');
  const dup = projects.find((p) => sameName(p.name, name));
  if (dup) throw new Error(`a project named ${dup.name} already exists on this runner`);
  const same = projects.find((p) => normalize(p.path) === path);
  if (same) throw new Error(`${path} is already project ${same.name}`);
  let st;
  try { st = statSync(path); } catch (e) { throw new Error(e?.code === 'ENOENT' ? `${path} does not exist on this machine` : `${path}: ${e?.message ?? e}`); }
  if (!st.isDirectory()) throw new Error(`${path} is not a folder`);
  // Judge where it really is: a symlink out of the allowed roots does not count.
  const real = realpathSync(path);
  const roots = o.roots.filter(Boolean).map((r) => ({ path: normalize(r) }));
  const realRoots = roots.map((r) => { try { return { path: realpathSync(r.path) }; } catch { return r; } });
  if (!withinProjects(path, roots) || !withinProjects(real, realRoots)) throw new Error(`${path} is outside the folders this runner may use (${roots.map((r) => r.path).join(', ')})`);
  for (const a of o.avoid ?? []) {
    if (a && withinProjects(path, [{ path: a }])) throw new Error(`${path} is inside the runner's own folder ${a}`);
  }
  return { name, path };
}

/** Where the new project goes: before the first project that contains it, else last. */
export function placeProject(projects, p) {
  const i = projects.findIndex((x) => withinProjects(p.path, [x]));
  return i === -1 ? projects.length : i;
}

/**
 * The config text with one project inserted into the "projects" array, every
 * other byte (comments, CRLF, tabs, odd layouts) untouched. The array is found
 * with a string/comment-aware tokenizer (src/jsonc.mjs), so a one-line array,
 * several projects per line, a trailing comma or extra keys in an entry all
 * work. Throws (writing nothing) unless the result parses to exactly the old
 * config plus `p` at index `at`.
 */
export function insertProject(text, p, at) {
  let before;
  try { before = parseConfig(text); } catch (e) { throw new Error(`the config file does not parse (${e?.message ?? e}); fix it by hand first`); }
  let arr;
  try { arr = findArray(text, 'projects'); } catch (e) { throw new Error(`cannot find the "projects" list in the config file (${e?.message ?? e}); add the project by hand`); }
  const els = arr.elements;
  if (els.length !== before.projects.length) throw new Error('the "projects" list is not what the editor expected; add the project by hand');
  if (at < 0 || at > els.length) throw new Error('internal: bad insert position');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const obj = `{ "name": ${JSON.stringify(p.name)}, "path": ${JSON.stringify(p.path)} }`;
  const lineStart = (o) => Math.max(text.lastIndexOf('\n', o - 1), text.lastIndexOf('\r', o - 1)) + 1;
  // The indent of an element that begins its own line, else null (it shares the line).
  const ownLine = (el) => { const pre = text.slice(lineStart(el.s), el.s); return /^[ \t]*$/.test(pre) ? pre : null; };
  let next;
  if (at < els.length) {
    const el = els[at];
    const indent = ownLine(el);
    next = indent !== null
      ? text.slice(0, el.s - indent.length) + `${indent}${obj},${eol}` + text.slice(el.s - indent.length)
      : `${text.slice(0, el.s)}${obj}, ${text.slice(el.s)}`;
  } else {
    const last = els[els.length - 1];
    const indent = ownLine(last);
    const afterLast = arr.comma === -1 ? last.e : arr.comma + 1;
    const trailing = arr.comma !== -1 ? ',' : '';
    // What follows on the last element's line: only blanks and a comment, or more list.
    const rest = /^[ \t]*(?:\/\/[^\r\n]*|\/\*[^\r\n]*?\*\/[ \t]*)?(?=\r?\n|$)/.exec(text.slice(afterLast));
    if (indent !== null && rest) {
      const eolAt = afterLast + rest[0].length;
      const comma = arr.comma === -1 ? [[last.e, ',']] : [];
      next = text.slice(0, last.e) + comma.map((c) => c[1]).join('') + text.slice(last.e, eolAt) + `${eol}${indent}${obj}${trailing}` + text.slice(eolAt);
    } else {
      // Shares its line: add inline, so a trailing comma (if any) still follows the new one.
      next = `${text.slice(0, last.e)}, ${obj}${text.slice(last.e)}`;
    }
  }
  const want = [...before.projects];
  want.splice(at, 0, p);
  let after;
  try { after = parseConfig(next); } catch (e) { throw new Error(`adding the project would leave the config unreadable (${e?.message ?? e}); config left as it was`); }
  if (JSON.stringify(after.projects) !== JSON.stringify(want) || JSON.stringify({ ...after, projects: null }) !== JSON.stringify({ ...before, projects: null })) {
    throw new Error('adding the project would change more than the project list; config left as it was');
  }
  return next;
}

/** Replace `path` with `text` atomically, the old file kept as `<path>.bak`. */
export function writeAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  let mode;
  try { mode = statSync(path).mode & 0o777; } catch { mode = 0o600; }
  const fd = openSync(tmp, 'w', mode);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  copyFileSync(path, `${path}.bak`);
  renameSync(tmp, path);
}

/**
 * The whole step: check, place, edit, write. Reads the file fresh so a hand
 * edit since start-up is the base (and its list becomes the live one).
 * @returns {{project: {name: string, path: string}, projects: {name: string, path: string}[]}}
 */
export function addProject(configPath, input, o) {
  if (!configPath) throw new Error('this runner was started without a config file path; add the project by hand');
  const text = readFileSync(configPath, 'utf8');
  let current;
  try { current = parseConfig(text).projects; } catch (e) { throw new Error(`the config file does not parse now (${e?.message ?? e}); fix it by hand first`); }
  const p = checkProject(input, current, o);
  const at = placeProject(current, p);
  writeAtomic(configPath, insertProject(text, p, at));
  const projects = [...current];
  projects.splice(at, 0, p);
  return { project: p, projects };
}

/*
 * LIVE per-project team limits (feature `limits1`, op `project_limits
 * {name, limits}`): a project's maxWorkers / maxDepth / budgetMinutes /
 * budgetUnits set from casa with no restart and no hand edit.
 *
 * Kept in their own small JSON file beside the config (config
 * `projectLimitsFile`, default `project-limits.json`), never in config.jsonc:
 * that file is Devon's, with his comments, and add_project only ever inserts
 * one line into it. A project's limits are, in order of strength: the
 * runner's TEAM_DEFAULTS, config `teamLimits`, the project's own
 * `teamLimits` in config.jsonc, then these live ones. start_worker reads them
 * at each call, so a change applies to the very next worker.
 */
export const LIMIT_KEYS = Object.freeze(['maxWorkers', 'selfMax', 'maxDepth', 'budgetMinutes', 'budgetUnits']);
/**
 * The most one budget may be, by the role of who holds it: a sub-manager runs a
 * whole team, so it gets twice what a plain or deploy worker gets.
 */
export const BUDGET_MAX = Object.freeze({
  manager: Object.freeze({ minutes: 48 * 60, units: 200_000_000 }),
  worker: Object.freeze({ minutes: 24 * 60, units: 100_000_000 }),
});
export const budgetMax = (role) => (role === 'manager' ? BUDGET_MAX.manager : BUDGET_MAX.worker);

/** The range each live limit may take (the budgets' is the manager's; start_worker clamps to the role's BUDGET_MAX). */
export const LIMIT_RANGE = Object.freeze({
  maxWorkers: { min: 1, max: 50, int: true },
  selfMax: { min: 1, max: 50, int: true },
  maxDepth: { min: 1, max: 6, int: true },
  budgetMinutes: { min: 1, max: BUDGET_MAX.manager.minutes, int: false },
  budgetUnits: { min: 10_000, max: BUDGET_MAX.manager.units, int: false },
});

/**
 * A change to one project's live limits: each key a number in its range, or
 * null to drop the live value (back to the config's). Anything else throws
 * with the reason, nothing changed.
 * @returns {Record<string, number|null>}
 */
export function checkLimits(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('limits must be an object, e.g. {"maxWorkers": 8}');
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    // Devon's temporary approval (request_more_workers) is set only by his
    // answer on the phone (setApproval); a limits change may only drop it.
    if (k === 'approved') {
      if (v !== null) throw new Error('approved is set only by Devon approving a manager\'s request_more_workers; a limits change may only drop it (null)');
      out[k] = null;
      continue;
    }
    const r = LIMIT_RANGE[k];
    if (!r) throw new Error(`unknown limit ${k} (known: ${LIMIT_KEYS.join(', ')})`);
    if (v === null) { out[k] = null; continue; }
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${k} must be a number (or null to drop the live value)`);
    if (r.int && !Number.isInteger(v)) throw new Error(`${k} must be a whole number`);
    if (v < r.min || v > r.max) throw new Error(`${k} must be between ${r.min} and ${r.max}`);
    out[k] = v;
  }
  if (!Object.keys(out).length) throw new Error(`no limit given (known: ${LIMIT_KEYS.join(', ')})`);
  return out;
}

/** One project's stored limits with `patch` applied (null drops a key). */
export function applyLimits(cur, patch) {
  const next = { ...(cur ?? {}) };
  for (const [k, v] of Object.entries(patch)) { if (v === null) delete next[k]; else next[k] = v; }
  return next;
}

/**
 * The live limits file: `{ "<project>": {maxWorkers: 8}, ... }`. A missing
 * file is no live limits. A file that does not parse, or holds a value
 * checkLimits would refuse, THROWS: the caller reports it and does not write
 * over it (never act on bad data).
 * @returns {Record<string, Record<string, number>>}
 */
export function loadLimits(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (e) { if (e?.code === 'ENOENT') return {}; throw new Error(`${path}: ${e?.message ?? e}`); }
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new Error(`${path} does not parse (${e?.message ?? e}); fix or delete it`); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${path} is not an object of projects; fix or delete it`);
  const out = {};
  for (const [name, l] of Object.entries(j)) {
    try {
      if (!l || typeof l !== 'object' || Array.isArray(l)) checkLimits(l);
      const { approved, ...nums } = l;
      const v = Object.keys(nums).length ? applyLimits({}, checkLimits(nums)) : {};
      if (approved != null) v.approved = checkApproval(approved);
      out[name] = v;
    } catch (e) { throw new Error(`${path}: project ${name}: ${e.message}; fix or delete it`); }
  }
  return out;
}

/*
 * TIERED WORKER CAP (Devon, 2026-12-15; 10 standard, 20 at most since
 * 2026-12-22). A project's team has three tiers:
 *   maxWorkers  the SOFT cap (default 10): the normal size of a team. Not
 *               enforced: the manager is told when it goes past it.
 *   selfMax     what the manager may use on its own judgement, without asking
 *               (default 10). The hard cap without an approval is the larger
 *               of selfMax and maxWorkers; to LOWER it, set selfMax (a soft
 *               cap not set beside it follows it down, mergeLimits).
 *   approved    {ceiling: 15|20, until, at, why}: Devon's TEMPORARY approval
 *               for heavy use, set only by his answer to the manager's
 *               request_more_workers card (never by a limits change, never by
 *               an agent). He picks how long (APPROVAL_HOURS, 24 h at most);
 *               it lapses by itself at `until`. Asking again renews it.
 * Workers already running above the cap when an approval lapses carry on;
 * only new starts are refused until the team is back under the cap.
 */
export const APPROVAL_CEILINGS = Object.freeze([15, 20]);
/** How long an approval may last: Devon's choices on the card, the last one the longest. */
export const APPROVAL_HOURS = Object.freeze([4, 24]);
/**
 * Ceilings a stored approval may hold: today's, and the 10 and 12 offered
 * before 2026-12-22. A lapsed approval stays in the file, so refusing the old
 * ones would make every such file "broken" and drop all its live limits.
 */
const STORED_CEILINGS = Object.freeze([10, 12, ...APPROVAL_CEILINGS]);

/**
 * Limits laid over weaker ones. A layer that sets selfMax but not maxWorkers
 * means "at most this many": a larger maxWorkers from below (the default 10)
 * comes down with it, or an explicit selfMax of 8 would not hold.
 */
export function mergeLimits(base, over) {
  const out = { ...base, ...(over ?? {}) };
  if (over?.selfMax != null && over.maxWorkers == null && out.maxWorkers > over.selfMax) out.maxWorkers = over.selfMax;
  return out;
}

/** A stored approval, checked: {ceiling, until, at?, why?}. Throws with the reason. */
export function checkApproval(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('approved must be an object {ceiling, until}');
  if (!STORED_CEILINGS.includes(a.ceiling)) throw new Error(`approved.ceiling must be one of ${STORED_CEILINGS.join(', ')}`);
  if (typeof a.until !== 'number' || !Number.isFinite(a.until)) throw new Error('approved.until must be a time (ms)');
  const out = { ceiling: a.ceiling, until: a.until };
  if (typeof a.at === 'number' && Number.isFinite(a.at)) out.at = a.at;
  if (typeof a.why === 'string' && a.why) out.why = a.why.slice(0, 500);
  return out;
}

/**
 * A team's worker caps from its limits (TEAM_DEFAULTS, config, live):
 * `soft` (maxWorkers), `free` (what the manager may use unasked), `cap` (the
 * hard cap right now) and `approval` (Devon's, while unexpired, else null).
 */
export function workerCaps(L, now = Date.now()) {
  const soft = L?.maxWorkers ?? 10;
  const free = Math.max(soft, L?.selfMax ?? soft);
  const a = L?.approved && L.approved.until > now ? L.approved : null;
  const expired = L?.approved && !a ? L.approved : null;
  return { soft, free, cap: a ? Math.max(free, a.ceiling) : free, approval: a, expired };
}

/** Written atomically (temp file, fsync, rename): a crash leaves the old file or the new one. */
export function saveLimits(path, all) {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w', 0o600);
  try { writeFileSync(fd, `${JSON.stringify(all, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
}
