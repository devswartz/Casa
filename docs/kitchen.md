# Kitchen: recipes, shopping and meal plan

The Kitchen page (More → Kitchen, route `#kitchen`) is the household cookbook,
shopping list and week plan. The concept comes from Devon's Heartwood/larder
cooking app (larder-server is the reference for the data model and import
approach). This is a deliberately small first build inside casa, not a port.

## Who sees what

Everything in the Kitchen is **one shared household set** (Devon, 2026-12-16):
Devon and Vida see and edit the same recipes, the same shopping list and the
same meal plan. There is no per-person separation.

Two small per-person touches:

- **Added by**: every recipe, list item and plan entry records the casa user
  who created it (`created_by` / `added_by`), shown quietly in the UI. Recipes
  also keep `updated_by`.
- **Favourites**: each person can star recipes; the star is theirs only
  (`kitchen_favourites`, keyed by user). "Favourites" is a filter on the
  shared recipe list.

Gate: the `kitchen` surface if `config/policy.yaml` defines one, otherwise the
existing `home` surface (admin + member, so Devon and Vida). Closed = 404
`{error:'not_found'}`, like every other surface. Every write is audited
(`source: 'ui'`, the actor, the target).

## Data model (casa.db, tables prefixed `kitchen_`)

| Table | Columns |
|---|---|
| `kitchen_recipes` | `id`, `title`, `description`, `servings` (number or null), `yield_text`, `source_url`, `source_type` (`manual`/`url`/`photo`), `photo` (file name or null), `notes`, `tags` (JSON array of lower-case strings), `prep_min`, `cook_min`, `total_min`, `created_by`, `updated_by`, `created_at`, `updated_at` |
| `kitchen_ingredients` | `recipe_id`, `position`, `raw` (the original line, kept forever), `qty`, `qty_max` (ranges like 2–3), `unit` (canonical code), `name`, `note` (preparation: "finely chopped"), `grp` (section heading: "For the sauce") |
| `kitchen_steps` | `recipe_id`, `position`, `text`, `grp` |
| `kitchen_favourites` | `user`, `recipe_id`, `created_at` |
| `kitchen_shopping` | `id`, `name`, `qty`, `unit`, `note`, `category` (aisle), `checked` (0/1), `checked_by`, `checked_at`, `added_by`, `added_at`, `sources` (JSON: recipe ids/titles that contributed), `alexa_sent_at` |
| `kitchen_plan` | `id`, `date` (YYYY-MM-DD), `slot` (`breakfast`/`lunch`/`dinner`/`other`), `recipe_id` (null for free text), `text`, `servings`, `added_by`, `created_at` |

Recipe photos are files in `<dataDir>/kitchen/photos/<id>-<rand>.jpg`,
resized with `sharp` to at most 1600 px on the long side. casa loads no
external resources, so an imported recipe's remote image is downloaded
server-side when the draft is saved (best effort: a failure is reported in
the response, the recipe still saves).

### Units

