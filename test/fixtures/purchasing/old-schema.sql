-- casa.db as Kitchen and Receipts made it before the purchasing columns (commit ca5e8a9). Schema only, no data.
CREATE TABLE kitchen_recipes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, description TEXT, servings REAL, yield_text TEXT,
        source_url TEXT, source_type TEXT NOT NULL DEFAULT 'manual', photo TEXT, notes TEXT,
        tags TEXT NOT NULL DEFAULT '[]', prep_min INTEGER, cook_min INTEGER, total_min INTEGER,
        created_by TEXT NOT NULL, updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
CREATE TABLE kitchen_ingredients (
        recipe_id INTEGER NOT NULL REFERENCES kitchen_recipes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, raw TEXT NOT NULL, qty REAL, qty_max REAL, unit TEXT,
        name TEXT NOT NULL, note TEXT, grp TEXT,
        PRIMARY KEY (recipe_id, position)
      );
CREATE TABLE kitchen_steps (
        recipe_id INTEGER NOT NULL REFERENCES kitchen_recipes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, text TEXT NOT NULL, grp TEXT,
        PRIMARY KEY (recipe_id, position)
      );
CREATE TABLE kitchen_favourites (
        user TEXT NOT NULL, recipe_id INTEGER NOT NULL REFERENCES kitchen_recipes(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL, PRIMARY KEY (user, recipe_id)
      );
CREATE TABLE kitchen_shopping (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, qty REAL, unit TEXT, note TEXT, category TEXT NOT NULL DEFAULT 'Other',
        checked INTEGER NOT NULL DEFAULT 0, checked_by TEXT, checked_at TEXT,
        added_by TEXT NOT NULL, added_at TEXT NOT NULL, sources TEXT NOT NULL DEFAULT '[]', alexa_sent_at TEXT
      , item_id INTEGER, product_id INTEGER, store_id INTEGER, store_locked INTEGER NOT NULL DEFAULT 0, est_price_cents INTEGER, price_source TEXT, price_observed_at TEXT, origin TEXT, match_state TEXT, match_info TEXT, updated_at TEXT);
CREATE TABLE kitchen_plan (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL, slot TEXT NOT NULL DEFAULT 'dinner',
        recipe_id INTEGER REFERENCES kitchen_recipes(id) ON DELETE SET NULL,
        text TEXT, servings REAL, added_by TEXT NOT NULL, created_at TEXT NOT NULL
      );
CREATE INDEX kitchen_plan_date ON kitchen_plan(date);
CREATE TABLE kitchen_crouton_seen (
        key TEXT PRIMARY KEY, recipe_id INTEGER NOT NULL REFERENCES kitchen_recipes(id) ON DELETE CASCADE
      );
CREATE TABLE kitchen_rebuild_cache (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at TEXT NOT NULL
      );
CREATE TABLE kitchen_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, category TEXT, dimension TEXT,
        density_g_per_ml REAL, staple INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL
      );
CREATE TABLE kitchen_item_aliases (
        alias_key TEXT PRIMARY KEY,
        item_id INTEGER NOT NULL REFERENCES kitchen_items(id) ON DELETE CASCADE,
        source TEXT NOT NULL, confirmed_by TEXT, confirmed_at TEXT
      );
CREATE TABLE kitchen_stores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, chain TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'in_store',
        location_ref TEXT, fee_cents INTEGER, free_over_cents INTEGER, min_order_cents INTEGER, trip_minutes INTEGER,
        list_entity TEXT, active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL
      );
CREATE TABLE kitchen_products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id INTEGER NOT NULL REFERENCES kitchen_items(id) ON DELETE CASCADE,
        chain TEXT NOT NULL, label TEXT NOT NULL, brand TEXT, variant TEXT,
        size_qty REAL, size_unit TEXT, pack_count INTEGER NOT NULL DEFAULT 1,
        gtin TEXT, retailer_ref TEXT, ref_kind TEXT, source TEXT NOT NULL, expires_at TEXT,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL
      );
