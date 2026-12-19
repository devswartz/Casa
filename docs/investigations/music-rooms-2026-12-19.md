# Music by room, floor and group: what is possible (2026-12-19)

Design and feasibility for a Sonos-like Music tab: pick a **room, floor or
group**, play something there, control it. Read-only investigation; nothing
was played, paused or changed.

## What exists today (checked live)

**Home Assistant 2026.12.1** has the core **Alexa Devices** integration
(`alexa_devices`, aioamazondevices 18.0.4), already logged in. Not installed:
the HACS `alexa_media`, HA's `spotify`, Music Assistant.

| HA entity | Kind | HA area | Alexa group members |
|---|---|---|---|
| `media_player.living_room_dot` | Echo Dot | living_room | |
| `media_player.kitchen_alexa` | Echo Show 8 | kitchen | |
| `media_player.bedroom_dot` | Echo Dot | bedroom | |
| `media_player.office_echo_dot` | Echo Dot | office | |
| `media_player.basement_echo_dot` | Echo Dot | tv_area | |
| `media_player.basement_bedroom_echo_dot` | Echo Dot | **tv_area** (should probably be basement_bedroom) | |
| `media_player.everywhere` | Alexa group | none | all 6 |
| `media_player.main_floor` | Alexa group | none | Office, Bedroom, Kitchen, Living Room |
| `media_player.upstairs` | Alexa group | none | Bedroom, Kitchen, Living Room |
| `media_player.downstairs` | Alexa group | none | both basement Dots |
| `media_player.cooking` | Alexa group | none | Kitchen, Living Room |

HA floors: `upstairs` (level 2: living, kitchen, bedroom, office, ...) and
`basement` (level 1). So HA's floor "Upstairs" equals Alexa's "Main floor",
not Alexa's "Upstairs". Group members come from the integration's
diagnostics (`GET /api/diagnostics/config_entry/<id>`, "device cluster
members"). Entity attributes do not include them.

How the Alexa Devices entities behave, from the code:
- **play_media** sends Alexa a *search phrase* plus a provider id
  (`Alexa.Music.PlaySearchPhrase`), e.g. "Jesus jam playlist" with provider
  SPOTIFY. It is not an exact URI. Sent to a group entity, it goes to the
  group, and Alexa plays it in sync.
- **volume_set on a group** sets every member to the *same* value. The group's
  reported volume is the member average. Per-member volume_set works.
- pause/play/next/prev go to the media-control endpoint for that device or
  group. stop goes to each member. State, title, artist and art are reported
  per entity (Bedroom Dot showed "What A God - Live").

**Spotify Connect** (`/me/player/devices` with Devon's link through casa, read
three times) **does list Alexa groups** as devices: Upstairs, Downstairs and
Cooking appear alongside the single Dots. Each group's id is the leader Echo's
id with suffix `_amzn_2`/`_amzn_3`. **Missing:** Office Echo Dot, Main floor
and Everywhere, which are exactly the three that contain the Office Dot.
Probable cause: the Office Dot is not reachable through Spotify (not yet
proven). So `GROUP_NOTE` in `src/spotify.ts` and docs/spotify.md are
**wrong**: casa can already start synced Alexa groups through Connect.

**casa** already reads HA (`CASA_HA_TOKEN`, websocket, used by the kitchen
Alexa list mirror `src/kitchen-alexa.ts`). It has no Amazon cookie of its
own, and it should not get one: HA's login is the single Alexa session.

## Options

| Option | Sync | Exact playlist | Per-room volume | Devon must | Risk |
|---|---|---|---|---|---|
| A. Spotify Connect to the Alexa group device | Alexa's own, real | yes (URI) | group only | nothing new | groups missing whenever a member is not reachable through Spotify (Office now); Echo devices sometimes drop off the list until spoken to |
| B. HA alexa_devices play_media on the group | real | no (search phrase) | yes | nothing new | unofficial Amazon API; Devon re-logs in when the session ends |
| C. Music Assistant + Alexa provider | MA's own | yes | yes | add-on, skill, public URL | beta, heavy; not worth it |
| D. Start each Dot separately | **none**, and one Spotify account plays one stream | | | | rejected |
| Snapcast / AirPlay / Bluetooth multi | not available on Echo | | | | rejected |

A casa "custom group" can only be an **Alexa group**: synced playback across
Dots only happens inside Alexa. Groups are made in the Alexa app (Devices >
+ > Combine speakers > Multi-room music). casa discovers them through HA. I
found no supported API for creating them, and the unofficial one should not be
used.

## Recommendation: A + B, joined in casa

Use Spotify Connect for **what** plays (exact tracks, albums and playlists,
the casa search we already have) and HA alexa_devices for **where and how
loud**: per-room volume, per-room now playing, stop, and the group
membership. If a zone has no Connect id, casa says why ("Office Dot is not
reachable through Spotify"). As a fallback, casa can run B's search-phrase
play with a visible "plays by search, not exact" note. It never fails
silently.

**Data model.** Rooms, floors and groups are not stored in casa; they are
read from HA:
- room = an Alexa device entity → its HA device area → that area's floor
- group = an Alexa `WHA` device with its members (diagnostics, cached about
  10 min)
- floor zone = the Alexa group whose members equal the Echoes on that HA floor
  (matched automatically; casa shows "no Alexa group for Basement" with the
  Alexa-app step if none exists)
- Spotify id = joined by exact device name (Alexa names = Connect names
  today)

casa stores only small preferences in SQLite (`music_zone_prefs`: zone id,
hidden, order, optional default volume per room applied before a group
starts). Volume itself lives on the Echo, so it is never cached as truth.

**API** (`/api/v1/music`):
- `GET /zones` → `{rooms[], groups[], floors[]}`, each with state, title,
  artist, art, volume, members, `spotify_id|null`, `reason`
- `PUT /zones/:id/play {uri|context_uri, offset?}` → Connect play on the zone
  (409 + reason if none); `{search, provider}` → HA fallback
- `PUT /zones/:id/{pause|resume|next|previous|stop}`
- `PUT /zones/:id/volume {percent}`: room → HA volume_set; group → every
  member (option "keep balance": shift each member by the same delta)
- live updates: HA websocket `state_changed` for the 11 entities → existing
  SSE

**UI.** A Rooms list grouped by floor. Each row shows now playing, a
play/pause button and a volume slider. A row for a playing group expands to
its members, each with its own slider. Each floor header has a "play here"
button. The picker reads "Play *Jesus jam* in [Living Room | Upstairs |
Everywhere | ...]". Groups appear with their members and a "Make a new group
in the Alexa app" hint. The single-speaker device picker goes away.

## Phases

1. Read-only Rooms view: `GET /zones`, now playing and volume per room and
   group, live. Fix GROUP_NOTE and the docs.
2. Play to a zone by Connect id; transport controls; per-room and per-group
   volume through HA.
3. Floor matching and preferences (order, hide, default volumes); HA
   search-phrase fallback for zones Connect does not list.

## Devon's steps (none are credential steps today)

1. Office Echo Dot: say "Alexa, play Spotify" on it once, or check in the
   Alexa app that Spotify is its music service. Then casa should list Office,
   Main floor and Everywhere.
2. If he wants more groups (e.g. Kitchen + Office), create them in the Alexa
   app. casa picks them up.
3. Optional tidy-up: move the Basement bedroom Dot to area basement_bedroom.
   Decide whether Alexa's "Upstairs"/"Main floor" names should match HA's
   floors.
4. Later, only if Amazon ends HA's session: re-log in to Alexa Devices in HA
   (credential, his).
