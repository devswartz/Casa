/* Test temp-dir hygiene. /tmp on CT105 is RAM-backed tmpfs; tests that leave
 * mkdtemp dirs behind leaked ~6 GB (42,000 casa-* dirs). Two layers:
 *
 *  1. Preload (`node --import ./test/tmp.mjs`, wired into both `npm test`
 *     scripts): patches fs.mkdtempSync / fs.promises.mkdtemp so EVERY dir a
 *     test makes under os.tmpdir() is registered and removed when that test
 *     process exits (normally, on process.exit, uncaught error, SIGINT/SIGTERM).
 *  2. tmpDir(prefix): explicit helper for new tests; same registry, plus a
 *     returned dir can be removed early with removeTmp(dir).
 *
 * Removal is synchronous and best effort (rm -rf). Git worktrees live inside the
 * registered base dir together with their repo, so deleting the base removes the
 * worktree metadata too; no `git worktree prune` is needed for throwaway repos.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

const KEY = Symbol.for('casa.test.tmp');
const g = globalThis;
const state = g[KEY] ??= { dirs: new Set(), installed: false };

export function registerTmp(dir) {
  state.dirs.add(resolve(dir));
  return dir;
}

export function removeTmp(dir) {
  const d = resolve(dir);
  state.dirs.delete(d);
  try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 2 }); } catch { /* best effort */ }
}

export function cleanupAllTmp() {
  for (const d of [...state.dirs]) removeTmp(d);
}

export function tmpDir(prefix = 'casa-test-') {
  return registerTmp(fs.mkdtempSync(join(tmpdir(), prefix)));
}

function install() {
  if (state.installed) return;
  state.installed = true;
  const root = resolve(tmpdir()) + sep;
  const track = (p) => { if (resolve(p).startsWith(root)) registerTmp(p); return p; };
  const syncOrig = fs.mkdtempSync;
  fs.mkdtempSync = function (...a) { return track(syncOrig.apply(this, a)); };
  const pOrig = fs.promises.mkdtemp;
  fs.promises.mkdtemp = async function (...a) { return track(await pOrig.apply(this, a)); };
  syncBuiltinESMExports(); // make `import { mkdtempSync } from 'node:fs'` see the patch
  process.on('exit', cleanupAllTmp);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { cleanupAllTmp(); process.exit(128 + (sig === 'SIGINT' ? 2 : 15)); });
  }
}

install();
