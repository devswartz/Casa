/*
 * src/deps.mjs: installs beside the live one, node_modules as a link
 * (a junction on Windows, a symlink here). The import check runs the REAL
 * node against real directories, so resolution through the link is proven,
 * including a dependency's own dependency that exists only inside the install.
 * npm is faked (no network); the junction-specific Windows calls cannot run
 * here and are covered by the same code path with symlinks.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEPS, Deps, DepsLocked, LEGACY, MARKER, RESOLVE, lockHash, tailLines } from '../src/deps.mjs';
import { fit, makeRun } from '../src/update.mjs';

const LOCK = '{"lockfileVersion":3,"packages":{}}\n';

/** A real, importable stand-in package; `uses` is a bare import it makes. */
function pkg(nm, name, uses = null) {
  const d = join(nm, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name, type: 'module', exports: './index.js' }));
  writeFileSync(join(d, 'index.js'), uses ? `import '${uses}';\nexport default 1;\n` : 'export default 1;\n');
}
/** What `npm ci` leaves: every dependency, and ws's own dependency `inner`. */
function install(dir, { skip = [] } = {}) {
  const nm = join(dir, 'node_modules');
  for (const d of DEPS) if (!skip.includes(d)) pkg(nm, d, d === 'ws' ? 'inner' : null);
  pkg(nm, 'inner');
}
function runnerDir({ legacy = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-deps-'));
  writeFileSync(join(dir, 'package.json'), '{"name":"casa-runner"}\n');
  writeFileSync(join(dir, 'package-lock.json'), LOCK);
  if (legacy) install(dir);
  return dir;
}
/** Real node and git; npm faked to write a real install into its cwd. */
function tools(st = { npm: 0 }, { npmFails = false } = {}) {
  const real = makeRun({ env: process.env });
  return async (cmd, args, o) => {
    if (cmd !== 'npm') return real(cmd, args, o);
    st.npm += 1;
    if (npmFails) { const e = new Error('npm ci: EPERM'); e.output = 'npm error code EPERM'; throw e; }
    install(o.cwd);
    return { stdout: '', stderr: '' };
  };
}

test('real node resolves every dependency THROUGH the node_modules link, and a dependency\'s own dependency from the install\'s real path', async () => {
  const dir = runnerDir({ legacy: false });
  const inst = join(dir, '.deps', 'x');
  install(inst);
  symlinkSync(join('.deps', 'x', 'node_modules'), join(dir, 'node_modules'), 'dir');
  const d = new Deps({ dir, run: tools() });
  assert.deepEqual(await d.missing(), []);
  // `inner` is NOT beside the link, only inside the install: resolved from ws's real path.
  assert.ok(!existsSync(join(dir, 'inner')));
  execFileSync(process.execPath, ['--input-type=module', '-e', "await import('ws')"], { cwd: dir });
  // A dependency that is gone is named, with node's own code.
  const half = runnerDir({ legacy: false });
  install(half, { skip: ['ws'] });
  assert.deepEqual(await new Deps({ dir: half, run: tools() }).missing(), ['ws (ERR_MODULE_NOT_FOUND)']);
});

test('ensure(): converts a legacy directory to the link layout (moved aside, not deleted); again is a no-op; gc() removes the rest', async () => {
  const dir = runnerDir();
  const st = { npm: 0 };
  const d = new Deps({ dir, run: tools(st) });
  assert.equal((await d.state()).kind, 'dir');
  const r = await d.ensure();
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /new install; the old plain node_modules directory was moved aside/);
  const s1 = await d.state();
  assert.equal(s1.kind, 'link');
  assert.match(s1.target, new RegExp(`\\.deps/${lockHash(LOCK)}-`));
  assert.equal(JSON.parse(readFileSync(join(s1.target, MARKER), 'utf8')).hash, lockHash(LOCK));
  assert.equal(readdirSync(dir).filter((n) => n.startsWith(LEGACY)).length, 1);
  assert.equal(st.npm, 1);
  const again = await d.ensure();
  assert.equal(again.changed, false);
  assert.equal(st.npm, 1);
  // A CRLF checkout of the same lockfile is the same install.
  writeFileSync(join(dir, 'package-lock.json'), LOCK.replace(/\n/g, '\r\n'));
  assert.equal((await d.ensure()).changed, false);
  // A stray older install: gc keeps only the linked one, and drops the legacy directory.
  install(join(dir, '.deps', 'old-1'));
  // Unmarked and fresh: maybe a build in progress; left alone.
  assert.match((await d.gc()).kept.join(), /old-1 \(being built\?\)/);
  assert.ok(existsSync(join(dir, '.deps', 'old-1')));
  const g = await d.gc({ now: Date.now() + 2 * 3600_000 });
  assert.deepEqual(readdirSync(join(dir, '.deps')), [s1.target.split('/').at(-1)]);
  assert.equal(readdirSync(dir).filter((n) => n.startsWith(LEGACY)).length, 0);
  assert.equal(g.removed.length, 1);
  assert.deepEqual(await d.missing(), []);
});

