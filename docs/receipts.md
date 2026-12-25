# Receipts

One store of shop receipts feeds two places:

- **Kitchen** gets what was actually paid for each thing: the price history.
- **Money** gets the store, date, subtotal, tax and total, a budget category
  for each line, and a link to the bank transaction in Sure.

Code:

- `src/receipts.ts`: the store, the arithmetic check, tax allocation and the price hook.
- `src/receipts-extract.ts`: reading. There is a Costco parser, plus Claude
  vision/PDF reading for everything else.
- `src/receipts-intake.ts`: importing saved emails and the Amazon export
  (`src/receipts-amazon.ts`), with `src/mime.ts` (email files) and
  `src/dkim.ts` (the shop's signature).
- `src/receipts-redact.ts`: what is taken out before Claude reads a text.
- `src/receipts-routes.ts`: the HTTP API.
- `web/assets/receipts-view.js`: the screens.
- Tests: `test/receipts.test.mjs`, `test/purchasing.test.mjs` (old-database
  start-up, refunds, duplicates), `test/receipts-intake.test.mjs` (Amazon,
  Costco's number, chains, the screens), `test/receipts-email.test.mjs`,
  `test/dkim.test.mjs`. All fixtures are made up.

## Where people use it

- **More → Kitchen → Receipts** (`#kitchen/receipts`). Both Devon and Vida
  see the household's receipts here. There are three ways to add one:
  - **Choose files**: camera photos, PDFs of online orders, saved emails
    (`.eml`, `.mbox`) and, with Money, the Amazon order history (CSV). Several
    can be chosen at once; they are added one after the other, and a list says
    what became of each, by file name. One photo or PDF alone opens its draft.
  - **Paste text**: an emailed or online receipt.
  - **Type it in**: an empty draft.
  - **Imports**, below the list: the emails and order files casa has read,
    problems first, each with its reason, **Try again** and **Delete**
    (deleting one keeps its receipts).
- **One receipt** (`#kitchen/receipts/<id>`):
  - **Draft**: review and correct it. Store, date, totals and lines can all
    be edited, and lines can be added or removed. A discount is a line of its
    own and points at the item it reduces.
  - **Confirm**: saves it as a purchase.
  - **Reopen**: takes it back to a draft.
  - **Delete**.
  - The **original file** opens through `GET /api/v1/receipts/<id>/file`.
- **Money tab**: a Receipts block for the month on screen. It shows:
  - the confirmed total and tax;
  - spending by budget category (from receipt lines, with tax shared out);
  - receipts not yet confirmed;
  - an **Add receipt** upload. The new receipt is marked `from=money`, opens
    in Kitchen → Receipts, and is shown to Money only.

## Rules

- **Nothing counts until someone confirms it.**
  - A read is a *draft*, or *needs review* if it does not add up.
  - Prices reach the Kitchen and categories reach Money only at confirm.
- **The arithmetic self-check** (`checkReceipt`):
  - The lines must add up to the total: items and fees add, discounts and
    refunds subtract, then tax is added.
  - A printed subtotal must equal the sum of the lines.
  - The check fails when there is no total or no date.
  - The editor shows each failing note live (`liveCheck` in
    `receipts-view.js`). Confirm stays disabled, and the server refuses with
    409, until the receipt adds up.
  - The check never rounds and never makes a fix-up line to cover a gap.
- **Failures are visible.**
  - A photo, PDF or pasted text that could not be read is kept as **Could not read**,
    with casa's reason: no API key, not a receipt, model error, unreadable
    PDF and so on.
  - **Read it again** retries a failed read; **Type it in** turns it into a
    blank draft.
  - Sure being unreachable is an error with the reason, never "no matching
    transaction".
- **Duplicates**: the same file or pasted text twice gets a 409 naming the first
  receipt. An earlier *failed* or put-off one is read again instead. So does
  another file of a receipt whose own number casa already has: the new upload
  is not kept.
- **One spelling per chain** (`canonChain`): "Pick 'n Save", "Pick n Save" and
  Kroger are all `Kroger`; Costco, Walmart and Amazon likewise. The store's
  name as printed stays in `merchant`. Receipts saved earlier are changed once,
  at start.
- **Probable duplicates**: a draft with the same chain, day and total as
  another receipt (`dedupe_key`) shows as *needs review* with "Looks like
  receipt #N". casa never merges or deletes; a person deletes it or confirms
  it (bought twice). It is worked out when shown (`headerFor`), so it clears
  by itself when the other one goes, and someone without Money is never told
  about a Money-only receipt. Two receipts with different numbers of their own
  are never probable duplicates of each other.
- **Refunds** are lines of kind `refund`, always negative. They count in the
  check, in Money's categories and totals (`refunds_cents` in the month
  summary), and never become a price. Tax given back (negative tax) is shared
  over the refund lines; tax paid over what was bought.
- **Originals** live in `<data dir>/receipts/` (directory mode 0700). They are
  never public, are served only to people who may see the receipt, and are
  deleted with it.

### Who sees what

| | Devon (admin, Money) | Vida (member) |
|---|---|---|
| Household receipts (the default) | everything | everything except card, payment method, budget categories and bank link |
| Receipts added from Money (`visibility: finance`) | yes | no (404) |
| Emails added from Kitchen | yes | yes, except those put aside |
| The Amazon export and what came from it | yes | no |
| Money block, categories, Sure candidates/link | yes | no (the Money gate: 404 / step-up) |

- `financeView` is the same `finance` surface check the Money tab uses.
  Finance-only routes go through the same gate (`surfaceGate` in
  `src/routes.ts`), including its step-up.
- Only the last four digits of a card are ever stored; the reader is told to
  drop member numbers and full card numbers, and `scrubRaw` masks card numbers
  and member numbers in raw lines down to the last four. Pasted text is masked
  the same way, row by row, before it is stored.

## Reading

`extractReceipt` reads in this order. Each draft records what read it
(`extractor`).

1. **Text** (pasted, or the text layer of a PDF, via pdfjs):
   - Costco-shaped text goes to the deterministic parser (`parser:costco`).
     It reads item rows (`[E] <code> <desc> <amount> [tax letter]`), the
     `/<code> <amount>-` discount rows, `N @ price` quantities, weights,
     SUBTOTAL/TAX/TOTAL, `**** <last4>`, and the date, store number and
     location. The receipt's own number (the `TC#` line, or the digits under
     the barcode) becomes `external_id`.
   - Any other text goes to Claude as text (`claude-text:<model>`, from a PDF
     `claude-pdf-text:<model>`). The text of a PDF is redacted first (below).
