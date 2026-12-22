# Audiobooks — server API contract

Backend for the Audiobooks section. casa proxies **Audiobookshelf** (ABS 2.36,
CT102 `:13378`) server-side; the ABS credential never reaches the phone.
Code: `src/books.ts` (ABS client, shaping), `src/books-routes.ts` (routes).
Tests: `test/books.test.mjs` (mocked ABS).

## Conventions

- Every route except the two signed `/api/v1/s/books/…` routes needs a casa
  session and the **`media` surface** (the same gate as Movies & TV). A refused
  surface is `404 {error:"not_found"}`.
- **Strictly per person.** Each casa person has their own ABS API key
  (`CASA_ABS_KEYS`); an ABS key acts as exactly one ABS user, so progress,
  Continue Listening and sessions are that person's own. A person with no key
  gets an error on every route except `/status` — never another person's
  library or progress, no fallback.
- **Errors are never empty lists.** Any failure is
  `{ "error": code, "service": "audiobookshelf"|"casa", "reason": "human sentence" }`:

  | HTTP | error | meaning |
  |---|---|---|
  | 400 | `bad_request` | bad id / missing field (checked before any upstream call) |
  | 403 | `not_configured` | this person has no ABS key: reason `no Audiobookshelf key for <person>` |
  | 404 | `not_found` | ABS has no such item / session (or the session is not this person's) |
  | 502 | `upstream_unreachable` | connection refused / timeout (reason says which) |
  | 502 | `upstream_error` | ABS answered non-2xx, refused the key, or wanted to transcode |
  | 503 | `not_configured` | `CASA_ABS_URL` is empty |

  Show `reason` to the person.
- Times are seconds (`*_sec`). `fraction` is 0..1.
- **Every ABS book library** the person can see is listed, in ABS order (not
  just "Audiobooks"). Items with no audio (the Ebooks library) are skipped, and
  a library that cannot be read fails the whole call (never a partial shelf).
  `CASA_ABS_LIBRARY` is an optional comma-separated list of library ids that
  restricts this.
- **Editions.** ABS cannot hold two narrations of one book in a library, so the
  same book can be several ABS items in different libraries (Harry Potter:
  Jim Dale / Stephen Fry / Full Cast). casa shows it as ONE entry: `Book.id`,
  title, cover and progress are those of the **default edition**, and
  `Book.editions` lists all of them (see below).

## Shapes

```ts
Progress = { position_sec: number, finished: boolean, fraction: number }
  // always present; a book never started is { position_sec: 0, finished: false, fraction: 0 }

Series = { name: string, sequence: string|null }

Book = {                       // list rows (home, items)
  id, title, subtitle: string|null, author: string|null, narrator: string|null,
  series: Series|null, duration_sec: number, cover_url: string|null,
  added_at: number /* ms epoch */, progress: Progress
}

Edition = {                    // one ABS item = one narrated version
  id,                          // the ABS item id: play, progress and detail all use it
  label,                       // chip text, from the narrator ("Jim Dale", "Stephen Fry", "Full Cast"); never in the title
  narrator: string|null, library: string, duration_sec: number,
  progress: Progress,          // THIS edition's own position (per person)
  last_played: number          // ms epoch of this person's last listen to it, 0 = never
}
  // Book.editions: Edition[] in ABS library order, always present, the book itself
  // included; length 1 when there is only one version (draw no switcher).
  // Book.id / title / progress / cover = the default edition: the one this person
  // listened to most recently, else the first library.

BookDetail = Book & {
  description: string|null,      // plain text
  chapters: Chapter[],
  tracks: [{ index, title, start_sec, duration_sec }]
}

Chapter = { index, title, start_sec, end_sec }
  // From ABS when it has chapters (m4b, metadata.json). Otherwise synthesized:
  // one chapter per audio file (mp3-per-chapter books), titled from the file.

cover_url
  // same-origin signed path /api/v1/s/books/img/<id>/<w>?exp=&sig=
  // Book rows: w=320 (grid thumbnail, ~10-20 KB JPEG). BookDetail: w=800.
  // The width is signed into the path: use the URL as given, never edit it.
  // Stable for a UTC day, served `cache-control: private, max-age=86400, immutable`.
  // null when ABS has no cover for the book (draw a placeholder).
```

## Library

| Method & path | Query / body | Response |
|---|---|---|
| `GET /api/v1/books/status` | | `{ audiobookshelf: bool /* URL configured */, mapped: bool /* this person has a key */, user: string\|null /* ABS username the key acts as */, library: { id, name }\|null /* the first */, libraries: { id, name }[], reason? }` (never errors; `reason` says what is wrong) |
| `GET /api/v1/books/home` | | `{ continue_listening: Book[], recent: Book[], series: [{ name, books: Book[] /* by sequence */, cover_url }] }` |
| `GET /api/v1/books/items` | `start` (0), `limit` (50, max 200), `sort` = `title` (default) \| `author` \| `added` \| `recent`, `q` | `{ total, start, items: Book[] }` |
| `GET /api/v1/books/items/:id` | | `BookDetail` |
| `GET /api/v1/s/books/img/:id/:w` | `exp`, `sig` | JPEG bytes. Use `cover_url`; never build it. |

- Grouping (`groupEditions`, src/books.ts): items of DIFFERENT libraries are
  one book when they share series name + sequence (titles may differ:
  "Philosopher's" vs "Sorcerer's Stone"); with no series, when normalised
  title (case, punctuation, "(Unabridged)", a leading "The" ignored; numbers
  kept) AND author match. Two items of the same library never merge; an item
  with no safe key stands alone. Items listed across `home`, `items` and
  `series` therefore appear once. `q` matches any edition (a narrator finds the book).
  Sort `recent` uses the latest listen across editions.
- `GET /items/:id` accepts ANY edition's id and returns that edition's chapters,
  progress and narrator, with the whole `editions` list. `play`, `sync` and
  `close` act on the one item id given: each edition keeps its own ABS progress.
- `continue_listening`: this person's own ABS progress, started and not
  finished (and not hidden from Continue Listening in ABS), most recently
  listened first.
- `recent`: newest additions first (20).
- `sort=author`: by the author's last name (ABS `authorNameLF`), then title.
- `sort=recent`: most recently listened by this person first, then the rest by title.
- `q`: case-insensitive match on title, subtitle, author, narrator and series.
  `total` counts the matches.

## Playback

### `POST /api/v1/books/items/:id/play`

Body (optional): `{ "device": "iphone" }` — a short label for this client
(letters, digits, `-`, max 32). ABS closes any session already open for the
same person **and device**, so the web UI and the phone app should send
different values. Default `web`. The web player sends `casa-web`, and
`casa-ios` when it is running in the iOS shell's native player
(`ios/Casa/BookAudio.swift`).

Opens an ABS play session (direct play: mp3/m4b/aac are all sent as they are,
no transcode). Audited.

```ts
PlaySession = {
  session_id: string,            // ABS session id; use for sync/close
  position_sec: number,          // where to start: this person's ABS resume point (0 if finished)
  duration_sec: number,
  tracks: [{ index, title, start_sec, duration_sec, url, mime }],
  chapters: Chapter[]
}
```

- `tracks` are the audio files in order; `start_sec` is the track's offset in
  the book. Book position = `track.start_sec + time within the track`. One
  track for m4b books, one per chapter for most mp3 books.
- `url` is a same-origin signed path through casa:
  `/api/v1/s/books/audio/<person>/<id>/<file>?exp=&sig=`. It needs no cookie
  or bearer, so `<audio>` and AVPlayer can load it directly (prefix the casa
  origin for AVPlayer). casa passes `Range` through and answers `206` with
  `Accept-Ranges: bytes`, `Content-Range` and the exact `Content-Length`
  (`200` for an unranged request, `416` past the end; `HEAD` gives the real
  length), so seeking works on any network. Valid **24 hours**; a `403` means call `play` again.
- `mime` is the file's type (`audio/mpeg`, `audio/mp4`, …).

### `POST /api/v1/books/playback/sync`

```json
{ "session_id": "…", "position_sec": 1234.5, "time_listened_sec": 15 }
```

Saves the position into ABS (`/api/session/:id/sync`): this person's progress,
resume on every device, ABS listening stats. `position_sec` is the book
position; `time_listened_sec` is real listening time since the last sync (not
the distance seeked). Send every ~15-30 s while playing and on pause.
ABS marks the book finished itself near the end. Response `{ ok: true }`.

### `POST /api/v1/books/playback/close`

```json
{ "session_id": "…", "position_sec": 1234.5, "time_listened_sec": 3 }
```

Final sync and close (`/api/session/:id/close`). Send on stop / page hide.
Omit `position_sec` to close **without** saving a position. Response `{ ok: true }`.

A session id belongs to the person who opened it; another person's id is
`404 not_found`.

ABS keeps open sessions **in memory only** and closes one when it is idle too
long, when ABS restarts, or when the same person opens another from the same
`device`. `sync`/`close` on such a session answer `404 not_found` with the
reason "Audiobookshelf no longer has this listening session open". Nothing was
saved: the web player then opens a fresh session for the same item (`play`)
and sends the same position into it, so a stale session is replaced once
instead of failing every 15 s.

## Mark finished

### `POST /api/v1/books/items/:id/finished`

```json
{ "finished": true }
```

The person says a book is finished (credits still running, say) or takes that
back (`false`). It changes their own ABS progress on that one item (edition),
with their own key (`PATCH /api/me/progress/:id`). Audited. Response:
`{ ok: true, progress: Progress }`, read back from ABS; if ABS does not show
the change it is `502 upstream_error`, never success. A finished book leaves
`continue_listening`.

- ABS keeps the position when marking finished and zeroes it when un-finishing,
  so `false` writes the old position back: an undo lands where the person was.
  A position within 10 s of the end is not restored (ABS would finish it again).
  If only that write-back fails, the error says the book is unfinished but the
  place was not restored.
- A later save of a **different** position marks the book unfinished again (ABS
  behaviour: it is being listened to). The web UI therefore stops a loaded book
  (final save, session closed) before marking it. Another device still playing
  it will un-finish it.

The web UI has the button on the book page (Mark finished / Mark unfinished)
and Mark finished in the full player; a failure is shown on the book page.

## Configuration (casa `.env`)

```
CASA_ABS_URL=http://192.168.12.150:13378
CASA_ABS_KEYS=devon:<ABS API key>,vida:<ABS API key>   # secrets
CASA_ABS_LIBRARY=                                       # optional: comma-separated library ids to restrict to
```

ABS API keys: ABS → Settings → API Keys, one per person, each acting as that
person's ABS user.

## Reviewer demo: the sample library

With `CASA_MEDIA_DEMO=1` in fixture mode (reviewer demo only; see
docs/movies-tv-api.md), these routes serve three invented sample books from
`demo/media/` (generated speech, one m4b with embedded chapters, two
mp3-per-chapter books). Same shapes and signed URLs; `/home` adds
`sample: true`, `/status` adds `demo: true`. Progress is in memory per casa user.

## Clients and editions

The web UI shows the switcher as chips (label = narrator) on the book page and
in the full player; choosing one in the player switches like this
(`web/assets/books-player.js`, pinned by `test/books-player.test.mjs`):

1. The current edition is silenced at once (both `<audio>` elements emptied and
   their late events ignored, or the native player paused and its events from
   that load dropped).
2. Any save already on its way lands, then `close` sends the final position.
   A failed close does not stop the switch; it is shown as "the <narrator>
   position was not saved (reason)".
3. Only then is the other edition's session opened (`play`), and it starts at
   **its own** ABS position. Speed carries over; a minutes sleep timer keeps
   running; "end of chapter" now means the chapter of the new edition.
4. Taps are serialised: a second tap waits for the first, only the latest
   still waiting runs, and a session opened for a superseded tap is closed
   unused (no position saved). If the open fails the error is shown with
   Retry, nothing plays, and the chips still lead back to the edition just
   left, whose position was saved in step 2.
5. The chips show both editions' new progress at once; the book page refetches
   quietly when the playing edition changes.
 The iOS app has no audiobook browse UI of its own: its native
AVQueuePlayer (`ios/Casa/BookAudio.swift`) is only the sound engine and is
handed whatever book the page loaded, so it needs no change.
