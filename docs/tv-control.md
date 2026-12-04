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
| `CASA_TV_NAV_MAX_REPEAT` / `CASA_TV_NAV_PER_MIN` | `10` / `300` | per call repeat cap; presses per person per minute (repeat counts) |

`tvbox-session-switch` is never called, and a script of that name cannot be configured.

## casa API (`/api/v1/tv`, all audited: who and what, never tokens or typed text)

- `GET status` -> `{name, configured:{launcher,power,input,volume,nav,text}, launcher:{ok,error,status}, now, games:[{id,title,icon}], games_error, power: job|null}`. An unreachable box is `launcher.ok=false` with the reason.
- `POST power {action:"on"|"off"}` -> `202` job; `POST input {hdmi:1..3}` -> `202` job; `GET power/:id` polls. Job: `{id, kind, state: running|done|failed, step: turning_on|waiting|selecting_input|turning_off|done|failed, message, error:{code,reason}, signal_confirmed:false}`. One job at a time; the same action joins it, another is `409 busy`. Finish text is "sent, signal not confirmed": HA "on, HDMI 2" is not proof of picture.
- `POST launch {tile}|{game}`, `POST home`, `POST camera`, `POST nav {key, repeat?}`, `POST text {text}` (<=200 chars), `POST volume {action: up|down|mute}` (mute toggles from HA's current state).
- Errors: `{error, service:"tv", reason}`: 400 bad request, 429 rate limit, 409 busy, 501 box lacks the endpoint, 502 box/HA unreachable or refused, 503 not configured / box not ready.

## What the TV box must provide (launcher, bearer token)

Existing, used as is: `GET /v1/status` (`{activity, jellyfin, camera}`), `GET /v1/games` (`{games:[{id,title,icon?}]}` or a bare list), `POST /v1/launch {"tile":"jellyfin"}` / `{"game":"<id>"}`, `POST /v1/home`, `POST /v1/camera`.

**Not built yet; casa is written against this contract:**

- `POST /v1/nav {"key": "up|down|left|right|ok|back|home|menu|play_pause", "repeat": N?}` -> `{ok:true, key}`; `409`/`503` with `{reason}` when it cannot (casa shows the reason). `repeat` is 1..10. Until it exists casa shows "The TV box does not support this yet".
- `POST /v1/text {"text": "..."}` (optional) -> `{ok:true}`, same errors.

Hold-to-repeat in the page sends single presses, one request in flight, ~7 per second at most.
