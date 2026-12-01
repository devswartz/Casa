# casa-runner

Drives Claude Code sessions for casa's **Claude** page on one machine, under
that machine's own **subscription** token. The token never leaves the machine;
casa holds no Claude credential at all. The runner dials OUT to casa over an
authenticated WebSocket (`/api/v1/claude/runner`), so the same code works on
CT105 and, later, behind NAT on a Windows work PC.

Plain Node (>= 22), no build step, no shell, no systemd assumptions in the code.

## Billing safety

Nothing this runner starts may bill the API. Four guards, all tested
(`npm test`, which uses a scripted fake SDK and spends nothing):

1. **Refuses to start** if its own environment carries any `ANTHROPIC_*`
   variable or a provider switch (`CLAUDE_CODE_USE_BEDROCK` and similar). Exit 78.
2. **Builds Claude Code's environment from scratch**: PATH, HOME, a short
   locale/temp allow-list, and `CLAUDE_CODE_OAUTH_TOKEN` from `tokenFile`. It
   never spreads `process.env`, and a test enforces that. A token file holding
   an API key (`sk-ant-api…`) is refused.
3. **Preflight gate**, which is free. Before any prompt is released, `accountInfo()`
   must report `tokenSource: CLAUDE_CODE_OAUTH_TOKEN`, no `apiKeySource`, and
   provider `firstParty`.
4. **Init gate.** The `system/init` message must report `apiKeySource: "none"`
   and the permission mode that was asked for.

Paid **overage** is a fifth: a `rate_limit_event` reporting `isUsingOverage`
stops the session. Any guard that trips aborts the session with a visible
fault on the page and in casa's audit log. A faulted session is never resumed.

## Settings and hooks

Sessions use the **real `~/.claude`**: `CLAUDE_CONFIG_DIR` is unset, and
`settingSources` is `user`, `project` and `local`. So the guard hook,
`CLAUDE.md` and skills apply to a phone session exactly as they do to one in
tmux. The env token still wins over `~/.claude/.credentials.json`; the
preflight gate checks `tokenSource` on every session. This box's
`settings.json` defaults to `bypassPermissions`, so the runner always passes
an explicit `permissionMode`, and the init gate verifies the mode that is
actually in effect.

## Install on CT105

**The runner's code.** A checkout of the Casa repo, updated by pull, the same
way `/opt/casa` is:

```
sudo git clone https://github.com/devswartz/Casa /opt/casa-runner
sudo chown -R agent:agent /opt/casa-runner
cd /opt/casa-runner/runner && npm ci --omit=dev
```

**The runner's secret** (>= 32 characters). It goes on BOTH sides; casa gets
only its hash:

```
install -d -m 700 /home/agent/.config/casa-runner
umask 077; openssl rand -base64 48 | tr -d '/+=\n' | head -c 48 > /home/agent/.config/casa-runner/secret
sha256sum /home/agent/.config/casa-runner/secret | cut -c1-64     # -> <HASH>
```

**The runner's config:**

```
cp /opt/casa-runner/runner/runner.config.example.jsonc /home/agent/.config/casa-runner/config.jsonc
chmod 600 /home/agent/.config/casa-runner/config.jsonc
# edit: projects, and check secretFile/tokenFile
```

`tokenFile` is `/home/agent/.claude-token.env` (the personal `claude setup-token`
token, already there). It is re-read at each session start, so renewing it
needs no restart.

**Run it once in the foreground** before installing the unit:
`cd /opt/casa-runner/runner && node src/main.mjs --config ~/.config/casa-runner/config.jsonc`.
You should see `preflight ok` and then `connected to casa as ct105`.

**The unit:**

```
sudo cp /opt/casa-runner/runner/casa-runner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now casa-runner.service
journalctl -u casa-runner -f
```

**Update** with `git -C /opt/casa-runner pull && (cd /opt/casa-runner/runner && npm ci --omit=dev) && sudo systemctl restart casa-runner`.
A restart ends only the phone-started sessions. casa shows any that were
mid-turn as `lost`, and they resume from the phone. **This is not
`claude-agent.service`, and nothing here touches it.**

## On casa (CT117)

In `/opt/casa/.env`:

```
CASA_CLAUDE_RUNNERS=ct105:personal:<HASH>
```

More runners go in the same variable, comma-separated (`id:account:sha256`).
In `/opt/casa/config/policy.yaml`, under `surfaces:`:

```
  claude:   { roles: [admin] }
```

`CASA_SIGNING_SECRET` must be set, as it already is for camera images, or
shown files and photos cannot be displayed. Push uses the existing APNs
configuration.

## Protocol

JSON frames over one WebSocket, each typed by `type`; an unknown type is
ignored on both sides. `hello` carries `v` (currently 1), and casa refuses
other versions by name. Runner to casa: `hello`, `ev` (durable, acked),
`file` (durable, acked), `scan` (durable, acked; see below), `delta` and `usage`
(ephemeral), `reply`. casa's `welcome` carries `features` (today `["scan1"]`);
a runner sends a `scan` frame only to a casa that lists `scan1`, so either side
can be deployed first. Casa to
runner: `welcome`, `ack`, `reject`, `req` (`start`, `send`, `answer`,
`interrupt`, `mode`, `model`, `close`, `rename`, `upload`, `external_list`,
`external_read`, `takeover_check`).

Tool approvals are answered ONLY by `req answer`, which casa sends ONLY from
the phone's cookie-authenticated `POST …/answer`. No tool and no other session
has a path to it.

## Usage scanner

`src/scanner.mjs` reads EVERY transcript under `<configDir>/projects` (not
only phone sessions: the tmux fleet, Remote Control and `claude -p` share the
subscription) and sends one row per model response, deduped by `message.id`,
in `scan` frames of up to 2000 rows (`v: 1`). Read-only; it never calls a
model. It keeps byte offsets in `scan-state.json` beside the config
(`scanStateFile` overrides), committed only after casa acks, so a crash
re-sends rather than loses, and the first run backfills everything on disk.
Source tag: `casa` for sessions this runner started (casa's own index
overrides), `cron` for any non-`cli` entrypoint (`sdk-cli` = `claude -p`,
`sdk-ts`/`sdk-py` = SDK programs), else `interactive`. `"scan": false` in the
config turns it off; `scanIntervalSec` (default 15) sets the poll.

A read-only dry run over this machine's transcripts, through casa's real
aggregation, connecting to nothing: `npm run build && node tools/usage-dryrun.mjs`
from the repo root.

## Layout

`src/safety.mjs` (the guards), `src/session.mjs` (one SDK session),
`src/normalize.mjs` (SDK message to casa event), `src/runner.mjs` (requests),
`src/link.mjs` (the socket), `src/external.mjs` (sessions not started here),
`src/config.mjs`, `src/main.mjs`. In-process MCP tools (`show_user` today) are
built in `RunnerSession.options()`. The usage scanner is `src/scanner.mjs`; agent-to-agent
tools belong in modules of their own beside these.
