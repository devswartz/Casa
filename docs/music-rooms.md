# Music by room

Media → **Music** (`#music`) is about **rooms**, never speakers. The page never
names an Echo, a Dot, an Alexa group or a Spotify Connect device, and casa's
errors don't either. It has two parts:

- **Now playing** (top): the **household's** music, the speaker pipe's
  Spotify (see "One speaker pipe" below), wherever it plays (started here, on
  a phone, or by voice). Everyone signed in sees the same card. It shows art,
  title, artist, where it plays ("Office", "Upstairs", "Everywhere", "Playing
  on a phone") and, for music casa started, **Started by Vida** (or "you").
  Controls: a seek bar, shuffle, previous, play/pause, next and repeat.
  **Change music** opens a Spotify-style sheet (Home, Search, Your Library,
  album/playlist/artist pages, Queue; `docs/music-browse.md`). It
  plays on the rooms chosen at the top of the sheet: the rooms on now, or
  those picked while nothing plays. When nothing plays, the card says
  "Nothing playing" and offers *Pick music*.
- **Where**:
  - Chips: **Everywhere**, one per floor (**Upstairs**, **Basement**), and
    **All off**.
  - One **All rooms** volume when more than one room plays.
  - Then each floor's rooms as big toggles. Tapping a room adds it to the
    music or takes it out.
  - Each room has its own volume, and **Only here** (or **Move here**) sends the music
    to that room alone in one tap.
  - A room playing something else (a timer, the radio by voice) says
    "Also playing: …".
  - An offline room is greyed out with the reason.
  - **Edit rooms** hides and shows rooms.
  - While nothing plays, tapping rooms picks where the next music goes.

The page polls `GET /api/v1/music/state` every 3 s while open. It skips a poll
while a slider is being dragged or an action is running, and every action
answers with the new state. Code:
- `src/music-rooms.ts`: the room model, the plan, quiet holds and state.
- `src/music-zones.ts`: the HA and Spotify join, and the wake.
- `src/music-routes.ts`: the API.
- `web/assets/music-view.js` and `web/assets/music.css`: the page.

Tests: `test/music-rooms.test.mjs`, `test/music-household.test.mjs` (two
accounts, one speaker pipe), `test/music-view.test.mjs`,
`test/music-zones.test.mjs` and `test/music-slider-browser.test.mjs` (a real
browser dragging the sliders against a fake casa whose speakers lag and whose
polls are stale).

## Volume

**The sliders (page).** While a finger (or mouse) is down on a volume slider:
- no poll or answer repaints the page; a repaint that comes due waits until
  the finger lifts, so the dragged slider is never replaced;
- the value is sent at most every 500 ms, with a trailing send, and the final
  value is always sent on release (the server paces what reaches Alexa anyway,
  see below);
- every send is numbered; an answer to an older send never overwrites a newer
  one.

After release the slider keeps the value let go at until the speaker reports
the same level (within 10, the Echo's step) or 6 s pass, whichever comes
first. A refused change shows the reason and the slider goes back to what the
speaker has. A drag the browser never ends (a lost pointerup) is let go after
5 s without movement.

**Why the slider used to jump back (found live 2026-12-20).** Amazon
rate-limits Alexa volume commands per account: a few in a burst, then
`429 Too Many Requests`. HA's `alexa_devices` answers `volume_set` at once and
sends the command 0.3 s later; a 429 is only *logged* ("Failed to send batch
of N operations", HA `system_log`), and the library retries it after 2 s and
5 s, so an older level can land late. casa used to forward every slider step
(about 5 a second): HA said 200 to all of them while Amazon dropped most, the
speaker never changed, and when casa's hold ran out the old reading won. On
the live system: 83 volume PUTs in a few minutes, every one 200; Kitchen and
Living Room never changed; 46 "Too Many Requests" in HA's log; a probe at one
set a second lost 11 of 20 and ended at the wrong level.

**The server sends paced, and checks.**
- One queue for the whole account: only the newest level per speaker is kept,
  and every speaker waiting goes in one send (All rooms is one batch). A send
  goes at once if the last one was at least 2 s ago (`VOLUME_GAP_MS`), else
  when the gap has passed. A slider drag therefore costs a few commands, and
  the let-go value is always the last one sent.
- For 8 s after a send (`VOLUME_HOLD_MS`) `/state` answers with casa's level,
  not HA's reading (HA and the Echo lag). After that, a reading within 10 of
  it is the speaker agreeing (the Echo rounds); casa keeps answering its own
  level while that holds.
- A reading still at the old level, or at one of casa's own earlier levels,
  means the send was lost or an older one landed late: casa sends its level
  again, up to three sends in all. Then it gives up: `/state` shows the real
  level and that room's `volume_note` says the change was not taken (for 30 s).
  It never goes back silently.
- Any other reading is a person (voice, the Echo's buttons): HA wins.
- A refused set (HA itself answers an error) drops the hold and is an error.
- Quiet holds (group playback) set volumes at once, not paced: order matters
  there.

**On a phone** every room is a full-width card: the room's on/off and
**Only here**/**Move here** are separate 48 px targets in the top row, and the
slider has a row of its own across the card (52 px touch height, 34 px thumb).
Sliders use `touch-action: pan-y`, so a vertical swipe that starts on one still
scrolls the page and a sideways drag moves it. All rooms is the same.

**All rooms is proportional.** Each speaker has a **base** level and each
person a **gain**, both in `casa.db` (`music_volume_base`,
`music_volume_gain`). A speaker plays at round(base x gain), clamped to 100;
rounding happens only when casa writes the speaker, so bases keep their
precision.
- The All rooms slider shows the loudest room playing. Moving it to `t` sets
  gain = t / (the loudest room's base): rooms at 25 and 50 go to 12.5 -> 13 and
  25 at All rooms 25, to 0 and 0 at 0, and back to 25 and 50 at 50.
- At 0 every room is silent but the bases are kept, so raising it restores the
  mix. Raising past a room's 100 clamps that room; the others keep climbing.
- Moving one room's slider sets that room's base to level / gain (or the last
  non-zero gain, while All rooms is at 0).
- A room whose level is not what casa last set (a voice change, the Echo's
  buttons, a room joining) is re-anchored from its real level, so it joins the
  mix where it is. A room with no base yet starts from its level.
- If every base is 0, All rooms raises every room to the same level.
- `rooms[].balance` (0..1, the room's base over the loudest base) is in
  `/state` for rooms that are on; the page uses it to move the room sliders
  live while All rooms is dragged.

## What is possible, and what is not (investigated 2026-12-20)

- **One stream per Spotify account.** Spotify Connect plays on ONE device at a
  time per account. "Kitchen and Office" is therefore only possible when one
  Connect device covers both rooms: an **Alexa multi-room group**, which
  Spotify lists as a device under the group's name.
- **casa cannot create Alexa groups.**
  - HA's `alexa_devices` integration has no service to create or edit groups,
    and no `media_player.join`.
  - Amazon's group API needs the Amazon account login (a credential step for
    Devon, not for casa), and it is not public.
  - So the groups are whatever exists in the Alexa app. casa reads their
    members from the integration's diagnostics, which need an admin HA token.
- **Any set of rooms still works**, through a *carrier* and *quiet holds*:
  1. casa picks the Connect device whose speakers cover the requested rooms
     with the fewest extra speakers. Ties go to a device Spotify already
     lists (no wake needed), then to the one already playing.
  2. Every extra speaker in that group is **held quiet**: its volume is set to
     0, and its own volume is kept in `casa.db` table `music_room_holds`.
  3. Holds are released (volume restored) as soon as they are not needed: a
     different set of rooms, All off, the music stopping, or Spotify moving
     elsewhere.
  4. A minute-long reconcile in the server also restores them with no page
     open.
  - Example: Kitchen + Office has no exact group, so it plays on *Main floor*
    with Living Room and Master Bedroom held quiet.
  - The state's `via` says `room`, `group` or `group_quiet`, plus the quiet
    room ids. The page says "Master Bedroom is kept silent so the music stays
    in sync".
- **Side effect of a hold:** a held Echo also answers Alexa voice requests at
  volume 0 until it is released. If someone raises a held room's volume (by
  voice or in the Alexa app) more than 15 s after the hold, casa treats that
  as the room wanting the music: it drops the hold and lets the room play.
- **Order of operations when the rooms change** (no blast of sound in a room
  that should be silent):
  1. quiet the extras;
  2. release the holds on rooms that are joining;
  3. wake the carrier if Spotify doesn't list it;
  4. play, transfer or resume. An Echo that has gone to sleep can stay on
     Spotify's list while Spotify answers "device not found" (seen live on the
     Office Dot, 2026-12-20). Then casa wakes that room through Alexa
     ("Spotify"), and tries again 4 times, 2.5 s apart, taking a new id if
     Spotify lists one. If it still fails, casa pauses the wake and answers
     **409 `wake_failed`** naming the room;
  5. release the rest.
- **Pause and play answer at once.** Spotify reports a pause or a play a
  second or two late. For 4 s casa's answer shows what it just did, and the
  page looks again 1.5 s after any action to pick up a skip or a move.
- **All off** pauses Spotify and remembers the rooms. Play/resume afterwards
  puts the music back in the same rooms.
- **Turning off a room that plays something else** (not this person's
  Spotify) pauses that speaker through HA.
- **casa never acts on what it cannot read.** If Spotify or HA cannot be read,
  state says why (`idle_reason`, `rooms_reason`), and the reconcile does
  nothing.

## The rooms in this house (live, 2026-12-20)

Rooms are HA **areas** that hold an Alexa speaker, grouped by HA **floor**:

| Floor | Rooms |
|---|---|
| Upstairs | Kitchen, Living Room, Master Bedroom, Office |
| Basement | Basement (both basement Dots are in HA area `tv_area`) |

Alexa groups: Everywhere, Main floor (exactly Upstairs), Upstairs (Living
Room, Kitchen, Master Bedroom), Downstairs (both basement Dots) and Cooking
(Kitchen, Living Room). A speaker with no HA area shows as a room named after
the speaker's place, with id `x_<entity>`.

## API (`/api/v1/music`, `media` surface)

Every change answers with the new state, or a plain `{error, reason}` in room
words.

| Route | Does |
|---|---|
| `GET /state[?fresh=1]` | The fields, in order:<br>• `spotify:{configured,linked,reason,account,missing_scopes}`<br>• `now`: `null`, or `{playing,title,artist,album,art,uri,duration_ms,progress_ms,shuffle,repeat,disallows,rooms[],label,elsewhere}`<br>• `idle_reason`<br>• `rooms[]`: `{id,name,floor,status: playing\|paused\|off\|other\|unavailable,on,other,volume,volume_note,balance,can_play,note,hidden}` (`volume_note`: the room's last volume change was never taken, else null)<br>• `floors[]`, `chips[]`<br>• `rooms_reason`, `via`, `updated_at`<br>`fresh=1` asks Spotify now and re-reads HA's registries. |
| `PUT /rooms` | `{rooms:[ids]}`: the music plays in exactly these rooms. `[]` is All off. |
| `PUT /rooms/:id/on`, `/off`, `/only` | Adds the room, takes it out, or sends the music to it alone. |
| `PUT /rooms/:id/volume` | `{percent}`. Sets that room's base (see Volume). A held room only updates the volume it gets back. |
| `PUT /rooms/:id/prefs` | `{hidden}` |
| `PUT /volume` | `{percent}`: All rooms. Every room playing is scaled by the same factor so the loudest is at `percent` (see Volume); a room that refuses is named in a 502 `ha_refused`. |
| `PUT /play` | `{context_uri}` or `{uris[, offset_uri]}`, plus optional `rooms`. With no `rooms`, it plays in the rooms on now. With no rooms at all, the answer is 409 `pick_rooms`. |
| `PUT /player/{pause,resume,next,previous}` | Controls this person's Spotify. Resume after All off puts back the remembered rooms. |
| `PUT /player/seek` `{position_ms}`, `/player/shuffle` `{on}`, `/player/repeat` `{mode: off\|context\|track}` | Spotify |

The older `/zones` routes (below) are still served. The page no longer uses
them.

## Zones layer (used underneath)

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
live HA cache on every request; the Music page polls `/state` every 3 s while open.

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

## One speaker pipe (household music)

An Echo can be linked to only **one** Alexa account, and through it to one
Spotify account. So only that Spotify account can ever play on the speakers;
we call it the **pipe**. casa finds it, never by name: it is the linked
account whose Spotify Connect list contains the house's speakers (the most of
them, if several do). It is remembered (`music_meta` in `music-holds.db`) for
the times an idle Echo drops off every list, and re-checked every 30 s. With
one person linked, that person's account is the pipe. When no account lists
the speakers and none was ever found, plays answer **409 `no_pipe`** with the
plain reason; nothing is guessed and nothing is woken.

- **Browsing is each person's own.** Search, Recently played, Liked Songs and
  playlists use the signed-in person's own token (`docs/music-browse.md`).
- **Playing on rooms always goes on the pipe's stream.** Tracks, albums and
  artists are sent as they are. A playlist the pipe account cannot open (the
  other person's private playlist) is read with the browsing person's token
  and sent as a list of songs, starting at the tapped one, at most 100
  (Spotify's limit here; the answer's `note` says so when it is cut). Liked
  Songs and Recently played already go as song lists. Podcasts and episodes
  cannot be played on the rooms from casa, and casa says so plainly (400). A
  playlist with only local files says it has no songs Spotify can play (409
  `cannot_play`).
- **Controls, room toggles, volume and Add to queue act on the pipe's
  stream**, whoever taps them, including a person with no Spotify link (they
  see and control what plays; only *Pick music* asks them to link). Every
  play and player command is audited with who did it.
- **Household state is the pipe's stream.** Other accounts' playback away
  from the speakers (Vida's MacBook) is not shown on this page.
- **"Started by"**: casa records who started the last play on the rooms
  (`music_meta` key `started`) and shows "Started by Vida" (or "you").
- **Listening history**: everything played on the rooms, whoever picked it,
  counts in the **pipe account's** Spotify history and recommendations
  (Devon's, as linked today), not the picker's.
- **The wake** ("Alexa, play Spotify") only ever runs for the pipe account.

Why (found live, 2026-12-20): Vida's Spotify listed only her MacBook. A play
from her account woke the Echo through HA; Alexa started **Devon's** Spotify
there (the Echo's linked account); Vida's list never showed the speaker, so
after 15 s casa paused the wake (Devon's music) and answered `wake_failed`.
Both accounts were commanding the same Echo and nothing ended up playing.
With one pipe, a second account never commands a speaker, and polling
`/state` only reads Spotify (no play, transfer, pause or wake).

## When something fails

Every failed play, room change or control answers
`{error, reason, what, room, account, by, detail}`: the plain reason, and one
line saying what was tried, in which room, on whose Spotify and who asked
("Tried to play · Kitchen · on Devon's Spotify · asked by you"). The page
shows both, and the audit log records the failure (`music failed: <code>`).
The pipe's reasons are never worded as the viewer's own.

- **Accepted but silent.** Spotify can say yes and play nothing. If the music
  is not playing 8 s after a play, `/state` carries a `problem` and the page
  shows it. It goes away when the music plays.
- **Nothing half done.** When a play fails, rooms casa had just made quiet get
  their volume back and a wake is paused. The exception: Spotify did not
  answer the play itself, so it may be playing; the quiet rooms wait until
  Spotify says.
- **Never on a guess.** When Spotify cannot be read, All off and room changes
  answer 502 `spotify_unreadable` and change nothing. An unreadable speaker
  list is not an empty one, so it never moves the pipe to the other account.
- **The pipe's link ended or was removed**: 409 `no_pipe` naming whose it was;
  the other account does not take over the speakers silently.
- **One change at a time.** Changes for the pipe wait for each other, and a
  page that reads during one never undoes it.
- **All off pauses only music that is in the rooms**, never someone's phone.
- **The page is out of date**: when a refresh fails, a line says that what is
  shown may be old, until one works again.

Tests: `test/music-errors.test.mjs`. All of this ran against fakes, not real
speakers.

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
The room API wakes the same way before it plays, moves or resumes. A failed
wake says "<room> didn't wake up for Spotify in time, so nothing was played.
Try again in a moment.", in room words.

**No keepalive.** The only known way to keep an Echo on Spotify's list is to
play Spotify on it, which is audible; nothing casa can do silently (reading
the device list, HA state) keeps it there. So casa wakes on demand instead of
on a timer.

## Play by search (fallback)

API only (`PUT /zones/:id/play {search}`); the Music page no longer offers it.
casa sends Alexa the item's words ("Jesus jam playlist", "Song by Artist")
through HA, and Alexa plays its best match on Spotify. The answer always
labels it as not exact.

## What Devon can do (optional, in the Alexa app)

- **Exact groups for the combinations he uses most** (Devices > + > Combine
  speakers > Multi-room music). Example: "Kitchen + Office". casa then plays
  them with no rooms held quiet, so voice keeps working in every room. casa
  picks a new group up within 10 minutes, or on the page's refresh.
- **Basement bedroom Dot:** move it to HA area `basement_bedroom`. It is in
  `tv_area` today, so both basement Dots show as one room, "Basement".
- **Office Dot:** Spotify often drops it from the list, and with it Main floor
  and Everywhere. casa wakes it when needed, which plays a short audible
  "Spotify" blip. If waking keeps failing, check its music service in the
  Alexa app.