Units are normalised to a canonical code (larder's `units.py`):

- volume (base ml): `ml`, `cl`, `dl`, `l`, `tsp`, `tbsp`, `fl oz`, `cup`, `pt`, `qt`, `gal`
- mass (base g): `mg`, `g`, `kg`, `oz`, `lb`
- count: `piece` (each/ct/pc)
- self-only units that only add to themselves: `can`, `clove`, `stick`,
  `sheet`, `pinch`, `dash`, `bunch`, `package`, `slice`, `sprig`, `drop`,
  `jar`, `handful`, `head`, `stalk`

Aliases (`teaspoon`, `tbs`, `cups`, `pounds`, `grams`, `T`/`t`, …) map to these.
There is **no volume ↔ mass conversion** (that needs per-ingredient
densities; deferred).

### Logic (pure functions in `src/kitchen.ts`, unit-tested)

- `parseIngredientLine("1 1/2 cups flour, sifted")` → `{qty:1.5, unit:'cup',
  name:'flour', note:'sifted'}`. Handles fractions, unicode fractions (½),
  mixed numbers, ranges (`2-3`, `2 to 3`), `(14 oz)` asides, and lines with
  no quantity ("salt to taste").
- `scaleIngredients(list, factor)`: multiplies `qty`/`qty_max`; display
  rounds to friendly fractions (¼, ⅓, ½ …).
- `mergeIntoList(open items, additions)`: an addition merges into an existing
  **unchecked** item with the same normalised name (lower case, singular,
  trimmed) and a compatible unit (same unit, or same dimension: converted into
  the existing item's unit). Otherwise it is a new item. Checked items are
  never merged into. Items with no quantity merge into a same-name item and
  keep its quantity.
- `categoryFor(name)`: a small keyword → aisle map (Produce, Meat & fish,
  Dairy & eggs, Bakery, Pantry, Spices, Frozen, Drinks, Household, Other).
  Editable per item.

## Import

`POST /api/v1/kitchen/import/url {url}` and
`POST /api/v1/kitchen/import/photo` (the raw image as the body, `Content-Type: image/*`) both return a
**draft** (`{draft, via, warnings}`); nothing is saved until the person
reviews it in the editor and presses Save.

URL import:

1. Fetch the page server-side (http/https only, 15 s timeout, 3 MB cap, a
   normal browser User-Agent).
2. Look for schema.org `Recipe` JSON-LD (`<script type="application/ld+json">`,
   walking arrays and `@graph`, `@type` string or array). Ingredients from
   `recipeIngredient`; steps from `recipeInstructions` as a string, a list of
   strings/`HowToStep`, or `HowToSection`s (section name becomes the step
   group). ISO-8601 durations (`PT1H15M`) become minutes; `recipeYield` becomes
   servings + yield text. `via: 'json-ld'`.
3. Only if there is no usable JSON-LD: strip the page to readable text
   (drops script/style/nav/header/footer/aside/form, prefers `<main>` /
   `<article>`, max ~40 000 characters) and ask Claude to structure it.
   `via: 'claude'`.

Photo import sends the image (≤ 5 MB after an optional resize) to Claude
vision with the same output schema. `via: 'claude-vision'`.

Claude calls go through the Anthropic API with casa's existing key pattern:
`ANTHROPIC_API_KEY` (the same env var `src/chat.ts` uses; it lives only in
CT117's `.env`). Model: `CASA_KITCHEN_MODEL`, default `claude-haiku-5-5`
(cheap, plenty for extraction). Structured output via
`output_config.format` (JSON schema), effort `low`.

**Failing visibly** (never an empty draft). Each failure is a 4xx/5xx with a
plain reason the page shows as is:

| Case | Status | Reason shown |
|---|---|---|
| Not an http(s) URL | 400 | "That is not a web address (http or https)." |
| Fetch failed / timed out / non-2xx | 502 | "Could not fetch the page: <detail>" |
| No JSON-LD and no key | 503 | "This page has no recipe data and the Claude key (ANTHROPIC_API_KEY) is not set, so it cannot be read." |
| Claude error (auth, rate limit, refusal, cut off) | 502 | "Claude could not read the recipe: <detail>" |
| Claude says it is not a recipe | 422 | "No recipe found on that page." |
| Photo with no key | 503 | "Photo import needs the Claude key (ANTHROPIC_API_KEY), which is not set." |

## API (all under `/api/v1/kitchen`)

`GET /api/v1/me` carries `kitchen: true|false` (the same gate as these
routes); the More page shows the Kitchen link only when it is true.

| Method | Path | Does |
|---|---|---|
| GET | `/recipes?q=&tag=&fav=1` | list (id, title, tags, photo, servings, times, favourite); `q` searches title, tags and ingredient names |
| GET | `/recipes/:id` | full recipe with ingredients and steps |
| POST | `/recipes` | create (body = recipe; ingredients may be raw lines or structured) |
| PUT | `/recipes/:id` | replace |
| DELETE | `/recipes/:id` | delete (plan entries for it become free text with the title) |
| PUT | `/recipes/:id/favourite` | `{on: true|false}` for the caller |
| PUT | `/recipes/:id/photo` | raw image body (jpeg/png/webp/heic ≤ 12 MB) |
| DELETE | `/recipes/:id/photo` | remove the photo |
| GET | `/photos/:file` | serve a stored photo |
| POST | `/import/url` | `{url}` → draft |
| POST | `/import/photo` | raw image body (≤ 12 MB) → draft |
| GET | `/shopping` | the list (open first, by category; checked last) |
| POST | `/shopping` | `{text}` (free text, parsed) or `{name, qty, unit, category}`; merges |
| PATCH | `/shopping/:id` | `{checked}` / `{name, qty, unit, category}` |
| DELETE | `/shopping/:id` | remove |
| POST | `/shopping/clear-checked` | remove every checked item |
| POST | `/shopping/from-recipe` | `{recipe_id, servings?}` → add scaled ingredients, merged |
| POST | `/shopping/send-alexa` | push open items not yet sent to the Alexa list (only when configured) |
| GET | `/plan?week=YYYY-MM-DD` | the 7 days from that Monday |
| POST | `/plan` | `{date, slot, recipe_id | text, servings?}` |
| DELETE | `/plan/:id` | remove |
| POST | `/plan/to-shopping` | `{week}` → every recipe in that week, scaled to the planned servings, merged into the list |

## Alexa shopping list (one-way, optional)

Home Assistant already has the Alexa shopping list as a `todo` entity (via the
Alexa Devices integration), plus HA's own `todo.shopping_list`. The MVP adds
an explicit **"Send to Alexa list"** button: it calls
`todo.add_item {entity_id, item}` through casa's existing HA client for each
open item not yet sent, and stamps `alexa_sent_at`. It is off unless
`CASA_KITCHEN_ALEXA_TODO` names the entity (set it in CT117's `.env`; the
entity id is not committed because it contains an e-mail address). casa
never reads, completes or deletes Alexa items in this phase.

## Environment

| Var | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | (already set on CT117) | Claude fallback and photo import |
| `CASA_KITCHEN_MODEL` | `claude-haiku-5-5` | model for import |
| `CASA_KITCHEN_ALEXA_TODO` | unset (button hidden) | HA `todo.*` entity for "Send to Alexa list" |

## Deferred (phase 2+)

- **Two-way Alexa sync.** Subscribing to the HA todo entity and mirroring
  check-offs both ways. Gotchas already known from larder: HA's todo list is
  a rolling ~100-item window (absent from a snapshot ≠ deleted), HA events
  fire twice (handle idempotently), Alexa → HA takes ~25–30 s, Alexa does not
  merge duplicates, service calls return no item ids (match by summary), and
  echo loops must be broken.
- Stores, per-store routing (e.g. the Costco list), trips and urgency.
- Pantry / staples ("always have"), so planned recipes skip what is at home.
- An ingredient catalogue with aliases and densities (volume ↔ mass, smarter
  merging such as "scallion" = "green onion").
- Cook mode (big text, wake lock, step timers).
- Import confidence review (per-field flags), multi-page / multi-photo import.
- Nutrition, ratings, "cooked on" history, the larder learning layer.
- Drag-and-drop in the plan grid; copying last week.
