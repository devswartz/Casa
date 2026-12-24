# Movies & TV — server API contract

Backend for the Movies & TV section (replacing the Jellyfin and Jellyseerr
apps). Code: `src/movies.ts` (upstream clients, shaping, status),
`src/media-profile.ts` (the iPhone DeviceProfile), `src/movies-routes.ts`
(routes). Tests: `test/movies.test.mjs` (mocked upstreams).

## Conventions

- Every route except the signed image route needs a casa session and the
  **`media` surface** (admin and member). A refused surface is `404 {error:"not_found"}`.
- Every route acts as **the signed-in person**: their own Jellyfin user (watch
  history, resume, Next Up) and their own Jellyseerr user (requests, permissions).
- **Errors are never empty lists.** Any failure is
  `{ "error": code, "service": "jellyfin"|"jellyseerr"|"radarr"|"sonarr"|"casa", "reason": "human sentence" }`:

  | HTTP | error | meaning |
  |---|---|---|
  | 400 | `bad_request` | bad id / missing field (checked before any upstream call) |
  | 403 | `no_media_user` | this casa user has no Jellyfin (or Jellyseerr) user mapped |
  | 404 | `not_found` | upstream has no such item |
  | 502 | `upstream_unreachable` | connection refused / timeout (reason says which) |
  | 502 | `upstream_error` | upstream answered non-2xx or refused casa's credential |
  | 503 | `not_configured` | the env for that upstream is empty |

  Show `reason` to the person.
- Times are seconds (`*_sec`), not Jellyfin ticks.

## Shapes

```ts
Images = { poster: string|null, backdrop: string|null, thumb: string|null }
  // same-origin signed paths: /api/v1/s/movies/img/<id>/<Primary|Backdrop|Thumb>/<tag>?exp=&sig=
  // append &w=<px> (snapped up to 160|320|480|780|1280|1920; default 480).
  // Stable for a UTC day, served `cache-control: private, max-age=86400, immutable`.
  // Episode: poster = the series poster, thumb = the episode still.

Item = {
  id, type: "Movie"|"Series"|"Season"|"Episode"|"Video"|"BoxSet"|...,
  name, series_id, series_name, season, episode, year,
  runtime_sec, rating, community_rating, overview,
  played: bool, progress_pct: number|null, position_sec: number|null,
  unplayed_count: number|null, favorite: bool, tmdb_id: string|null,
  images: Images
}

ItemDetail = Item & {
  genres: string[], tagline, status, people: [{name, role, kind}],
  media: null | {
    source_id, container, size_bytes, bitrate,
    video: {codec, width, height, bit_depth, range} | null,
    audio:     Track[],
    subtitles: Track[]          // Track.image = true for PGS/VobSub (burned in if shown)
  }
}

Track = { index, title, codec, language, default: bool, forced: bool,
          channels?: number, image?: bool, external?: bool }

TitleStatus = {
  state: "available"|"partial"|"downloading"|"requested"|"not_available",
  label: "Available" | "Partly available" | "Downloading 42%" | "Downloaded, importing"
       | "Requested" | "Requested (awaiting approval)" | "Not available yet",
  percent: number|null, eta: string|null,
  request: { id, state: "pending"|"approved"|"declined"|"failed"|"completed", by: string|null, mine: bool } | null,
  library_item_id: string|null   // Jellyfin item to play when it is in the library
}

DiscoverTitle = { type: "movie"|"tv", tmdb_id, title, year, overview,
                  poster, backdrop /* TMDB https URLs */, vote, status: TitleStatus }
```

## Library (Jellyfin)

