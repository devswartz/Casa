import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { installCrashHandlers, formatCrash } from '../src/crash.mjs';

test('crash: formatCrash carries the stack, or says the value was not an Error', () => {
  const e = new Error('boom');
  assert.match(formatCrash('uncaughtException', e), /FATAL uncaughtException: Error: boom\n\s+at /);
  assert.match(formatCrash('unhandledRejection', 'x'), /non-Error value: x/);
  assert.match(formatCrash('unhandledRejection', undefined), /non-Error value: undefined/);
});

test('crash: handlers log to stderr and the file, then exit 1 (once logged)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crash-'));
  const logFile = join(dir, 'runner.log');
  const proc = Object.assign(new EventEmitter(), { codes: [], exit(c) { this.codes.push(c); } });
  const err = [];
  installCrashHandlers({ proc, logFile, stderr: (s) => err.push(s) });
  proc.emit('unhandledRejection', new Error('reconnect blew up'));
  assert.deepEqual(proc.codes, [1]);
  assert.match(readFileSync(logFile, 'utf8'), /FATAL unhandledRejection: Error: reconnect blew up\n\s+at /);
  assert.match(err.join(''), /reconnect blew up/);
  proc.emit('uncaughtException', new Error('second'));
  assert.deepEqual(proc.codes, [1, 1]);
  assert.doesNotMatch(readFileSync(logFile, 'utf8'), /second/, 'only the first fault is logged');
});

for (const [kind, code] of [['uncaughtException', 'setTimeout(() => { throw new Error("late throw"); }, 10)'], ['unhandledRejection', 'Promise.reject(new Error("late reject"))']]) {
  test(`crash: a real process with ${kind} writes the stack to the log and exits 1`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'crash-'));
    const logFile = join(dir, 'runner.log');
    const mod = new URL('../src/crash.mjs', import.meta.url).href;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { installCrashHandlers } from ${JSON.stringify(mod)}; installCrashHandlers(); ${code}`], { env: { ...process.env, CASA_RUNNER_LOG: logFile }, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(readFileSync(logFile, 'utf8'), new RegExp(`FATAL ${kind}: Error: late (throw|reject)\\n\\s+at `));
  });
}
