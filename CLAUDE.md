# Casa — project notes for the Casa manager

casa is Devon's home app: web UI at **home.devswartz.com**, the **CasaHub** iOS
app (iPhone + iPad shell), and a Claude page that runs manager/worker agents on
several machines. Repo: github.com/devswartz/Casa (public). Live on **CT117**
(192.168.12.151) at `/opt/casa`, a git checkout. Dev checkout on CT105:
`/home/agent/casa`.

Movies & TV, Audiobooks etc. are **tasks inside this project**, not the project
(see Tasks below).

## Who works here: one owning manager

casa has exactly ONE owning agent: the Casa manager (Devon's rule: all work goes
through one agent that manages changes and merges them). Others route casa
requests to it instead of editing the tree.

- **The manager does no hands-on work.** It delegates to workers, each on its
  own branch in its own worktree (`.claude/worktrees/<name>`), then reviews,
  merges, deploys and updates runners.
- Workers never push main, never deploy, never talk to Devon (questions go to
  the manager). Devon talks only to the manager.
- Before touching a shared checkout assume another session is in it: check
  `git status`, `git ls-files --others --exclude-standard`, `git log main..<br>`,
  `git worktree list`. Never move another session's branch ref.
- Skill `casa-work` (`~/.claude/skills/casa-work/SKILL.md`) holds the history
  behind these rules.

## Test

```
npm run build && timeout 600 npm test      # casa
cd runner && timeout 600 npm test          # runner
```
Always `timeout`. Check the passed count is what it should be, not merely 0 failed.
Browser tests FAIL without playwright's Chromium, and the failure names the
install command (`test/browser.mjs`; CT105 takes playwright from
`/home/agent/x32-simulator`). `CASA_BROWSER_TESTS=skip` skips them on purpose;
the image build (no `.git`) skips them.
Merge to main only from a reviewed branch: `git rebase origin/main && git push origin <br>:main`.

## Deploy (PULL, one at a time)

```
ssh root@192.168.12.151 'bash /opt/casa/scripts/deploy.sh'
```
- `/opt/casa` pulls from GitHub. **Never `tar`/`scp`/`rsync` into it**: that
  silently reverted a week of Money work. The script refuses on a dirty tree.
- After a healthy deploy it runs `docker builder prune -f` and prints the free
  disk, warning below 6 GB.
- Serialise: one deploy at a time; wait for it to finish and verify the site
  before the next.
- Config and secrets live ONLY on the box: `.env`, `.env.demo`, `.env.idp`,
  `config/*.yaml`, `secrets/`, `data/` are gitignored; `/opt/casa` is the source
  of truth. Never commit or print secrets/keys/session cookies.

## Runners