| Method & path | Query / body | Response |
|---|---|---|
| `GET /api/v1/movies/status` | | `{ jellyfin, jellyseerr, downloads: "arr"\|"jellyseerr"\|"none", mapped, own_token, network: "lan"\|"away", playback_reporting: "own_token"\|"server_user"\|"server_key"\|"withheld"\|null, reason? }` |
| `GET /api/v1/movies/home` | | `{ libraries, resume: Item[], next_up: Item[], latest: Item[] }` (one call for the landing screen) |
| `GET /api/v1/movies/libraries` | | `{ libraries: [{ id, name, kind: "movies"\|"tvshows"\|"homevideos"\|"boxsets"\|..., images }] }` |
| `GET /api/v1/movies/resume` | `limit` (20) | `{ items: Item[] }` Continue Watching |
| `GET /api/v1/movies/next-up` | `limit`, `series_id` | `{ items: Item[] }` (episodes) |
| `GET /api/v1/movies/latest` | `library_id`, `limit` | `{ items: Item[] }` |
| `GET /api/v1/movies/libraries/:id/items` | `start` (0), `limit` (60, max 200), `sort` = `name`\|`added`\|`year`\|`rating`\|`played`, `played` = `true`\|`false` | `{ total, start, items: Item[] }` |
| `GET /api/v1/movies/search` | `q` (required), `limit` | `{ items: Item[] }` movies, series, episodes, videos |
| `GET /api/v1/movies/items/:id` | | `ItemDetail` |
| `DELETE /api/v1/movies/items/:id` | | `{ ok, id, name }`; removes a downloaded YouTube video (below) |
| `GET /api/v1/movies/series/:id/seasons` | | `{ items: Item[] }` (type Season) |
| `GET /api/v1/movies/series/:id/episodes` | `season_id` | `{ items: Item[] }` |
| `GET /api/v1/s/movies/img/:id/:type/:tag` | `exp`, `sig`, `w` | image bytes. Use the URLs in `images`; never build them. |

### Removing a YouTube download

YouTube videos get into Jellyfin from `ytdl-api.service` on CT102
(`/opt/youtube-dl/ytdl_service.py`, :8991): it downloads only the links it is
sent (HA card, iOS share shortcut) into `/data/media/youtube` (Devon) and
`/data/media/youtube-vida` (Vida). It has no subscriptions or download archive,
so a deleted video does not come back unless someone sends the link again.

`ItemDetail.removable` is true for a video inside one of those folders
(`CASA_MEDIA_YOUTUBE_ROOTS` overrides them) that Jellyfin says this person
`CanDelete`; guests never. `DELETE` re-checks both as that person (403
otherwise, 404 for a shelf they cannot see), then calls Jellyfin's
`DELETE /Items/{id}`, which deletes the file (and its subtitle and artwork
sidecars when the folder holds several videos). A file Jellyfin cannot delete
is an error with the reason. One limit: if the file is already missing (media
drive not mounted), Jellyfin only drops its entry and reports success, and the
video returns at the next scan.

## Playback

### `POST /api/v1/movies/items/:id/play`

Body (all optional):

```json
{ "audio_index": 3, "subtitle_index": 5, "start_sec": 1234,
  "media_source_id": "…", "quality": "auto" | "original", "network": "lan" | "away" }
```

- Send `audio_index` / `subtitle_index` **only when the person picked a track**.
  Omitted = the file's own defaults and the person's Jellyfin preferences.
- `start_sec`: resume point (use `Item.position_sec`).
- `network`: override casa's guess (from the request address) when the app knows
  better. Home = the LAN Jellyfin, no bitrate cap. Away = `media.puravidahome.net`,
  capped at `CASA_MEDIA_AWAY_MAX_BITRATE` (14 Mbit/s), which means **4K
  remuxes are video-transcoded when away**. `quality: "original"` lifts the cap
  (the person accepts buffering instead).

Response `PlaySession`:

```ts
{
  item_id, play_session_id, media_source_id,
  method: "direct" | "remux" | "audio_transcode" | "transcode",
  video_transcoded: bool, audio_transcoded: bool, burn_in: bool, reasons: string[],
  kind: "file" | "hls",      // file = progressive MP4 (range requests); hls = m3u8 (fMP4)
  url: string,               // absolute, straight to Jellyfin; carries its own credential
  alt_url: string|null,      // same stream via the other network (LAN <-> public)
  network: "lan" | "away", max_bitrate,
  start_sec, runtime_sec,
  audio: Track[], subtitles: (Track & { delivery: "Hls"|"External"|"Encode"|"Embed"|null, url: string|null })[],
  audio_index: number|null, subtitle_index: number|null   // what will actually play
}
```

