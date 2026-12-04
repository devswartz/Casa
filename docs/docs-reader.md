# Docs reader (Lab → Docs)

Read the repo's markdown, and documents agents write for Devon, inside the casa
app, phone-first. Entry: **Lab → Docs** (a quiet text link next to
Maintenance). Admin only (same surface gate as Maintenance; anyone else gets a
404 on every route).

## Linking to a document

`https://home.devswartz.com/#docs/<root>/<path>[#section]`, case-sensitive. In
the native shell `casa://docs/<root>/<path>` works too. Examples:

- `#docs/repo/map-review.md` — `docs/map-review.md` of this repo
- `#docs/repo/map-review.md#verdict-in-one-screen` — a section (heading slug,
  GitHub style; the outline or tapping a heading's `#` copies it)
- `#docs/published/map-handoff.md` — something an agent published

The reader has: a list (recent, search, grouped by source), a collapsible
outline for long docs, Find with next/previous, **Link** (copies the link),
scroll position remembered per document on this device, GFM (tables scroll
sideways on a phone, task lists, code, images with relative paths).

## Sources (roots)

An id is `<root>/<relative path>`. Roots are server config, never client input.

| root | what | how |
|---|---|---|
| `repo` | the repo's `docs/` | baked into the image (`COPY docs ./docs` in the Dockerfile; `CASA_DOCS_DIR`, default `/app/docs`), so it changes with each deploy. The reviewer demo points it at a missing dir. |
| `published` | documents agents publish | `<CASA_DATA>/docs` (`/opt/casa/data/docs` on CT117; persists across deploys) |
| any | extra read-only directories | `CASA_DOCS_ROOTS="key=/abs/dir;key2=/abs/dir2"` in `.env`. The dir must be visible **inside the container** (add a read-only bind mount to docker-compose.yml). |

Agents run on CT105, the container on CT117: files on CT105 are **not**
readable by casa unless published (below) or mounted. Publishing is the simple,
robust path; a mount (NFS/bind) is only worth it for a directory that is read
constantly.

## Publishing a file for Devon

```
scripts/casa-doc <file.md> ["Title"] [--name stable-name] [--source "manager 3e1704af"]
```

Prints the link to put in a chat message or push. It `POST`s
`/api/v1/docs` `{title?, text, source?, name?}` through `casa-api.sh` (Devon's
unattended admin sign-in, the same way every agent calls casa; no new
credential). Text only, ≤ 1 MB; `.md`/`.markdown`/`.txt` source files.
Publish again with the same `--name` to replace the doc (the link stays);
without `--name` each call makes a new document. The doc is stored as
`data/docs/<name>.md` plus `<name>.json` (title, source, published_at) — written
by rename, so a reader never sees half a file — and the call is audited
(id and source, never the text). Images referenced by a published doc are not
carried: publish a doc that needs figures from the repo (`docs/`) instead.

API (admin session):

| | |
|---|---|
| `GET /api/v1/docs` | `{docs:[{id,root,path,title,mtime,size,source?,published_at?}], roots:[{key,label,ok}], truncated}` newest first. A root that cannot be read has `ok:false` and the page says so; it is never shown as an empty list. |
| `GET /api/v1/docs/file?id=` | one text doc: `{…, text}` |
| `GET /api/v1/docs/raw?id=` | an image, with `nosniff` and `sandbox` CSP |
| `POST /api/v1/docs` | publish; `201` created / `200` replaced → `{id, path, link}`; `400` invalid, `413` too large |

## Safety

- One resolver (`Docs.resolve`, `src/docs.ts`) turns every client id into a
  file: no `..`/`.`/empty segments, no dotfiles or dot-directories, no NUL or
  backslash, extension allowlist (`.md .markdown .txt`; images `.png .jpg .jpeg
  .gif .webp .svg`), `realpath` must stay inside the root's real path (symlinks
  out are refused), regular files only, text ≤ 2 MB, images ≤ 8 MB. Every refusal
  is the same `404`, so probing learns nothing.
- Markdown is rendered in the browser by `web/assets/docs-md.js`; everything is
  escaped by default and raw HTML goes through an allowlist (no script, style,
  iframe, svg, form, event handlers or inline styles), and every URL through a
  scheme allowlist (`http(s)`, `mailto`, `tel`, relative). `javascript:`,
  `data:` and friends become plain text. Relative links that leave the root are
  shown dead, not linked.

## Checking it by eye

`npm run build && node tools/docs-render/shots.mjs [outdir]` (needs
`playwright` resolvable) renders the list, a long doc with the outline, find, a
wide table on a 390 px phone and a desktop view against the real store behind a
mock server.

Tests: `test/docs.test.mjs`.
