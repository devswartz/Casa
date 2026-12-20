# Music → Change music (browse)

**Change music** on Media → Music opens a full-height sheet that works like
the Spotify app: **Home**, **Search** and **Your Library** tabs; album,
playlist and artist pages; Liked Songs; a Queue view; Back navigation;
skeletons while loading; and a plain, visible error when something fails.

Everything plays on **rooms**, never devices: the room picker at the top of
the sheet ("Playing in Office", "Upstairs", "Everywhere") is the same room
model as the Music page (`docs/music-rooms.md`). Dot, Echo, group and phone
names never appear in the sheet.

Each person browses **their own** Spotify link: Devon sees Devon's library,
Vida sees Vida's. The server picks the link from the signed-in person; no
token ever reaches the browser.

## Endpoints (`/api/v1/music/browse`, surface `media`)

| Route | Answer |
|---|---|
| `GET /home` | shelves: recently played, your playlists, your top/recent artists, liked count |
| `GET /library` | playlists, saved albums, followed artists, Liked Songs entry |
| `GET /liked` | Liked Songs (first page) |
| `GET /search?q=&type=` | top result plus songs, artists, albums, playlists; `type` narrows to one kind |
| `GET /album/:id` | album with tracks |
| `GET /playlist/:id` | playlist with tracks, or `tracks_error: not_shared` (see below) |
| `GET /artist/:id` | artist, Popular songs, albums |
| `GET /queue` | now playing and up next |
| `POST /queue {uri}` | add a song to the queue (audited); 409 `nothing_playing` when nothing plays |

Playing goes through the existing `PUT /api/v1/music/play` with `rooms`, so
the room rules (quiet holds, waking a stale room) apply unchanged.

Errors are `{ error, reason }` with a plain reason, as elsewhere in casa.
A part that needs a permission the link lacks answers
`{ error: "relink_needed", scope, reason }` and the sheet shows a
**Re-link Spotify to enable** prompt (it unlinks nothing; the button starts
the normal link flow, which is the person's own step).

## What Spotify allows (development mode, since February 2026)

- No new releases or featured/browse playlists: Home is built from the
  person's own recent plays, playlists, artists and Liked Songs.
- No artist top tracks: **Popular** comes from a search for `artist:"name"`.
- Song lists are readable only for the person's **own** playlists. Others
  (Spotify-made, friends') show "Spotify shares the song list only for your
  own playlists. Play still plays it all." Play and Shuffle still work.
- Search returns at most 10 results per kind.
- **Play next** does not exist in the Web API (only "add to end of queue"),
  so each song's ⋯ menu offers **Add to queue**, **Go to album** and
  **Go to artist**, not Play next.

## Permissions

Followed artists need `user-follow-read`, added 2026-12-20 alongside
`user-read-recently-played` and `user-library-read`. Links made before then
lack it; status lists it in `missing_scopes`, and the affected parts show the
re-link prompt while everything else works. **Re-linking is Devon's (or
Vida's) step**: Unlink, then Link Spotify on the Music page.

## Code and tests

- Server: `src/music-browse.ts` (`MusicBrowse` over the per-person Spotify
  client; `registerMusicBrowseRoutes`).
- Web: `web/assets/music-browse.js` (pure HTML builders plus `createBrowse`),
  `web/assets/music-browse.css`; hooked into `music-view.js` by
  `createBrowse(...)` and the Change music button.
- Tests: `test/music-browse.test.mjs` (routes, per-person separation,
  relink, not_shared, escaping, no device words) and
  `test/music-browse-browser.test.mjs` (Playwright walk, screenshots to
  `/tmp/mb-*.png`; set `PLAYWRIGHT_FROM` to a directory whose Playwright has
  its browser installed). Fixtures: `fakeBrowseSpotify` in
  `test/music-fixtures.mjs`.
