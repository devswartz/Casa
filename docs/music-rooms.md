# Music by room, floor and group

Media → **Music** (`#music`) is room-centric, like Sonos: pick a **room**, a
**floor** or an **Alexa group** (Upstairs, Downstairs, Cooking, Everywhere, ...),
then a playlist or song, and it plays there. Each zone shows what is playing,
play/pause and its own volume; a group shows each member with its own slider.
Design and the live findings behind it:
`docs/investigations/music-rooms-2026-12-19.md`. Spotify linking, search and
playlists: `docs/spotify.md`.

Code: `src/music-zones.ts` (the join), `src/music-routes.ts` (API),
`web/assets/music-view.js` (page), tests `test/music-zones.test.mjs`.

## Where everything comes from

| What | Source |
|---|---|
| The speakers and groups | HA's core **Alexa Devices** integration (`alexa_devices`): every `media_player` entity of that platform. A group's HA device model is `Speaker Group` (diagnostics family `WHA`). |
| Room | the entity's (else its device's) HA **area** |
| Floor | that area's HA **floor** (floors sorted top level first) |
| Group members | the integration's **diagnostics** (`GET /api/diagnostics/config_entry/<id>`, `device cluster members`, by serial). HA gives diagnostics to **admins only**: casa asks `auth/current_user` first and, for a non-admin `CASA_HA_TOKEN`, says so (`members_reason`) instead of guessing. Groups still play; members and floor matching are then unknown. |
| Floor's group | the Alexa group whose members are exactly the rooms on that floor (today: HA floor Upstairs = Alexa "Main floor", Basement = "Downstairs"). None: the floor says so, with the Alexa-app step. |
| State, title, artist, volume | the HA entity (volume is never cached by casa) |
| Album art | Spotify's now playing, for the zone Spotify is playing on (HA's picture is a proxy the browser cannot reach) |
| Spotify id | the signed-in person's `/me/player/devices`, joined by name (Alexa names = Connect names) |

The registries and diagnostics are cached 10 minutes (1 minute while the
members are unknown); `?fresh=1` (the page's refresh button) reads them again.
Each person's Spotify devices are cached 10 seconds. State is read from casa's
live HA cache on every request; the page polls every 5 s while open.

casa stores only preferences, in `casa.db` table `music_zone_prefs`: `hidden`,
`sort` (order) and `default_volume` (applied to a room before a zone that is
not already playing starts). Household-wide, not per person.

## API (`/api/v1/music`, `media` surface)

| Route | Does |
|---|---|
| `GET /zones[?fresh=1]` | `{rooms[], groups[], floors[], spotify:{linked,reason}, members_reason, updated_at}`. Each zone: `id` (entity object id), `kind`, `name`, `area`, `floor`, `online`, `state`, `title`, `artist`, `album`, `art`, `volume` 0–100, `members`, `groups`, `spotify_id` or `reason`, `can_search`, `hidden`, `order`, `default_volume`. Each floor: `rooms`, `group` or `reason`. |
| `PUT /zones/:id/play` | `{context_uri}` or `{uris[, offset_uri]}`: Spotify Connect play on the zone's id (exact). No id: **409** `not_on_spotify` with the zone's reason. `{search}`: HA `media_player.play_media` (provider `SPOTIFY`): Alexa searches by name; answers `note` "Plays by search, not exact". |
| `PUT /zones/:id/{pause,resume,next,previous,stop}` | the HA media_player service on that zone |
| `PUT /zones/:id/volume` | `{percent, mode}`. Room: `volume_set`. Group, `mode:"balance"` (default): every member moves by the same step, keeping their mix; `mode:"same"` (or members unknown): `volume_set` on the group, which sets every member to the same level. |
| `PUT /zones/:id/prefs` | `{hidden?, order?, default_volume? (null clears)}` |

Errors are `{error, service, reason}`: HA not connected / not answering is a
502 with the reason, never an empty room list; a zone missing from Spotify
carries its plain `reason` (offline, a member not reachable through Spotify,
or simply not listed); Spotify unlinked/unreachable puts `spotify.reason` on
the answer and on every zone.

## Play by search (fallback)

A zone Spotify does not list (the Office Dot, Main floor and Everywhere on
2026-12-19) can still play by **search**: tick "Play by search instead" on
that zone, then tap an item. casa sends Alexa the item's words ("Jesus jam
playlist", "Song by Artist") through HA; Alexa plays its best match on
Spotify. It is labelled as not exact every time, and it never happens unless
ticked.

## What Devon can do

- Office Echo Dot: say "Alexa, play Spotify" on it once (or check its music
  service in the Alexa app); then Office, Main floor and Everywhere should
  play exactly.
- More groups: make them in the Alexa app (Devices > + > Combine speakers >
  Multi-room music); casa picks them up within 10 minutes (or on refresh).
- Optional: move the Basement bedroom Dot to HA area `basement_bedroom` (it is
  in `tv_area`, so it shows as "Basement").
