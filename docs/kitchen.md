# Kitchen: recipes, shopping and meal plan

The Kitchen page (its own tab, route `#kitchen`) is the household cookbook,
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
| `kitchen_shopping` | `id`, `name`, `qty`, `unit`, `note`, `category` (aisle), `checked` (0/1), `checked_by`, `checked_at`, `added_by`, `added_at`, `sources` (JSON: recipe ids/titles that contributed), `alexa_sent_at`; catalogue columns: `item_id`, `product_id`, `store_id`, `store_locked` (a person chose the store), `est_price_cents`, `price_source` (kind of the price used), `price_observed_at`, `origin` (`ui`/`api`/`recipe`/`plan`/`alexa`), `match_state` (`matched`/`unmatched`/`suggested`/`free`), `match_info` (JSON: how it matched, candidates, Claude's suggestion or why there is none; `typed`: the words as added, when the row now shows another name; `via: "claude"`: a sure answer of Claude's was applied), `updated_at` |
| `kitchen_items` | the catalogue: `id`, `name`, `name_key` (unique), `category`, `dimension` (`mass`/`volume`/`count`: how it is compared), `density_g_per_ml`, `default_unit`, `created_by`, `created_at` |
| `kitchen_item_aliases` | `alias_key` (unique) → `item_id`; `source` (`manual`/`merge`/`rename`/`confirm`/`llm`), `confirmed_by` (null: no person has) |
| `kitchen_stores` | `id`, `name`, `chain` (`costco`/`kroger`/`walmart`/`amazon`/`aldi`/`target`/`other`), `channel` (`in_store`/`pickup`/`delivery`/`ship`/`same_day`), `location_ref`, `active`, `sort` |
| `kitchen_products` | `id`, `item_id`, `chain`, `label` (our words, e.g. "Kirkland AP flour 2x10 lb"), `brand`, `pack_count`, `size_qty`, `size_unit`, `total_base` (g, ml or pieces); unique per chain + label |
| `kitchen_product_prefs` | `item_id`, `store_id` → preferred `product_id` |
| `kitchen_price_obs` | `id`, `item_id`, `product_id`, `store_id`, `price_cents`, `kind` (`paid`/`shelf`/`listed`/`estimate`), `source` (`manual`/`receipt`/`checkoff`/…), `unit_price_micro` (integer: millionths of a cent per g, ml or piece), `unit_dim`, `observed_at`, `receipt_line_id` (soft link to the receipts tables, no FK), `observed_by`; the pack as it was (`size_qty`, `size_unit`, `pack_count`) and `qty` bought; `data_use`/`policy_ref` (see Price sources); not filled yet: `seller`, `seller_kind`, `channel`, `regular_price_cents`, `promo_terms`, `valid_until`, `order_line_id`, `idem_key` (unique) |
| `kitchen_shopping_events` | per-row history: `shopping_id`, `at`, `actor` (a person, `casa` or `alexa`), `origin`, `kind` (`added`/`matched`/`assigned`/`checked`/`unchecked`/`edited`/`qty`/`merged`/`removed`/`product`), `detail` (JSON) |
| `kitchen_alexa_mirror` | one row per Alexa item casa knows: `entity`, `uid` (null while Casa's add is not seen yet), `summary`, `renamed_from` (the old name after Casa renamed it there, until Alexa shows the new one), `shopping_id`, `base` (the status both sides last agreed on), `origin` (`casa`/`alexa`/`history`), `created_at`, `linked_at`, `last_seen_at`, `missing_since`, `done_at` (when both sides agreed it is ticked; housekeeping counts its grace period from here) |
| `kitchen_api_usage` | per day, provider and endpoint: `calls`, `errors`, `input_tokens`, `output_tokens`, `cost_microusd` |
| `kitchen_llm_cache` | Claude answers by hash of (prompt version, model, words, candidates) |
| `kitchen_settings` | `key` → `value` (`catalog_seeded`; `store_named:<name>`: the store an Alexa list is for; the old `alexa_mirror` on/off flag is deleted at start-up) |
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
  **unchecked** item with the same plain name (see "One plain name") and a
  compatible unit (same unit, or same dimension: converted into
  the existing item's unit). Otherwise it is a new item. Checked items are
  never merged into. Items with no quantity merge into a same-name item and
  keep its quantity.
- `categoryFor(name)`: a small keyword → aisle map (Produce, Meat & fish,
  Dairy & eggs, Bakery, Pantry, Spices, Frozen, Drinks, Household, Other).
  Editable per item.

### One plain name (`src/kitchen-names.ts`, pure)

The same thing to buy has one name on every list, however it arrives: typed,
from a recipe, from the week plan, said to Alexa, or as an item made from a
receipt. "Boneless skinless chicken breasts" is **chicken breasts**; "3 cloves
garlic, minced" is **garlic**, 3 cloves. `plainName` takes off:

- preparation ("softened", "melted", "peeled", "at room temperature"), and
  cuts only where no shop sells it that way: diced onion is onion, but diced
  tomatoes are a can and stay;
- size, freshness and grade ("large", "organic", "fresh"), and boneless and
  skinless on chicken. These become the row's **note**, as does a cut shops
  also sell ("shredded" cheddar);
- containers and counts, which become the unit ("garlic cloves" → clove).

What makes another product **stays**: bone-in, skin-on, salted, unsalted,
brown, powdered, canned, frozen, dried, smoked, low-sodium, extra virgin,
ground or whole (except spices normally sold ground, such as black pepper).

**Size and freshness words go only for a known food** (`isFood`: its last word is
in `FOODS`). Large eggs are eggs, but small and large trash bags, gloves or
batteries are two things to buy, so there, and for anything unknown, the size
stays in the name and in `nameKey`. A size said behind ("gloves, large")
moves in front. Brands keep their words ("Fresh Step", "Big Red").

**Goods sold by a size** (`sizedGoods`, `goodsLine`). A measure on a counted
thing says which one to buy, not how much: "13 gallon trash bags" keeps its size
in the name, in `nameKey` and on Alexa, and never adds up with the 30 gallon ones.
"13-gal", "13 gal" and "trash bags, 13 gallon" are all written "13 gallon …"; "2 boxes
13 gallon trash bags" is 2 box. It needs the last word in `COUNTED` (bags, pans, cups,
batteries …; nails and tape only by length). Everything else keeps its measure as an
amount: food, "1 gallon bleach", "40 lb dog food", a food in a cup or bag ("4 oz fruit
cups"), and whatever is not listed. Only the shopping list reads lines this way
(`parseListLine`, also for a recipe's lines as they are added to the list); recipes are
read by `parseIngredientLine`, which knows nothing of it.

Lines naming two things ("salt and pepper") are left alone, and a name is never
stripped to nothing. Synonyms ("scallions") are not rules but aliases.

**A recipe's own text is never changed**; only the list row gets the plain name.
To add a word, put it in the right set there and a line in
`test/kitchen-names.test.mjs`, both for what it joins and what must stay apart.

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
vision with the same output schema. `via: 'claude-vision'`. The page itself
sends photos and files to `/import/file` (see Adding a recipe); `/import/photo`
is what the iOS share extension and Shortcuts use.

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

## Adding a recipe (Kitchen → Recipes → **Add recipe**, `#kitchen/add`)

The button is on the heading row of the Recipes tab. The page is one card: a box
for **a link or the recipe text**, one **Photo or file** button and one submit,
**Read recipe**. A chosen file shows as attached (thumbnail or name, removable)
and waits for the submit; a pasted or shared screenshot is attached the same way.

- **Box**: a link (also with a few words around it) is read as a link; a link
  with the recipe's text under it is read as that text, with the link as source.
- **File**: recognised by its bytes, not its name (`src/kitchen-file.ts`), up to
  20 MB. Photos; PDFs; plain text. A PDF with text is read as text (up to 20
  pages); a scan, or one whose text holds no recipe, is read as pictures (up to
  8 pages). Word, RTF and other files, a locked, damaged or blank PDF: a plain
  reason.
- **Both**: the file is read together with what was typed; a link in the box
  becomes the source.
- **Crouton**: a `.zip` or one or more `.crumb` files open the import preview on
  this page (Crouton import below). Anything in the box is kept for after.
- **Failure**: text and file stay, the reason shows, and the same button tries
  again. After a refused link the page's text can be pasted under it. **Fill it
  in myself** opens the editor with the link and text (text in Notes, which hold
  4,000 characters); Cancel there comes back with everything kept.

Whatever comes in becomes a draft in the editor; nothing is saved until Save. The code is
`src/kitchen-add.ts` (chain, pasted text, duplicates, share) on top of the
import above; tests in `test/kitchen-add.test.mjs` use fakes only.

### A link: the fallback chain

`POST /import/url` runs the steps in order and stops at the first draft:

| Step | What | When it is skipped / how it fails |
|---|---|---|
| a) Reading the page | the plain fetch + JSON-LD, then Claude on the text (Import above) | its reason ("the site answered 403 (it blocks automated readers)") |
| b) A real browser | the same page opened by headless Chromium, then JSON-LD / Claude again (`via: claude-browser`, a warning says so) | only after a 4xx/5xx or a near-empty (JavaScript-only) page; "Not set up on this server (CASA_KITCHEN_BROWSER), so it was not tried."; a Cloudflare/captcha page is reported as a bot check, **never solved** |
| c) The post's caption (Instagram, TikTok, YouTube, Facebook, Threads) | TikTok's public oEmbed, YouTube's description, else the page's `og:description`; Claude reads it (`via: claude-post`) | "Instagram asked for a login instead of showing the post…" / "shows no caption long enough to hold a recipe" |
| c) The video (yt-dlp) | `yt-dlp --dump-json --skip-download`: title, description and the English caption track as a transcript; Claude reads it (`via: claude-video`) | "Not set up on this server (yt-dlp, CASA_KITCHEN_YTDLP)"; yt-dlp's own error |

