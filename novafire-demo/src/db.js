import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = fs.readFileSync(path.join(here, 'schema.sql'), 'utf8');

const clean = (p) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? +v : v));

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  db.exec(schema);
  db.depth = 0;
  return db;
}
export const all = (db, sql, ...p) => db.prepare(sql).all(...clean(p));
export const get = (db, sql, ...p) => db.prepare(sql).get(...clean(p)) || null;
export const run = (db, sql, ...p) => db.prepare(sql).run(...clean(p));

/** Runs fn inside a transaction. Nested calls join the outer transaction. */
export function tx(db, fn) {
  if (db.depth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  db.depth = 1;
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  } finally { db.depth = 0; }
}

export function getState(db, key, dflt = null) {
  const r = get(db, 'SELECT value FROM app_state WHERE key=?', key);
  return r ? r.value : dflt;
}
export function setState(db, key, value) {
  run(db, 'INSERT INTO app_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, String(value));
}
