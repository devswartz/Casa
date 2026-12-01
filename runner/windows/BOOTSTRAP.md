# Work PC: the first update, by hand (once)

The Work PC's runner predates `update1`, so casa's **Update** button cannot
reach it yet (the Machines section says "update it once by hand"). This
procedure moves it to the new code AND onto the supervised task
(`casa-runner.ps1`, registered by `install-task.ps1`). After that, every
update is the button.

It is written to be run **from a casa session on the Work PC itself** (a
session running on the very runner being replaced), and also works from a
plain PowerShell window. Every step can be run again safely. Steps 0–3 stop
nothing. Step 4 is the only one that restarts anything, and it does that
from a separate scheduled task, so this session ending does not interrupt it.

Run the blocks in **Windows PowerShell** (`powershell.exe`). Each block sets
the variables it needs, because each may run in a fresh PowerShell. From a Claude
session's Bash tool, run each block as
`powershell -NoProfile -ExecutionPolicy Bypass -Command "& { ... }"`, or write
it to a `.ps1` file and `-File` it.

## Why `npm ci` is not run by hand here

This session's own Claude Code binary lives in
`C:\casa-runner\runner\node_modules\@anthropic-ai\claude-agent-sdk-win32-x64`.
Windows will not delete a running `.exe`, so `npm ci` from inside this session
would fail halfway, leaving `node_modules` half-deleted under the live
runner. Instead, step 2 marks the install as stale, and the supervisor runs
`npm ci --omit=dev` in step 4. It does that **after** it has stopped the old
runner, so nothing holds those files any more.

## 0. Facts (read-only)

```powershell
$Repo = 'C:\casa-runner'
# The running runner and its --config: you need that path in step 3.
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -match 'main\.mjs' } | Format-List ProcessId, CommandLine
# The task that starts it today.
Get-ScheduledTask | Where-Object { @($_.Actions | Where-Object { ('{0} {1}' -f $_.PSObject.Properties['Execute'].Value, $_.PSObject.Properties['Arguments'].Value) -match 'casa-runner|main\.mjs' }).Count } | Format-Table TaskPath, TaskName, State
git -C $Repo log -1 --oneline
# STOP if MachinePolicy or UserPolicy says AllSigned or Restricted: a Group
# Policy overrides -ExecutionPolicy Bypass and the supervisor would never run.
# (step 4's switch-over would then put the old task back by itself.)
Get-ExecutionPolicy -List
```

Set the config path from the `--config` in that command line (full path):

```powershell
$Config = 'C:\Users\Devon\.config\casa-runner\config.jsonc'   # <- the real one from above
Test-Path -LiteralPath $Config                                 # must be True
```

## 1. Pull

```powershell
$Repo = 'C:\casa-runner'
if (git -C $Repo status --porcelain --untracked-files=no) { throw "$Repo has local changes: stop, and report them to casa's owner" }
if ((git -C $Repo rev-parse --abbrev-ref HEAD) -ne 'main') { throw "$Repo is not on main" }
git -C $Repo fetch origin main
git -C $Repo merge --ff-only origin/main
if ($LASTEXITCODE) { throw 'origin/main is not a fast-forward of this checkout' }
git -C $Repo log -1 --oneline
node --check "$Repo\runner\src\main.mjs"; if ($LASTEXITCODE) { throw 'the new entry point does not parse' }
Test-Path "$Repo\runner\windows\casa-runner.ps1", "$Repo\runner\windows\install-task.ps1", "$Repo\runner\windows\switch-over.ps1"   # True True True
```

A second run prints "Already up to date". The old runner keeps running the old
code from memory throughout.

## 2. npm ci (deferred to the supervisor)

```powershell
$Repo = 'C:\casa-runner'
# Mark the install stale so the supervisor runs `npm ci --omit=dev` before it
# starts the new runner, whether or not package-lock.json changed. Removing
# npm's hidden lockfile does not disturb the running runner.
Remove-Item -Force -ErrorAction SilentlyContinue "$Repo\runner\node_modules\.package-lock.json"
```

## 3. Install the supervisor task

```powershell
$Repo = 'C:\casa-runner'
$Config = 'C:\Users\Devon\.config\casa-runner\config.jsonc'   # <- the real path from step 0
powershell -NoProfile -ExecutionPolicy Bypass -File "$Repo\runner\windows\install-task.ps1" -Config $Config
```

Expect `registered 'casa-runner-supervisor': user <DOMAIN\Devon>, logon
Interactive, run level Limited, time limit PT0S, restart 999x every PT1M,
hidden True`. The old task is then reported as **DISABLED (not stopped)**:
the old runner, and this session, keep running. Nothing has restarted yet.
Running it again simply re-registers the same task.

## 4. Restart: the last step (this session ends)

Write anything you want to report BEFORE this. Your session runs on the old
runner, which is stopped about 20 seconds after this command.

```powershell
$Repo = 'C:\casa-runner'
powershell -NoProfile -ExecutionPolicy Bypass -File "$Repo\runner\windows\switch-over.ps1" -Schedule
```

That only registers a one-shot task, `casa-runner-switch-over`, and returns.
About 20 seconds later Task Scheduler runs it **in its own process tree**,
outside this session. It:

1. starts `casa-runner-supervisor`, whose supervisor stops the old runner
   (this session then shows as *lost* in casa; resume it later if needed),
   runs `npm ci --omit=dev`, and starts the new runner;
2. two minutes later, checks that the supervisor is running. If it is not
   (a policy, a missing node), it disables the new task and re-enables and
   starts the old one, so the PC is not left without a runner;
3. deletes its own one-shot task.

Running step 4 again is harmless. If the supervisor already runs,
`Start-ScheduledTask` is ignored (`MultipleInstances IgnoreNew`).

## 5. Check (from casa, no PC needed)

The Usage page's **Machines** section: Work PC online, its runner on the new
commit ("up to date"), and an **Update** button. On the PC, if needed:

```powershell
Get-Content "$env:LOCALAPPDATA\casa-runner\switch-over.log"
Get-Content "$env:LOCALAPPDATA\casa-runner\runner.log" -Tail 40
Get-ScheduledTask -TaskName casa-runner-supervisor | Format-List TaskName, State
```

## 6. Later: remove the old task

```powershell
$Config = 'C:\Users\Devon\.config\casa-runner\config.jsonc'   # <- the same path as step 3
powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\casa-runner\runner\windows\install-task.ps1' -Config $Config
```

The old task is no longer running, so this time it is removed rather than
disabled.
