# TV control (More -> TV)

A very simple remote for the living-room TV and the TV box, built for someone
who does not want to think about it:

- **One power button** for the TV and the box together: *On*, *Off*, or
  *Turning on…* with the step it is on.
- **Apps and games** under it (Jellyfin + the box's games, with icons). Tapping
  one when the TV or box is off turns them on first, then opens it: one job, its
  steps shown.
- **The remote** (arrows, OK, Back, Home, volume if set up) is only drawn while the
  TV and box are on, not greyed out. A **Keyboard** button (shown only while an
  app runs, never at the home screen) opens the typing box.
- No HDMI/input button, no Menu or Play/pause, no camera, no separate On and Off.
  Every failure is plain words with the step that failed and a **Try again**.

Server `src/tv-control.ts`, routes `src/tv-routes.ts`, page `web/assets/tv-view.js`
(`#tv`, lazy, listed in More for anyone with the `media` surface: the same gate as
Play on TV, so Devon and Vida, never a guest). Tests: `test/tv-control.test.mjs`
(orchestration, fake launcher + HA), `test/tv-view.test.mjs` (page, taps, job
following). Render check: `PLAYWRIGHT=<playwright index.mjs> node tools/tv-render/run.mjs [outdir]`
(mock casa, 390x844 phone, states off / on / launching / failed / box unreachable, dark and
light colour scheme; it also checks target sizes, wedge hit areas, reduced motion).

## The look (`web/assets/tv.css`)

Glass cards over the app's photograph, like the rest of casa; the app has one theme
(dark, see `web/assets/styles.css`), so a phone in light mode shows the same page. Every
colour sits in tokens at the top of tv.css.

- **Power card**: one pill with a round disc. On = the disc lit green with a soft glow
  ring; turning on/off = an amber arc spinning round the disc. The status rows are chips
  directly under it (a red one widens to carry its reason and Last seen), then a running
  or failed job's steps.
- **Apps and games**: poster tiles, three across on a phone (four from 520px). Jellyfin
  comes first, two tiles wide, in a purple-to-blue gradient with an original play mark
  (not Jellyfin's logo). Each game gets a stable hue from its id (`hueOf`): a gradient
  with its big initial, and the launcher icon over it with a blurred copy behind for
  colour. No icon, a failed icon, or an unreachable box (icons need the box) = the gradient
  and initial, never a grey box or a broken image.
- **Tile states**: the tile being opened (the job's `target`, or a tap still waiting for
  the box) dims under a spinner and "Opening…" with a blue ring; the one on the TV now
  (`activity` game id, or the Jellyfin app) has a green ring and an "On screen" band.
  "On screen" is only claimed while the TV is on, the box answers and casa is reachable.
- **Remote card**: a round dial of four wedge-shaped buttons (their hit areas are the
  wedges, via clip-path) around a blue OK; volume as a vertical rocker (+ / Mute / −);
  Back, Home and Keyboard as pills. Every control has a text label or aria-label,
  focus rings show on keyboard focus, and `prefers-reduced-motion` stops every animation
  and press effect.

## What "On" and "Off" do

| | Steps (the page shows these, from the job's own `steps`) |
|---|---|
| **On** | **casa turns the TV on; the box never sleeps.** `box_wake` "Checking the TV box": one `/v1/health` probe (if the box is silent and `tv.box_mac` is set, ONE harmless Wake-on-LAN round goes out and the job fails at once, see below) -> `tv_wait` "Waiting for the TV": casa polls up to ~25 s for the TV to read on with the right input, sending `tv_on` ("Turning the TV on myself": HA `script.tv_power_on_safe`, started at the tap in parallel with the box check) and/or `tv_input` (`script.tv_select_input` with `CASA_TV_HA_INPUT`, default `HDMI 2`; never shown) as needed. With no launcher configured the job is just `tv_on` -> `tv_input`. |
| **Off** | `box_tv_off` "Asking the TV box to turn the TV off": `POST /v1/sleep {now:true}`; the box stops any game and turns the TV off over Roku ECP **and stays awake** (result `"tv-off"`) -> `tv_off` "Making sure the TV is off": the TV must read off within ~10 s (`CASA_TV_BOX_OFF_WAIT_MS`), else casa runs `script.tv_off` itself and notes "The TV box didn't turn the TV off; Casa did." Casa **never says off unless it read the TV as off**. A `409` from a launcher not yet updated (it still turns the TV off) is not an error: the TV reading decides. A `404`/`501` is a note ("can't turn the TV off yet") and casa turns the TV off. Any other refusal fails the job at `box_tv_off`. |
| **Tap an app** | If HA says the TV is on **and** the launcher answers: open it at once (`200 {ok}`, no job). Otherwise start (or join) the On job with a final `open` step (`202` job). Power not set up on this casa: just open it. |

One job at a time. A second tap while it runs **joins** it (a later tile tap
changes which app opens at the end; the app is opened once). Off while turning
on, or the reverse, is `409 busy`. The power button's state is HA's reading of
the TV (`power_state`); the box has its own `box:{awake}`. Liveness is
`GET /v1/health`: awake = health answers and `/v1/status` (detail only) does not
say `ready:false` (still starting). A status that fails while health answers is still
**awake** (the page shows Awake with "its status didn't come through"). A box with no
`/v1/health` (404) falls back to `/v1/status` alone. The old `sleep.sleeping` flag is
ignored: the box never suspends (2026-12-14), so there is no "Asleep" state; TV off
is the TV row, not the box row.

### Box check and Wake-on-LAN (`boxWake`, `casaTvOn`)

At the tap casa fires the TV's **power-on in parallel** with the box check (Home
Assistant `script.tv_power_on_safe`; skipped, with a note, when HA already reads the
TV as on; a failure is a note, not a job failure). casa sends no input switch until
`/v1/health` answers.

The box no longer suspends, so nothing waits for it to wake. If it answers, carry on.
If it is silent: with `tv.box_mac` set casa sends **one** Wake-on-LAN round (kept as a
harmless no-op for a box that was powered off), then the job **fails at once** at
`box_wake` with "The TV box isn't answering (N wake packets sent, no reply). Check it
is plugged in and on the network, then try again." (no MAC: the same without the
count). A page status that saw the box silent within 2 min sends the packet before the
first probe. One round is:

1. **From a runner on the LAN** (`ClaudeHub.sendWakePacket`, the PC Wake button's
   `wake` op): `tv.box_broadcast`, 255.255.255.255 and the box's address, UDP 9 and 7
   (6 datagrams). The runner is `tv.box_waker`, else the relays of the first
   `CASA_CLAUDE_WAKE` entry in order (ct105 today). Since 2026-12-17 this goes
   through the shared `ClaudeHub.sendMagic`, which also sends casa's own copy
   first (docs/ops/wake-homepc.md "Relays").
2. **From casa itself**: ONE directed packet to the box's address UDP 9 (with no
   box address, the broadcast on UDP 9; it only helps on a host-network install).

