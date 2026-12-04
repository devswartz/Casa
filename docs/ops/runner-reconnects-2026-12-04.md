# Why the Casa runner / Claude page keeps "reconnecting" (2026-12-04)

Read-only diagnosis, ~21:20 UTC 2026-12-04. Nothing was restarted, updated or
reconfigured. Times are UTC unless marked CST (CT105's journal is CST = UTC-6).

## Answer in one paragraph

Nothing is looping. The ct105 runner is one process (pid 2097439, up since
18:53 UTC, started by the 12:52 CST self-update), there is no second instance
(no 4009 duplicate refusal since 2026-12-02), its own heartbeat never fired
except during a real outage, and there is no pending update (`update: null`).
Every drop has an outside cause, and the three big ones are: **(1) casa-api is
recreated on every deploy** (45 `git pull`s on CT117 in ~39 h; each restart
cuts every runner socket *and* every open Claude page, which shows
"Reconnecting…" for a few seconds), **(2) real WAN / Cloudflare tunnel
outages** (cloudflared on CT102 lost the edge and DNS to 1.1.1.1 timed out:
2026-12-03 08:15, 14:15-14:26, 15:37-15:45; 2026-12-04 03:46-03:52 and
10:01-10:08), during which the runner retries roughly once a minute and logs a
"link down" per attempt, and **(3) a background of single 1006 closes about
once every 3 h** that neither casa's nor cloudflared's side logged and that
recover in 1-5 s, consistent with the Cloudflare edge recycling long-lived
WebSockets. Devon does not need to do anything.

## Evidence

### 1. casa's view (`GET /api/v1/claude`, 21:18 UTC)

| runner | online | since (UTC) | code | update | fault |
|---|---|---|---|---|---|
| ct105 | yes | 20:49:00 | d809625 (3 behind 0ce25dd) | null | null |
| workpc | yes | 20:49:00 | 2631b71 | null | null |
| homepc | yes | 20:49:01 | 2631b71 | null | null |

All three `since` values are the second casa-api came up after the v=51 deploy
(container `StartedAt` 20:48:59.8, pull at 20:47:53). No drop on any runner
since. `rejected: []`; the audit table's last runner refusal is a workpc
duplicate on 2026-12-02 01:24 (fixed then). No session showed flapping state.

Note for the manager: ct105 still runs **d809625**, not 2631b71 (the
initial-commit fix that workpc/homepc got) and has **no pending update**
recorded, so the earlier "pending update waiting for turns" is not there any
more and cannot be what reconnects it. The ct105 journal has no `update:` line
after 18:52 UTC.

### 2. ct105 runner journal (`journalctl -u casa-runner`, 2026-12-03 06:00 to 2026-12-04 21:18 UTC)

103 `link down` lines, classified against cloudflared's log (CT102) and
`/opt/casa`'s reflog (CT117):

| cause | drops | how it was matched |
|---|---|---|
| casa-api restart (deploy) | 37 | cloudflared `Unable to reach the origin service` within 25 s, or 15-150 s after a `git pull` (container comes up ~60 s after the pull) |
| WAN / tunnel outage | 50 | cloudflared `Lost connection with the edge` or DNS `i/o timeout` to 1.1.1.1 nearby; the runner logged `getaddrinfo EAI_AGAIN`, `HTTP 530`, `Opening handshake has timed out` |
| runner self-update (exit 42, close 1005) | 3 | `updated … exiting 42` lines |
| unexplained single 1006 | 13 | nothing on either side; reconnected in 1-5 s |

Today's last 3 h (17:27-20:49): 17:27:37 deploy, 17:44:25 unexplained,
17:55:41 WAN (DNS timeouts), 18:02:06 casa-api restart, 18:03:19 self-update,
18:27:22 unexplained, 18:35:35 deploy, 18:40:24 unexplained, 18:52:55
self-update, 20:48:59 deploy (v=51).

The unexplained ones carry no `lastError`: the runner's heartbeat did not fire
(it would say `no pong from casa for 2 heartbeats`, as it did at 10:01:56 when
the WAN went) and no socket error was raised, so the far end closed the TCP
connection without a close frame. Cloudflared logged nothing for them, which
puts them on the Cloudflare edge side rather than casa-api or the tunnel.

No OOM or kill in `dmesg`; the runner process has not crashed (exit 42 only).

### 3. CT117 casa-api

Logs only go back to the container start (20:48:59): every deploy recreates
it, so the earlier server-side log is gone. Since then: one `connected` per
runner and no `claude: a socket missed two pongs` line. casa-api logs runner
connects but **not** disconnects, so it cannot name the cause of a drop.

Runners use the public URL (`wss://home.devswartz.com/api/v1/claude/runner`)
through Cloudflare; CT105 cannot reach `:3200` on the LAN (DOCKER-USER), by
design. Both sides ping every 25 s, well inside Cloudflare's 100 s idle limit;
the 2026-12-01 every-125 s idle drop is gone.

### 4. The page's "Reconnecting…"

The chat head shows `Reconnecting…` (web/assets/claude-live.js `connLine`)
whenever the browser's own socket to casa is down for more than a second. It is
cut by the same deploy restarts and WAN outages, and on a phone also by the app
sleeping and waking. That, not a worker resuming, is the most likely thing
Devon saw: today there were deploys at 12:44, 13:15, 13:30, 14:46, 15:48,
16:08, 16:53, 17:12, 17:27, 18:02, 18:35 and 20:48 UTC.

## The one runner bug found, fixed on this branch

During a tunnel outage Cloudflare answers the upgrade with **HTTP 530**. The
runner treated every non-101 answer as a refusal:

```
04:04:41 CST  casa REFUSED this runner (HTTP 530). Check the runner id and secret on both sides.
04:04:56 CST  link down (close 1006): Opening handshake has timed out; reconnecting
```

That sends whoever reads the log after the wrong thing (the secret), and each
attempt then waited the 15 s handshake timeout plus a 60 s back-off, so the
runner came back up to ~75 s after the tunnel did. Fix (`runner/src/link.mjs`,
`runner/src/main.mjs`): a 5xx is "casa unreachable … (tunnel, network or casa
down)", the request is ended at once, the normal exponential back-off applies,
and the reason is kept for the `link down` line. 401/403 behave as before.
Tests: `runner/test/link.test.mjs` (530 -> unreachable, quick retry, back when
casa answers; control: 401 still a refusal with the long back-off). The new
test fails on the old code. Runner suite 271/271.

## Not changed, could be done

- casa-api could log runner disconnects with close code, reason and connection
  age, so the next "why did it drop" has the server side too.
- Fewer deploys means fewer drops; batching small web-only changes would cut
  most of the visible "Reconnecting…".
- The ct105 runner is behind (d809625); it takes this fix and 2631b71 on its
  next gentle update.

## Does Devon need to do anything?

No. The WAN outages are the ISP/modem side (03:46-03:52 and 10:01-10:08 UTC
today); if they keep happening that is worth a look, but nothing in Casa needs
his action.
