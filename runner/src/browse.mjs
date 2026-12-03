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
 */
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, normalize } from 'node:path';
import { withinProjects } from './config.mjs';

export const BROWSE_MAX = 500;

/**
 * @param {unknown} path   absolute folder to list; empty = the first root (the user's home)
 * @param {{roots: string[]}} o   where browsing may go (first = start)
 * @returns {{path: string, parent: string|null, roots: string[], dirs: string[], truncated: boolean}}
 */
export function listDirs(path, o) {
  const roots = o.roots.filter(Boolean).map((r) => normalize(r));
  if (!roots.length) throw new Error('this runner has no folder to browse');
  const raw = typeof path === 'string' ? path.trim() : '';
  const dir = raw ? normalize(raw) : roots[0];
  if (!isAbsolute(dir)) throw new Error(`${raw} is not an absolute path`);
  let st;
  try { st = statSync(dir); } catch (e) { throw new Error(e?.code === 'ENOENT' ? `${dir} does not exist on this machine` : `${dir}: ${e?.message ?? e}`); }
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  const real = realpathSync(dir);
  const realRoots = roots.map((r) => { try { return realpathSync(r); } catch { return r; } });
  if (!withinProjects(dir, roots.map((p) => ({ path: p }))) || !withinProjects(real, realRoots.map((p) => ({ path: p })))) {
    throw new Error(`${dir} is outside the folders this runner may use (${roots.join(', ')})`);
  }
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