**Facebook** (`/share/v/…`, `/reel/…`, `fb.watch`): Facebook answers 400 to a
request without the `Sec-Fetch-*` headers every browser sends when an address
is opened, and answers a share link with a JavaScript "Redirecting..." page.
The caption step sends those headers, follows that redirect (Facebook hosts
only, at most 4 hops) to `/reel/<id>/`, keeps that canonical address as the
source, and reads the caption from the page's embedded JSON
(`"message":{"text"}`; only a caption that starts like the post's own
`og:description`, because the page also carries the captions of other reels
it recommends), else `og:description`. Many reels show readers that are
not logged in only their title ("Making The Creamiest Cheesecake Ever 🤤"); a
single short line is never sent to Claude to be turned into a recipe. The
answer then says so and asks for the caption text to be pasted (d). yt-dlp,
when set up, gets the same title for such a reel and no caption track, so it
does not help there either.

**Deadlines**: one Claude read may take 60 s (`LLM_DEADLINE_MS`), then the
request ends with a 504 and a plain reason. The page stops waiting after 90 s
for text or a photo and 150 s for a link (`ADD_DEADLINE_S`), and shows the
reason with **Try again** (not offered for "not a recipe" / "too little text").
If a screen cannot be drawn, it shows that error with Try again instead of
leaving the previous screen (a "Reading…" spinner) up.

A social link goes c) then c); any other link a) then b). When nothing works
the answer is the first step's status and reason plus
`attempts: [{step, label, error}]` and `manual: ["text", "photo"]`; the page
shows the reason, every attempt, an **Open the page** link and the manual ways
in (d):

- **paste the page text**: open the page in the browser, select all, paste
  into the same box. `POST /import/text {text, url}`: page source with recipe
  JSON-LD is read for free, anything else goes to Claude (`via: claude-text`).
  The link is kept as the source.
- **a screenshot or photo**: attached with the link still in the box
  (`POST /import/file`, Claude vision); the link is kept as the source.

