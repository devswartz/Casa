# Music: Spotify on the Echo Dots

Media → **Music** (`#music`) plays Spotify on the house's Echo Dots through
**Spotify Connect**, using the Spotify Web API. Each person links **their own**
Spotify account (Devon and Vida separately); casa never shares one person's
Spotify with the other.

What it does:
- link and unlink your Spotify;
- search (songs, albums, artists, playlists);
- your playlists, recently played songs and Liked Songs;
- seek, shuffle and repeat.

WHERE it plays is a set of **rooms** (docs/music-rooms.md): the page names
rooms and floors, never a speaker or device. The `/api/v1/spotify` device, transfer and player routes below are
still there for single-device use.

## What it cannot do (honestly)

- **Alexa groups are Spotify Connect devices.** An Alexa multi-room group
  (Upstairs, Downstairs, Cooking, ...) appears in Spotify's device list like a
  single Dot (its id is the leader Echo's id with an `_amzn_N` suffix), so
  casa plays an exact playlist on a group and Alexa keeps the speakers in
  sync. A group seems to be listed only while Spotify can reach every speaker
  in it (checked live 2026-12-19: Office Echo Dot, Main floor and Everywhere
  were missing, exactly the three that contain the Office Dot; probable, not
  proven). An idle Echo drops off the list; casa wakes it through Alexa
  (HA play_media "Spotify") before an exact play and waits up to 15 s for it
  (docs/music-rooms.md "Waking a speaker Spotify dropped"). The Music page is now
  room-, floor- and group-centric: see docs/music-rooms.md.
- **Premium only for playback.** Spotify allows remote control (transfer, play,
  pause, skip, volume) for Premium accounts only. A free account can still
  link, search and see playlists; casa says "not Premium" instead of failing
  silently. That is said only when Spotify reports product `free`/`open`. If
  `/me` gave no product ("unknown"), casa claims nothing (`premium: null`, no
  warning), re-asks `/me` on status at most once an hour, and still attempts
  player commands, so Spotify's own PREMIUM_REQUIRED (mapped to
  `premium_required`) speaks if the account really is free. Observed
  2026-12-19: `/me` for this app returns no `product` (nor `country`/`email`)
  at all, even with `user-read-private` granted, so "unknown" is the normal
  state here, not a fault (Spotify trimmed `/me` for development-mode apps).
- **Now playing** asks `/me/player?additional_types=track,episode` (without it
  a podcast comes back as `item: null`). With no item, the reason follows what
  Spotify said: a selected but idle speaker (`is_playing: false`, the usual
  case for an Echo Dot after a transfer) is "Nothing is playing on <speaker>";
  an ad, a private session (`device.is_private_session`) or a playing-but-unnamed
  item are each named only when Spotify reports them.
- **Controls follow Spotify's `actions.disallows`.** `/now` returns them as
  `disallows` (e.g. `["resuming","skipping_prev"]`) and the page disables those
  buttons. With no item loaded (an idle speaker reports `disallows: {}` yet
  refuses resume/skip) the transport buttons are hidden and only volume shows:
  start from a playlist or song. Spotify's 403 `RESTRICTION_VIOLATED` maps to
  `restricted`: "Spotify won't allow that right now (nothing playing on the
  speaker?)". A playlist tap is `PUT /me/player/play?device_id=<speaker>` with
  `context_uri`; checked live 2026-12-19 on an idle Echo Dot (at volume 0): it
  starts without a transfer first.
- A Dot shows up only while Spotify can reach it, and only for a Spotify account
  that is linked in the Alexa app (below).

## 1. Create the Spotify developer app (Devon, once)

1. Go to <https://developer.spotify.com/dashboard> and log in with Devon's
   Spotify account. Accept the developer terms if asked.
2. **Create app**:
   - App name: `Casa`
   - App description: `Casa home app: play Spotify on our speakers`
   - Website: `https://home.devswartz.com` (optional)
   - **Redirect URI**: `https://home.devswartz.com/api/v1/spotify/callback`
     (type it exactly, then press **Add**; no trailing slash)
   - "Which API/SDKs are you planning to use?": tick **Web API**
   - Tick the terms box, **Save**.
3. Open the app → **Settings**. Copy the **Client ID**. A client secret is
   **not needed**: casa uses the authorization-code flow with PKCE.
4. Still in the app → **User Management**: the app starts in *development
   mode*, where only listed Spotify accounts may use it. Add **Devon** and
   **Vida** (name and the email of each Spotify account). Without this, linking
   fails or every call says "not on its user list" (casa shows that reason and
   points here).

## 2. Set the env vars on CT117

Edit `/opt/casa/.env` on CT117 (it is gitignored and lives only on the box):

```
SPOTIFY_CLIENT_ID=<the Client ID from step 1.3>
```

Optional:

```
# Only if you prefer the confidential-client form; PKCE works without it.
SPOTIFY_CLIENT_SECRET=<the Client secret>
# Only if casa is ever served from another address. Must match the dashboard exactly.
SPOTIFY_REDIRECT_URI=https://home.devswartz.com/api/v1/spotify/callback
```

Then recreate the container so it reads the new environment:

```
ssh root@192.168.12.151 'cd /opt/casa && docker compose up -d api'
```

(The next normal deploy, `bash /opt/casa/scripts/deploy.sh`, does the same.)
Until `SPOTIFY_CLIENT_ID` is set, Music says "Spotify is not set up on this
casa yet" and does nothing else.

## 3. Link Spotify to Alexa so the Dots become Connect devices