2. **PDF with no usable text** (a scan) goes to Claude as a document block
   (`claude-pdf:<model>`).
3. **Photo** (`claude-vision:<model>`):
   - The image is turned to its EXIF orientation first.
   - A long till roll (taller than 2.2:1) is cut into up to 6 overlapping
     slices, so small print stays legible.
   - HEIC, JPEG, PNG and WebP are accepted.

About the model:

- Claude returns JSON in a fixed schema (`RECEIPT_SCHEMA`), with amounts as
  printed strings. casa converts them to cents itself.
- `is_receipt: false` is a 422 saying it is not a receipt.
- The model is `claude-haiku-5-5` by default. Override it with
  `CASA_RECEIPTS_MODEL` (falling back to `CASA_KITCHEN_MODEL`).
- The key is `ANTHROPIC_API_KEY` in the server's `.env` and is never logged
  or returned.
- Without a key, Costco text still reads. Photos and PDFs fail visibly with
  a 503 that says so.

### What Claude is sent

- **Emails and the text of a PDF** are redacted first (`redact`, version
  `v1`, written on every call in `llm_spend`): names and addresses behind
  labels such as "Ship to", street and city lines, and card and member numbers.
  Product names and amounts stay; a line with an amount is never dropped whole.
- **Photos and scanned PDFs** go as they are: casa cannot redact a picture.
- **Pasted text** has card and member numbers masked, nothing else.
- **The Amazon export** and Costco text are read by casa itself; Claude never
  sees them (unless the Costco reader finds no items).

### What Claude costs

Every Claude call for a receipt is written down (`src/llm-spend.ts`), also one
that failed or came back unusable:

- `llm_spend`: one row per call, with the area, model, tokens, cost in
  millionths of a dollar, the version of the price list, the receipt, the
  person and the outcome (`ok`, `error` or `refused_cap`).
- `kitchen_api_usage`: the daily totals, now with `cost_microusd`.
- A model that is not in the price list is charged as the dearest one.

`llm_budget` holds the limits. casa puts these in once, as a suggestion Devon
has not confirmed yet; an admin's own amount is never overwritten:

| Limit | Amount | Counts |
|---|---|---|
| `all` / `day` | $0.50 | everything today (UTC) |
| `all` / `month` | $5 | everything this month (UTC) |
| `all` / `oneoff:backfill` | $3 | area `backfill`, all time; stops only that area |

At a limit:

- Claude is not called, and the refusal is recorded (`refused_cap`, cost 0).
- The receipt is kept with its file as `needs_review` and says "Not read yet"
  with the reason. It can be read again (Read again, or the same file or
  text added again) once there is room, or typed in.
- Costco lines that the Costco reader did find are kept, with a warning.
- A banner shows on Receipts, in Money and on the Kitchen list until the
  period ends or an admin raises the limit.

