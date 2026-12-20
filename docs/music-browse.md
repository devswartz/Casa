# Music → Change music (browse)

**Change music** on Media → Music opens a full-height sheet that works like
the Spotify app: **Home**, **Search** and **Your Library** tabs; album,
playlist and artist pages; Liked Songs; a Queue view; Back navigation;
skeletons while loading; and a plain, visible error when something fails.

## Search bar (every page)

A big rounded search bar sits at the very top of the sheet on every page
(Home, Library, album/playlist/artist pages, Queue), between Close/Back and
Queue. It is 50 px tall with 16.5 px text (iOS does not zoom) and a clear
button while there is text. The bar is built once per opening and never
repainted, so typing, the caret and the keyboard are never disturbed.

- Tapping it on any page opens **Search over that page** (Back returns there);
  on the Search tab it just focuses.
- Results come **live as you type** (280 ms after typing pauses; an older
  answer arriving late is dropped). Enter searches at once and closes the
  keyboard.
- Empty and focused, it shows **Recent searches**: newest first, each once
  (case-insensitive), at most 8, each removable (×), plus **Clear**. A query
  is kept when it is submitted, or when a result from it is opened or played
  (not every half-typed letter).
- Recent searches are **per person, on this device**: `localStorage`
  `casa.music.searches.<user>`, the user from `GET /api/v1/me`. If the person
  is not known, nothing is kept. They are only query text, never a token.
- Leaving Search (Back to Home, another tab, closing the sheet) empties the bar.

## Home: Recently played first

Home leads with **Recently played** in large type right under the search bar:

1. A 3-column grid of big art tiles (at most 6): the playlists, albums,
   artists and Liked Songs the person played from, newest first, **each
   once**. Playlist/album/artist contexts come first; songs played without a
   context (a list of songs, which is how casa plays Liked Songs) fold into
   their album after them. A playlist the person does not follow is looked up
   by id (at most 6 per load); if Spotify will not describe it (Spotify-made
   ones may 404 in development mode) the song's album stands in.
2. **Songs**: a sideways row of the recently played songs themselves (each
   once, up to 20) with big art. **A tap plays the song now** in the rooms
   picked, inside the playlist or album it was played from, so the rest
   follows (an artist or Liked Songs context plays in the song's album, since
   Spotify cannot start those at a given song).

Then **Your playlists** with **Liked Songs first**, then Your albums and Your
artists. Without the recently-played permission the Re-link prompt stands
under "Recently played" and Your playlists + Liked Songs take the big grid
instead of a row; a refused recently-played says why once.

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
| `GET /home` | shelves (recent, playlists, albums, artists), `recent_tracks` (songs, each with the `context` a tap plays it in), liked count |
| `GET /library` | playlists, saved albums, followed artists, Liked Songs entry |
| `GET /liked` | Liked Songs (first page) |
| `GET /search?q=&type=` | top result plus songs, artists, albums, playlists; `type` narrows to one kind |
| `GET /album/:id` | album with tracks |
| `GET /playlist/:id` | playlist with tracks, or `tracks_error: not_shared` (see below) |
| `GET /artist/:id` | artist, Popular songs, albums |
| `GET /queue` | now playing and up next on the rooms (the speaker pipe's stream, `docs/music-rooms.md` "One speaker pipe") |
| `POST /queue {uri}` | add a song to the rooms' queue, on the pipe's account (audited with who added it and, when it is not theirs, `account`); 409 `nothing_playing` when nothing plays |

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

## Playing what you browse on the rooms

Browsing uses your own Spotify; the rooms play on the household's one speaker
pipe (`docs/music-rooms.md` "One speaker pipe"). A tap on your own private
playlist, when you are not the pipe, is read with your token and played as
its songs from the tapped one (at most 100; the toast says so when cut).
Podcasts cannot be played on the rooms and the toast says that plainly.
Whatever you play counts in the pipe account's Spotify history.

## Code and tests

- Server: `src/music-browse.ts` (`MusicBrowse` over the per-person Spotify
  client; `registerMusicBrowseRoutes`).
- Web: `web/assets/music-browse.js` (pure HTML builders plus `createBrowse`),
  `web/assets/music-browse.css`; hooked into `music-view.js` by
  `createBrowse(...)` and the Change music button.
- Tests: `test/music-browse.test.mjs` (routes, per-person separation,
  relink, not_shared, escaping, no device words, Home order, recently played
  dedupe/lookups/contexts, recent-search helpers) and
  `test/music-browse-browser.test.mjs` (Playwright walks incl. the search bar,
  recents and the Re-link Home, screenshots to `/tmp/ms-*.png`; set `PLAYWRIGHT_FROM` to a directory whose Playwright has
  its browser installed). Fixtures: `fakeBrowseSpotify` in
  `test/music-fixtures.mjs`.