1. In the **Alexa app**: **More → Settings → Music & Podcasts → Link New
   Service → Spotify**, and log in with the Spotify account (Devon's).
2. Optional: **Default Services** → set Spotify as the default for music.
3. Check: open the Spotify app on a phone → the speaker/devices icon. The Echo
   Dots should be listed by their Alexa names. If they are there, casa will
   list them too.
4. **Only one account.** An Echo is linked to one Alexa account and so to one
   Spotify account; that account is casa's **speaker pipe** and nobody else's
   Spotify needs (or can get) the speakers. Vida links her Spotify in casa
   only: she browses her own music and plays it on the rooms through the pipe
   (`docs/music-rooms.md` "One speaker pipe"). Her plays count in the pipe
   account's listening history.

## 4. Link each person's Spotify in casa

Each person opens **Media → Music** on their own casa sign-in and taps **Link
Spotify**. Spotify shows its account chooser (so the right person's account is
picked even on a shared device), asks for consent, and returns to
`/api/v1/spotify/callback`, which shows "Spotify linked" and goes back to Music.
**Unlink** on the Music page forgets that person's tokens on casa (to revoke
the app on Spotify's side too: spotify.com → Account → Apps → Casa → Remove
access).

## How it works

- Server: `src/spotify.ts` (client, PKCE, token store, plain reasons) and
  `src/spotify-routes.ts` (routes). Web: `web/assets/music-view.js`,
  `web/assets/music.css`. Tests: `test/spotify.test.mjs` (mocked fetch).
- Every route is behind the `media` surface (the same gate as Movies & TV) and
  acts as the signed-in casa person with their own Spotify link. Playing on
  the rooms, controls and the queue act on the speaker pipe's account
  instead (`docs/music-rooms.md` "One speaker pipe").
- **Tokens**: `/opt/casa/data/spotify/tokens.json` on CT117 (`/data/spotify/…`
  inside the container), mode 0600, keyed by casa person. `data/` is
  gitignored. Tokens are never sent to the browser, logged or printed. Access
  tokens are refreshed a minute before they expire (one refresh at a time per
  person); a refresh Spotify rejects (`invalid_grant`: access removed, or the
  link is older than Spotify's 6 months) ends the link. The reason is kept, so
  Music says why it stopped and "Link Spotify again" until the person does.
- **The callback** is the one route with no casa credential: Spotify's
  redirect carries a `state` that casa minted, single-use and valid for 10
  minutes, for the signed-in person who pressed Link. `src/server.ts` exempts
  exactly `GET /api/v1/spotify/callback` from the auth hook.
- Scopes: `user-read-private` (Premium or not), `user-read-playback-state`,
  `user-modify-playback-state`, `user-read-currently-playing`,
  `playlist-read-private`, `playlist-read-collaborative`,
  `user-read-recently-played`, `user-library-read`, `user-follow-read`.

### API (`/api/v1/spotify`)

| Method & path | Does |
|---|---|
| `GET /status` | configured, linked, account (name, product, premium), reason, group note, redirect URI |
| `POST /link` | `{ url }` to send the browser to Spotify |
| `DELETE /link` | unlink this person |
| `GET /callback` | Spotify's redirect (HTML page) |
| `GET /search?q=&type=track,album,artist,playlist` | slimmed results; `reason` when nothing found |
| `GET /playlists` | this person's playlists |
| `GET /recent` | recently played tracks `{items, reason}` (scope `user-read-recently-played`) |
| `GET /liked` | Liked Songs `{items, reason}` (scope `user-library-read`) |
| `GET /devices` | Connect devices (Echo Dots), `group_note`, `reason` when none |
| `PUT /transfer {device_id, play?}` | move playback to that speaker |
| `PUT /play {device_id?, context_uri?, uris?, offset_uri?}` | play an album/artist/playlist, tracks, or resume |
| `PUT /pause`, `POST /next`, `POST /previous` `{device_id?}` | controls |
| `PUT /volume {percent, device_id?}` | 0–100 |
| `GET /now` | what plays, where, progress; `reason` when nothing |

Recent and Liked need two scopes, and Change music's followed artists a
third (`user-follow-read`, see `docs/music-browse.md`), that links made
before 2026-12-20 do not have. Status lists them in `missing_scopes`. `/recent` and `/liked` answer
409 `relink_needed` ("link Spotify again (Unlink, then Link Spotify)"), and
the Music page shows a plain note. Unlinking and linking again grants them.
Nothing else needs them.

Errors are `{ error, service: "spotify", reason }` with a plain reason:
`not_configured` 503, `not_linked` 409 (never 401: that would read as a casa
sign-in problem; its reason says when Spotify ended the link), `already_linked` 409, `premium_required` 403,
`not_allowlisted` 403 (development mode, person not on the user list),
`no_active_device` 409, `device_not_found` 404 (the speaker left Spotify's list),
`relink_needed` 409 (a permission is missing), `spotify_unreachable` 502, `spotify_error` 502,
`rate_limited` 429, `quota_exceeded` 429, `token_store_unreadable` 500.

After a 429 casa asks that Spotify service nothing more until its
`Retry-After` is over, and the reason says how long that is.

## Not verified yet

- **Real audio.** The failure handling (2026-12-23) was tested against a
  mocked Spotify and fake speakers only: no play, wake or failure was tried on
  a real Echo.
- That the CasaHub iOS app's web view completes the Spotify sign-in and comes
  back (if it opens in Safari instead, link from Safari).
- Spotify ends every link 6 months after it was made. casa says so when it
  happens, but gives no warning before.