Nothing here pretends to be a person: no stealth plugins, no CAPTCHA solving,
no paid scraping service. Headless Chromium keeps its own User-Agent, so sites
behind Cloudflare's bot check will usually still refuse it; then (d) is the
way. **Reading the video's frames with Claude vision is not built**: it needs
the video downloaded and frames cut with ffmpeg (yt-dlp + ffmpeg on the box,
tokens per frame). The description and spoken captions cover most recipe
reels; frames would be the next step if they do not.

### Duplicates (ask, suffix, or fill)

Every draft comes back with `duplicates` (recipes it would repeat) and a free
`suggested_title`:

- `same`: same title and the same source, or both without a link (the
  Crouton idempotency key; the case where two same-named recipes without a link
  silently collapsed),
- `link`: the same link under another title,
- `title`: the same title from another source.

The editor shows them above the form and saves new recipes with
`on_duplicate: "ask"`; a hit answers **409** `{error, duplicates,
suggested_title}` and the page offers **Save as "Title (2)"**, **Save anyway**
(not for `same`), and for a recipe missing its ingredients or steps (a "needs
recipe" one) **Fill its missing parts from this**:
`POST /recipes/:id/fill {draft}` fills only what is empty (ingredients,
steps, servings, times, description, source link, picture), never replaces
what it has (409 "nothing was changed" when there is nothing to fill), and
drops the "needs recipe" tag and note line once it has both. Without
`on_duplicate` (or with `"allow"`), `POST /recipes` saves as before.

### Sharing to casa

- **Android / desktop Chrome (installed PWA)**: the manifest's `share_target`
  puts Casa in the share sheet. It POSTs `title`/`text`/`url` and a picture
  (`photo`) to `/share/kitchen`. The service worker answers that POST itself:
  a picture is kept in the `share-inbox` cache (read once and deleted by the
  page) and the app opens at `#kitchen/add?…&photo=1`. Without a worker the
  server's `/share/kitchen` (no session needed, stores nothing) redirects 303
  to the same page; a picture that reached the server is reported as lost
  ("pick it again"), never dropped silently. Android often puts the link
  inside `text`; the page finds it.
- **Deep link**: `https://home.devswartz.com/#kitchen/add?url=<link,
  URL-encoded>` (also `text=`, `title=`) opens Add recipe and reads the link at
  once (the query is then dropped from the address so a reload does not repeat
  it). It works in Safari and inside the CasaHub app; if sign-in is needed the
  link survives it. `GET /share/kitchen?url=…` redirects to the same place.
- **iPhone (iOS Safari has no web share target)**: a Shortcut.
  1. Shortcuts → New → name it "Add to Casa Kitchen"; in its settings turn on
     **Show in Share Sheet**, accepting **URLs** and **Text** (Safari web
     pages too).
  2. Action **URL Encode** the *Shortcut Input*.
  3. Action **Text**: `https://home.devswartz.com/#kitchen/add?url=` followed
     by the *URL Encoded Text* variable.
  4. Action **Open URLs** with that text.
  Sharing a page or a reel to it opens Casa on Add recipe with the link being
  read; a failure shows the reasons and the paste/screenshot options. (A
  Shortcut can instead call `POST /api/v1/kitchen/import/url` directly, but
  that needs casa's session cookie, which a Shortcut does not hold; opening
  the page uses the browser's sign-in, so nothing secret goes in the
  Shortcut.)
- **CasaHub share extension** (`ios/CasaShare`, docs/ops/ios-share-extension.md;
  reaches phones only with an App Store release): opens the same page with
  `url`, `text`, and `image=<id>` for a photo, which the page fetches over the
  app's `sharedImage` bridge and reads like a picked photo. Until that release
  ships, the Shortcut above is the iPhone way.

### Setting up the optional steps (ops choices)

| Var | Value | Cost |
|---|---|---|
| `CASA_KITCHEN_BROWSER` | either `http(s)://…` of a render service (POST `{"url"}` → `{"html","url","status"}` or the HTML), or a command whose stdout is the page's DOM, the URL appended last, e.g. `chromium --headless=new --no-sandbox --disable-gpu --dump-dom --virtual-time-budget=10000` | Chromium is ~300–400 MB on disk and ~200–400 MB RAM per page; CT117 has neither the package nor much room (2 cores, 4 GB RAM, ~4 GB free disk) and casa runs from a Docker image, so a command needs the image changed. A small render service on another box is the lighter choice. |
| `CASA_KITCHEN_YTDLP` | path to `yt-dlp` (e.g. `/usr/local/bin/yt-dlp`) | one ~3 MB binary (needs python3 in the image, or the standalone build); keep it current, sites change. |

Unset = that step is reported as "not set up", never silently skipped.

## Catalogue, stores and prices

**Casa is the source of truth for the list.** Every row may point at a
canonical **item** ("all-purpose flour"), a **store**, and a **product** at
that store's chain ("Kirkland AP flour 2x10 lb"), with an estimated price and
where that price came from. The first time the catalogue starts it seeds one
item per distinct ingredient and list name (once; `catalog_seeded`).
Ingredient rows do not store an `item_id` (recipe saves rewrite them); they
resolve through names and aliases when they reach the list.

- **Aliases**: renaming an item keeps the old name as an alias; merging two
  items moves the aliases, products, prices and rows and keeps the merged
  name as an alias; confirming a match remembers the words typed.
- **One name per item**: a matched row shows its item's name (the page writes it
  with a capital), and the words typed are kept in `match_info.typed`. New and
  renamed items get the plain name. After a rename, merge or match, open
  rows of that item at the same store fold into one, amounts added when the
  units meet; a merge also moves receipt lines.
- **Pack sizes** (`src/kitchen-pack.ts`, pure): "2x10 lb", "12 x 355 ml",
  "2/16 oz", "12 pk 12 fl oz", "16 oz (pack of 4)", "24 ct", "a dozen". Each
  becomes a count × size and a total in base units (g, ml, pieces).
