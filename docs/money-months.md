# Money: earlier months

The Money tab (`web/assets/money-view.js`, shaped by `src/money.ts`) opens on
the current month. A month bar under the Assets/Debts tiles steps back and
forward a month at a time:

- **‹ / ›** go to the previous / next month. › is disabled on the current
  month; ‹ is disabled on the earliest month Sure has data for.
- **back to this month** under a past month's name returns to today.
- For the month shown: **Money in**, **Money out**, **Left over** (tiles open
  the income / spending lists), **Spending** by category (rows open each
  category), and the transactions. The current month keeps its **Recent** list
  (latest 14); a past month shows **Transactions**, every one of them.
- Balances (net worth, liquid, assets, debts, accounts) are always as of
  today: Sure's API has no balance history.

The choice lives in the page only; a reload opens on the current month.

## API

`GET /api/v1/finance/month?m=YYYY-MM` (same `finance` gate as the overview).
Answers the same shape as `month` in `GET /api/v1/finance/overview`.
`400` for a malformed or future month, `404` when Sure is not configured,
`502` with `{ error, key, label, prev, next }` when Sure cannot be read: the
page shows the reason in place of the figures, never an empty month. The
overview does the same for the current month while keeping its balances.

## Sure's API, as measured on 2026-12-14

- `GET /api/v1/transactions?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD`
  filters by date, both ends inclusive.
- A date that does not exist (`2026-06-31`) is a **500**, so the last day of
  the month is computed.
- `per_page` is capped at 100; asking for more silently gives 25.
- A page past the end returns the **last page again**, not an empty list, so
  pages are walked by `pagination.total_pages`, and rows are de-duplicated by
  id. A month needing more than 10 pages (1,000 rows) is shown with a warning
  that its totals are short.
- History starts **2026-05-29** (3 transactions in May; June is thin at 32,
  July onward is complete at 100-130 a month). That is when SimpleFIN was
  connected; nothing older exists in Sure.
- Categories come from the transaction's own `category`; there is no
  per-month budget history in what casa reads.
