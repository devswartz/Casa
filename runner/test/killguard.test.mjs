import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, makeKillGuard, ancestorPids, protectedName } from '../src/killguard.mjs';

const PIDS = [4242, 4100, 1];   // runner, supervisor, init
const bad = (c) => assert.ok(judge(c, PIDS), `should deny: ${c}`);
const ok = (c) => assert.equal(judge(c, PIDS), null, `should allow: ${c}`);

test('taskkill by image name is denied in every spelling', () => {
  for (const c of [
    'taskkill //F //IM node.exe', 'taskkill /F /IM node.exe', 'TASKKILL /f /im NODE.EXE', 'taskkill -F -IM node',
    'taskkill /IM claude.exe /F', 'taskkill /F /IM "node.exe" /T', 'taskkill.exe /F /IM node.exe',
    'cmd /c taskkill /F /IM node.exe', 'cmd.exe //c "taskkill //F //IM node.exe"', 'taskkill /F /IM *',
    'cd x && taskkill //F //IM node.exe', 'echo hi; taskkill /F /IM node.exe',
    'powershell -Command "taskkill /F /IM node.exe"', 'bash -c "taskkill //F //IM node.exe"',
    'taskkill /F /FI "IMAGENAME eq node.exe"',
  ]) bad(c);
});

test('PowerShell / unix kills by name are denied', () => {
  for (const c of [
    'Stop-Process -Name node -Force', 'Stop-Process -Name "node*"', 'stop-process -name node,claude', 'Stop-Process -Name @("node")',
    'Get-Process node | Stop-Process -Force', 'Get-Process -Name node* | Stop-Process', 'gps node | spps',
    'Get-Process | Where-Object { $_.Name -like "node*" } | Stop-Process',
    'Stop-Process -Id (Get-Process node).Id',
    'pkill node', 'pkill -9 node', 'pkill -f node', 'pkill -f "claude --resume"', 'pkill -f "node.*vite"', 'killall node', 'killall -9 claude',
    'sudo pkill node', 'npx kill-port 3000', 'npx -y kill-port 3000 4000', 'kill-port 3000', 'fuser -k 3000/tcp',
    'ps aux | grep node | awk \'{print $2}\' | xargs kill -9', 'kill $(pgrep node)', 'kill -9 `pgrep -f node`',
    'wmic process where name="node.exe" delete',
  ]) bad(c);
});

test('killing the runner itself or its ancestors is denied by pid', () => {
  for (const c of ['kill 4242', 'kill -9 4242', 'kill -TERM 4100', 'kill 1 2 4242', 'taskkill /PID 4242 /F', 'taskkill //F //PID 4100 //T',
    'Stop-Process -Id 4242 -Force', 'kill -9 -1', 'kill 0']) bad(c);
});

test('a specific other pid stays allowed', () => {
  for (const c of ['kill 1234', 'kill -9 1234', 'kill -TERM 5555 6666', 'taskkill /PID 1234 /F', 'taskkill //F //PID 1234', 'Stop-Process -Id 1234 -Force',
    'kill $(lsof -ti :3000)', 'taskkill /F /IM chrome.exe', 'Stop-Process -Name notepad', 'pkill vite', 'killall chrome', 'pkill -f vite']) ok(c);
});

test('no false positives on text that merely mentions a kill', () => {
  for (const c of [
    'git commit -m "taskkill note"', 'git commit -m "never run taskkill /F /IM node.exe"', 'grep -rn "taskkill /IM node.exe" docs',
    'rg pkill src', 'echo "pkill node"', 'cat taskkill.txt', 'ls', 'npm test', 'node server.js', 'ps aux | grep node', 'pgrep -fl node',
    'tasklist | findstr node', 'netstat -ano | findstr :3000', 'Get-Process node', 'Get-NetTCPConnection -LocalPort 3000',
    'git log --grep="kill node"', "printf '%s' 'killall node'", 'FOO=taskkill echo ok', 'ssh box ls', 'sed -i s/kill/KILL/ f',
  ]) ok(c);
});

test('encoded PowerShell is looked into', () => {
  const enc = Buffer.from('Stop-Process -Name node -Force', 'utf16le').toString('base64');
  bad(`powershell -NoProfile -EncodedCommand ${enc}`);
});

test('protectedName', () => {
  assert.ok(protectedName('node') && protectedName('Node.EXE') && protectedName('C:\\Program Files\\nodejs\\node.exe') && protectedName('claude*') && protectedName('*'));
  assert.ok(!protectedName('chrome') && !protectedName('vite') && !protectedName(''));
});

test('the hook: denies Bash and PowerShell, logs it, ignores other tools and plain commands', async () => {
  const log = [];
  const g = makeKillGuard({ log: (m) => log.push(m), pids: PIDS });
  const call = (tool_name, command) => g({ tool_name, tool_input: { command } });
  const r = await call('Bash', 'taskkill //F //IM node.exe');
  assert.equal(r.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(r.hookSpecificOutput.hookEventName, 'PreToolUse');
  const why = r.hookSpecificOutput.permissionDecisionReason;
  assert.match(why, /kill the casa runner and every/i);
  assert.match(why, /specific PID/);
  assert.match(why, /Get-NetTCPConnection -LocalPort N/);
  assert.match(why, /netstat -ano/);
  assert.equal((await call('PowerShell', 'Get-Process node | Stop-Process')).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(log.length, 2);
  assert.match(log[0], /killguard: denied Bash: taskkill/);
  assert.deepEqual(await call('Bash', 'git status'), { continue: true });
  assert.deepEqual(await call('Edit', 'taskkill /IM node.exe'), { continue: true });
  assert.deepEqual(await g({ tool_name: 'Bash', tool_input: {} }), { continue: true });
  assert.equal(log.length, 2);
});

test('ancestorPids starts with this process and its parent', async () => {
  const p = await ancestorPids();
  assert.equal(p[0], process.pid);
  assert.equal(p[1], process.ppid);
  assert.ok(new Set(p).size === p.length);
  // the default guard protects the real runner pid
  assert.ok(judge(`kill ${process.pid}`));
});