- **Unit price** = price ÷ total base, stored as an integer
  (`unit_price_micro`) and shown per oz, per fl oz or each ("4.1¢/oz").
  Volume and mass compare only when the item has a density.
- **Price kinds**: `paid` (only from a receipt or a check-off, never over the
  API), `shelf` (typed in from a shelf tag; the default), `listed` (a web
  listing someone copied), `estimate`. Prices older than 180 days do not place
  rows but still show in the item's history. casa never calls retailer APIs,
  scrapes or buys anything.
- **Price sources**: `dataUse(source)` decides what a price may be used for;
  a caller cannot. The household's own data (`receipt`, `checkoff`, `manual`,
  `user_capture`) is `compare`. Everything else (`order_email`, any
  `adapter:<name>`) is `display_only`: in the item's history with "shown only,
  not compared", never in an offer, an estimate or a store total. A source
  joins the comparison only when its terms have been read and it is added
  there. A row with no `data_use` counts as display only. `adapter:kroger_api`
  is refused outright; `no_store` marks a row that should not exist.
- **Receipts** (`docs/receipts.md`; it owns `receipts`/`receipt_lines`) are
  wired in `server.ts` through two hooks on the catalogue:
  `catalog.receiptMatcher()` sets a line's product (same chain, label equal to
  the line text) or item (only when `resolve()` is sure; else left for a
  person), and `catalog.receiptPriceSink()` writes each matched line of a
  confirmed receipt through `addPrice` (`kind:'paid'`, `source:'receipt'`,
  `receipt_line_id`), so unit prices are computed and list rows re-placed. The
  store is the receipt's Kitchen store, else the only active Kitchen store of
  that chain, else none. Reopening or deleting a receipt removes those prices.

### Which store a row goes to

Automatic, unless a person picked one. For an open row with an item, the
store with the best fresh unit price wins, but a row already at a store stays
unless another is **more than 5 % cheaper** (no flapping). The product is the
preferred one at that store, else the cheapest. The estimate is unit price ×
the row's amount when the units meet, else one pack. Choosing a store by hand
**pins** the row (`store_locked`): new prices never move it; "Automatic"
releases it. A new price re-places that item's unpinned rows; deleting a
store releases its rows. Per-store lists and totals are views of the one list
(`GET /stores/:id/list`, `totals` in `GET /shopping`).

- **Move to** (the store action on a row) also makes that store the item's
  usual one, for ticked rows as well as open ones.
- **Merges are in the history**: a typed, recipe or week add that folds into a
  row already on the list records a `merged` event on that row.
- **Spelling-only brackets** are hidden on the list ("Perogies (pierogi)" shows
  "Perogies"); a real alias or clarification stays. Display only
  (`shownItem` in `web/assets/kitchen-view.js`).

## A recipe line on the page

The recipe page, the picker and the PDF show a line item first: the amount, the
**plain item in bold**, then that recipe's details, quieter: "2 lb **chicken
breasts**, boneless, skinless". `shownLine` (`src/kitchen.ts`) works it out on
each `GET /recipes/:id` (`shown: {unit, name, note}` on every ingredient) with the
rules of "One plain name"; nothing stored changes, and the editor shows `raw`.

- The item keeps the recipe's own word: aliases are not used here.
- **Not a sure split → as written** (`name` null, nothing bold): two things or
  alternatives in one line, an amount still inside the name. There are no special
  rules for such lines.
- **No word may get lost**: if the split would drop one (`lostWords`), the line is
  shown as written.

## A recipe's ingredients to the list (the picker)

**Add to shopping list** on a recipe adds nothing by itself: it opens a bottom
sheet (`web/assets/kitchen-pick.js`) with the recipe's ingredients, at the
servings shown, each with a checkbox. Most are usually at home already, so
**nothing is preselected** (casa has no pantry data to go by). **Select all**
/ **Select none** is at the top; **Add selected (N)** adds just those, merged into
the list as always; Cancel, Escape or a tap outside closes it. If adding fails
the sheet stays open with the reason and the selection kept.

An ingredient that is on the list already, not ticked off, says so in small quiet
text ("On your list: 2 lb, Costco"). It can still be ticked. If the list cannot be
read, nothing is marked and the sheet says so.

The Plan's "Add this week's ingredients to the list" still adds everything.

## The same item in search and in the picker

Recipe search and the "On your list" mark ask one question: is this the same item?
Two lines are when they share a key (`keysOf`): the key of their plain name (the
rules of "One plain name"), or the same catalogue item, so an alias counts.
"chicken breast" finds "boneless skinless chicken breasts" but not chicken broth;
"green onions" finds "scallions" only if the catalogue has that alias. Search
still finds everything the words themselves are in. Claude is never asked here.

## Sharing a recipe (a PDF to text or print)

**Share** in the recipe's top card makes a PDF and opens the phone's share sheet
with the file itself. Nobody needs casa to read it, and there is no link.

- **Made by casa** (`src/kitchen-pdf.ts`, `GET /recipes/:id/pdf`): the photo,
  sharp and Skia's PDF writer (`@napi-rs/canvas`) are already there, so the phone
  loads nothing extra. Tens of ms for a normal recipe, no browser on the server.
- **US Letter, dark on white**: title, photo, servings and times, ingredients (two
  columns from six up), numbered steps, notes, source. It shrinks a little if that
  saves the second page, else flows on. An ingredient is never split; a step only
  if it is taller than half a page. Amounts follow the servings on screen.
- **Left out on purpose**: who added it, tags, the description, and a source that is not on
  the public web; tracking and "shared by" ids are cut from the link. The photo is
  re-encoded, so its location data goes too.
- **Left out and said**: a photo that cannot be read, and characters the font lacks
  (`X-Casa-Left-Out: photo,characters`). The page says so before it is sent. Emoji
  are dropped quietly.
- **Font**: Noto Sans (SIL OFL, `src/fonts`, ~860 KB), embedded as a subset; the
  container has no fonts of its own.
