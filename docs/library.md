# Library (More → Library)

Files Devon keeps out of his projects for future reference: drawings, STEP /
STL / CAD, images, PDFs, office documents. Saving is **deliberate**: a manager
or worker on any runner calls `mcp__casa__save_to_library` (or, on CT105,
runs `scripts/casa-save`), or Devon asks a manager to. Nothing is collected
automatically.

**Devon's only**: admin-only, the same surface gate as Maintenance and Docs
(`maintSurface()` in `src/server.ts`). Anyone else gets a 404 on every
`/api/v1/library` route, and the More entry is not shown to them (`/api/v1/me` carries `library: true` only for Devon). `#library` stays the route; Lab has no Library card any more.

## Saving

```
scripts/casa-save <file> --project NAME [--title "Title"] [--note "why"] [--tag t]... \
                  [--replaces ITEM_ID] [--by "manager 3e1704af"] [--share [1|7|30]]
```

- Prints the item's casa link (`https://home.devswartz.com/#library/<id>`), and
  with `--share` the open link too. A non-zero exit with the server's reason
  on any failure; never a made-up link.
- If a STEP/IGES/DXF preview could not be made, it says so on stderr
  ("the PREVIEW FAILED: …"); the file is still saved and downloadable.
- **Revisions**: saving the same `--project` + `--title` again (case-insensitive)
  stacks a new revision under the item; `--replaces <id>` does the same for a
  named item (and may rename it). Older revisions stay, each with its own
  note, date, file and saver. Tags carry over when a revision gives none.
- Limits: see **Storage cap** below. A refused save prints the server's reason
  and exits non-zero; the script asks first (`GET /api/v1/library/check`), so a
  file that cannot be stored is not even sent.
