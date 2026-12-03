#!/usr/bin/env node
/* Leak check for test temp dirs (/tmp is RAM-backed tmpfs on CT105).
 *
 *   node tools/check-tmp-leaks.mjs            # quick representative subset
 *   node tools/check-tmp-leaks.mjs --full     # both full suites (build first)
 *   node tools/check-tmp-leaks.mjs -- <cmd…>  # any command, run from the repo root
 *
 * Runs the tests with TMPDIR pointed at a fresh private directory, so the count
 * is exact even while other sessions use /tmp, then fails (exit 1) if anything
 * is left in it. Also prints the casa-* count in the real os.tmpdir() before and
 * after for information (other sessions' activity can move that one).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const count = (d) => readdirSync(d).filter((n) => n.startsWith('casa-')).length;
const args = process.argv.slice(2);

const PRE = ['--import', './test/tmp.mjs'];
const RPRE = ['--import', '../test/tmp.mjs'];
let jobs;
const dd = args.indexOf('--');
if (dd > -1) jobs = [{ cwd: root, cmd: args[dd + 1], args: args.slice(dd + 2) }];
else if (args.includes('--full')) jobs = [
  { cwd: root, cmd: 'npm', args: ['test'] },
  { cwd: join(root, 'runner'), cmd: 'npm', args: ['test'] },
];
else jobs = [
  { cwd: root, cmd: 'node', args: [...PRE, '--test', 'test/claude-archive.test.mjs', 'test/wake.test.mjs', 'test/claude-list-cap.test.mjs'] },
  { cwd: join(root, 'runner'), cmd: 'node', args: [...RPRE, '--test', 'test/autoresume.test.mjs', 'test/browse.test.mjs', 'test/projects.test.mjs'] },
];

const realBefore = count(tmpdir());
const priv = mkdtempSync(join(tmpdir(), 'leakcheck-'));
let failed = false;
for (const j of jobs) {
  const r = spawnSync(j.cmd, j.args, { cwd: j.cwd, env: { ...process.env, TMPDIR: priv }, stdio: ['ignore', 'ignore', 'inherit'], timeout: 600_000 });
  if (r.status !== 0) { console.error(`test command failed (${j.cmd} ${j.args.join(' ')}): status ${r.status}`); failed = true; }
}
const left = readdirSync(priv).filter((n) => n !== 'node-compile-cache'); // Node's own compile cache
const realAfter = count(tmpdir());
console.log(`private TMPDIR leftovers: ${left.length}`);
console.log(`real ${tmpdir()} casa-* before=${realBefore} after=${realAfter} (informational)`);
if (left.length) console.error('LEAKED:\n' + left.slice(0, 30).join('\n'));
rmSync(priv, { recursive: true, force: true });
process.exit(failed || left.length ? 1 : 0);