**Why the relay** (2026-12-13): casa-api runs on a Docker bridge, so its broadcast to
192.168.12.255 never leaves eth0 while `send()` reports success. The LAN runner exists
for exactly this, so it is used (no compose change). A LAN runner that is offline is a
note once ("The wake packets from the LAN couldn't be sent: ct105, which sends them on
the LAN, is offline.") and casa still sends its own.

Notes give the timings, e.g. "TV power-on sent 0.0 s after the tap." and "Picture ready
after 8.0 s from the tap (casa finished the TV itself)." The steps are `box_wake`
"Checking the TV box", `tv_wait` "Waiting for the TV", then the fallbacks above. casa
polls every 1 s (`CASA_TV_BOX_TV_POLL_MS`) for the TV on **and** the input right, read
from Home Assistant (compared ignoring case and the kind of space: the Roku names it
`HDMI\u00a02`, `sameInput`). Still not so afterwards -> casa drives the missing part
with its scripts. If the TV is on and HA does not say its input, casa sends the input
(idempotent).

### TV off (`boxTvOff`, `runOff`)

`POST /v1/sleep {now:true}` (result `tv-off`: any game stopped, TV off over ECP, box
stays awake). Then the TV state is polled (first after 1 s, then every 2 s, ~10 s);
off -> "The TV is off." Not off -> note "The TV box didn't turn the TV off; Casa did.",
run `script.tv_off`, and read the TV again: still on -> the job FAILS ("still shows as
on"); HA unknown -> done with a note that casa couldn't check. A launcher that does not
answer is a note ("The TV box didn't answer...") and casa turns the TV off itself. With
no launcher configured: `tv_off` only, also verified. The box turns the TV off itself
after 30 min idle (`display.tv_off_in_min`, from `sleep.idle_action:"tv-off"`,
`sleep.state:"awake"`, `enabled`, `next_sleep_in`); `GET /v1/sleep` and
`/v1/status.sleep` carry `state` (`tv-off/idle`|`awake`) and `idle_action`.


### Config (`tv:` block of config/home.yaml, read by `loadTv` in src/config.ts)

```yaml
tv:
  box_mac: "aa:bb:cc:dd:ee:ff"     # enables Wake-on-LAN
  box_broadcast: "192.168.12.255"  # default 255.255.255.255
  box_ip: "192.168.12.112"         # directed packet; default the launcher URL's IPv4 host
  box_waker: ct105                 # LAN runner that sends the packet; default the first CASA_CLAUDE_WAKE waker
```
Env overrides: `CASA_TV_BOX_MAC`, `CASA_TV_BOX_BROADCAST`, `CASA_TV_BOX_IP`, `CASA_TV_BOX_WAKER`.
`CASA_TV_BOX_PROBE_MS` (1500), `CASA_TV_BOX_TV_POLL_MS` (1000), `CASA_TV_STATUS_PROBE_MS` (2000), `CASA_TV_BOX_OFF_WAIT_MS` (10000). A malformed
MAC stops casa from starting rather than failing at night. Removed 2026-12-14: `tv.box_sleep`, `CASA_TV_BOX_SLEEP`, `CASA_TV_BOX_WAKE_WAIT_MS`, `CASA_TV_BOX_WAKE_RESEND_MS`, `CASA_TV_BOX_WAKE_POLL_MS`, `CASA_TV_BOX_TV_WAIT_MS` (a leftover `box_sleep` key is ignored). Tiles survive a silent
box because casa remembers the last games list (until casa restarts; icons need the
box, so they show as letters until it is awake).

## Environment (CT117 `.env` only)

| Variable | Default | Meaning |
|---|---|---|
| `CASA_TV_LAUNCHER_URL`, `CASA_TV_LAUNCHER_TOKEN` | none | TV box launcher (shared with Play on TV). Empty = apps/remote "not set up". |
| `CASA_HA_URL`, `CASA_HA_TOKEN` | none | Home Assistant, for power/input/volume. |
| `CASA_TV_HA_POWER_SCRIPT` | `script.tv_power_on_safe` | run first on "On" |
| `CASA_TV_INPUT_DELAY_MS` | `8000` | wait after the TV on script, before the input script (only when casa turned the TV on) |
| `CASA_TV_HA_INPUT_SCRIPT` / `CASA_TV_HA_INPUT` | `script.tv_select_input` / `HDMI 2` | the box's input; called with `{source: "HDMI 2"}` as a step of On, never shown in the UI |
| `CASA_TV_HA_OFF_SCRIPT` | `script.tv_off` | "Off" |
| `CASA_TV_VOLUME_ENTITY` | empty = "Volume isn't set up" | a `media_player.*`. Found read-only in HA: `media_player.living_room_living_room_tv` (the Roku TV; supports volume step and mute, not set-level). |
| `CASA_TV_NAV_MAX_REPEAT` / `CASA_TV_NAV_PER_MIN` / `CASA_TV_NAV_PER_5S` | `10` / `300` / `30` | per call repeat cap; presses per person per minute and per 5 s (repeat counts N) |

`tvbox-session-switch` is never called, and a script of that name cannot be configured.

## Status rows (under the power button)

Two quiet rows, a coloured dot plus words (colour is never the only signal), and a third muted line only when useful:

| Row | Words | Dot |
|---|---|---|
| TV | On / Off / Not responding (HA didn't answer, or no TV entity) | green / grey / red |
| TV box | Awake / Checking… / Not responding | green / amber / red |
| muted line | `Jellyfin: <title>` (`(paused)` noted) or `Playing <game>`; `TV turns off in N min when idle` | only while the box is awake |

Built by `TvControl.displayOf` into `status.display` (`tv`, `box`: `{dot, word, reason, seen_at}`, `playing`, `tv_off_in_min`) and drawn by `statusHtml` in tv-view.js.
- **Never stale, never silent.** If the box's `ts` is older than 2 min (`STATUS_STALE_MS`), the box answered nothing, or this page's own status call failed / is older than 2 min, the row says "Not responding" with the reason and "Last seen HH:MM"; old values (playing, TV-off countdown) are not shown.
- No "Asleep" any more (2026-12-14): the box never suspends, so a box that stops answering is red Not responding with the reason, whatever the TV reads and whatever it last said. TV off is the TV row only. A running power job at `box_wake`/`open` shows Checking…, and a `ready:false` box too.
- `TV turns off in N min` comes from `sleep.next_sleep_in` and only when `sleep.idle_action` is `tv-off`, `sleep.state` is `awake`, auto-off is on (`enabled` not false, no `kill_switch`); unknown or the old suspend block is omitted. The jellyfin line needs `status.player` `{available, status: playing|paused, title}`.
- Refreshes on the existing 10 s status poll and right after a power job ends; no extra poll.

## casa API (`/api/v1/tv`, all audited: who and what, never tokens or typed text)

- `GET status` -> `{name, configured:{launcher,power,input,volume,nav,text}, launcher:{ok,error,status}, now, activity:{kind,id,ready}, games:[{id,title,icon}], games_error, power: job|null, tv: on|off|unknown, box:{awake}, power_state: on|off, display}`. An unreachable box is `launcher.ok=false` with the reason.
- `POST power {action:"on"|"off"}` -> `202` job; `GET power/:id` polls. Job: `{id, kind: on|off|launch, state: running|done|failed, step: box_tv_off|tv_off|tv_on|tv_input|box_wake|tv_wait|open|done|failed, steps:[{key,label}], message, notes[], target, error:{code,reason,step}, signal_confirmed:false}`. One job at a time; the same kind joins it, the opposite is `409 busy`. HA "on" is not proof of picture (`signal_confirmed` stays false). `POST input` and `POST camera` are gone.
- `POST launch {tile}|{game}[, label]` -> `200 {ok}` when the TV and box are already on, else `202` job (the On job ending with `open`; `label` is only for the step text, never sent to the box). `POST home`, `POST nav {key, repeat?}`, `POST text {text}` (<=200 chars), `POST volume {action: up|down|mute}` (mute toggles from HA's current state).
- Errors: `{error, service:"tv", reason}`: 400 bad request, 429 rate limit (casa's or the box's), 409 busy / the box can't do that here, 404 no such game icon, 501 box lacks the endpoint, 502 box/HA unreachable or refused, 503 not configured / box not ready, 504 `box_not_waking`.

## The TV box launcher contract (live; bearer token; spec in the TV box repo's docs/LAUNCHER.md)

- `GET /v1/status` -> `{activity: 'launcher'|<tile id>|'game:<id>', activity_kind: launcher|app|game, jellyfin, camera, ready}`. casa's "Now" line: `ready:false` -> "TV box starting…", game -> "Playing Slice", app -> "Jellyfin", launcher -> "Home screen". An older box without `activity_kind` still works (falls back to `activity`). `GET status` also returns `activity:{kind,id,ready}`.
- `GET /v1/games` -> items `{id, title, icon_url}`. The icon needs the bearer, so casa proxies it (below); the page never sees the box URL.
- `POST /v1/launch`, `/v1/home` as before (casa no longer calls `/v1/camera`; it is gone on the launcher).
- `POST /v1/nav {key: up|down|left|right|ok|back|home|menu|play_pause, repeat?: 1..10}` -> `{ok,key[,repeat]}`. At home it drives the controller d-pad; with an app/game running `home` stops it and other keys go to the focused window (ok=Enter, back=Esc, play_pause=media key). App key delivery is untested on the box so far.
- `POST /v1/text {text}` (1..200 ASCII) types into the running app's focused field.

### Status codes -> what the page says (never a raw code)

| Box | casa code | Page says |
|---|---|---|
| 400 | `502 launcher_rejected` | The TV box didn't accept that key. |
| 409 (nav, launch) | `409 launcher_busy` | The TV box can't do that on this screen. |
| 409 (text, at home) | `409 launcher_busy` | Open an app and focus a text field first. |
| 429 | `429 launcher_rate_limited` (+ `Retry-After`, max 30 s) | Too fast: easing off. |
| 503 (nav) | `503 launcher_unavailable` | The TV box has no input device. |
| 503 (text) | `503 launcher_unavailable` | Typing isn't available on the TV box right now. |
| 501, or 404 "no route" | `501 endpoint_missing` | The TV box does not support this yet (an OLD box; 503 is a current box that cannot). |
| 401/403 | `502 launcher_refused` | The TV box refused casa's token. |

### The 40-presses-per-5-s cap is SHARED across every client of the box

- **Server** (`navPer5s`, `CASA_TV_NAV_PER_5S`, default **30**): per person, per sliding 5 s, a `repeat:N` counts N; past it `429 rate_limited` "Too fast: easing off." (plus the per-minute `CASA_TV_NAV_PER_MIN`). Refused presses never reach the box.
- **Page**: hold-to-repeat sends one request in flight, **>= 200 ms apart (<= 5/s)**, and keeps to **25 presses per 5 s counting repeat**. A long hold escalates to `repeat:2` (after 1.2 s) and `repeat:3` (after 2.5 s) per request instead of more requests. On a 429 it stops, pauses 2 s and resumes at the next press. The same refusal (e.g. `ok` on a system tile, 409) is shown once inline, not redrawn per press.
- The typing box is behind a Keyboard button, shown only while an app runs (never at the home screen); the launcher cannot say whether a text field is focused, so a 409 on Send is shown in plain words.

### Icons: `GET /api/v1/tv/games/:id/icon`

Same gate as the rest (`media`, not a guest). `:id` must be in the box's own games list (checked against a cached list), then casa fetches exactly `/v1/games/<id>/icon` with the bearer (no redirects followed). Images only (png/jpeg/webp/gif), <= 512 KB, cached in memory 10 min, `Cache-Control: private, max-age=3600`, `nosniff`. Unknown id or no icon -> 404; the page then shows a letter tile.

## Remote for a movie playing on the TV (Movies & TV)

Play on TV (`src/tv-play.ts`, `/api/v1/movies/tv`) now carries a full remote that sits where playback was
started and follows it:

- **The sheet** after pressing Play on TV, **an inline panel** on the movie / episode / series page of the
  title that is playing, and **a mini bar** (`#mvtvb`, above the tab bar, every screen, hidden while the web
  player is open) while a TV session is active. One 3 s poll of `GET /tv` feeds all three; between polls the
  position is interpolated each second. Nothing is polled when nothing plays.
- Controls: play/pause, seek bar (drag sends `seek_to`), -30/-10/+10/+30, previous/next (only with a queue),
  stop, mute, vol -/+ , a volume slider (only if the client lists `SetVolume`), audio and subtitle pickers (only
  if the client lists the command and the item has the tracks). Only what the client supports is drawn.
- `POST /tv/control {action, seconds?, value?}`: actions `playpause pause unpause stop seek(rel) seek_to(abs)
  next previous volume_up volume_down mute set_volume(0-100) set_audio(index) set_subtitle(index, -1 off)`.
  `set_*` go to Jellyfin as `POST /Sessions/{id}/Command` bodies `{Name, Arguments}`; a command the TV client does
  not list is `409 unsupported` with the reason. Never sends Jellyfin tokens to the browser.
- `GET /tv` session adds `device, can_set_volume, can_mute, can_audio, can_subtitles, audio[], subtitles[],
  audio_index, subtitle_index, has_queue, quiet_sec, unresponsive, other`; `tv_on` (HA's reading) when there is no session.
- **Per person.** The TV session belongs to the account signed in on the TV (Devon's). A person sees and drives it
  if it is their own Jellyfin user, or if they started the playing item through casa (`starter`, in memory: lost
  on a casa restart). Anyone else gets `other:true` (no title, no position) and `403 not_yours` on control/home.
- **Plain failures.** No session: "TV looks switched off" (HA says off) or "Jellyfin isn't open... playback may
  have ended"; Jellyfin unreachable: the reason; no word from the TV for 3 min: "may be switched off or asleep"
  (controls stay); a refused press shows its reason in the sheet or a toast.
- Render check: `PW=<playwright index.mjs> node tools/movies-render/tv.mjs [outdir]` (phone + desktop, mock casa).

## Stored games list

The last games list the box returned is kept in `<CASA_DATA>/tv-games.json` (override: `CASA_TV_GAMES_FILE`; no data dir, e.g. demo = memory only). It is rewritten whenever the box returns a fresh list and loaded on start, so after a casa-api restart a silent box still shows its games tiles next to Jellyfin. An unreadable or invalid file is logged (`tv: stored games list ... is unreadable`) and ignored: Jellyfin only until the box answers, which then rewrites it.

## Speed (history; written while the box still suspended; 2026-12-14: "the TV page is slow", "~1 min to a working box")

Measured from casa's own log and the box's `/v1/status` for a real wake at 17:32 on 2026-12-14:

| | from the tap | whose |
|---|---|---|
| WoL out, box resumed (`last_wake_s_ago`) | +5 s | the box (resume); casa's first probe before the packets was up to 1.5 s of it |
| box switched the TV to HDMI 2 (`sleep.tv.ts`, took 7.2 s of Roku/HDMI) | +13.5 s | the box + TV |
| casa marked the job done, the page showed On | **+41 s** | **casa: ~26 s** |

The 26 s was a string compare: HA reports the input as `HDMI\u00a02` (no-break space)
and casa compared it to `HDMI 2`, so `tv_wait` never saw the input right, sat out its
whole 25 s and then sent the input again itself. Fixes:

- **Input compare** ignores the kind of space and case (`sameInput`), and a fresh box TV
  record saying it selected the input is enough even while HA still shows the old input
  (HA reads the TV on its own poll).
- **`tv_wait` polls every 1 s** (was 2 s); the page follows a job every 1 s (was 1.5 s).
- **WoL without the first probe** when the page's status read the box as silent within the
  last 2 min (a magic packet to an awake box does nothing). If the very first probe then
  answers, the box was up all along and is treated as already awake.

Page load (`GET /api/v1/tv/status`): it read HA, *then* the box's status and games
(10 s caps), *then* on failure a health probe (another 10 s). With the box asleep it took
**6.2 s** (EHOSTUNREACH after ~3 s, twice); up to 20 s when the box does not answer at all.
On top of that the page's 10 s refresh started a new read while one was still out and threw
the slow one away, so a status slower than 10 s was never drawn ("loading…" for good). Now:

- HA, `/v1/status`, `/v1/games` and `/v1/health` are asked **at once**, each box request capped
  at `CASA_TV_STATUS_PROBE_MS` (2 s; health at `CASA_TV_BOX_PROBE_MS`, 1.5 s). Callers that
  arrive while a read is out share it. An awake box still answers in ~20 ms.
- The page never starts a read while one is out, and **draws at once** from the last answer's
  name, set-up and games (`localStorage` `casa.tv.page`, never a state): the power button says
  "Checking…" and is disabled, no status rows or remote, tiles tappable (the server decides
  on/open/wake). If casa does not answer, the stand-in goes and the error with Try again shows.

Measured on CT105 (`TvControl.status()` against the real HA; box address an unused LAN IP =
EHOSTUNREACH like the sleeping box, or a black-holed one): before **6.2 s** / **20.0 s**, after
**2.0 s** / **2.0 s**; the real awake box **0.04 s**. The page itself draws the stored tiles at
once. Expected wake (same 17:32 timeline): job done ~1 s after the box's input switch, about
**+15 s** from the tap instead of +41 s; the remaining ~13 s is the box's resume and the
Roku's HDMI switch.