- Transport: the file streams over ssh to CT117 and is POSTed to casa's local
  port (`127.0.0.1:3200`, so Cloudflare's body limit does not apply) with
  Devon's unattended admin sign-in — the same vault key and lock
  `casa-api.sh` uses, no new credential. The key travels on stdin, never argv.

## Uploading from the web (desktop and phone)

Devon can put files in himself: **Upload** in the Library's top bar (list pages),
files **dropped** on the page (desktop), or **pasted** (a screenshot or a copied
file). Intentional saving is unchanged: nothing is collected unless he picks it.

- **The button IS the file input.** A real `<input type="file" multiple>` covers
  the Upload button (and the panel's Choose files), transparent, not `display:none`,
  no `accept` filter, so the finger lands on the input and CasaHub / Safari offer
  Photos, Files and the camera. The view handles the input's `change` event,
  copies `input.files`, then clears the input (choosing the same file again still
  fires). **Never** create a detached input in JS and `.click()` it: that is what
  the first version did, and in CasaHub's WKWebView it opened nothing / fired no
  `change`, so Devon's upload on 2026-12-11 never sent a request (casa's logs had
  no `POST /api/v1/library` at all; the server path through Cloudflare was fine).
  The Claude composer's attach button uses the same covering-input pattern.
  No native (`ios/`) change is needed: WKWebView handles file inputs itself.
- **Choosing sends at once** (as do drop and paste): no second "Upload" tap. The
  panel opens with a row per file: Project (default the project you are in, else
  `Uploads`; change it before choosing the next files), one Note and optional Tags
  apply to the next files sent. Title defaults to the file name without its
  extension, and can be edited on a refused row before **Retry**. A pasted picture
  is named `Pasted <date time>.<ext>`.
- It uses the agents' door, `POST /api/v1/library?filename=&project=&title=&note=&tags=&saved_by=`
  (raw body, admin session, `X-Casa` header, same `guard`): no second route. The
  browser streams the `File` with an XHR (for per-file progress) and casa streams it
  to disk, hashing as it goes, so every cap in **Storage cap** applies (500 MB per
  file, 4 GB total, free-space floor). `saved_by` is `Devon · web upload`.
- **Cloudflare caps a request body at 100 MB** (free plan) before casa sees it, so
  the page refuses a file over 100 MB itself, saying so (ask an agent to save it
  from the LAN instead).
- **Status never disappears.** Each row keeps its state (uploading with %, saved
  with **Open**, or refused in the server's own words with **Retry**) until the
  panel is closed; after a run a banner says "Uploaded N files to “P”" with a link
  to the project (and how many were not saved), and the list refreshes so the new
  item shows. A Cloudflare 5xx (body `error code: 502`) is shown as
  "The server answered 502 (error code: 502): casa is down or restarting"; a 2xx
  that does not confirm a saved item is a failure, not success. A refresh that
  fails says so in the banner.
- **Same title = new version.** Saving a title that already exists in the project
  stacks a revision (HTTP 200 not 201), and the row says "Already in “P”: saved as
  version N of “T”". Otherwise "Saved to “P”".
- Dropped or pasted files on an item page take you to its project list, sending.

Code: `web/assets/library-upload.js` (picker markup, query, XHR upload, panel,
banner), `library-view.js` (change/drop/paste wiring, queue). Tests:
`test/library-upload.test.mjs` (pure) and `test/library-upload-browser.test.mjs`
(headless Chromium, phone and desktop: the tap lands on the input, a real file
chooser, the request's query/headers/body, banner, refreshed list, a 502 with
Retry). Chromium cannot reproduce WKWebView's refusal of a detached input; the
browser test pins the property that matters there (the element under the
finger is the file input).

## Saving from an agent (any runner)

Every casa manager and worker, on ct105, workpc or homepc, has the MCP tool:

```
mcp__casa__save_to_library {
  path: string,            // on the runner's machine; absolute or relative to the session's cwd
  project?: string,        // Library project; default = the casa project's name
  title?: string,          // default = the file name without its extension
  note?: string, tags?: string[],
  replaces?: string,       // an item id: save as its new revision
  share_days?: 1 | 7 | 30  // also make an open /s/<token> link with that expiry
}
-> "Saved to Devon's Library as revision N of "Title" (project P): https://home.devswartz.com/#library/<id>"
   [+ "The PREVIEW FAILED (...)"] [+ "Open share link (no sign-in, expires YYYY-MM-DD): https://home.devswartz.com/s/<token>"]
```

Any failure is the tool's error result, "Not saved to the Library: <reason>"
(no such file, empty, too big, over a storage cap, unknown `replaces`, a part
that failed, casa too old). Never a made-up link. Phone sessions do not have
the tool; managers and workers started by casa do.

**How it travels** (`runner/src/library-save.mjs` → `src/library-agent.ts`):
like `show_user`, the runner reads the file on its own machine and sends it to
casa with the runner's own credential (`Authorization: Bearer
casarun1.<runner>.<secret>`, the one its link uses, checked by
`authenticateRunner`). No vault key, no new secret. Unlike `show_user` it is
not one frame on the link: it goes over HTTPS to the same host, in parts of up
to 32 MB (Cloudflare refuses request bodies over 100 MB), each streamed to a
temp file under `data/library/tmp/`, hashed on both sides; the finished file
then streams through `Library.save`, so every cap there applies (and, where
the build has them, the storage caps' `precheck` runs before a byte is sent).

| | (runner bearer; anything else is a 404) |
|---|---|
| `POST /api/v1/library/agent/uploads` | `{sid, filename, size, project?, title?, note?, tags?, replaces?, share_days?}` → `201 {upload, part_bytes, limit_bytes}`; `403` unless `sid` is a team session (manager/worker/deploy) of this runner; `413` too big; `400` invalid; `404` unknown `replaces` |
| `PUT /api/v1/library/agent/uploads/:id?offset=N` | one part, raw, in order → `{received}`; `409` out of order / broken; a broken upload must start again |
| `POST /api/v1/library/agent/uploads/:id/finish` | `{sha256}` → `201`/`200 {item_id, rev_id, rev, title, project, created, link, preview, share}`; `409` incomplete or checksum mismatch |
| `DELETE /api/v1/library/agent/uploads/:id` | drop an unfinished upload (they also expire after 15 min idle; at most 4 open per runner) |

These four exact paths skip the cookie preHandler (`isAgentLibraryPath`, in
`src/server.ts`) and authenticate the runner themselves; nothing on them
reads the Library. `saved_by` is written by casa from its own session row,
e.g. `worker 95711655 · Casa@ct105` or `manager 3e1704af · Casa@ct105`, and
share links made this way carry the same `created_by`. Saves and refusals are
audited as `runner:<id>`. Tests: `test/library-agent.test.mjs` (including the
real runner client end to end over HTTP), `runner/test/library-save.test.mjs`.

Images made by the image generator (`mcp__casa__generate_image` /
`comfy_run`, `docs/image-gen.md`) are saved here by casa itself, under the
project the caller names, with the same `saved_by`.

## Managing the Library from an agent (view, download, delete, share)

Devon's decision: managers and workers can also LOOK at and REMOVE Library
items, not only add. Same channel and credential as saving (the runner's own
bearer, checked by `authenticateRunner`; only a team session of that runner;
no new secret), same tool family on every manager and worker on any runner:

```
mcp__casa__library_list  {project?, query?, type?}
   -> per item: id, title, project, note, tags, type, filename, revisions, size, saved_by, saved_at, shared (+ count), link;
      then "Library usage: X of 4 GB (N%)". project = exact (any case); query = words that must ALL appear in
      title/project/note/tags/file name; type = drawing|cad|image|pdf|other or an extension (step). Newest first, at most 200 (says so).
mcp__casa__library_get   {id, rev?, download_to?, overwrite?}
   -> metadata, every revision (number, id, file, size, note, saver), the casa link, and the share links.
mcp__casa__library_delete {id, rev?}
   -> "Deleted item "T" (project P, N revision(s), size). Space freed: X." + the usage line
mcp__casa__library_share {id, days: 1|7|30, rev?}   -> open link          (optional extra)
mcp__casa__library_revoke_share {token}             -> revoked            (optional extra)
```

Failures are the tool's error result with casa's reason ("NOT deleted: no such
item (HTTP 404)", "Could not read the Library item: …"); never a guess.

**Share tokens are shown.** `library_get` prints an ACTIVE share link's full open
URL (revoked and expired ones are listed without a URL). Managers act for
Devon and the link already exists for anyone who holds it, so hiding it would
only force a second, riskier share; but it is a bearer secret: do not paste it
anywhere public.

**download_to** (so a manager can read a file's contents): the runner streams the
chosen revision (`rev` = number or id, default the latest) from casa to a temp
file beside the target, verifies casa's SHA-256, then puts it in place.
- It refuses if the target exists unless `overwrite:true`; if the path is a
  directory or ends in `/`, it refuses (give the file name too).
- It writes exactly one file at that path. Missing parent directories are
  created (only the target's own parent chain); nothing else is touched, and a
  symlink at the target is replaced, never written through. A failed or
  mismatched download leaves nothing behind.
- Relative paths resolve against the session's working directory.

**Delete safety.**
- The exact 16-hex item id only: titles, prefixes, `*`, a project or query, or
  a list of ids are refused (400) before anything is touched. One call removes
  one item, or one revision with `rev`; there is no bulk or wildcard delete.
- Unknown id or revision is a 404 naming the revisions that exist; a second
  delete of the same id is a 404.
- Deleting an item (or a revision) kills the open share links that pointed at
  it (same as the web UI); the reply says how many were active. Files no other
  revision uses are removed from disk; "freed" is the drop in the Library's
  used bytes.
- **Audit**: every delete is logged as `DELETE /api/v1/library/agent` by
  `runner:<id>` with `{id, title, project, deleted: item|revision, revisions,
  files, size, freed_bytes, shares_revoked, by, runner, sid}` where `by` is
  casa's own `worker 95711655 · Casa@ct105`. List / get / file / share / revoke
  are audited too (no file contents).
- The web UI stays Devon-only; these routes sit beside the save routes and
  skip the cookie preHandler by exact method+path (`isAgentLibraryPath`).

| (runner bearer; anything else is a 404; 403 unless `sid` is a team session of this runner) | |
|---|---|
| `POST /api/v1/library/agent/list` | `{sid, project?, query?, type?}` → `{items, found, shown, total_items, truncated, usage}` |
| `POST /api/v1/library/agent/get` | `{sid, id}` → item + `revs` + `shares` (`active`, and `url` only while active) |
| `POST /api/v1/library/agent/file` | `{sid, id, rev?}` → the bytes (`x-sha256`, `x-rev`, `x-filename`) |
| `POST /api/v1/library/agent/delete` | `{sid, id, rev?}` → `{deleted, title, project, revisions, size, freed_bytes, shares_revoked, by, usage}` |
| `POST /api/v1/library/agent/share` | `{sid, id, rev?, days?}` → `201 {token, url, expires_at, …}` |
| `POST /api/v1/library/agent/revoke` | `{sid, token}` → the link with `active:false` |

Code: `src/library-agent.ts`, `runner/src/library-save.mjs`
(`libraryList/Get/Delete/Share/Revoke`), `runner/src/team.mjs`
(`libraryOpTools`). Tests: `test/library-agent-manage.test.mjs`,
`runner/test/library-save.test.mjs`.

Related: agents read Devon's vault (read-only) the same way, with the
runner's bearer and a team session: `casa-vault` in a worker's shell,
`mcp__casa__vault_search` for managers; see `docs/vault.md`. Never save a
secret to the Library.

## Storage (CT117)

```
/opt/casa/data/library/library.db            sqlite: items, revs, derived, shares
/opt/casa/data/library/blobs/<sha256>        every original, stored once by content
/opt/casa/data/library/derived/<sha256>.glb  STEP/IGES/BREP converted to a mesh
/opt/casa/data/library/derived/<sha256>.svg  DXF converted to a drawing
/opt/casa/data/library/derived/<sha256>.thumb-<view>.webp  the grid thumbnail (see Thumbnails)
```

`data/` is gitignored and bind-mounted (`./data:/data`), so it survives
deploys. **Backups**: CT117's whole root disk, `/opt/casa/data` included, is in
the Proxmox `nightly-full` vzdump job (03:00 daily to `backup-das`, keep 7
daily / 4 weekly / 3 monthly; checked in `/etc/pve/jobs.cfg` on 2026-12-05).
`scripts/casa_backup.sh` does **not** copy the Library (it backs up `casa.db`,
`maint.db` and config only), so the vzdump is the one copy. CT117's root disk
is 16 GB with ~9 GB free (2026-12-05): watch it if large CAD files pile up.

Metadata per revision: title, note, project, tags, category, type, size,
sha256, saved_at, saved_by, revision number (the chain is `revs.item_id` + `n`).

## Viewing

| Type | Extensions | Shown as |
|---|---|---|
| CAD (converted) | `.step .stp .iges .igs .brep` | 3D viewer on the GLB made at save time |
| CAD (native) | `.stl .obj .ply .glb .gltf .3mf` | 3D viewer on the original |
| Drawings | `.dxf` (converted to SVG), `.svg` | pan / pinch-zoom view (an `<img>`, so no script ever runs) |
| Images | `.png .jpg .jpeg .gif .webp .avif .heic` | inline |
| PDF | `.pdf` | inline frame + "Open the PDF full screen" (iOS shows multi-page PDFs best full screen) |
| Audio | `.wav .mp3 .m4a .aac .ogg .oga .opus .flac .weba` | native `<audio controls preload="metadata">` (no thumbnail: the type icon) |
| Video | `.mp4 .m4v .mov .webm .ogv` | native `<video controls playsinline>` (no thumbnail: the type icon; a codec the browser lacks says so and offers Download) |
| Text / code | `.txt .log .csv .tsv .json .jsonl .yaml .yml .toml .ini .cfg .conf .xml .ps1 .sh .bat .py .js .ts .css .sql .c .h .cpp .cs .java .go .rs .rb .php .lua .diff .patch .srt …` | monospace viewer with Copy; `.csv`/`.tsv` open as a table with a Raw toggle |
| Archives | `.zip .tar .tgz .tar.gz` | the contents list (names + sizes), nothing extracted; `.bz2 .xz .7z .rar` are download-only |
| Office | `.docx .xlsx .pptx .doc .xls .ppt .odt .ods .odp .rtf` | a clear "not previewed here yet" message + Download |
| Programs | `.exe .dll .so .dylib .msi .app .dmg .apk .AppImage .x86_64 .bin .deb .rpm .iso .pck` | "binary build, cannot be previewed or run here" + Download |
| Other | `.dwg`, `.f3d`, anything unrecognised | Download |

## Audio, video, text, archives

**Type detection** (`classify`/`classifyFile` in `src/library.ts`, sniffing in `src/library-derive.ts`):
by extension first; a file whose extension tells nothing (`take1`, `notes`, `LICENSE`) is typed by its first
4 KB (RIFF/WAVE, ID3 or an MPEG frame, Ogg, FLAC, MP4/MOV `ftyp` brands, WebM/EBML, ZIP, gzip, tar `ustar`, or
valid UTF-8 without NULs as text). Sniffing runs at save time and, once per process, for rows saved before
these viewers existed (they are stored `other/none`; `Library.rev()` re-types them from name and bytes, so no migration).
New categories (list chips and card badges): `audio`, `video`, `text`, `archive` (Office and programs stay `other`).
Agents' `library_list type=` accepts them too.

**Range requests.** `GET …/file` and `GET /s/:token/file` (and the bundle file route) send `Accept-Ranges: bytes`
and answer one `Range` with `206` + `Content-Range`; an unsatisfiable range is `416` with `Content-Range: bytes */size`.
iOS Safari will not play or seek `<audio>`/`<video>` without it. Audio and video are served `inline` with their real
type (`audio/wav`, `audio/mpeg`, `audio/mp4`, `video/mp4`, `video/quicktime`, `video/webm`, …, `nosniff`); everything
else stays an attachment. The open share page's CSP gained `media-src 'self'` so media plays there.

**Text.** Shown as text only (`textContent`, never HTML; a `.html` file keeps its sandboxed viewer, `.md` its renderer).
The first 256 KB are fetched with a `Range` request; a bigger file says "Showing the first 256 KB of 12 MB", with
"Show first 4 MB" and Download. The cut is trimmed to the last full line. CSV/TSV: table of the first 500 rows and
40 columns (header row sticky) with Table | Raw; the separator is `,`, tab or `;`. Copy copies what is loaded.

**Archives.** `GET /api/v1/library/:id/list[?rev=]` (and `/s/:token/list`) →
`{format, entries:[{name,size,dir,exec?}], total, total_size, truncated, binary, limit}`. A zip's central directory is read
(zip64 included); a tar / tar.gz is walked header by header and its data skipped (gzip is inflated in memory, capped at
4 GB walked and 30 s). Nothing is ever written to disk, so there is no zip-slip; hostile names are shown as text. At most 2000 entries are
listed (`total` is the real count, `truncated` if the walk stopped at 200 000). `binary` is set when the listing holds
programs/libraries (`.exe .dll .so .x86_64 …`, or a large executable-bit file), and the page then says it is a binary
build that cannot be previewed or run, while still listing. A damaged archive is a visible `422 {reason}`, never an empty list.

Thumbnails: none for these types; the cards show a per-type icon and a coloured badge (Audio, Video, Text, Archive).
Code: `web/assets/library-readers.js` (audio/video, text, CSV, archive listing). Tests: `test/library-readers.test.mjs`.

- **3D**: three.js r187 with OrbitControls and the GLTF/STL/OBJ/PLY/3MF loaders,
  bundled into ONE local file, `web/assets/vendor/three-viewer.js` (~700 KB,
  ~180 KB gzipped), built by `tools/build-three-vendor.sh` from the pinned
  `three` devDependency. Loaded lazily, only when a model is opened. One
  finger rotates, two pinch-zoom and pan, "Reset view" re-frames. The model's
  size (in its own units, mm for STEP) shows in the corner.
- **STEP conversion**: `occt-import-js` (OpenCascade compiled to WASM, ~12 MB,
  no native build, no apt packages) in a **child process**
  (`dist/library-convert.js`, 180 s limit, 3 GB heap), so a huge or broken
  file costs one conversion, never the server. Done once at save time and
  cached by content hash. A failure is recorded and the viewer says
  "The preview could not be made: <reason>" with Download and a **Retry
  preview** button — never a blank viewer. FreeCAD/gmsh were rejected: hundreds
  of MB in the image for the same result.
- **DXF**: `src/dxf-svg.ts`, no dependency. Lines, polylines (with bulges),
  circles, arcs, ellipses, splines (approximate), points, text/mtext, block
  inserts. Hatches, dimensions-as-geometry beyond their block, and 3D
  entities are skipped. Output is static SVG with every text escaped.

### Markdown and HTML

`.md`/`.markdown` (view `markdown`) and `.html`/`.htm` (view `html`) have their own
viewers, in the app and on `/s/<token>`. Revisions saved before this (stored as
`none`) get the viewer their extension earns (`Library.rev()`). Both follow the
selected revision and have a **Rendered | Source** toggle.

- **Markdown**: fetched as text, parsed by vendored **marked** (GFM: tables,
  task lists, fenced code, strikethrough) and sanitised by vendored
  **DOMPurify** (`web/assets/vendor/marked.esm.js`, `purify.es.mjs`, licences
  beside them; no CDN). `markdownToHtml()` in `library-viewer.js` also forbids
  `style/form/iframe/object/embed/link/base`, inline `style`, and anything but
  `http(s)`/`mailto`/`#` links; pictures must be `http(s)` or `data:image`
  (others become `[image: alt]`); links open in a new tab, no-referrer; code
  blocks and tables scroll sideways. **Copy** copies the raw text.
- **HTML**: never put in the Casa page. It is `GET /api/v1/library/:id/html[?rev=]`
  (share: `/s/:token/html`) inside `<iframe sandbox="allow-scripts allow-popups
  allow-popups-to-escape-sandbox">` (no `allow-same-origin`). The route also sends
  `Content-Security-Policy: sandbox allow-scripts …; default-src 'none'; img-src
  data: blob:; …` so even **Open full screen** (the same URL in its own tab) is an
  opaque origin: scripts run, but there are no cookies, no Casa API, no storage and
  no network. External CDNs/fonts/images therefore do not load; self-contained
  pages do. `/file` still serves HTML as a download only. Source is the raw text.
- **Size**: Markdown over 2 MB and HTML over 8 MB show a notice with "render
  anyway" / Download; Source shows the first 1 MB with a notice; over 16 MB the
  text is not fetched at all. A failed fetch/render says why in the viewer.

## Browsing (Lab → Library)

- **Lab** shows a Library card (count, projects, last update, a strip of the
  five newest pictures); tapping it opens `#library`.
- `#library`: a grid of **projects** (only projects with saved items), each
  with a cover made from its newest pictures (one, two, or one large + two
  small), item count and "Updated 3 days ago". Storage use is a quiet line at
  the foot; it gets loud from 80%.
- `#library/p/<project>`: that project's items as thumbnails, newest first,
  with a type badge. Type chips appear only when a project has 6+ items of 2+
  kinds. Search is behind the magnifier in the top bar (everything on the
  landing page, this project on a project page).
- `#library/<id>`: large preview (3D / drawing / photo / PDF first page on a
  phone, the inline PDF frame from 900 px), title, note, Download, Share,
  links, and versions when there is more than one.
- Skeleton cards while loading; thumbnails fade in over the type's icon, so a
  missing or failed thumbnail leaves a tidy icon, never a broken image.
- Screenshots: `npm run build && node tools/library-render/shots.mjs [outdir]`
  (real store, thumbnailer and routes with generated sample files, phone and
  desktop, plus `contact-sheet.png`).

## Thumbnails

Made once per stored file (content hash + view) at save time, in the same
child process as STEP conversion (`dist/library-convert.js thumb …`, 60 s
limit, at most 2 at once), as a WebP of at most 640 px:

| Type | How |
|---|---|
| Images | `sharp` (already a dependency): EXIF-rotated, resized. HEIC fails (sharp's prebuilt libvips has no HEVC) and shows the icon |
| PDF | page 1 rendered by `pdfjs-dist` onto `@napi-rs/canvas` (prebuilt Skia, no apt packages) |
| SVG / DXF | `sharp`'s librsvg, on white; a DXF from the SVG made at save time |
| STEP / IGES / BREP | the converted GLB, drawn by a small software rasteriser in `src/library-convert.ts` (z-buffer, key + fill light, crease lines, 3x supersampled, transparent background) |
| STL / OBJ / GLB | the same rasteriser on the original. PLY, 3MF, glTF and office files get the type icon |

- Items saved before thumbnails existed get one on first request.
- Thumbnails count in the storage cap; one that would break a cap is dropped.
- A failure is recorded (`derived` row `thumb-<view>`, `failed`) and logged
  (`library: thumbnail failed for <sha> (<view> <ext>): <reason>`); the route
  answers 404 and the page shows the icon. **Retry preview** remakes it.
- `GET /api/v1/library/:id/thumb[?rev=]` (admin) and `GET /s/:token/thumb`
  (the shared revision only; also the share page's poster and `og:image`, so
  a link pasted into Messages shows the picture).

## Sharing (open links)

Devon's decision: a share link is **open** — no password, no sign-in.

- Item page → **Share** → pick expiry (never / 1 day / 7 days / 30 days) →
  **Create link** → **Share…** (iOS share sheet via `navigator.share`) or Copy.
  Every link is listed on the item with its state, expiry and view count,
  and **Revoke** kills it at once.
- A link is `https://home.devswartz.com/s/<token>`: 24 random bytes
  (base64url, 32 chars). It is pinned to **the revision you were looking at**:
  saving a newer revision does not publish it through an old link.
- `/s/<token>` is a standalone page (title, file name, the same viewer,
  Download, Share): no Casa shell, no note, no project, no other item, no
  listing. `/s/<token>/file` and `/s/<token>/view` serve only that revision;
  a `?rev=` is ignored.
- Why it is public: these routes live outside `/api/`, so the session
  `preHandler` in `src/server.ts` never applies to them — nothing was added to
  any bypass list and no other route changed. They read the share row and
  nothing else. The service worker never caches `/s/` (web/sw.js `NEVER`).
- Every miss (unknown, revoked, expired, malformed, deleted item) is the same
  404 "This link is not valid…". Rate limits per client address
  (`cf-connecting-ip`): 120 requests/minute on `/s/`, and 20 misses per 10
  minutes, then 429.
- Headers: the page has a strict CSP (`script-src 'self'`, no inline script,
  `frame-ancestors 'none'`), `Referrer-Policy: no-referrer`, `X-Robots-Tag:
  noindex`, `Cache-Control: no-store`. Files are `nosniff`, and every file
  except PDF also gets `Content-Security-Policy: default-src 'none'; sandbox`,
  so an SVG (or anything else) opened directly can never run script on the
  Casa origin. Only images, PDFs and SVGs are `inline`; everything else
  (models, office docs, HTML-ish files) is `Content-Disposition: attachment`
  with a sanitised filename. Shared files are `private, no-cache` so a revoke
  is immediate.

**CasaHub (WKWebView)**: `navigator.share({url})` works in the shell. The
shell has no download UI, so in the app **Download** is two taps: it fetches
the file ("Preparing…"), then **Save to Files…** hands it to the share sheet
(a share sheet needs a fresh tap). `home.devswartz.com/s/…` links stay in-app
(the host is in `inAppHosts`). Not yet checked on a real iPhone.

## Bundle links (several files, one link)

Select files in a Library list and share them as ONE open link.

- **Select** (button in the top bar of a project page, and of search results on the
  landing page) or **press-and-hold** a card: a checkbox shows in each card's corner,
  tapping a card toggles it instead of opening it, and a bar at the foot shows the count,
  **Select all / none**, **Share link** and **Done**. Outside select mode nothing changes
  (tap opens, Upload button untouched). Select all means what the page is showing (the
  filter and search apply).
- **Share link** -> expiry (1 / 7 / 30 days, default 7) -> **Create link** -> the link with
  **Copy** and **Share…** (the native share sheet, where `navigator.share` exists). Each file
  is pinned to the revision on screen (its latest), so a newer version saved later is not
  published through the old link.
- The landing page lists **Shared links** (files, state, expiry, views) with Share…, Copy and
  **Revoke**. Revoking uses the same `DELETE /api/v1/library/shares/:token` as a single link.
- `https://home.devswartz.com/s/<token>` for a bundle is a plain, mobile-friendly list:
  each file's name, type, size, **Open** (images, PDFs, SVGs) and **Download**, plus
  **Download all** (a zip). No sign-in. Same 32-char token space, headers, rate limits and
  the same "This link is not valid" page for unknown / revoked / expired.
- A bundle token opens only its own files, **by position** (`/s/<token>/b/<n>/file[?dl=1]`,
  `/b/<n>/thumb`, `/zip`); nothing else of the Library is reachable, and a single-item token
  does not open these routes (nor a bundle token the single-item ones). A file deleted from
  the Library drops out of its bundle; when none are left the link is dead.
- **The zip** is streamed (stored, no compression, no temp file) with an exact
  `Content-Length`, so a cut download is detectable. Limit: **1 GB** in total
  (`CASA_LIBRARY_ZIP_MAX_BYTES`, never above 3.5 GB: no ZIP64) and at most 100 files per
  link. Over the zip cap the page shows why and has no "Download all" (the link is still
  made; files download one at a time; the create reply carries `zip_problem`); the `/zip`
  route answers 413 with the same sentence. A missing stored file is a 500 naming it.
  Duplicate file names are made unique inside the zip ("same (2).txt").
- API (admin only): `POST /api/v1/library/bundle {items:[id | {id, rev?}], days?}` -> 201
  `{token, url, expires_at, files, zip_problem, ...}`; `GET /api/v1/library/bundles`.
  Tables `bundles` / `bundle_items` (cascade on item/revision delete). The agent tools
  (`library_share`, `library_get`, ...) are unchanged and do not see bundles.
- Code: `src/library.ts` (`shareBundle`, `openBundle`, `revokeBundle`), `src/library-zip.ts`,
  `src/library-routes.ts`, `web/assets/library-view.js` (select mode, dialog),
  `library-share.js`, `library.css`. Tests: `test/library-bundle.test.mjs`,
  `test/library-select-browser.test.mjs` (headless Chromium, phone and desktop).

## Storage cap

CT117's root disk is small (16 GB), so the Library cannot grow without limit.
Three caps, all checked before a save is accepted:

| Cap | Default | Env (whole bytes) |
|---|---|---|
| Everything stored | 4 GB | `CASA_LIBRARY_MAX_BYTES` |
| One file | 500 MB | `CASA_LIBRARY_MAX_FILE_BYTES` |
| Disk kept free: a save that would leave less than this free on the volume is refused | 3 GB | `CASA_LIBRARY_MIN_FREE_BYTES` |

- **What counts**: every distinct stored original once (content-addressed, so
  the same bytes saved twice, or as a second revision, are one blob), plus the
  converted files (GLB / SVG) made from them. Revisions with new bytes add;
  deleting a revision or item frees whatever no other revision uses. Usage is
  worked out live from the database and the files, so it cannot drift.
- **When**: from `Content-Length` before a byte is read (`precheck`); again
  while streaming, so a client that lies about the size is stopped part-way and
  its partial file removed (the file and total caps every chunk, free space
  every 16 MB); and exactly once more when the upload is complete, with every
  other save in flight counted, so two saves at once cannot both squeeze in.
  Known limitation: the early checks cannot know the file is a duplicate of one
  already stored, so re-saving existing bytes while the Library is full is
  refused too (delete something first).
- **Converted files** are checked after conversion: one that would break the
  total or the free-space floor is dropped, the original is still saved, and
  the preview shows "no preview: it would take the Library over its … limit".
- **The refusal**: HTTP `413` with `{error, reason, …}`: `error` is
  `file_too_large`, `library_full` or `disk_low`; `reason` is plain text such as
  "The Library is 3.9 GB of 4 GB full; this file (300 MB) would not fit. Delete
  something from the Library first."; the numbers (`used_bytes`, `limit_bytes`,
  `size_bytes`, `free_bytes`, …) ride along. `casa-save` prints the reason.
- **Showing it**: Lab → Library shows "1.2 GB of 4 GB used" with a bar; from 80%
  it warns, at 100% (or when the disk is below its floor) it says saves are
  refused. `GET /api/v1/library` carries `usage: {used_bytes, limit_bytes,
  file_limit_bytes, min_free_bytes, free_bytes, files}`.
- A bad env value (not a whole number of bytes) stops casa at startup with the
  variable named; it is never replaced by a default.
- Raising a cap on CT117: set the variable in `/opt/casa/.env` and restart casa.

## API (admin session; agents via casa-api.sh / casa-save)

| | |
|---|---|
| `GET /api/v1/library` | `{items:[{id,project,title,created_at,updated_at,head:<rev>,revisions,shared}], limits, usage}` newest first |
| `GET /api/v1/library/check?size=N` | `200 {ok, usage}` if a file of N bytes would be accepted now, else the `413` with the reason |
| `GET /api/v1/library/:id` | item + `revs` (newest first) + `shares` (with `url`) |
| `POST /api/v1/library?filename=&project=&title=&note=&tags=&replaces=&saved_by=` | raw file body (`application/octet-stream`); `201` new item / `200` new revision → `{item, rev, created, link}`; `400` invalid, `404` unknown `replaces`, `413` over a cap (`file_too_large`, `library_full`, `disk_low`; see Storage cap) |
| `DELETE /api/v1/library/:id[?rev=]` | `{deleted:"item"|"revision"}`; files no other revision uses are removed |
| `GET /api/v1/library/:id/file[?rev=&dl=1]` | the original; honours `Range` (`206`/`416`) |
| `GET /api/v1/library/:id/list[?rev=]` | an archive's contents (`404` if not a listable archive, `422` if damaged) |
| `GET /api/v1/library/projects/summary?name=` | `{project, items, revisions, bytes}`; `404` if no item has exactly that project name |
| `DELETE /api/v1/library/projects?name=&confirm=` | delete a whole project (see below); `confirm` must equal `name` exactly, else `400 confirm_mismatch` |
| `GET /api/v1/library/:id/view[?rev=]` | the GLB / SVG; `409` if the conversion failed |
| `GET /api/v1/library/:id/thumb[?rev=]` | the WebP thumbnail; `404 {error:"no_thumbnail", reason}` when there is none |
| `POST /api/v1/library/:id/reconvert[?rev=]` | rerun the conversion (and the thumbnail) |
| `POST /api/v1/library/:id/share {rev?, days?}` | `201 {token, url, expires_at, …}`; `days` ∈ 1, 7, 30, absent = never |
| `DELETE /api/v1/library/shares/:token` | revoke |

Saves, deletes, shares and revokes are audited (ids, project, hash prefix,
saver; never file contents).

## Files

`src/library.ts` (store), `src/library-routes.ts` (HTTP + share page),
`src/library-convert.ts` (STEP→GLB child), `src/dxf-svg.ts`,
`web/assets/library-view.js` (Lab page), `library-upload.js` (web upload), `library-viewer.js` (viewers +
list helpers, shared), `library-share.js` (share page), `library-readers.js` (audio/video/text/archive readers), `src/library-derive.ts` (sniffing, archive listing), `library.css`,
`web/assets/vendor/three-viewer.js`, `scripts/casa-save`,
`test/library.test.mjs`, `test/library-readers.test.mjs`, `test/library-upload.test.mjs`, `test/library-agent.test.mjs`, `test/library-agent-manage.test.mjs`,
`test/dxf-svg.test.mjs`, `tools/library-render/` (screenshots and sample files).

## Deleting in the web UI, projects, and double-tap

- **Delete asks in the page, not with `window.confirm()`.** CasaHub's web view
  suppresses `confirm()` (it returns false with no dialog), so the old Delete
  button did nothing at all. Delete now swaps the row for "Delete “T”? [Delete]
  [Cancel]". A failed request (network, 404, 5xx) shows "Could not delete: <why>"
  in that row and as a toast; never silent.
- **Projects are derived from items** (`projectsOf` over `GET /api/v1/library`);
  there is no project table, so a project with no items simply is not listed.
  Deleting a project's last item removes its tile and returns to the projects
  grid (`#library`), and the item's blob, derived files and thumbnails go with
  it. Saving into that project name later makes the tile again.
- **Double-tap resets the view**, in the drawing viewer (back to fit) and the
  3D viewer (same as "Reset view"): `attachDoubleTap` in `library-viewer.js`
  uses pointer events (two taps within 300 ms and 30 px; a drag, long press or
  second finger is not a tap) because iOS web views do not reliably fire
  `dblclick`; a mouse `dblclick` works too, without double-firing.

## Deleting a whole project

On a project's own page (not on the cards) the foot has a quiet **Delete project…**. It opens a panel in the page
(no `confirm()`) saying how many items, versions and bytes go, and that open links go too and it cannot be undone;
**Delete project** stays disabled until the project's name has been typed exactly (case matters). Server:
`GET /api/v1/library/projects/summary?name=` for the numbers, then `DELETE /api/v1/library/projects?name=&confirm=`
(admin only like every Library route; `confirm` must equal `name` or nothing happens: `400 confirm_mismatch`).
`Library.removeProject` matches `project = ?` EXACTLY (no prefix, no case folding: "Voice" never touches "Voice Extra"
or "voice"), and deletes each item through the same `remove()` as the single-item Delete, so revisions, share rows,
derived files and thumbnails go, and a blob another project's revision still uses is kept. It returns
`{project, items, revisions, freed_bytes}` (bytes actually freed) and writes the audit row
`DELETE /api/v1/library/projects {project, items, revisions, freed_bytes}`. The page then toasts the count and space
freed and returns to the projects grid. Not offered to agents (no MCP tool).