Video bytes go phone ↔ Jellyfin directly, never through casa. In both kinds
the player seeks to `start_sec` itself after the stream loads. Text subtitles arrive inside the HLS manifest
(`delivery: "Hls"`) or as a sidecar `url` (`"External"`, direct play). Image
subtitles are burned in only when that track is the one shown (`burn_in`).

What the live library got (2026-12-02, 10.11.11, at home): MKV HEVC + EAC3/AC3/AAC → `remux`;
TrueHD/DTS/Opus default audio → `audio_transcode` (video copied); MP4 → `direct`;
AV1 and Dolby Vision profile 7 (dual layer) → `transcode`.

### Reporting: `POST /api/v1/movies/playback/{playing|progress|stopped}`

```json
{ "item_id": "…", "play_session_id": "…", "media_source_id": "…",
  "position_sec": 1234.5, "paused": false,
  "audio_index": 1, "subtitle_index": null, "method": "remux" }
```

Send `playing` once playback starts, `progress` every ~10 s and on
pause/resume/seek, and **always** `stopped` (page hide, close, end) — it ends
Jellyfin's ffmpeg and saves the resume point. Reports also keep the DAS drive
watchdog from flagging the drives.

Response:

```ts
{ ok: true, session_reported: bool, resume_kept_by: "jellyfin" | "casa",
  mode: "own_token" | "server_user" | "server_key" | "withheld", warning?: string }
```

When casa reports under a server API key, Jellyfin does not tie the session to
a person, so casa writes the person's resume point itself (Jellyfin's rules:
under 5% not kept, 90%+ marks it watched). `withheld` means casa's server token
belongs to a *different* person; the report is skipped so it cannot land in
their history (the transcode is still stopped, resume still saved). Show
`warning` if present.

## Offline downloads (CasaHub app)