Runners (ct105, workpc, homepc) host Claude sessions. After `runner/` changes
update them gently, never with force over a live turn:
`bash /home/agent/casa-work-jobs/casa-api.sh POST /api/v1/claude/runners/<ct105|workpc|homepc>/update '{}'`
For a busy machine use **pause then update** (the card's "Update when idle"):
`POST /api/v1/claude/runners/<r>/pause {"update":true,"minutes":10}`: every
session mid-turn is told to commit and end its turn; nothing is refused; it
updates the first moment nothing is mid-turn or at the deadline, stopping what
still runs at a safe point and resuming it after the restart ("runner updated;
resumed", not counted against the crash cap). `{"on":false}` cancels. The strict
`/drain {"update":true}` (refuses new sessions/workers, waits with no deadline,
never interrupts) is still there as "Drain (strict)". ct105's runner hosts the
manager's own session (idle sessions close; it resumes on the next message).
Offline/asleep runners update when they return. Disk: below the gate (20 GB) only `start_worker {"purpose":"cleanup"}` starts (no worktree/branch, unmergeable, down to 2 GB); the janitor reaps clean merged worktrees hourly, never dirty/unmerged ones; Devon is pushed once per trip at ~30 GB and at the gate (runner README "Disk hygiene"). Live team limits per project:
`PATCH /api/v1/claude/runners/<r>/projects/<p>/limits {"selfMax":8}` (null
drops a value; kept in `project-limits.json`, never config.jsonc). Worker cap
is TIERED (2026-12-22): the standard is 10 (`maxWorkers` 10 normal size, not
enforced; `selfMax` 10 what a manager uses unasked); above 10 the top manager
calls `request_more_workers {want:15|20, why}`, which asks Devon on his phone
(Approve 15 or 20, for 4 h or 24 h, or Deny) and, if approved, raises that
project's cap for that long, then it reverts by itself. 20 is the most. Only
Devon's answer sets it; agents' PATCH above 10 is refused (403 needs_devon); `{"approved":null}` ends one early
(runner README "Tiered worker cap"). Per-worker budget:
default 240 min / 12M units, at most 24 h / 100M units (`start_worker` `budget`;
a manager raises it with `message_worker`). `git worktree add`
gets 30 min (`worktreeAddTimeoutSeconds` in the runner config); every other git
command for worktrees and merges gets 10 (`gitTimeoutSeconds`; runner README
"Git time limits"). A runner's
dependencies live in `runner/.deps/<lockhash>-<id>/`; `runner/node_modules` is
a junction/symlink to the current one (`node src/deps.mjs ensure|repair|check`;
runner README "Dependencies").
New projects need no restart: the Claude page's Projects → New project, or
`POST /api/v1/claude/runners/<runner>/projects {"name","path"}` (runner
README "Adding a project live"). Never hand-edit a runner's config.jsonc for it. Agent API calls carry
`{"from":"agent","as":"<name>"}`. Account policy: there is NO default account
on any PC; every new session is picked by one rule that knows no account by name, only whether it has a 5-hour window (2026-12-28; work has one, stavro and personal do not and are treated the same). Hard gates: 5h < 92 % (workers prefer < 85 %), week < 97 %, 99.5 % within 12 h of reset, +1.5 % 5h per session started in the last 5 min. Then: a 5h window heading for 90 % goes last (spill before a cut-off); a week resetting within 24 h with more than 2 % unused goes first; then the account with a 5h window (work), unless its week is more than 5 % ahead of its pace; the rest by unused week per hour left, running sessions counted, so stavro and personal share evenly. Usage alert: ONE push from casa, only when all accounts TOGETHER are short (none has room, or the last 72 h's demand outruns what is left within 3 days), held 10 min, at most every 12 h; one full account never pushes; accounts that cannot be counted are named on the pace card. Runners send no alerts of their own: deploy casa before updating them. Weekly allowances are measured by casa from every machine's use (`src/allowance.ts`; fallback 1, or 2 without a 5h window; override `CASA_CLAUDE_ALLOWANCE` in casa's `.env`); what a runner sends is ignored. Simulator: runner/scripts/account-sim.mjs. Stale accounts probed first; unknown only when nothing
known has room (least recently used, then alphabetical); none left: a worker is
refused with reasons; phone and manager sessions start on the first to reset. Env `CASA_ACCOUNT_*` on the runner tunes it. Managers' own
sessions stay sticky. An account with no token on a PC is simply unavailable there. `/runners/<r>/worker-account {"mode":"auto"}` (or an
account name = Devon's deliberate pin). See `docs/ops/no-default-account.md`.

## iOS / App Store (TestFlight retired 2026-12-09)

- **TestFlight is no longer used.** Devon (2026-12-09): "we are no longer using
  TestFlight, so any major fixes require a new App Store release."
- Web/JS changes still reach the CasaHub web-shell app instantly via a casa deploy.
  Native changes (`ios/`) ship only via an App Store release. Batch them so one
  release carries them.
- App Store submission is NOT authorised unless Devon explicitly asks.
- Legacy (for the App Store build upload only, if still used): `gh workflow run ios.yml -R devswartz/Casa -f upload=true --ref main`.
  Read the validate and upload step logs for FAILED (altool exits 0 on a closed
  train). Validate before upload.
- Check App Store state **before and after** (`/home/agent/casa-work-jobs/asc/state.mjs`;
  reference: memory `reference_apple_developer.md`): no new version or submission
  appears as a side effect.
- A push touching `.github/workflows/` is refused (no `workflow` scope on `gh`).
- **Apple team FK8FSAQ43V and ASC key MT78TSW2J4 are shared with Notivelo.** Every API-minted dev
  cert is "Apple Development: Created via API", so never revoke by name: on 2026-12-05 our
  name-based cleanup revoked Notivelo's CI cert. Revoke only what a Casa run recorded; see
  `docs/ops/apple-portal-automation.md` "Shared team: revoke only what Casa created".

## Hard rules

- Never restart `claude-agent.service`, CT105, VM101 or the host (kills every
  session and disconnects Devon's phone). Do not `mount -a`.
- **Credential steps are Devon's**: logins, OAuth, API keys, Apple/Pocket ID.
- **Fail visibly, never act on bad data.** An unreachable upstream is an error
  with the reason, never an empty list. Not acting is fine.
- **Per-person data stays separate** (Devon, Vida): own Jellyfin/Jellyseerr
  users, own history, own requests.
- Keep the tool elegant: fix root causes rather than stacking safeguards; no
  routine confirmations for Devon.
- No security hardening unless asked. Josh is gone; never track him.
- `grep` on CT105 skips gitignored files: use `rg --no-ignore --hidden` or
  `/bin/grep -r` for any "found nothing" sweep.

## Tasks (areas inside this project)

| Task | Where / pointer |
|---|---|
| Movies & TV (Jellyfin + Jellyseerr) | `docs/manager/movies-tv.md`; survey `/home/agent/movies-tv/survey` |
| Audiobooks (Audiobookshelf on CT102) | `/home/agent/movies-tv/survey/audiobooks.md`; chat folder `/home/agent/audiobooks` |
| Map and place alerts | casa web Map tab; Devon toggles alerts |
| App Store | iOS / App Store section above; `ios/`, `.github/workflows/ios.yml` |
| Vida access | Pocket ID (`.env.idp`); per-person mapping |
| Runners | Runners section above; `runner/` |
| Docs reader (Lab -> Docs) | `docs/docs-reader.md`; publish a file for Devon with `scripts/casa-doc <file> [title]` |
| Library (Lab -> Library) | `docs/library.md`; save a file for Devon with `scripts/casa-save <file> --project X --title T --note why`; open share links at `/s/<token>` |
| Vault, read-only for agents | `docs/vault.md`; workers `casa-vault search/get … --field f` (on PATH in team sessions on every runner), managers `mcp__casa__vault_search` (names only); server login only in CT117 `secrets/vault.json`; never print a secret, pipe it into the file/command |
| Machine locks (screen, gpu, quiet PC) | `docs/ops/machine-lock.md`; workers `casa-lock run --machine homepc --lock screen --reason … -- <cmd>`, managers `mcp__casa__machine_lock`; use it instead of messages between managers |

## Open items (edited 2026-12-31; not every item rechecked)

- **Vida's Pocket ID account**: Devon's step (credential).
- **Place-alert toggles**: Devon to set.
- **App Store 1.0.1 build 79 is READY_FOR_SALE** (released); Devon then set the
  app to Removed From Sale on his request (updates still reach existing installs).
  **1.0.2 build 103** is READY_FOR_SALE (released; reviewSubmission 08f7d26d).
  **1.0.3 build 107** (share extension) submitted 2026-12-17 (reviewSubmission
  24714224, WAITING_FOR_REVIEW then).
- **Heavy work belongs on homepc** (CT105 froze on a Stavro ffmpeg 2026-12-17).
  Runner memory caps are `memoryCaps` in config.jsonc; wake has fallback relays
  via `CASA_CLAUDE_WAKE`; `start_worker` accepts `machine:"homepc"`.
- **Work PC** (Devon's rule): use it only outside 6am-3pm US Central, for light
  work that does not bog the PC; never work around its
  endpoint security. Limits there: `maxWorkers` 2, `selfMax` 2.
- The "it's ready" push is not built. iPad layout unchecked by Devon.
- Nits: "1 chapters" pluralisation; place-alerts subtitle clipped.
- Windows runner task needs re-install on homepc and work PC to get the 5-minute restart trigger (Devon's step); homepc runner was dead 2026-12-02 16:22 to 2026-12-03 16:19 (killed externally, 0xC000013A).
- Unverified: Windows stay-awake never checked on a real PC (`powercfg /requests`).
