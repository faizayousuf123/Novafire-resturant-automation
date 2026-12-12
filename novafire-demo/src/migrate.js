// Small forward-only migrations so databases created by older versions keep working.
import { all, run } from './db.js';

const COLUMNS = [
  ['orders', 'accepted_at', 'TEXT'], ['orders', 'accepted_by', 'TEXT'], ['orders', 'kitchen_ack_at', 'TEXT'],
  ['invoices', 'token', 'TEXT'], ['invoices', 'status', "TEXT NOT NULL DEFAULT 'open'"], ['invoices', 'sent_at', 'TEXT'], ['invoices', 'day', 'TEXT'],
  ['orders', 'source', "TEXT NOT NULL DEFAULT 'web'"],
  ['orders', 'paid_at', 'TEXT'], ['orders', 'paid_by', 'TEXT'], ['orders', 'payment_ref', 'TEXT'],
  ['orders', 'served_by', 'TEXT'],
  ['dining_tables', 'qr_token', 'TEXT'],
];
const TABLES = `
CREATE TABLE IF NOT EXISTS payment_proofs(
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), method TEXT NOT NULL,
  txn_ref TEXT NOT NULL, payer_name TEXT, amount_claimed INTEGER, screenshot TEXT,
  status TEXT NOT NULL DEFAULT 'submitted',          -- submitted | verified | rejected
  review_note TEXT, reviewed_by TEXT, reviewed_at TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS screen_links(
  id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL REFERENCES branches(id), role TEXT NOT NULL, staff_id INTEGER NOT NULL REFERENCES staff(id),
  token TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL, UNIQUE(branch_id, role)
);
CREATE TABLE IF NOT EXISTS invoices(
  id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL REFERENCES branches(id), number TEXT UNIQUE NOT NULL,
  table_no TEXT, order_ids TEXT NOT NULL, lines TEXT NOT NULL,
  subtotal INTEGER NOT NULL, tax INTEGER NOT NULL, delivery_fee INTEGER NOT NULL DEFAULT 0, discount INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL,
  currency TEXT NOT NULL, total_words TEXT NOT NULL, created_by TEXT, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_tables_qr ON dining_tables(qr_token) WHERE qr_token IS NOT NULL;
`;

export function migrate(db) {
  db.exec(TABLES.replace(/CREATE UNIQUE INDEX[^;]*;/, ''));
  for (const [table, col, ddl] of COLUMNS) {
    const have = all(db, `PRAGMA table_info(${table})`).some((c) => c.name === col);
    if (!have) run(db, `ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_tables_qr ON dining_tables(qr_token) WHERE qr_token IS NOT NULL;');
}