The cost of a call is known only afterwards, so the last call before a limit
can go slightly over it. A call that got no answer (network error, timeout)
is recorded at cost 0.

Each reading names its area: `receipts`, `email`, or `backfill` for a
mailbox file (`.mbox`).
The banner names the limit that was reached for each of them.

Shopping-list matching obeys the same limits. The Crouton rebuild is counted
but keeps its own token cap. Recipe import is not counted yet.

## Data

The `receipts` and `receipt_lines` tables live in casa.db. Columns beyond the
first design are added in place (`EXTRA_COLS`).

- `receipts`:
  - store and purchase: chain, merchant, store_number, location, purchased_at
  - money: subtotal/tax/total cents, payment_last4, payment_method
  - status: `draft | needs_review | confirmed | failed`
  - the check: check_delta_cents, check_notes, warnings, error
  - the original: file, file_type, file_sha256 (pasted text is a `.txt` file,
    `text/plain`); empty for a receipt typed in, and for text pasted before
    2026-12-24
  - visibility: `household | finance`
  - keys: `external_id` (the chain's own number, unique per chain; needs a
    chain, which then cannot be changed),
    `dedupe_key`, `document_id` and `order_id` (`src/purchases.ts`)
  - the bank link: sure_txn_* (id, date, amount, name, who linked it, when)
  - who and when: uploaded_by/at, confirmed_by/at
- `receipt_lines`:
  - text: line_no, raw (what was printed), description
  - kind: `item | discount | fee | refund`
  - item_code with code_kind: `costco_item`, `store_sku`, …
  - quantities and amounts: qty, qty_unit, unit_price_cents, line_cents
    (discounts and refunds are negative)
  - discounts: applies_to (the line_no it reduces); discount_cents (the sum
    of discounts on an item)
  - tax: taxable, tax_alloc_cents (the receipt's tax shared across lines,
    largest remainder, so it sums exactly)
  - the Money category: budget_category, remembered by item code and chain
    for the next receipt
  - links: line_key (the source's name for the line), order_line_id,
    refund_of_line_id, substitute_for_line_id. A line keeps its id when it is
    edited, so these stay true.
  - **product hook**: `item_id` and `product_id` (nullable), with match_how
    and match_confidence. A `LineMatcher` passed to `Receipts` fills them
    when a draft is saved; until the Kitchen catalogue provides one, lines
    stay unmatched and keep their raw text.

### Orders and documents
The tables are in `src/purchases.ts`; `src/receipts-intake.ts` fills them.
- `source_documents`: a file or mail as it came in, once per content
  (`sha256`) and per mail (`message_id`).
- `purchase_orders` (one per chain and order number), `purchase_order_lines`
  and `order_events` (one per `idem_key`, so reading a mail twice changes
  nothing). Stronger evidence replaces weaker for the same event: a receipt,
  then an email about money, then the rest. Deleting an order deletes its
  lines and events; a document an event came from cannot be deleted with
  plain SQL (the Imports list handles that).

Indexes on added columns are made after the columns (`EXTRA_INDEXES`), never
in `SCHEMA`: on an existing database `SCHEMA` runs before they exist.

One bank transaction belongs to one receipt (`receipts_sure_txn`). If the
database already holds two receipts on one transaction, casa changes neither:
it skips that index, logs it, shows it above the receipts to people with
Money, and makes the index once one is unlinked.

### Imports

Everything imported becomes a draft, or *needs review* when it does not add up.
Nothing is balanced and nothing counts until a person confirms it. Every row or
email ends as imported, already present, ignored or failed, with the reason.

**Amazon order history** (CSV, Money only, no Claude):
- One draft per order and ship date. Columns are found by name; a missing one
  refuses the whole file and names it.
- Cancelled rows and rows not shipped yet are counted and left out. A row casa
  cannot read fails its whole group, by row number; the rest still imports.
- The app counts first (`?dry_run=1`) and asks before adding. The same file
  twice adds nothing. A receipt whose amounts changed in a newer file is
  reported, never overwritten.
- Amazon's separate returns file is not imported.

**Emails** (`.eml`, or `.mbox` with many):
- Only from amazon.com, walmart.com, costco.com, kroger.com and picknsave.com.
  An email from anyone else is ignored and not stored.
- The shop's DKIM signature is checked. A wrong one puts the email aside,
  unread. A missing one, or an old one whose key is gone, is read with a
  warning on the draft.
- Order data in the email (schema.org) is read by casa; otherwise Claude reads
  the redacted text. An order confirmation is an estimate: it is noted on the
  order and never makes a receipt.
- PDFs attached to an email are not read: the reason asks for them to be
  uploaded.
- One upload reads for about 75 seconds; the rest is reported as not read, and
  sending the same file again goes on where it stopped.
- Emails are kept in `<data dir>/receipts/mail/` for 30 days, those put aside
  for 14, then only the file is removed (checked at start and daily).

### Prices into the Kitchen
Only `item` lines give a price (never a refund, discount or fee), with the
line's quantity in `qty` and `data_use = 'compare'`.


When a receipt is confirmed, each item line becomes a paid observation:

- price = line − its discounts
- unit price = that divided by qty

They are handed to a `PriceSink`. The default `kitchenPriceSink` writes to the
Kitchen catalogue's table `kitchen_price_obs` (owned by the Kitchen
catalogue, not by receipts):