- **The page** (`web/assets/kitchen-share.js`): the share sheet needs a fresh tap, so
  the PDF is fetched once the recipe is on screen. If it still comes too late the
  button says "PDF ready, tap to share". Closing the sheet is not an error. A
  browser that cannot share files downloads the PDF.

## Matching items ("add flour")

Each added row (typed, from a recipe, from the plan or said to Alexa) goes
through the deterministic resolver first (`KitchenCatalog.resolve`): exact
name, alias, the plain name without amount or pack size ("One plain name"),
then a strict fuzzy match (similarity ≥ 0.9, 0.25 clear of the next, and only
whole words misspelled: AA is not AAA). A row of an item already on the list folds into it when the units add
up. What is left is **unmatched**, with its closest candidates.

Unmatched rows go to Claude (`CASA_KITCHEN_MODEL`, default
`claude-haiku-5-5`) in **one batched call** with each row's candidates (never
the whole catalogue). Claude answers a candidate id or a new plain name, an
aisle, how it is compared, and a confidence 0–1. Ids that were not
candidates are dropped; a new name that is already a catalogue item becomes
that item.

**A sure answer is applied** without asking (`certain` in
`src/kitchen-normalize.ts`): confidence 0.9 or more, no brand, and no word that
makes another product on one side only ("unsalted", "canned", "bone-in"). A new
item that keeps the very words typed needs 0.75, since nothing is merged or
renamed by it. A row someone changed while Claude was thinking is left alone.

**Anything else is a suggestion** (`match_state` `suggested`): the list shows
a "Check these" card ("did you mean green onions? 93%", the other candidates,
"New item: …", "Keep as typed") and nothing changes until a person taps.

**Undo**: an open row that was added in other words says "Added as “scallions”.
Not the same? Keep as typed". That puts the typed words back; if Claude made the
match, its alias goes too, so the same words are not taken again.

Answers are cached; tokens are metered in
`kitchen_api_usage` and capped per day
(`CASA_KITCHEN_NORMALIZE_DAILY_TOKEN_CAP`) and by the dollar limits
(`docs/receipts.md`, "What Claude costs"). With no key, over a cap or on
an error the row stays as typed and the card says why.

## Alexa list mirror (two-way, always on)

Alexa is a thin mirror of Casa's list through HA `todo` entities (no HA config
changes): the plain Shopping List named by `CASA_KITCHEN_ALEXA_TODO`, plus one
per store in `CASA_KITCHEN_ALEXA_LISTS` (see "One Alexa list per store"). It is
**always on while one is set**: there is no switch, no "Sync now" button and no status card.
Syncing runs by itself in the background. The shopping list shows nothing
while all is well and one plain warning, with the reason, only when the
mirror is genuinely stuck (see below). (The old on/off flag and the one-way
"Send to Alexa list" button are gone; the flag is deleted at start-up.)

- Adding by voice creates a Casa row (origin `alexa`, matched like any other).
- Ticking off or deleting on Alexa ticks off or deletes in Casa, and the
  other way round. Renames go both ways. Casa pushes names only, never
  amounts or prices.
- **State-based, not event-based**: each sync reads the whole list
  (`todo/item/list`, which has uids) and does a three-way merge per item
  against the status both sides last agreed on (`base`). Duplicate HA events
  and repeated syncs do nothing. A sync runs 1.5 s after the entity changes,
  every 60 s, and after each Casa change; only one runs at a time.
- **Echo loops**: Casa's own adds are remembered before they are sent and
  linked by name when Alexa shows them, so they are never imported back. After
  Casa renames an item there, a read that still shows the old name
  (`renamed_from`) is old news, not a rename made on Alexa. Two rows that become
  one leave one item on Alexa. Not
  seen after 10 minutes shows as unconfirmed; after a day it is sent again.
- Items already on Alexa when the mirror starts link to a Casa row of the same
  name, are imported if open, or are remembered as history if ticked.

### One Alexa list per store

"Alexa, add butter to the Costco shopping list" puts butter in the same Casa
list, at Costco. In CT117's `.env`:

```
CASA_KITCHEN_ALEXA_LISTS=Costco=todo.<account>_costco_shopping
```

More lists: comma-separated `Store=entity`. `CASA_KITCHEN_ALEXA_TODO` stays the
plain list and works on its own as before.

- **The list decides the store.** What is said to a store's list goes to that
  store, whatever the item's usual stores are (they are not changed).
- **A store's list holds exactly that store's items in Casa**: added, moved or
  placed there in Casa, it appears; moved away or deleted, it goes.
- **The plain list holds the rest.** An item at a store with its own list is
  not added to the plain list. What was *said* to the plain list stays on it,
  even when Casa places it at Costco; it is then on both Alexa lists, one row
  in Casa, and ticking or deleting it on either one does so everywhere.
- **No doubles**: an item already open at that store (same item, or the same
  words) is merged and the second Alexa entry removed. The same item at another
  store, or at Anywhere, is its own entry, as always in Casa.
- **Which store**: the one of that name, else the only active store of that
  chain ("Costco Pewaukee"), else it is created with the first item. The choice
  is kept (`kitchen_settings` `store_named:<name>`), so a rename does not break
  it. Two possible stores: nothing is synced and the warning says so.
- **First sync**: open items come in; ticked ones are only recorded, and later
  cleared from Alexa like on the plain list (below).
- Lists sync one after another, each on its own: one that HA cannot read, or
  whose entity is unavailable or gone, changes nothing and its warning names it
  ("The Alexa Costco list is not in step: …"); the others go on. A part of the
  setting that cannot be used shows as a warning at once.
- `mirror` in the API sums the lists up; `mirror.lists` has each one.

A tick, rename or removal that HA refuses is tried again on the next sync; it
is never taken for a change made on Alexa.

### The ~100-item window and ticked items

HA's Alexa integration returns at most the **newest 100 items, ticked ones
mixed in with open ones** (seen live 2026-12-17: 96 ticked + 4 open = exactly
100). An open item further down is simply not in the read. So:

- **Absence is trusted only when the read is complete**: fewer than 95 items
  came back. Only then does "missing from Alexa" mean "deleted on Alexa".
  A full read never deletes anything in Casa. Ticked items cannot be left out
  of that count, because they are what pushes older open items out of view.
- **Housekeeping keeps ticked items from filling the window.** A ticked Alexa
  item is removed from Alexa (`todo.remove_item` with a list of uids, batches
  of 10, at most 30 per sync) once Casa reflects it:
  - a linked item both sides have agreed is ticked since an earlier sync
    (Casa keeps the row ticked in "In the cart" until someone clears it), or
  - a ticked item Casa never had, recorded as history on an earlier sync.
  It waits a **2-hour grace period** from that agreement (time to un-tick a
  slip), except while the read is full, when reflected ticked items go at
  once (and the next sync follows 5 s later) so the open items come back into
  view. An item Casa has not yet recorded is never removed: a tick is first
  mirrored, the removal happens on a later sync. HA's
  `todo.remove_completed_items` is not used because it would also take ticks
  Casa has not seen.
- If a removal is refused, nothing is recorded as removed; the next read
  shows what really went and the rest is tried again.

### What the list shows

Nothing, unless one of these holds (the mirror status `stuck` field, also in
`GET /alexa` and in `GET /shopping` as `mirror`):

- two syncs in a row failed: HA did not answer, the list was malformed, or a
  change (add, tick, rename, removal) was refused, e.g. "The Alexa list is not
  in step: Home Assistant refused 1 change(s): remove_item answered 500: …";
- the read is full and the **open** items alone fill the window (95+ open),
  or it has stayed full for 30 minutes despite housekeeping;
- items Casa sent are not showing on Alexa after 10 minutes.

A single failed sync is retried quietly a minute later. HA not answering or a
malformed list changes nothing.

### First sync after this change on the live list

On 2026-12-17 the live list read 100 items (96 ticked, 4 open), and the
mirror table already held those 96 ticked items as history (recorded
17:19Z that day) and the 4 open ones as linked rows. So with this change:

1. Sync 1 reads a full list: nothing is deleted in Casa, and because the 96
   are already reflected it removes 30 of them from Alexa at once (3 calls of
   10), then syncs again 5 s later.
2. Sync 2 reads 70 items: the read is complete again. The remaining 66 go
   once their 2-hour grace period (counted from 17:19Z, when they were
   recorded) is over: 30 per sync, 5 s apart, about 20 s in all. Deployed
   after 19:19Z that day, that is right away.
3. Alexa then holds just the 4 open items; Casa's list is unchanged (4 open).
   No warning shows at any point unless a removal is refused twice in a row.

## Cleaning up older names

`src/kitchen-tidy.ts` puts catalogue items and open rows stored before "One
plain name" through the same rules and the same merge code, so aliases, prices,
products and history carry over. On CT117 (the image has `dist/`):

```
docker exec casa-api node dist/kitchen-tidy.js           # dry run: reads only
docker exec casa-api node dist/kitchen-tidy.js --apply
```

It lists each "old -> kept" name and what is left for a person (names that only
look alike, rows kept as typed). Ticked rows, rows kept as typed and recipes are
not touched. An item stored under a key without its size gets the full key. It is one transaction, it stops with nothing changed if a row would
be lost, and a second run changes nothing. Alexa follows at its next sync.

## API (all under `/api/v1/kitchen`)

`GET /api/v1/me` carries `kitchen: true|false` (the same gate as these
routes); the Kitchen tab shows only when it is true.

