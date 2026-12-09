/*
 * The Windows supervisor and its task cannot run on this box, so this checks
 * what can be checked statically: the settings Devon asked for are the ones
 * registered, the restart code agrees with the runner's, and the files are
 * plain ASCII (Windows PowerShell 5.1 reads a BOM-less file as ANSI).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EXIT_UPDATED } from '../src/update.mjs';

const read = (f) => readFileSync(new URL(`../windows/${f}`, import.meta.url), 'utf8');
const sup = read('casa-runner.ps1');
const inst = read('install-task.ps1');
const sw = read('switch-over.ps1');
const boot = read('BOOTSTRAP.md');
const rep = read('repair-node-modules.ps1');

test('windows: the scripts are ASCII', () => {
  for (const [name, s] of [['casa-runner.ps1', sup], ['install-task.ps1', inst], ['switch-over.ps1', sw], ['repair-node-modules.ps1', rep]]) {
    assert.ok(![...s].some((c) => c.charCodeAt(0) > 127), `${name} has a non-ASCII character`);
  }
});

test('windows: the supervisor restarts at once on the runner\'s update exit code, logs under LOCALAPPDATA, rotates, installs when stale', () => {
  assert.match(sup, new RegExp(`\\$ExitUpdated = ${EXIT_UPDATED}\\b`));
  assert.match(sup, /Join-Path \$env:LOCALAPPDATA 'casa-runner'/);
  assert.match(sup, /function Invoke-Rotate/);
  // Never npm inside the live node_modules (2026-12-09): src/deps.mjs builds beside it and repoints the junction.
  assert.match(sup, /& \$Node \(Join-Path \$RunnerDir 'src\\deps\.mjs'\) ensure/);
  assert.ok(!/& \$Npm|npm\.cmd'\)|\bci --omit=dev --no-audit/.test(sup), 'no in-place npm ci left in the supervisor');
  assert.match(sup, /Local\\casa-runner-supervisor/, 'one supervisor per session');
  assert.match(sup, /while \(\$true\)/);
});

test('windows: stopping the task stops the runner (the supervisor watches the conhost it runs under)', () => {
  // Stop-ScheduledTask ends only the headless conhost; powershell and node lived on (Work PC 2026-12-04).
  assert.match(sup, /\$hp\.ProcessName -eq 'conhost'/);
  assert.match(sup, /\$h\.StartTime -eq \$HostStart/, 'a reused pid is not mistaken for the host');
  assert.match(sup, /ParentProcessId -eq \$SupPid -and \$_\.CommandLine -match 'main\\.mjs'/, 'only its own node');
  assert.match(sup, /Stop-Process -Id \$SupPid -Force/);
  assert.match(sup, /AddArgument\(\$hostPid\)\.AddArgument\(\$hostStart\)/);
});

test('windows: the task is hidden, at logon, the user\'s own rights (never SYSTEM), no time limit, restarts on failure', () => {
  assert.match(inst, /New-ScheduledTaskTrigger -AtLogOn -User \$user/);
  assert.match(inst, /-LogonType Interactive -RunLevel Limited/);
  assert.match(inst, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
  assert.match(inst, /-RestartCount 999 -RestartInterval/);
  assert.match(inst, /-Hidden\b/);
  assert.match(inst, /-WindowStyle Hidden/);
  // Its own headless console: a plain powershell is handed to Windows Terminal,
  // and closing that Terminal window killed the supervisor (Work PC 2026-12-04).
  assert.match(inst, /System32\\conhost\.exe/);
  assert.match(inst, /'--headless powershell\.exe /);
  assert.match(inst, /-Execute \$conhost /);
  assert.match(inst, /-MultipleInstances IgnoreNew/);
  assert.match(inst, /IsSystem/);
  assert.doesNotMatch(inst, /-UserId ['"]?(NT AUTHORITY\\)?SYSTEM/i);
  assert.match(inst, /Register-ScheduledTask -TaskName \$TaskName[^\n]*`\r?\n[^\n]*-Force/, 're-registers');
  assert.match(inst, /Disable-ScheduledTask/, 'an old running task is disabled, not ended');
  assert.doesNotMatch(inst, /Stop-ScheduledTask/, 'installing never stops the runner it runs on');
});

test('windows: BOOTSTRAP is pull, dependencies (deferred to the supervisor), install-task, then a detached restart, in that order', () => {
  const at = (re) => { const i = boot.search(re); assert.ok(i >= 0, String(re)); return i; };
  const order = [at(/## 1\. Pull/), at(/## 2\. Dependencies/), at(/## 3\. Install/), at(/## 4\. Restart/)];
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(boot, /git -C \$Repo merge --ff-only origin\/main/);
  assert.match(boot, /install-task\.ps1" -Config \$Config/);
  assert.match(boot, /switch-over\.ps1" -Schedule/);
  assert.match(sw, /New-ScheduledTaskTrigger -Once/, 'the restart runs from its own scheduled task, outside the session');
  assert.match(sw, /Enable-ScheduledTask/, 'and puts the old task back if the supervisor never came up');
});

test('windows scripts never read a task action property that may not exist (strict mode throws; the Work PC has COM-handler actions)', async () => {
  const { readFileSync } = await import('node:fs');
  for (const name of ['install-task.ps1', 'switch-over.ps1']) {
    const src = readFileSync(new URL(`../windows/${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\$_\.(Execute|Arguments|WorkingDirectory)\b/, `${name} reads an action property directly`);
    assert.match(src, /function Get-ActionText\(\$a\)[^]*PSObject\.Properties\[\$_\]/, `${name} has the safe reader`);
  }
});

test('link: a 4009 close (casa says another instance is connected) backs off for 5 minutes, not 1 s', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/link.mjs', import.meta.url), 'utf8');
  assert.match(src, /code === 4009[^]*this\.backoff = 300_000/);
  assert.match(src, /this\.backoff = code === 4009 \? 300_000 :/);
});

test('windows: the supervisor tells the runner where runner.log is, for its crash handlers', () => {
  assert.match(sup, /\$env:CASA_RUNNER_LOG = \$Log/);
});

test('windows: repair-node-modules.ps1 runs deps.mjs repair from the runner dir, lists the claude.exe holding node_modules, stops nothing', () => {
  assert.match(rep, /& \$Node \(Join-Path \$RunnerDir 'src\\deps\.mjs'\) repair/);
  assert.match(rep, /Name = 'claude\.exe'/);
  assert.ok(!/Stop-Process/.test(rep), 'it never stops a session');
  assert.match(rep, /exit \$code/);
});

test('windows: a non-zero exit is recorded with the stderr tail and whether node logged its own exit', () => {
  // Work PC 2026-12-08: "exited 1 after 5612s" with nothing before it.
  assert.match(sup, /& \$Node \$Entry --config \$Config 2>&1 \| ForEach-Object \{ Write-Out \$_ -Tail \}/);
  assert.match(sup, /if \(\$code -ne 0\) \{ Write-ExitRecord \$code \}/);
  assert.match(sup, /'\\\[runner\\\] process exit: code'/, 'matches the line src/crash.mjs writes');
  assert.match(sup, /did NOT log its own exit/);
  // A write that meets another writer is retried, not dropped (main loop and heartbeat).
  assert.equal(sup.match(/-ErrorAction Stop; break \} catch \{ Start-Sleep -Milliseconds/g)?.length, 2);
});