- `kind = 'paid'`, `source = 'receipt'`, with `receipt_line_id` set
- only lines with an `item_id` or `product_id`
- only when that table exists

Otherwise it writes nothing and says why in the confirm reply (`prices.skipped`).
Reopening or deleting a receipt removes its observations. Meanwhile
`GET /api/v1/receipts/prices?code=&q=` reads paid prices straight from the
confirmed lines.

### Money link

`GET /api/v1/receipts/<id>/sure-candidates` lists Sure expenses (or, for a receipt that gives money back, income) that match:

- exactly the receipt's total;
- from the day before to four days after the purchase;
- not already linked to another receipt.

They are sorted by closest date, then by merchant name.

`POST /link-sure {txn_id}` re-checks the match against Sure before it stores
anything. `{txn_id: null}` unlinks.

## API (`/api/v1/receipts`, Kitchen surface; † Money only)

| Method | Path | |
|---|---|---|
| POST | `/?from=kitchen\|money` | raw photo/PDF body (≤ 20 MB) → 201 draft, or the failure with `receipt_id` |
| POST | `/text` `{text, from}` | pasted receipt text (kept, so `/retry` works) |
| POST | `/manual` `{from}` | an empty draft to type in |
| POST | `/<id>/retry` | read the stored original again |
| POST | `/email?from=kitchen\|money` | raw `.eml` or `.mbox` (≤ 20 MB) → `{counts, messages: [{n, outcome, reason, document_id, receipt_id, event}]}` |
| POST † | `/import/amazon?dry_run=1` | raw CSV (≤ 20 MB) → `{dry_run, rows, receipts, present, failed_rows, notes}`; `dry_run` writes nothing |
| GET | `/documents` | the imports → `{documents, total}` |
| POST | `/documents/<id>/retry` | read a stored email again → `{message, document}` |
| DELETE | `/documents/<id>` | the import and its email; receipts stay |
| GET | `/` · `/<id>` · `/<id>/file` · `/prices` | list (`reader: claude\|parser-only`), one, the original, paid prices |
| PUT | `/<id>` | the edited draft (amounts as `"12.99"` strings or integer cents) → `{receipt, check}` |
| PATCH | `/<id>/lines/<n>` | `item_id`, `product_id`, † `budget_category` (works on confirmed receipts too) |
| POST | `/<id>/confirm` · `/<id>/reopen` | 409 with the reasons if it does not add up |
| DELETE | `/<id>` | also deletes the original; a receipt linked to the bank only by someone with Money |
| GET † | `/money/summary?m=YYYY-MM` · `/money/categories` · `/<id>/sure-candidates` | |
| POST † | `/<id>/link-sure` `{txn_id\|null}` | |
| PUT | `/budget` `{scope, period, cap: "0.50"}` | admins only (404 for others): change one limit, $0 to $1000 → `{notices, budget}` |

The list also returns `notices` (banners, for everyone) and, for admins,
`budget` (each limit and what is spent).

## Open questions / next

- **Real samples.** Still needed:
  - a Costco warehouse photo and a costco.com order PDF (member number
    covered);
  - Walmart, Pick 'n Save and Amazon receipts.

  The Costco parser was built from known layouts (`test/fixtures/receipts/`),
  not from Devon's own receipts.
- **Emails.** Reading a shop's own layout without Claude waits for real
  samples (`templates` in `Intake` is where such a reader goes).
- **How long emails are kept** (30 and 14 days) is a proposal Devon has not
  confirmed.
- **Costco meaning.** What the `E` prefix and the tax letters mean (A/E/…).
  For now `Y`/`T`/`A` mark a line taxable, `N`
  not taxable, anything else unknown; `E` is ignored.
- Whether Vida should see the card and payment method on household
  receipts. Currently she does not.
- How lines map to Sure's categories. Currently the category is free text
  with Sure's category names offered, and it is remembered per item code.
- Matching lines to Kitchen items/products waits for the Kitchen catalogue
  (`kitchen_items` / `kitchen_products`).
