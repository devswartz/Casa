# How a person looks on the Map

A person's marker and list avatar are **their photo** (src/avatars.ts), or, with
no photo (or one that failed to load), **a round initials disc in their accent
colour**. Nothing else: the emoji icon system is gone.

- **Photo**: upload / replace / remove in the Map's "Photo & colour" chooser
  (person card, or Map settings → "Photos & colours"). Saved the moment it is
  uploaded or removed. A stored photo is always the pin; there is no on/off.
- **Accent colour** (`ring` in the API): the initials disc, the dot on the name
  label and the selection glow. Chosen in the same chooser; "Automatic" is the
  positional hue. Catalog: `GET /api/v1/people/accents`
  (src/person-accent.ts).
- **Who may change it**: the person, or an admin, for anybody they can see
  (the row's `can_look`).
- **Alerts**: place and smart-alert pushes no longer start with the person's
  emoji; the message's own emoji (🏠, 🚗, 🐾 …) are unchanged.

## Compatibility and rollback

Nothing was dropped, so a rollback finds its data.

- `person_icons` (casa.db) is kept. Only its `ring` column is read and written;
  the `icon` column is neither read nor written (a legacy value stays as it
  was, a row holding only an icon reads as "no accent").
- `person_photos.on_map` is kept; it is written `1` on upload and never read.
- `PUT /api/v1/people/:key/icon` keeps its path for old clients and accepts
  `{ ring }`. An `icon` or `photo` field in the body is ignored. The response
  is `{ key, ring, photo }`.
- `GET /api/v1/people/icons` is gone (404); `can_icon` became `can_look`;
  rows no longer carry `icon`, and `photo` no longer carries `on`.
- Render check: `tools/map-render/avatars-shots.mjs` (needs the portraits in a
  directory outside the repo and Playwright).