test('prepare(): a failed npm leaves node_modules alone and keeps npm\'s words; a half install is never reused', async () => {
  const dir = runnerDir();
  const d = new Deps({ dir, run: tools({ npm: 0 }, { npmFails: true }) });
  await assert.rejects(d.prepareFromDisk(), (e) => /npm ci failed .*not touched/.test(e.message) && e.output === 'npm error code EPERM');
  assert.equal((await d.state()).kind, 'dir');
  // An install without its marker (npm died, or gc got half way) is not reused.
  const st = { npm: 0 };
  const d2 = new Deps({ dir, run: tools(st) });
  install(join(dir, '.deps', `${lockHash(LOCK)}-zzz`));
  const b = await d2.prepareFromDisk();
  assert.equal(b.reused, false);
  assert.equal(st.npm, 1);
});

test('point(): a legacy directory that cannot be renamed throws DepsLocked and changes nothing', async () => {
  const dir = runnerDir();
  let tries = 0;
  const fs = { ...fsp, rename: async () => { tries += 1; const e = new Error('EPERM'); e.code = 'EPERM'; throw e; } };
  const d = new Deps({ dir, run: tools(), fs, renameRetryMs: 1 });
  const b = await d.prepareFromDisk();
  await assert.rejects(d.point(b.path), DepsLocked);
  assert.equal(tries, 5, 'retried: a closed session\'s claude.exe may still be exiting');
  assert.ok(lstatSync(join(dir, 'node_modules')).isDirectory() && !lstatSync(join(dir, 'node_modules')).isSymbolicLink());
  await assert.rejects(d.ensure(), DepsLocked, 'the supervisor reports it and starts the runner on what is there');
});

test('repair(): a legacy directory held by a running claude.exe AND broken (ws gone) is filled in package by package; the held package stays', async () => {
  const dir = runnerDir({ legacy: false });
  install(dir, { skip: ['ws'] });
  const held = join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  // Renaming node_modules itself, or the package the exe runs from, fails: as on NTFS.
  const fs = { ...fsp, rename: async (a, b) => { if (a === join(dir, 'node_modules') || a === held) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; } return fsp.rename(a, b); } };
  const d = new Deps({ dir, run: tools(), fs, renameRetryMs: 1 });
  assert.deepEqual(await d.missing(), ['ws (ERR_MODULE_NOT_FOUND)']);
  const r = await d.repair();
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /in use \(a running claude\.exe\)/);
  assert.match(r.text, /left in place because in use: @anthropic-ai\/claude-agent-sdk \(EPERM\)/);
  assert.match(r.text, /checked: @anthropic-ai\/claude-agent-sdk, ws, zod all import/);
  assert.ok(lstatSync(join(dir, 'node_modules', 'ws')).isSymbolicLink());
  assert.ok(!lstatSync(held).isSymbolicLink());
  // The next restart (supervisor, nothing held) converts it for good.
  const d2 = new Deps({ dir, run: tools() });
  const e = await d2.ensure();
  assert.equal(e.ok, true, e.text);
  assert.equal((await d2.state()).kind, 'link');
});

test('repair(): with nothing held, the legacy directory is replaced by the link outright; on the link layout it relinks to a fresh install', async () => {
  const dir = runnerDir();
  const d = new Deps({ dir, run: tools() });
  const r = await d.repair();
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /moved the old node_modules directory aside/);
  const first = (await d.state()).target;
  await new Promise((res) => setTimeout(res, 5));
  const r2 = await d.repair();
  assert.match(r2.text, /now points at the new install \(was \.deps/);
  assert.notEqual((await d.state()).target, first);
  assert.ok(existsSync(first), 'the old install stays for whatever still runs from it');
});

test('makeRun: a failing npm keeps its last 40 lines on the error (e.output); fit() puts the summary first, under casa\'s 1500', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'casa-npm-'));
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\ni=1; while [ $i -le 60 ]; do echo "npm error line $i" >&2; i=$((i+1)); done\nexit 1\n');
  chmodSync(join(bin, 'npm'), 0o755);
  const run = makeRun({ env: { PATH: `${bin}:/usr/bin:/bin` }, platform: 'linux' });
  const e = await run('npm', ['ci'], { cwd: bin }).catch((x) => x);
  assert.equal(e.output.split('\n').length, 40);
  assert.match(e.output, /^npm error line 21\n[\s\S]*npm error line 60$/);
  const msg = fit('npm ci failed in .deps/x (exit 1); the live node_modules was not touched', e.output.replace(/line/g, 'line '.repeat(8)));
  assert.ok(msg.length <= 1500);
  assert.match(msg, /^npm ci failed in \.deps\/x/);
  assert.match(msg, /60$/);
  assert.equal(tailLines('a\n\nb\nc', 2), 'b\nc');
});

test('CLI: node src/deps.mjs check reports on this checkout, read-only', () => {
  const out = execFileSync(process.execPath, ['src/deps.mjs', 'check'], { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8' });
  assert.match(out, /^\[deps\] ok: @anthropic-ai\/claude-agent-sdk, ws, zod import/);
  assert.ok(RESOLVE.includes('CASA_DEPS'));
});
