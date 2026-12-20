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
| `GET /zones[?fresh=1]` | `{rooms[], groups[], floors[], spotify:{linked,reason}, members_reason, updated_at}`. Each zone: `id` (entity object id), `kind`, `name`, `area`, `floor`, `online`, `state`, `title`, `artist`, `album`, `art`, `volume` 0–100, `members`, `groups`, `spotify_id` or `reason`, `can_search`, `can_wake`, `wake` (the zone ids casa would wake), `hidden`, `order`, `default_volume`. Each floor: `rooms`, `group` or `reason`. |
| `PUT /zones/:id/play` | `{context_uri}` or `{uris[, offset_uri]}`: Spotify Connect play on the zone's id (exact). No id but `can_wake`: casa **wakes** it first (below), then plays exactly; the answer has `woke: true` and a `note` saying what was woken. Not listed after the wake: **409** `wake_failed` with the reason. No id and cannot be woken: **409** `not_on_spotify` with the zone's reason. `{search}`: HA `media_player.play_media` (provider `SPOTIFY`): Alexa searches by name; answers `note` "Plays by search, not exact". |
| `PUT /zones/:id/{pause,resume,next,previous,stop}` | the HA media_player service on that zone |
| `PUT /zones/:id/volume` | `{percent, mode}`. Room: `volume_set`. Group, `mode:"balance"` (default): every member moves by the same step, keeping their mix; `mode:"same"` (or members unknown): `volume_set` on the group, which sets every member to the same level. |
| `PUT /zones/:id/prefs` | `{hidden?, order?, default_volume? (null clears)}` |

Errors are `{error, service, reason}`: HA not connected / not answering is a
502 with the reason, never an empty room list; a zone missing from Spotify
carries its plain `reason` (offline, a member not reachable through Spotify,
or simply not listed); Spotify unlinked/unreachable puts `spotify.reason` on
the answer and on every zone.

## Waking a speaker Spotify dropped

An idle Echo drops off Spotify's Connect list, and with it every Alexa group
holding it (on 2026-12-19: the Office Dot, so Office, Main floor and
Everywhere). Polling `/me/player/devices` does not bring it back; speaking to
it does. So when exact items are played on such a zone, casa:

1. sets the rooms' default volumes (if any), so the wake is not loud;
2. **wakes** the speakers Spotify does not list through HA: a room wakes
   itself; a group wakes only its members Spotify does not list (or the group
   entity, when every member is listed but the group is not). The wake is
   `media_player.play_media` with search phrase `Spotify`, provider `SPOTIFY`
   (`WAKE_PHRASE`), which is what "Alexa, play Spotify" does: it starts
   Spotify on that Echo, briefly audible;
3. asks Spotify for the person's devices every 1.5 s, up to **15 s**, until the
   **zone itself** (the room, or the group) is listed;
4. plays the exact items on it through Connect, as normal. The answer's
   `note` says what was woken.

If the zone is not listed in time, nothing else is tried: the play is a
**409 `wake_failed`** whose reason says what was woken, what is still missing
(a member still not listed, or "is on the list now, but the group is not
yet"), or why Spotify could not be asked; casa pauses what the wake started
(and says so if HA refuses). HA refusing the wake itself is a 502 naming it.
Two plays at once on the same zone share one wake.

A zone casa cannot wake (`can_wake: false`) keeps the plain 409
`not_on_spotify`: HA reports the speaker (or a member) unavailable, Alexa
reports it offline, Spotify lists it as restricted, or Spotify is not linked.
The page shows a wakeable zone as "Wakes when played" (a calm note, not an
alert) and says "Waking … through Alexa, then playing…" while it waits.

**No keepalive.** The only known way to keep an Echo on Spotify's list is to
play Spotify on it, which is audible; nothing casa can do silently (reading
the device list, HA state) keeps it there. So casa wakes on demand instead of
on a timer.

## Play by search (fallback)

A zone Spotify does not list and casa cannot wake can still play by **search**: tick "Play by search instead" on
that zone, then tap an item. casa sends Alexa the item's words ("Jesus jam
playlist", "Song by Artist") through HA; Alexa plays its best match on
Spotify. It is labelled as not exact every time, and it never happens unless
ticked.

## What Devon can do

- Office Echo Dot: casa now wakes it by itself when Office, Main floor or
  Everywhere is played. If a wake keeps failing, check its music service in
  the Alexa app.
- More groups: make them in the Alexa app (Devices > + > Combine speakers >
  Multi-room music); casa picks them up within 10 minutes (or on refresh).
- Optional: move the Basement bedroom Dot to HA area `basement_bedroom` (it is
  in `tv_area`, so it shows as "Basement").
