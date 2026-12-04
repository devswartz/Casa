# Install the PERSONAL Claude token on the Work PC runner

Goal: the casa runner `workpc` can run workers on Devon's **personal** Claude
account as well as the **work** one, so Auto routing can use whichever has the
most room left (`runner/README.md` "Several accounts").

State when this was written (2026-12-04): `workpc` is **online** (Work PC,
runner 0.1.0, code `5d1330a`). It reports two accounts: `work` (default, token
ok) and `personal` (**token missing**). The personal token has not been
installed yet.

If `workpc` is **offline** when you start, that is fine: install the file and
config (steps 1-4). Nothing is lost; the runner reads them when the PC wakes /
the supervisor starts it again. Do not try to start it around endpoint
security: if the PC's security keeps killing the runner, that is a block to
report, not to work around.

Steps marked **[Devon]** are credential steps: only Devon does them. Nobody
else and no agent copies the token anywhere.

## Where the token is

Vaultwarden (https://vault.devswartz.com), Homelab collection, item
**Claude setup-token (PERSONAL account) for casa runners** (a secure note).
**The note text is the token** (starts `sk-ant-oat01-`). The item's custom
field "Use" repeats the install path below.

## Steps

1. **[Devon] Get the token onto the clipboard.** On the Work PC open the web
   vault, open the item above, click copy on the note text. (Do not paste it
   into chat, a ticket or a command line that is logged.)
2. **[Devon] Save it as a file** (PowerShell, as Devon, not elevated). This
   reads the clipboard, so the token never appears on screen or in history:

   ```powershell
   $d = "$env:USERPROFILE\.config\casa-runner"
   $t = (Get-Clipboard -Raw).Trim()
   if ($t -notmatch '^sk-ant-oat') { throw 'clipboard does not hold an sk-ant-oat token' }
   [IO.File]::WriteAllText("$d\token-personal", $t)      # no trailing newline
   icacls "$d\token-personal" /inheritance:r /grant:r "$env:USERNAME`:F" | Out-Null
   Set-Clipboard -Value ' '                                # clear the clipboard
   Get-Item "$d\token-personal" | Select-Object FullName, Length
   ```

   Length should be about 108. (`$env:USERPROFILE` is `C:\Users\Devon`.) The
   runner also accepts a `CLAUDE_CODE_OAUTH_TOKEN=...` line, but a bare token is
   what the vault item says. Never put an API key (`sk-ant-api...`) in it: the
   runner refuses that.
3. **Check the runner's config names it.** Open
   `C:\Users\Devon\.config\casa-runner\config.jsonc`. Under `accounts` it needs
   both entries (the default `account` stays `work`):

   ```jsonc
   "account": "work",
   "accounts": [
     { "name": "work",     "tokenFile": "C:\\Users\\Devon\\.config\\casa-runner\\token" },
     { "name": "personal", "tokenFile": "C:\\Users\\Devon\\.config\\casa-runner\\token-personal" }
   ],
   ```

   Keep the existing `work` tokenFile line as it is; only add `personal`.
   casa already lists a `personal` account for `workpc`, so the entry is
   probably there already. If it is, you are **done with config**.
4. **Pick it up.** Token files are re-read at the start of every session, so if
   step 3 needed no edit, **no restart is needed**: skip to step 5. Only if you
   had to *add* the account entry (config is read at runner start) restart the
   runner, and only when no turn is running (check Claude page; a restart
   closes idle sessions, they can be resumed):

   ```powershell
   Stop-ScheduledTask casa-runner-supervisor; Start-ScheduledTask casa-runner-supervisor
   Get-Content $env:LOCALAPPDATA\casa-runner\runner.log -Tail 30
   ```

   Look for `preflight ok` and `connected to casa as workpc`. casa's
   **Update** button also restarts it gently (it waits for busy turns and never
   interrupts one), but it only does anything if the runner is behind casa.
   If the account was newly added to the config, casa's `CASA_CLAUDE_RUNNERS`
   entry for `workpc` must list both accounts (`workpc:work+personal:<hash>`)
   before the restart; ask the Casa manager to check.
5. **Verify in casa.** Usage page, **Machines** section, **Work PC** card:
   it should list `work` (default) and `personal`, both with **token ok** (no
   "token missing"), and the personal account should show its own 5-hour and
   7-day usage within a few minutes (a tiny probe turn fetches it). If it shows
   a fault such as `account mismatch` or "same token as work", the file holds
   the wrong token: redo steps 1-2.
6. **Confirm with a test worker.** Ask the Casa manager to start a throwaway
   worker on `workpc` pinned to `personal` (machine popover, "new workers" →
   personal). Its card shows `personal: pinned by Devon...`. Set the choice
   back to **Auto** afterwards.

## Fallback: the Work PC cannot reach Vaultwarden

Corporate network or proxy may block `vault.devswartz.com`.

- Use the phone: open the vault in the phone's Bitwarden app, copy the note,
  and send it to the PC through a channel Devon trusts (e.g. a password manager
  that syncs to the PC, or type it by hand into step 2 with
  `$t = Read-Host 'token' -AsSecureString` converted as below). Do not email or
  chat it.
- Or mint a fresh personal token on the PC itself: sign in to the **personal**
  account in a browser, run `claude setup-token` there, and write what it
  prints with the same file commands (replace the `Get-Clipboard` line with
  `$t = Read-Host 'paste token'`). Then CT105's copy and the vault item are
  different tokens of the same account, which is fine.

Either way the token file stays on the PC only; casa never receives a token.