Design and limits: `docs/manager/offline-downloads.md`. Code: `src/movies-offline.ts`
(rules), `src/movies.ts` (`offline downloads`), `web/assets/movies-downloads.js`,
`ios/Casa/Download*.swift`. `GET /status` has `offline: bool`; the page shows Download
only when it is true **and** the app has the `casaDownloads` bridge.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /api/v1/movies/items/:id/download` | session | | `{ item, options, audio, subtitles, image_subtitles }`; an option is `{ quality, copy, height, video_bitrate, estimated_bytes }` or `{ quality, unavailable: "why" }` |
| `POST /api/v1/movies/items/:id/download` | session | `{ quality: "standard"\|"small"\|"original", audio_index?, subtitle_index? }` | `{ ticket, person, item, quality, copy, height, video_bitrate, estimated_bytes, audio, subtitle }` |
| `POST /api/v1/s/movies/download/start` | ticket | `{ ticket, phone }` | `{ download_id, url, … }`; `url` is an HLS playlist on Jellyfin's public address |
| `POST /api/v1/s/movies/download/end` | ticket | `{ ticket, download_id }` | `{ ok: true }`; stops Jellyfin's conversion and frees the slot |
| `POST /api/v1/s/movies/download/progress` | ticket per event | `{ events: [{ event_id, ticket, position_sec, played, occurred_at }] }`, 1 to 100 | `{ results: [{ event_id, result, reason? }] }`; result `applied`, `older`, `ignored`, `gone` or `rejected` |

- The **ticket** is signed by casa and fixes the person, title, quality and tracks for 400
  days. The app needs no login to use it, so a queued download can start and a position can
  be sent when the web session has expired. It opens nothing else.
- The `url` contains the server's Jellyfin key, like a streaming URL. Fetch it at the moment
  of starting; never store it.
- One conversion per person and two in total; a slot lapses after 3 h.
- Progress is safe to repeat. The newest of the phone and Jellyfin wins, and "watched" is
  never taken back.
- Errors: 403 `bad_ticket`, 409 (someone is already downloading), 422 (this title cannot be
  downloaded this way), 507 (Jellyfin's disk is too full), 502 (Jellyfin). All have `reason`.
- The reviewer demo reports `offline: false`.

## Discover and requests (Jellyseerr)

| Method & path | Query / body | Response |
|---|---|---|
| `GET /api/v1/movies/discover` | `kind` = `trending` (default) \| `movies` \| `tv` \| `upcoming_movies` \| `upcoming_tv`, `page` | `{ page, total_pages, results: DiscoverTitle[] }` |
| `GET /api/v1/movies/discover/search` | `q`, `page` | same |
| `GET /api/v1/movies/discover/:type/:tmdb` | type `movie`\|`tv` | `DiscoverTitle & { runtime_min, genres: string[], seasons?: [{ season, name, episodes, status: "available"\|"partial"\|"requested"\|"not_available" }] }` |
| `GET /api/v1/movies/requests` | `take` (30) | `{ requests: [{ id, type, tmdb_id, title, poster /* TMDB w185 URL or null */, requested_at, status: TitleStatus }] }` this person's own |
| `POST /api/v1/movies/requests` | `{ type: "movie"\|"tv", tmdb_id, seasons?: number[] \| "all" }` (tv default `"all"`) | `{ id, state, status: TitleStatus }`. Filed as the person, so Jellyseerr applies their own approval rules. Audited. |

"Downloading N%" comes from the live Radarr/Sonarr queue when casa has their
keys, otherwise from Jellyseerr's copy of it. When `status.library_item_id` is
set, the title can be played: `POST /api/v1/movies/items/<library_item_id>/play`.

## Play on TV

Start a movie or episode on the living-room TV box's Jellyfin client
(Jellyfin Desktop, device `tvbox`), then drive it from the phone. Server:
`src/tv-play.ts`. Same `media` gate as every route here; guests are refused
(403) and a person needs a Jellyfin mapping. Off until `CASA_TV_LAUNCHER_URL`
and `CASA_TV_LAUNCHER_TOKEN` are set: `GET /tv` then says `enabled: false`
and the UI shows no TV buttons. The reviewer demo never has it.

| Route | Body | Answer |
|---|---|---|
| `GET /tv` | – | `{enabled, name, session: null \| {now_playing: {id,name,series_name,season,episode,runtime_sec} \| null, position_sec, paused, muted, volume, can_seek, can_volume, your_account}, note}`. `session: null` means Jellyfin is not open on the TV. `note` is set when the TV is signed in to someone else's Jellyfin account. |
| `POST /tv/play` | `{item_id, from_start?}` | **202** a job (below). 409 `busy` if another person's start is running or after 6 starts in 10 min; 503 `not_configured`; 403 `no_media_user`. The same person pressing again gets their running job back. |
| `GET /tv/jobs/:id` | – | the job; 404 if it is not yours |
| `POST /tv/control` | `{action, seconds?}`; action is one of `playpause pause unpause stop seek next previous volume_up volume_down mute`, and seek takes relative `seconds` (±3600) | `{ok, action}`; 409 `no_session` when Jellyfin is not open on the TV; 429 past 120 per minute |
| `POST /tv/home` | – | stops playback (saving your place), then the launcher's `POST /v1/home` closes Jellyfin on the box. `{ok, stopped}` |

Job: `{id, user, item_id, item_name, state: running|done|failed, step:
preparing|tv_on|starting_jellyfin|sending|playing|failed, message, error:
{code, reason} | null, warnings[], queued, start_sec}`. Poll it about every
1.2 s. The job carries on server-side if the phone sleeps. Error codes:
`busy`, `endpoint_missing`, `launcher_unreachable`, `launcher_refused`,
`launcher_error`, `tv_on_failed`, `tv_input_failed`, `no_session`,
`jellyfin_error`, `not_found`, `no_media_user`, `not_configured`. Each one
has a reason a person can act on.

**What a start does, in order:**
1. Reads the item **as the person**: their own resume point (unless
   `from_start`), and for an episode the rest of its season (up to 50 items).
2. `POST <launcher>/v1/play/prepare` with `Authorization: Bearer <token>`
   and body `{}`. A 409 `{ok:false,state:"busy",reason}` ends the job as
   `busy` and the TV is **not touched**. A 200 or 202 `{ok:true,state:"ready"|"starting"}`
   lets it go on. A 404 whose error is `no route …` (or has no body) is
   `endpoint_missing` ("the TV box doesn't have the Play on TV endpoint
   yet"). Any other 404 or 503 is `launcher_error` with the box's reason.
   A 401 or 403 is `launcher_refused`.
3. TV on. casa reads the TV's state from HA (`CASA_TV_HA_ENTITY`, default
   `media_player.living_room_living_room_tv`; unreadable = treated as "maybe
   off"). Job message "Turning on the TV…". `script.tv_power_on_safe` runs
   (retried once after 3 s if it errors: a TV asleep on the network can drop
   the first command), then casa polls the TV's state until it is no longer
   off (up to 20 s; still off = `tv_on_failed` "it still reports off"), then
   waits `CASA_TV_INPUT_DELAY_MS` (8 s) **only if it just turned the TV on**.
   Message "Switching the TV to HDMI 2…", `script.tv_select_input
   {source: "HDMI 2"}` (also retried once). An already-on TV skips the wait.
   If casa has no HA, a warning says to switch the TV on by hand.
4. Polls Jellyfin `GET /Sessions` every 1.5 s, up to 45 s
   (`CASA_TV_SESSION_TIMEOUT_MS`), for `DeviceName == tvbox` with
   `SupportsRemoteControl`. Message "Opening Jellyfin…". Halfway with no
   session it calls `POST /v1/play/prepare` again (idempotent) to open Jellyfin.
   If the job fails after casa turned the TV on, the TV is left on and the
   reason ends with "The TV is on."
5. `POST /Sessions/{id}/Playing?playCommand=PlayNow&itemIds=<ids>&startPositionTicks=<ticks>`
   (server credential). Before this, casa reads the item's MediaSources and
   picks the audio track itself (`pickStreams` in `src/tv-play.ts`): English
   first, commentary tracks skipped, then the main track (TrueHD/AC3, most
   channels, default flag as tiebreak); no English track falls back to the
   default/first one. It adds `mediaSourceId`, `audioStreamIndex` and
   `subtitleStreamIndex` (`-1` = none, unless the audio isn't English and an
   English subtitle exists). Only the first item of a queued season gets the
   pick; later episodes use Jellyfin's defaults. If the streams can't be read,
   it plays without these parameters and logs a warning.

**Per person: what is and is not kept separate.** The TV plays under the
Jellyfin account signed in **on the TV** (today `devswartz`). Jellyfin cannot
play on another client as a different user. So:
- The start position is always the pressing person's **own** resume point.
- When the TV's account is not that person, casa watches the TV session every
  15 s while it plays casa's queue. When an episode moves on, that episode is
  written as watched in the person's **own** account. When playback stops
  (from the phone, from the TV, or by Jellyfin closing), the last position is
  written there too. Jellyfin's 5% and 90% thresholds apply.
- The TV's own account **also** records the play. That cannot be avoided
  without signing the TV in as that person. `GET /tv`'s `note` says this.
- The watcher lives in casa's memory, so a casa restart mid-film loses the
  write-back for that film.

## Configuration (casa `.env`)

See `.env.example`, section "movies & tv". Per-person mapping is
`CASA_MEDIA_PEOPLE=devon:<jellyfin user id>[:<jellyseerr id>],vida:…`; the
Jellyseerr id is found from the Jellyfin id when omitted.

## Reviewer demo: the sample library

On the App Store reviewer demo only, every route above serves a built-in,
invented sample library instead of Jellyfin/Jellyseerr (`src/media-demo.ts`,
catalog `src/media-demo-catalog.ts`, files `demo/media/`). Switch:
`CASA_MEDIA_DEMO=1` in `.env.demo`, honoured only in fixture mode
(`CASA_FIXTURE_FILE`); set anywhere else, casa refuses to boot. Shapes are
identical; `GET /home` adds `sample: true` (the UI shows a "Sample library"
note) and `/status` adds `demo: true`. Play returns `kind: "file"` with a
same-origin signed URL to a 20-second generated clip
(`/api/v1/s/movies/demo/video/sample.mp4`). Progress, resume and requests are
in memory per casa user; nothing is sent to any upstream.
