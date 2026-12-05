# Library (Lab → Library)

Files Devon keeps out of his projects for future reference: drawings, STEP /
STL / CAD, images, PDFs, office documents. Saving is **deliberate**: a manager
runs `scripts/casa-save`, or Devon asks a manager to. Nothing is collected
automatically.

**Devon's only**: admin-only, the same surface gate as Maintenance and Docs
(`maintSurface()` in `src/server.ts`). Anyone else gets a 404 on every
`/api/v1/library` route, and the Lab link is not shown to them.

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

## Storage (CT117)

```
/opt/casa/data/library/library.db            sqlite: items, revs, derived, shares
/opt/casa/data/library/blobs/<sha256>        every original, stored once by content
/opt/casa/data/library/derived/<sha256>.glb  STEP/IGES/BREP converted to a mesh
/opt/casa/data/library/derived/<sha256>.svg  DXF converted to a drawing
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
| Other | office docs, `.dwg`, `.f3d`, … | Download (no preview: rendering Office files would need LibreOffice in the image, ~500 MB, not worth it) |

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
| `GET /api/v1/library/:id/file[?rev=&dl=1]` | the original |
| `GET /api/v1/library/:id/view[?rev=]` | the GLB / SVG; `409` if the conversion failed |
| `POST /api/v1/library/:id/reconvert[?rev=]` | rerun the conversion |
| `POST /api/v1/library/:id/share {rev?, days?}` | `201 {token, url, expires_at, …}`; `days` ∈ 1, 7, 30, absent = never |
| `DELETE /api/v1/library/shares/:token` | revoke |

Saves, deletes, shares and revokes are audited (ids, project, hash prefix,
saver; never file contents).

## Files

`src/library.ts` (store), `src/library-routes.ts` (HTTP + share page),
`src/library-convert.ts` (STEP→GLB child), `src/dxf-svg.ts`,
`web/assets/library-view.js` (Lab page), `library-viewer.js` (viewers +
list helpers, shared), `library-share.js` (share page), `library.css`,
`web/assets/vendor/three-viewer.js`, `scripts/casa-save`,
`test/library.test.mjs`, `test/dxf-svg.test.mjs`.
