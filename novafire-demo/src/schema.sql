-- NOVAFIRE demo schema (SQLite). Written to stay portable to PostgreSQL:
-- money is stored as integer minor units, times are ISO-8601 UTC strings, JSON lives in TEXT columns.

CREATE TABLE IF NOT EXISTS branches(
  id INTEGER PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,           -- short code used in order numbers, e.g. KHI
  name TEXT NOT NULL,
  country TEXT NOT NULL,               -- ISO country code
  currency TEXT NOT NULL,              -- ISO 4217
  timezone TEXT NOT NULL,              -- IANA zone, drives opening hours
  dial_code TEXT NOT NULL,             -- calling code used to normalise phone numbers
  language TEXT NOT NULL DEFAULT 'en', -- default language for WhatsApp templates (en | ur)
  address TEXT, lat REAL, lng REAL,
  phone TEXT, wa_number TEXT,
  tax_percent REAL NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  settings TEXT NOT NULL DEFAULT '{}'  -- JSON: payment_methods, delivery_mode, prep_base, kitchen_capacity, ...
);

CREATE TABLE IF NOT EXISTS opening_hours(
  id INTEGER PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branches(id),
  weekday INTEGER NOT NULL,            -- 0 = Sunday ... 6 = Saturday (branch local time)
  open TEXT NOT NULL,                  -- HH:MM
  close TEXT NOT NULL                  -- HH:MM; a close at or before open means "after midnight"
);
CREATE INDEX IF NOT EXISTS ix_hours_branch ON opening_hours(branch_id, weekday);

CREATE TABLE IF NOT EXISTS hours_overrides(
  id INTEGER PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branches(id),
  date TEXT NOT NULL,                  -- YYYY-MM-DD, branch local date
  closed INTEGER NOT NULL DEFAULT 1,
  open TEXT, close TEXT,
  reason TEXT, created_by INTEGER,
  UNIQUE(branch_id, date)
);

