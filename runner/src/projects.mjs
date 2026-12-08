/*
 * Adding a project LIVE (feature `projects1`, op `add_project {name, path}`):
 * no restart, so no running session is touched.
 *
 * The runner checks the request, writes it into its own config file and only
 * then changes the list it advertises. The file is JSONC with Devon's
 * comments in it, so it is never re-serialised: one line is inserted into the
 * "projects" array, the whole file is parsed again and must give exactly the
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
 * The config text with one project line inserted, comments and layout intact.
 * Throws (writing nothing) unless the result parses to exactly `want`.
 */
export function insertProject(text, p, at) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*"projects"\s*:\s*\[\s*$/.test(l));
  const unknown = 'the config file\'s "projects" list is not laid out one project per line; add it by hand';
  if (start === -1) throw new Error(unknown);
  const entries = [];
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*\]/.test(l)) { end = i; break; }
    if (/^\s*(\/\/.*)?$/.test(l)) continue;
    let e;
    try { e = JSON.parse(l.trim().replace(/,$/, '')); } catch { throw new Error(unknown); }
    if (!e || typeof e !== 'object' || !e.name || !e.path) throw new Error(unknown);
    entries.push({ i, indent: /^\s*/.exec(l)[0] });
  }
  if (end === -1 || !entries.length) throw new Error(unknown);
  const before = parseConfig(text);
  if (entries.length !== before.projects.length) throw new Error(unknown);
  const line = (indent) => `${indent}{ "name": ${JSON.stringify(p.name)}, "path": ${JSON.stringify(p.path)} }`;
  const out = [...lines];
  if (at < entries.length) {
    const e = entries[at];
    out.splice(e.i, 0, `${line(e.indent)},`);
  } else {
    const last = entries[entries.length - 1];
    out[last.i] = out[last.i].replace(/\s*$/, '').replace(/,?$/, ',');
    out.splice(last.i + 1, 0, line(last.indent));
  }
  const next = out.join(eol);
  const want = [...before.projects];
  want.splice(at, 0, p);
  const after = parseConfig(next);
  if (JSON.stringify(after.projects) !== JSON.stringify(want) || JSON.stringify({ ...after, projects: null }) !== JSON.stringify({ ...before, projects: null })) {
    throw new Error('adding the line would change more than the project list; config left as it was');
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
export const LIMIT_KEYS = Object.freeze(['maxWorkers', 'maxDepth', 'budgetMinutes', 'budgetUnits']);
/** The range each live limit may take (start_worker clamps a budget to the same). */
export const LIMIT_RANGE = Object.freeze({
  maxWorkers: { min: 1, max: 50, int: true },
  maxDepth: { min: 1, max: 6, int: true },
  budgetMinutes: { min: 1, max: 24 * 60, int: false },
  budgetUnits: { min: 10_000, max: 100_000_000, int: false },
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
    try { out[name] = applyLimits({}, checkLimits(l)); } catch (e) { throw new Error(`${path}: project ${name}: ${e.message}; fix or delete it`); }
  }
  return out;
}

/** Written atomically (temp file, fsync, rename): a crash leaves the old file or the new one. */
export function saveLimits(path, all) {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w', 0o600);
  try { writeFileSync(fd, `${JSON.stringify(all, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
}
