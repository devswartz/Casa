/*
 * The git time limits in the runner config: validated at start-up, and read
 * again from the file at each call, so a change needs no restart.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseConfig } from '../src/config.mjs';
import { Runner } from '../src/runner.mjs';

const text = (extra = {}) => JSON.stringify({
  runner: 'test', machine: 'TEST', casa: 'wss://example.invalid/api/v1/claude/runner',
  secretFile: '/dev/null', account: 'personal', tokenFile: '/dev/null',
  projects: [{ name: 'p', path: tmpdir() }], ...extra,
});

test('config: the git limits are optional seconds; a bad one fails loudly', () => {
  assert.equal(parseConfig(text()).worktreeAddTimeoutSeconds, null);
  assert.equal(parseConfig(text({ worktreeAddTimeoutSeconds: 2400 })).worktreeAddTimeoutSeconds, 2400);
  for (const v of ['1800', 0, -1, 3_000_000]) {
    assert.throws(() => parseConfig(text({ gitTimeoutSeconds: v })), /"gitTimeoutSeconds" must be a number of seconds/, String(v));
  }
});

test('runner: a changed config applies at the next call; a broken one keeps the start-up limits and says so once', () => {
  const configPath = join(mkdtempSync(join(tmpdir(), 'casa-git-limits-')), 'config.jsonc');
  writeFileSync(configPath, text({ worktreeAddTimeoutSeconds: 2400 }));
  const logs = [];
  const self = Object.assign(Object.create(Runner.prototype), { c: loadConfig(configPath), o: { configPath, parentEnv: {} }, log: (m) => logs.push(m) });
  const read = () => self.gitTimeouts();
  assert.deepEqual(read(), { git: 600_000, worktreeAdd: 2_400_000 });
  writeFileSync(configPath, text({ worktreeAddTimeoutSeconds: 3600, gitTimeoutSeconds: 900 }));
  assert.deepEqual(read(), { git: 900_000, worktreeAdd: 3_600_000 });
  writeFileSync(configPath, text());
  assert.deepEqual(read(), { git: 600_000, worktreeAdd: 1_800_000 });
  writeFileSync(configPath, '{ not json');
  assert.deepEqual(read(), { git: 600_000, worktreeAdd: 2_400_000 });
  read();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /was not re-read/);
});

test('config and runner: lfs "skip" is per project, read live, and matches the repository that holds it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-lfs-cfg-'));
  const app = join(dir, 'mono', 'app');
  const other = join(dir, 'other');
  const projects = (lfs) => ({ projects: [{ name: 'app', path: app, ...(lfs ? { lfs } : {}) }, { name: 'other', path: other }] });
  assert.deepEqual(parseConfig(text(projects())).lfsSkip, []);
  assert.deepEqual(parseConfig(text(projects('full'))).lfsSkip, []);
  assert.throws(() => parseConfig(text(projects('lazy'))), /"lfs" must be "full" or "skip"/);
  const configPath = join(dir, 'config.jsonc');
  writeFileSync(configPath, text(projects()));
  const self = Object.assign(Object.create(Runner.prototype), { c: loadConfig(configPath), o: { configPath, parentEnv: {} }, log: () => {} });
  assert.equal(self.skipLfs(app), false);
  writeFileSync(configPath, text(projects('skip')));
  assert.equal(self.skipLfs(app), true);
  assert.equal(self.skipLfs(join(dir, 'mono')), true, 'the project is a folder inside the repository');
  assert.equal(self.skipLfs(other), false);
  assert.equal(self.skipLfs(join(app, 'vendored')), false);
});
