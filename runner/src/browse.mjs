/*
 * Browsing folders for casa's "New project" (feature `browse1`, op
 * `list_dirs {path?}`): the sub-folders of one folder, nothing else.
 *
 * Same rule as add_project (projects.mjs checkProject): a folder may be shown
 * only if it, and where it really is (symlinks resolved), lies under the
 * runner user's home or a configured "projectRoots" folder. Only directory
 * names are returned: no file names, no contents. A symlinked entry is never
 * listed (it could lead out of the roots), so a link cannot be walked through.
 * Folders starting with "." are left out. On Windows the roots may sit on
 * different drives (home on C:, a root on R:\); `roots` in the reply lets the
 * page jump between them, and "up" stops at a root.
 *
 * Creating a folder (feature `mkdir1`, op `make_dir {parent, name}`) obeys
 * the same rule for the parent, plus a name check (checkFolderName); it makes
 * exactly one new, empty folder and never overwrites or deletes anything.
 */
import { lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { withinProjects } from './config.mjs';

export const BROWSE_MAX = 500;

/**
 * @param {unknown} path   absolute folder to list; empty = the first root (the user's home)
 * @param {{roots: string[]}} o   where browsing may go (first = start)
 * @returns {{path: string, parent: string|null, roots: string[], dirs: string[], truncated: boolean}}
 */
export function listDirs(path, o) {
  const roots = o.roots.filter(Boolean).map((r) => normalize(r));
  const raw = typeof path === 'string' ? path.trim() : '';
  const dir = raw ? normalize(raw) : roots[0];
  checkFolder(dir, raw, roots);
  const names = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.')) names.push(e.name);
  }
  names.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()) || (a < b ? -1 : 1));
  const up = dirname(dir);
  const isRoot = roots.some((r) => normalize(r).replace(/[\\/]+$/, '') === dir.replace(/[\\/]+$/, ''));
  const parent = !isRoot && up !== dir && withinProjects(up, roots.map((p) => ({ path: p }))) ? up : null;
  return { path: dir, parent, roots, dirs: names.slice(0, BROWSE_MAX), truncated: names.length > BROWSE_MAX };
}

/**
 * The browsing rule, shared by listing and creating: `dir` exists, is a
 * folder, and both it and where it really is (symlinks resolved) lie under
 * one of the roots. Throws with the reason.
 */
function checkFolder(dir, raw, roots) {
  if (!roots.length) throw new Error('this runner has no folder to browse');
  if (!dir || !isAbsolute(dir)) throw new Error(`${raw || dir} is not an absolute path`);
  let st;
  try { st = statSync(dir); } catch (e) { throw new Error(e?.code === 'ENOENT' ? `${dir} does not exist on this machine` : `${dir}: ${e?.message ?? e}`); }
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  const real = realpathSync(dir);
  const realRoots = roots.map((r) => { try { return realpathSync(r); } catch { return r; } });
  if (!withinProjects(dir, roots.map((p) => ({ path: p }))) || !withinProjects(real, realRoots.map((p) => ({ path: p })))) {
    throw new Error(`${dir} is outside the folders this runner may use (${roots.join(', ')})`);
  }
}

export const FOLDER_NAME_MAX = 100;
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;

/**
 * A new folder's name, trimmed, or throws with the reason. One level only,
 * and a name that works on every runner's OS (Windows is the strictest): no
 * separators, no "." or "..", none of < > : " | ? *, no control characters,
 * not a reserved device name (CON, NUL, COM1, LPT1, ... with or without an
 * extension), not ending in "." (Windows drops it), and not starting with "."
 * (the browser hides those, so it would vanish).
 */
export function checkFolderName(input) {
  const name = typeof input === 'string' ? input.trim() : '';
  if (!name) throw new Error('a new folder needs a name');
  if (name.length > FOLDER_NAME_MAX) throw new Error(`a folder name may be at most ${FOLDER_NAME_MAX} characters`);
  if (name === '.' || name === '..') throw new Error(`"${name}" is not a folder name`);
  if (/[\\/]/.test(name)) throw new Error('a folder name may not contain / or \\ (one level at a time)');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error('a folder name may not contain control characters');
  if (/[<>:"|?*]/.test(name)) throw new Error('a folder name may not contain < > : " | ? *');
  if (name.startsWith('.')) throw new Error('a folder name may not start with "." (it would be hidden)');
  if (name.endsWith('.')) throw new Error('a folder name may not end with "."');
  if (WIN_RESERVED.test(name)) throw new Error(`${name} is a reserved name on Windows`);
  return name;
}

/**
 * Creating one folder for casa's "New project" (feature `mkdir1`, op
 * `make_dir {parent, name}`). `parent` must pass the browsing rule; the new
 * folder is exactly one level below it, never inside a runner-owned folder
 * (`avoid`: worktrees, the config's own), and never replaces anything: if the
 * name is taken (folder, file or link) it is refused and nothing changes.
 * Nothing is ever deleted. Answers with the new folder's listing, so the
 * page can step straight into it.
 * @param {{roots: string[], avoid?: string[]}} o
 */
export function makeDir(parent, name, o) {
  const roots = o.roots.filter(Boolean).map((r) => normalize(r));
  const raw = typeof parent === 'string' ? parent.trim() : '';
  if (!raw) throw new Error('a new folder needs the folder to create it in');
  const dir = normalize(raw);
  checkFolder(dir, raw, roots);
  const n = checkFolderName(name);
  const target = join(dir, n);
  if (resolve(dirname(target)) !== resolve(dir)) throw new Error(`${n} is not a folder name`); // belt and braces: exactly one level down
  for (const a of o.avoid ?? []) {
    if (a && withinProjects(target, [{ path: a }])) throw new Error(`${target} would be inside the runner's own folder ${a}`);
  }
  let taken = true;
  try { lstatSync(target); } catch (e) { if (e?.code === 'ENOENT') taken = false; else throw new Error(`${target}: ${e?.message ?? e}`); }
  if (taken) throw new Error(`${n} already exists in ${dir}`);
  try { mkdirSync(target); } catch (e) {
    throw new Error(e?.code === 'EEXIST' ? `${n} already exists in ${dir}` : `could not create ${target}: ${e?.code ?? e?.message ?? e}`);
  }
  return { ...listDirs(target, o), created: n };
}
