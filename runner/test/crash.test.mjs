import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { installCrashHandlers, formatCrash, lastGasp, memoryLine } from '../src/crash.mjs';

test('crash: formatCrash carries the stack, or says the value was not an Error', () => {
  const e = new Error('boom');
  assert.match(formatCrash('uncaughtException', e), /FATAL uncaughtException: Error: boom\n\s+at /);
  assert.match(formatCrash('unhandledRejection', 'x'), /non-Error value: x/);
  assert.match(formatCrash('unhandledRejection', undefined), /non-Error value: undefined/);
});

test('crash: handlers log the stack to the file (stderr only without one), then exit 1 (once logged)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crash-'));
  const logFile = join(dir, 'runner.log');
  const proc = Object.assign(new EventEmitter(), { codes: [], exit(c) { this.codes.push(c); } });
  const err = [];
  installCrashHandlers({ proc, logFile, stderr: (s) => err.push(s), memoryEveryMs: false });
  proc.emit('unhandledRejection', new Error('reconnect blew up'));
  assert.deepEqual(proc.codes, [1]);
  assert.match(readFileSync(logFile, 'utf8'), /FATAL unhandledRejection: Error: reconnect blew up\n\s+at /);
  assert.equal(err.join(''), '', 'not doubled: on Windows the supervisor copies stderr into the same file');
  proc.emit('uncaughtException', new Error('second'));
  assert.deepEqual(proc.codes, [1, 1]);
  assert.doesNotMatch(readFileSync(logFile, 'utf8'), /second/, 'only the first fault is logged');
  proc.emit('exit', 1);
  assert.match(readFileSync(logFile, 'utf8'), /\[runner\] process exit: code 1 \(after unhandledRejection\)/);
  // No log file: stderr.
  const p2 = Object.assign(new EventEmitter(), { exit() {} });
  const e2 = [];
  installCrashHandlers({ proc: p2, logFile: '', stderr: (s) => e2.push(s), memoryEveryMs: false });
  p2.emit('uncaughtException', new Error('to stderr'));
  assert.match(e2.join(''), /FATAL uncaughtException: Error: to stderr/);
});

test('crash: an unwritable log falls back to stderr', () => {
  const err = [];
  assert.equal(lastGasp('x line', { logFile: join(mkdtempSync(join(tmpdir(), 'crash-')), 'no', 'such', 'dir.log'), stderr: (s) => err.push(s), tries: 2 }), 'stderr');
  assert.deepEqual(err, ['x line\n']);
});

test('crash: warnings are counted into the memory line; a closed stdout does not throw', () => {
  const stdout = new EventEmitter();
  const proc = Object.assign(new EventEmitter(), { exit() {}, stdout });
  const dir = mkdtempSync(join(tmpdir(), 'crash-'));
  const logFile = join(dir, 'runner.log');
  const { warnings } = installCrashHandlers({ proc, logFile, memoryEveryMs: false });
  const w = Object.assign(new Error('11 listeners'), { name: 'MaxListenersExceededWarning' });
  proc.emit('warning', w); proc.emit('warning', w);
  assert.equal(warnings.get('MaxListenersExceededWarning'), 2);
  assert.match(memoryLine({ warnings }), /^memory: rss \d+ MB, heap \d+ MB of \d+ MB \(limit \d+ MB, \d+%\), external \d+ MB; up \d+ s; warnings: MaxListenersExceededWarning x2$/);
  stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  assert.equal(readFileSync(logFile, 'utf8').match(/stdout failed \(EPIPE\)/g).length, 1, 'noted once');
});

test('crash: a deliberate process.exit in a real process leaves "process exit: code N" in the log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crash-'));
  const logFile = join(dir, 'runner.log');
  const mod = new URL('../src/early.mjs', import.meta.url).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(mod)}; process.exit(64)`], { env: { ...process.env, CASA_RUNNER_LOG: logFile }, encoding: 'utf8' });
  assert.equal(r.status, 64);
  assert.match(readFileSync(logFile, 'utf8'), /\[runner\] process exit: code 64 \(pid \d+\)/);
});

for (const [kind, code] of [['uncaughtException', 'setTimeout(() => { throw new Error("late throw"); }, 10)'], ['unhandledRejection', 'Promise.reject(new Error("late reject"))']]) {
  test(`crash: a real process with ${kind} writes the stack to the log and exits 1`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'crash-'));
    const logFile = join(dir, 'runner.log');
    const mod = new URL('../src/crash.mjs', import.meta.url).href;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { installCrashHandlers } from ${JSON.stringify(mod)}; installCrashHandlers(); ${code}`], { env: { ...process.env, CASA_RUNNER_LOG: logFile }, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(readFileSync(logFile, 'utf8'), new RegExp(`FATAL ${kind}: Error: late (throw|reject)\\n\\s+at `));
    assert.match(readFileSync(logFile, 'utf8'), new RegExp(`process exit: code 1 \\(after ${kind}\\)`));
  });
}

test('crash: a process killed from outside leaves NO exit line (what the supervisor reports as "ended from outside")', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crash-'));
  const logFile = join(dir, 'runner.log');
  const mod = new URL('../src/early.mjs', import.meta.url).href;
  const { spawn } = await import('node:child_process');
  const c = spawn(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(mod)}; console.log('up'); setInterval(() => {}, 1000)`], { env: { ...process.env, CASA_RUNNER_LOG: logFile } });
  await new Promise((r) => c.stdout.once('data', r));
  c.kill('SIGKILL');
  await new Promise((r) => c.once('exit', r));
  let body = '';
  try { body = readFileSync(logFile, 'utf8'); } catch { /* never written */ }
  assert.doesNotMatch(body, /process exit/);
});
