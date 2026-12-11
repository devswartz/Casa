# TV control (More -> TV)

A quick remote for the living-room TV and the TV box, from the phone: power
on/off, HDMI 2, apps and games, a d-pad, volume. Server `src/tv-control.ts`,
routes `src/tv-routes.ts`, page `web/assets/tv-view.js` (`#tv`, lazy, listed in
More for anyone with the `media` surface: the same gate as Play on TV, so Devon
and Vida, never a guest). Render check: `node tools/tv-render/run.mjs`.

## Environment (CT117 `.env` only)

| Variable | Default | Meaning |
|---|---|---|
| `CASA_TV_LAUNCHER_URL`, `CASA_TV_LAUNCHER_TOKEN` | none | TV box launcher (shared with Play on TV). Empty = apps/remote "not set up". |
| `CASA_HA_URL`, `CASA_HA_TOKEN` | none | Home Assistant, for power/input/volume. |
| `CASA_TV_HA_POWER_SCRIPT` | `script.tv_power_on_safe` | run first on "On" |
| `CASA_TV_INPUT_DELAY_MS` | `8000` | wait between the two scripts |
| `CASA_TV_HA_INPUT_SCRIPT` / `CASA_TV_HA_INPUT` | `script.tv_select_input` / `HDMI 2` | called with `{source: "HDMI 2"}` |
| `CASA_TV_HA_OFF_SCRIPT` | `script.tv_off` | "Off" |
| `CASA_TV_VOLUME_ENTITY` | empty = "Volume isn't set up" | a `media_player.*`. Found read-only in HA: `media_player.living_room_living_room_tv` (the Roku TV; supports volume step and mute, not set-level). |
| `CASA_TV_NAV_MAX_REPEAT` / `CASA_TV_NAV_PER_MIN` / `CASA_TV_NAV_PER_5S` | `10` / `300` / `30` | per call repeat cap; presses per person per minute and per 5 s (repeat counts N) |

`tvbox-session-switch` is never called, and a script of that name cannot be configured.

## casa API (`/api/v1/tv`, all audited: who and what, never tokens or typed text)

- `GET status` -> `{name, configured:{launcher,power,input,volume,nav,text}, launcher:{ok,error,status}, now, activity:{kind,id,ready}, games:[{id,title,icon}], games_error, power: job|null}`. An unreachable box is `launcher.ok=false` with the reason.
- `POST power {action:"on"|"off"}` -> `202` job; `POST input {hdmi:1..3}` -> `202` job; `GET power/:id` polls. Job: `{id, kind, state: running|done|failed, step: turning_on|waiting|selecting_input|turning_off|done|failed, message, error:{code,reason}, signal_confirmed:false}`. One job at a time; the same action joins it, another is `409 busy`. Finish text is "sent, signal not confirmed": HA "on, HDMI 2" is not proof of picture.
- `POST launch {tile}|{game}`, `POST home`, `POST camera`, `POST nav {key, repeat?}`, `POST text {text}` (<=200 chars), `POST volume {action: up|down|mute}` (mute toggles from HA's current state).
- Errors: `{error, service:"tv", reason}`: 400 bad request, 429 rate limit (casa's or the box's), 409 busy / the box can't do that here, 404 no such game icon, 501 box lacks the endpoint, 502 box/HA unreachable or refused, 503 not configured / box not ready.

## The TV box launcher contract (live; bearer token; spec in the TV box repo's docs/LAUNCHER.md)

- `GET /v1/status` -> `{activity: 'launcher'|<tile id>|'game:<id>', activity_kind: launcher|app|game, jellyfin, camera, ready}`. casa's "Now" line: `ready:false` -> "TV box starting…", game -> "Playing Slice", app -> "Jellyfin", launcher -> "Home screen". An older box without `activity_kind` still works (falls back to `activity`). `GET status` also returns `activity:{kind,id,ready}`.
- `GET /v1/games` -> items `{id, title, icon_url}`. The icon needs the bearer, so casa proxies it (below); the page never sees the box URL.
- `POST /v1/launch`, `/v1/home`, `/v1/camera` as before.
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
- The text box is disabled at the home screen (`activity.kind == launcher`) with the reason.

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
