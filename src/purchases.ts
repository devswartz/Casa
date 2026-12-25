/**
 * Orders and the documents they came from (docs/receipts.md "Orders and
 * documents"): tables shared by the Kitchen and Money, in casa.db.
 *
 * The tables only; src/receipts-intake.ts fills them from emails and order files.
 * A receipt points at its document and its order (`receipts.document_id`,
 * `receipts.order_id`).
 */
import type Database from 'better-sqlite3';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS source_documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,                 -- email | pdf | photo | csv | text | capture
    intake TEXT NOT NULL,               -- upload | takeout | mail_in | csv_import | shortcut
    sha256 TEXT NOT NULL UNIQUE,
    message_id TEXT,
    content_key TEXT,                   -- chain:order_no:event_kind:discriminator
    chain TEXT, sender_domain TEXT,
    dkim TEXT,                          -- pass | historic | user_forwarded | fail | none
    received_at TEXT NOT NULL,
    file TEXT,                          -- NULL once purged
    purge_after TEXT,
    status TEXT NOT NULL,               -- stored | parsed | needs_review | quarantined | ignored | error
    parser TEXT, error TEXT,
    visibility TEXT NOT NULL DEFAULT 'household',
    uploaded_by TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS source_documents_msgid ON source_documents(message_id) WHERE message_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS source_documents_ckey ON source_documents(content_key);

  CREATE TABLE IF NOT EXISTS purchase_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain TEXT NOT NULL, order_no TEXT NOT NULL,
    channel TEXT, store_id INTEGER, placed_at TEXT,
    state TEXT NOT NULL DEFAULT 'ordered', -- ordered | partially_fulfilled | fulfilled | cancelled | partially_refunded | refunded | closed
    estimate_cents INTEGER, charged_cents INTEGER, refunded_cents INTEGER,
    receipt_id INTEGER,
    visibility TEXT NOT NULL DEFAULT 'household',
    folded_at TEXT,
    UNIQUE (chain, order_no)
  );
  CREATE TABLE IF NOT EXISTS purchase_order_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
    line_key TEXT NOT NULL,
    description TEXT, product_id INTEGER, item_id INTEGER,
    qty_ordered REAL, qty_fulfilled REAL, unit_price_cents INTEGER,
    status TEXT,                        -- open | fulfilled | partial | substituted | unavailable | cancelled | refunded
    original_line_id INTEGER,
    UNIQUE (order_id, line_key)
  );
  CREATE TABLE IF NOT EXISTS order_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
    document_id INTEGER REFERENCES source_documents(id),
    idem_key TEXT NOT NULL UNIQUE,      -- <kind>:<chain>:<order_no>:<discriminator>
    kind TEXT NOT NULL,                 -- placed | changed | substituted | unavailable | shipped | ready | picked_up | delivered | charged | refunded | cancelled | receipt
    occurred_at TEXT NOT NULL,
    amount_cents INTEGER, line_id INTEGER, related_line_id INTEGER, detail TEXT,
    precedence INTEGER NOT NULL,        -- 1 receipt and bank, 2 receipt, 3 mail about money, 4 confirmation
    recorded_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS order_events_order ON order_events(order_id, occurred_at);
`;

/** Make the order and document tables when they are missing. Safe on every start. */
export function ensurePurchaseTables(db: Database.Database): void {
  db.exec(SCHEMA);
}