| Method | Path | Does |
|---|---|---|
| GET | `/recipes?q=&tag=&fav=1` | list (id, title, tags, photo, servings, times, favourite); `q` searches title, tags and ingredient names, and also finds the recipes that use that item under another wording (see "The same item in search and in the picker") |
| GET | `/recipes/:id/on-list` | which of its ingredients are on the shopping list, not ticked off: `{on_list: [{index, raw, rows: [{qty, unit, store}]}]}` |
| GET | `/recipes/:id` | full recipe with ingredients (`shown`: see "A recipe line on the page") and steps |
| POST | `/recipes` | create (body = recipe; ingredients may be raw lines or structured); `on_duplicate: "ask"` → 409 `{duplicates, suggested_title}` instead of repeating one |
| GET | `/recipes/:id/pdf` | the recipe as a PDF file; `?servings=N` scales it; `X-Casa-Left-Out` names what is missing |
| PUT | `/recipes/:id` | replace |
| DELETE | `/recipes/:id` | delete (plan entries for it become free text with the title) |
| PUT | `/recipes/:id/favourite` | `{on: true|false}` for the caller |
| PUT | `/recipes/:id/photo` | raw image body (jpeg/png/webp/heic ≤ 12 MB) |
| DELETE | `/recipes/:id/photo` | remove the photo |
| GET | `/photos/:file` | serve a stored photo |
| POST | `/import/url` | `{url}` → draft through the fallback chain (Adding a recipe); a failure carries `attempts` and `manual`; drafts carry `duplicates`, `suggested_title` |
| POST | `/import/photo` | raw image body (≤ 12 MB) → draft; `?url=` keeps the page it shows as the source |
| POST | `/import/file` | `multipart/form-data`: `file` (photo, PDF or text, ≤ 20 MB), optional `text` and `url` → draft |
| POST | `/import/text` | `{text, url?}` pasted text or page source → draft |
| POST | `/recipes/:id/fill` | `{draft}` fill only the empty parts; 409 when nothing to fill |
| GET | `/shopping` | the list (open first, by category; checked last), each row with `item_name`, `store_name`, `product_label`, `est_price`, `unit_price`, `price_age_days`, `match_info`; plus `stores`, `totals` per store and the `mirror` status |
| POST | `/shopping` | `{text}` (free text, parsed) or `{name, qty, unit, category}`; merges, matches, places |
| PATCH | `/shopping/:id` | `{checked}` / `{name, qty, unit, category}` / `{store_id: id | "auto"}` / `{product_id}` |
| DELETE | `/shopping/:id` | remove |
| POST | `/shopping/clear-checked` | remove every checked item |
| POST | `/shopping/from-recipe` | `{recipe_id, servings?, ingredients: [{index, raw}]}` → add only those ingredients, scaled, merged. `index` is the line's place in the recipe, `raw` its text. No or empty `ingredients` = 400; a line that no longer matches (the recipe was edited) = 409; either way nothing is added |
| GET | `/shopping/:id/history` | who did what to a row, and from where |
| POST | `/shopping/:id/match` | `{item_id}` / `{new_item: {name, category?}}` / `{free: true}`; `remember` (default true) keeps the words as an alias |
| GET | `/matches` | rows waiting for a person |
| POST | `/normalize` | `{ids?}` ask Claude now about unmatched rows (409 without a key) |
| POST | `/resolve` | `{text, price_cents?}` preview: item, pack size, unit price; changes nothing |
| GET POST | `/items` | catalogue (`?q=`); create `{name, category?, dimension?, density_g_per_ml?}` |
| GET PATCH DELETE | `/items/:id` | detail (aliases, products, prices, preferences, offers by unit price) / rename etc. / delete |
| POST | `/items/:id/merge` | `{into}` |
| POST DELETE | `/items/:id/aliases[/:alias]` | `{alias}` |
| PUT | `/items/:id/preference` | `{store_id, product_id}` |
| GET POST | `/stores` | `{name, chain, channel?, location_ref?}` |
| PATCH DELETE | `/stores/:id` | edit / delete (its rows go back to automatic) |
| GET | `/stores/:id/list` | one store's open rows and estimated total (`none` = no store) |
| POST | `/products` | `{item_id, chain? | store_id, label, brand?, price?}`: size parsed from the label; with `store_id` + `price` records a shelf price too |
| DELETE | `/products/:id` | delete |
| POST DELETE | `/prices[/:id]` | `{item_id | product_id, store_id, price | price_cents, kind?, size_qty?, size_unit?, observed_at?}`; `paid` is refused here |
| GET | `/alexa` | mirror status (404 when not set up) |
| POST | `/alexa/sync` | sync now, for ops and tests (409 not set up, 502 with the reason) |
| GET | `/usage` | Claude calls, tokens and cost per day |
| GET | `/plan?week=YYYY-MM-DD` | the 7 days from that Monday |
| POST | `/plan` | `{date, slot, recipe_id | text, servings?}` |
| DELETE | `/plan/:id` | remove |
| POST | `/plan/to-shopping` | `{week}` → every recipe in that week, scaled to the planned servings, merged into the list |

## Environment

| Var | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | (already set on CT117) | Claude fallback and photo import |
| `CASA_KITCHEN_MODEL` | `claude-haiku-5-5` | model for import and matching |
| `CASA_KITCHEN_NORMALIZE_DAILY_TOKEN_CAP` | `200000` | Claude tokens per day for matching list items |
| `CASA_KITCHEN_ALEXA_TODO` | unset (no Alexa) | HA `todo.*` entity of Alexa's shopping list; set = the mirror is on (CT117 `.env`; not committed, the id contains an e-mail address) |
| `CASA_KITCHEN_ALEXA_LISTS` | unset | more Alexa lists, each for one store: `Costco=todo.…` (comma-separated; CT117 `.env`, not committed for the same reason) |
| `CASA_KITCHEN_BROWSER` | unset (step b not set up) | real-browser reader: render-service URL or command (Adding a recipe) |
| `CASA_KITCHEN_YTDLP` | unset (video step not set up) | path to yt-dlp for social videos |

## Deferred (phase 2+)

- Trips and urgency ("need it today" beats cheapest); travel cost per store.
- A catalogue screen (rename, merge, aliases, densities) in the web UI: the
  API is there, the view edits only through list rows.