CREATE TABLE IF NOT EXISTS delivery_zones(
  id INTEGER PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branches(id),
  kind TEXT NOT NULL,                  -- 'area' (named areas) or 'radius' (km from branch)
  name TEXT NOT NULL,
  radius_km REAL,
  fee INTEGER NOT NULL DEFAULT 0,
  min_order INTEGER NOT NULL DEFAULT 0,
  free_over INTEGER,
  eta_minutes INTEGER NOT NULL DEFAULT 25,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS menu_categories(
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS menu_items(
  id INTEGER PRIMARY KEY,
  category_id INTEGER NOT NULL REFERENCES menu_categories(id),
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  base_price INTEGER NOT NULL,         -- minor units in the brand's base currency
  image TEXT, img_pos TEXT DEFAULT '50% 50%', img_zoom REAL DEFAULT 1,
  prep_minutes INTEGER NOT NULL DEFAULT 12,
  active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS branch_menu(  -- per-branch availability, stock and price (currency of that branch)
  branch_id INTEGER NOT NULL REFERENCES branches(id),
  item_id INTEGER NOT NULL REFERENCES menu_items(id),
  available INTEGER NOT NULL DEFAULT 1,
  stock INTEGER,                       -- NULL = not tracked
  low_stock_at INTEGER NOT NULL DEFAULT 5,
  price INTEGER,                       -- NULL = use base_price
  prep_minutes INTEGER,
  PRIMARY KEY(branch_id, item_id)
);

CREATE TABLE IF NOT EXISTS customers(
  id INTEGER PRIMARY KEY, phone TEXT UNIQUE NOT NULL, name TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS staff(
  id INTEGER PRIMARY KEY,
  email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, phone TEXT,
  pass_hash TEXT NOT NULL,
  roles TEXT NOT NULL DEFAULT '[]',    -- JSON array: admin | kitchen | dispatch | rider
  branch_id INTEGER REFERENCES branches(id), -- NULL = all branches
  rider_status TEXT NOT NULL DEFAULT 'available',
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id),
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY,
  order_no TEXT UNIQUE NOT NULL,
  tracking_token TEXT UNIQUE NOT NULL,
  branch_id INTEGER NOT NULL REFERENCES branches(id),
  customer_id INTEGER REFERENCES customers(id),
  customer_name TEXT NOT NULL, phone TEXT NOT NULL,
  order_type TEXT NOT NULL,            -- delivery | pickup | dine_in
  status TEXT NOT NULL,
  payment_method TEXT NOT NULL, payment_status TEXT NOT NULL,
  subtotal INTEGER NOT NULL, delivery_fee INTEGER NOT NULL DEFAULT 0, tax INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL,
  currency TEXT NOT NULL,
  address TEXT, area TEXT, lat REAL, lng REAL, table_no TEXT, notes TEXT,
  idempotency_key TEXT UNIQUE, fingerprint TEXT,
  scheduled_for TEXT,
  prep_minutes INTEGER, travel_minutes INTEGER NOT NULL DEFAULT 0, eta_at TEXT, is_late INTEGER NOT NULL DEFAULT 0, delay_notified INTEGER NOT NULL DEFAULT 0,
  reject_reason TEXT, cancel_reason TEXT,
  rider_id INTEGER REFERENCES staff(id), assigned_at TEXT, cash_collected INTEGER NOT NULL DEFAULT 0,
  stock_held INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, confirmed_at TEXT, preparing_at TEXT, ready_at TEXT, dispatched_at TEXT, delivered_at TEXT, completed_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_orders_branch_status ON orders(branch_id, status);
CREATE INDEX IF NOT EXISTS ix_orders_phone ON orders(phone);
CREATE INDEX IF NOT EXISTS ix_orders_created ON orders(created_at);

CREATE TABLE IF NOT EXISTS order_items(
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id),
  item_id INTEGER NOT NULL REFERENCES menu_items(id),
  name TEXT NOT NULL, qty INTEGER NOT NULL, unit_price INTEGER NOT NULL, line_total INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS order_counters(
  branch_id INTEGER NOT NULL, ymd TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(branch_id, ymd)
);
CREATE TABLE IF NOT EXISTS order_events(     -- status history / audit trail per order
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), at TEXT NOT NULL,
  actor_type TEXT NOT NULL, actor_id INTEGER, actor_name TEXT,
  from_status TEXT, to_status TEXT, note TEXT
);
CREATE INDEX IF NOT EXISTS ix_events_order ON order_events(order_id);
CREATE TABLE IF NOT EXISTS audit_log(
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor_id INTEGER, actor_name TEXT,
  action TEXT NOT NULL, entity TEXT, entity_id TEXT, detail TEXT
);

CREATE TABLE IF NOT EXISTS payments(
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id),
  method TEXT NOT NULL, provider TEXT NOT NULL,
  ref TEXT UNIQUE NOT NULL, amount INTEGER NOT NULL, currency TEXT NOT NULL,
  status TEXT NOT NULL,                -- created | paid | failed | expired | refunded
  attempts INTEGER NOT NULL DEFAULT 0, provider_txn TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL
);

-- WhatsApp: one table is both the outbox (direction='out') and the chat log
CREATE TABLE IF NOT EXISTS wa_messages(
  id INTEGER PRIMARY KEY,
  branch_id INTEGER NOT NULL, order_id INTEGER, phone TEXT NOT NULL,
  direction TEXT NOT NULL,             -- out | in
  kind TEXT NOT NULL DEFAULT 'template', -- template | session (free text, only inside the 24h window)
  template TEXT, params TEXT, body TEXT NOT NULL,
  dedupe_key TEXT UNIQUE,
  status TEXT NOT NULL,                -- queued | sent | delivered | read | failed | received
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT,
  provider TEXT, provider_msg_id TEXT,
  created_at TEXT NOT NULL, sent_at TEXT, delivered_at TEXT, read_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_wa_phone ON wa_messages(phone, id);
CREATE INDEX IF NOT EXISTS ix_wa_queue ON wa_messages(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS ix_wa_provider ON wa_messages(provider_msg_id);
CREATE TABLE IF NOT EXISTS wa_status_events(
  id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL, status TEXT NOT NULL, at TEXT NOT NULL, raw TEXT
);

CREATE TABLE IF NOT EXISTS support_tickets(
  id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL, order_id INTEGER, phone TEXT, name TEXT,
  kind TEXT NOT NULL, message TEXT NOT NULL, source TEXT,
  status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, resolved_by TEXT, resolution TEXT, resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS assistant_log(
  id INTEGER PRIMARY KEY, session_id TEXT, branch_id INTEGER, role TEXT NOT NULL, content TEXT NOT NULL, intent TEXT, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS faq(
  id INTEGER PRIMARY KEY, branch_id INTEGER, question TEXT NOT NULL, answer TEXT NOT NULL, keywords TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS app_state(key TEXT PRIMARY KEY, value TEXT);

-- Table reservations
CREATE TABLE IF NOT EXISTS dining_tables(
  id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL REFERENCES branches(id), label TEXT NOT NULL,
  seats INTEGER NOT NULL, area TEXT NOT NULL DEFAULT 'indoor', active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(branch_id,label)
);
CREATE TABLE IF NOT EXISTS reservations(
  id INTEGER PRIMARY KEY, ref TEXT UNIQUE NOT NULL, token TEXT UNIQUE NOT NULL,
  branch_id INTEGER NOT NULL REFERENCES branches(id), customer_id INTEGER, name TEXT NOT NULL, phone TEXT NOT NULL,
  party_size INTEGER NOT NULL, starts_at TEXT NOT NULL, ends_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested', table_id INTEGER REFERENCES dining_tables(id),
  notes TEXT, reason TEXT, idem TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_rsv_branch_time ON reservations(branch_id, starts_at);