CREATE INDEX kitchen_products_item ON kitchen_products(item_id);
CREATE TABLE kitchen_product_prefs (
        item_id INTEGER NOT NULL REFERENCES kitchen_items(id) ON DELETE CASCADE,
        store_id INTEGER REFERENCES kitchen_stores(id) ON DELETE CASCADE,
        product_id INTEGER REFERENCES kitchen_products(id) ON DELETE CASCADE,
        search_terms TEXT, brand TEXT, size_qty REAL, size_unit TEXT,
        rank INTEGER NOT NULL DEFAULT 0, how TEXT NOT NULL,
        times_bought INTEGER NOT NULL DEFAULT 0, last_bought_at TEXT,
        updated_by TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY (item_id, store_id, rank)
      );
CREATE TABLE kitchen_price_obs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER REFERENCES kitchen_products(id) ON DELETE CASCADE,
        item_id INTEGER NOT NULL REFERENCES kitchen_items(id) ON DELETE CASCADE,
        store_id INTEGER REFERENCES kitchen_stores(id) ON DELETE SET NULL,
        price_cents INTEGER NOT NULL, promo INTEGER NOT NULL DEFAULT 0,
        unit_price_micro INTEGER, unit_dim TEXT,
        kind TEXT NOT NULL, source TEXT NOT NULL,
        receipt_line_id INTEGER,
        observed_at TEXT NOT NULL, observed_by TEXT, expires_at TEXT
      );
CREATE INDEX kitchen_price_obs_item ON kitchen_price_obs(item_id, store_id, observed_at);
CREATE TABLE kitchen_shopping_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shopping_id INTEGER NOT NULL, at TEXT NOT NULL, actor TEXT, origin TEXT NOT NULL,
        kind TEXT NOT NULL, detail TEXT
      );
CREATE INDEX kitchen_shopping_events_item ON kitchen_shopping_events(shopping_id);
CREATE TABLE kitchen_api_usage (
        day TEXT NOT NULL, provider TEXT NOT NULL, endpoint TEXT NOT NULL DEFAULT '',
        calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER, output_tokens INTEGER, limit_calls INTEGER,
        PRIMARY KEY (day, provider, endpoint)
      );
CREATE TABLE kitchen_llm_cache (
        key TEXT PRIMARY KEY, task TEXT NOT NULL, model TEXT NOT NULL, result TEXT NOT NULL,
        confidence REAL, created_at TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 0
      );
CREATE TABLE kitchen_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL);
CREATE TABLE kitchen_item_stores (
        item_id INTEGER NOT NULL, store_id INTEGER NOT NULL,
        PRIMARY KEY (item_id, store_id)
      );
CREATE TABLE receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain TEXT, store_id INTEGER, merchant TEXT,
  purchased_at TEXT, subtotal_cents INTEGER, tax_cents INTEGER, total_cents INTEGER,
  currency TEXT NOT NULL DEFAULT 'USD',
  source TEXT NOT NULL, extractor TEXT NOT NULL,
  file TEXT, file_sha256 TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'draft',
  check_delta_cents INTEGER, sure_txn_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'household',
  uploaded_by TEXT NOT NULL, uploaded_at TEXT NOT NULL,
  confirmed_by TEXT, confirmed_at TEXT
, store_number TEXT, location TEXT, payment_last4 TEXT, payment_method TEXT, items_sold INTEGER, file_type TEXT, warnings TEXT, check_notes TEXT, error TEXT, sure_txn_date TEXT, sure_txn_amount_cents INTEGER, sure_txn_name TEXT, sure_linked_by TEXT, sure_linked_at TEXT);
CREATE TABLE receipt_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL, raw TEXT NOT NULL,
  item_code TEXT, code_kind TEXT, description TEXT,
  qty REAL, unit_price_cents INTEGER, line_cents INTEGER,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  taxable INTEGER, tax_alloc_cents INTEGER,
  item_id INTEGER, product_id INTEGER, match_how TEXT, match_confidence REAL,
  budget_category TEXT, confirmed_by TEXT, confirmed_at TEXT, kind TEXT NOT NULL DEFAULT 'item', applies_to INTEGER, qty_unit TEXT,
  UNIQUE (receipt_id, line_no)
);
CREATE INDEX receipt_lines_code ON receipt_lines(code_kind, item_code);
CREATE INDEX receipts_purchased ON receipts(purchased_at);