- Kroger product lookup (needs Devon's developer credentials) and other
  retailer data; Costco has no API.
- Pantry / staples ("always have"), so planned recipes skip what is at home.
- Cook mode (big text, wake lock, step timers).
- Import confidence review (per-field flags), multi-page / multi-photo import.
- Nutrition, ratings, "cooked on" history, the larder learning layer.
- Drag-and-drop in the plan grid; copying last week.

## Crouton import

**Photo or file** on the Add recipe page takes a Crouton export (the `.zip`, or
one or more `.crumb` files), shows a preview there and imports its recipes. Code: `src/kitchen-crouton.ts`
(pure parser, zip reader, staging), routes in `src/kitchen-routes.ts`, tests
`test/kitchen-crouton.test.mjs` (synthetic fixtures only; never commit real
recipes or photos).

Flow (same `home` surface gate as the rest of the Kitchen, audited):

1. `POST /api/v1/kitchen/import/crouton[?session=<id>&name=<file>]`, body = the raw
   file (`application/octet-stream`; a zip is detected by its first bytes). The
   body is **streamed to disk**, then each `.crumb` entry is inflated to a
   staging file (`<dataDir>/kitchen/import/<session>/cN.crumb`) one at a time,
   CRC-checked, capped (300 MB upload, 40 MB per entry, 1 GB total, 5000 files;
   zip64 refused). Names inside the zip are never used as paths. Returns the
   **preview**: `{session, files, summary:{recipes,new,existing,duplicate,failed,with_photo}, items:[{title,status,reason,warnings}]}`.
   Nothing is saved yet. Passing `session` adds more files to the same preview.
2. `POST …/import/crouton/<session>/commit` creates the new recipes
   (`created_by` = the caller) and their photo. Returns `{imported, existing, duplicate, failed:[{title,reason}], warnings, ids}`.
   A clean commit deletes the staging; staging older than 6 h is swept.
   `GET`/`DELETE …/crouton/<session>` re-read / cancel.

Mapping (a `.crumb` is JSON, one recipe): `name`→title, `serves`→servings,
`duration`→prep, `cookingDuration`→cook (total = sum), `webLink`→source URL
(`source_type` url, else manual), ingredients by `order` with
`quantityType` mapped to canonical units (`ITEM` = count, no unit;
`secondaryAmount` = range upper end; `SECTION` rows become the group heading),
steps by `order` (`isSection` rows become step group headings), `notes` and
`neutritionalInfo` (appended as "Nutrition (from Crouton)") →notes, first of
`images` (else `sourceImage`; base64, **embedded**) → photo via the usual
`storePhoto`. Tags are kept if present. Crouton folders are only ids with no
names, so they are not imported. Unknown units stay in the raw line with a note.

**De-duplication** (`croutonKey`, `knownRecipes`, `reviewStage`), against recipes
already in the Kitchen and within the upload; a repeat is reported ("already in
Kitchen" / "repeated in the file") and skipped, so re-importing is idempotent.

- **With a source link**: title (case/space-insensitive) + source URL (ignoring
  `www.`, scheme, trailing slash, fragment).
- **Without a link**: title + a hash of the content (`contentHash`: ingredient lines
  and steps, case and spacing aside; the picture's hash when there is no text). Two
  *different* recipes with the same title and no link are both imported; the same
  recipe twice is one. The key is saved in `kitchen_crouton_seen` on import.
- **Older imports and hand-made recipes** (a no-link recipe in the Kitchen with no
  content key: imported before content keys, 2026-12-17, or added by hand) each stand
  for **one** export recipe of that title: the one with the same content, else the
  first in the export's order (which is the one the old title-only key let in). So an
  old export re-imported adds only the same-titled recipes the old key had dropped.

Failing visibly: a recipe
with neither ingredients nor steps, or a file that is not valid JSON, is listed
with its reason and not imported; a recipe with ingredients but no steps imports
with a note.

### Rebuild (optional step in the Crouton preview)

Crouton recipes are often poor, so the preview offers **Rebuild all with Claude**.
For each new recipe, in this order (a failed step falls through; the reasons are
kept in `attempts` and shown):

1. **Source link** → the URL importer (JSON-LD first, then Claude on the page text).
2. **Photo of the recipe itself** (see below) → the vision import.
3. **Otherwise** → a Claude clean-up of the Crouton text: tidy ingredient lines,
   split quantity/unit/name, number the steps, fix typos. It may not add
   ingredients or amounts (the sanity check below rejects a clean-up that adds
   more than one ingredient).

**The export's title, times and servings are never replaced or invented**
(`keepExportFacts`): the vision and clean-up steps keep the export's title; times
(prep/cook/total as one set) and servings come from the export when it has any.
A photo read may fill times or servings only when the export has none; a clean-up
(whose only source is the export) never adds them. The extraction prompt asks for
times only when the material states them. A link rebuild takes the page's own
values (that page is the source).

The original stays beside the rebuilt one; **Compare** shows both side by side
with flags (ingredient count, step count, times, servings, title). Nothing is
replaced until picked: per recipe ("Use rebuilt") or "Use rebuilt where the counts
look right" (`sane`). Commit takes `{choices:{file:'rebuilt'|'original'}, accept_sane}`;
`POST/GET …/import/crouton/:session/rebuild`, `GET …/item/:file`. Commit is refused
(409) while a rebuild is running.

- **Speed/politeness**: 4 at a time; one page at a time per site with a gap of
  3 s (`DomainGate`).
- **Cache**: results by sha256 of the recipe (`kitchen_rebuild_cache`); re-running costs
  nothing. `force` re-runs. Rebuilt recipes stay idempotent on re-import
  (`kitchen_crouton_seen`), even if the title changed.
- **Budget**: Claude calls are metered (endpoint `rebuild`) against
  `CASA_KITCHEN_REBUILD_DAILY_TOKEN_CAP` (default: the normalize cap, 200k tokens
  a day). Their cost is recorded too, but the dollar limits do not stop them. Over budget, Claude steps fail visibly; JSON-LD links still work.
  Without `ANTHROPIC_API_KEY` the Rebuild says so.
- **Picture type**: each photo is classified first (one cheap vision call on a
  640 px copy → `dish_photo` or `recipe_text` + confidence; cached by picture).
  Only `recipe_text` is read as text, and it is not kept as the recipe's picture;
  a `dish_photo` is only the picture. Below 70 % confidence (or an odd answer) it
  counts as a dish photo and the preview says it is unsure. The type shows in the
  compare view.
- Tests use fakes; nothing calls Anthropic.

### Recipes with no text (the recipe is in the photo)

Some Crouton recipes have no ingredients and/or no steps because the recipe is a
**picture of the recipe** (a page or card). They are never refused for that (only a
recipe with no text *and* no picture is, "empty … and has no picture"). The preview
lists them as "no text; will read from photo" (or "no steps; will read steps from
photo"); `photo_fill` per item, `summary.from_photo`.

- **Import** (`readPhotoRecipe`): classify the picture, then
  - `recipe_text` → the vision extraction; **only the missing parts** are taken
    (ingredients and/or steps, plus servings/times only when the export has none at
    all); text the export had is never overwritten. The title stays; the photo stays as the recipe's picture.
  - `dish_photo` (or unsure) → imported with what exists, tagged **`needs recipe`**,
    first line of the notes `Needs a recipe: <reason>`.
  - Claude/budget/key failure → the same draft with the reason (retryable).
  Nothing is lost silently; re-import stays idempotent (same title + content key).
- **Retry**: the recipe page shows the reason and **Read the photo again**
  (`POST /api/v1/kitchen/recipes/:id/read-photo`): fills only the empty parts, removes
  the tag and the note line on success; on failure keeps the flag with the newest reason.
- **Rebuild** applies the same rule to these recipes (and to the ones with no steps):
  a recipe-text photo fills only the missing parts (`filled` on the item, shown in
  Compare); a dish photo or no picture fails visibly, since the Claude clean-up would
  have to invent the missing part. Picking "original" imports it as exported, flagged.
- Vision answers are cached by picture (`vis:v1:`), so a retry after a budget/key fix
  costs one call at most.
