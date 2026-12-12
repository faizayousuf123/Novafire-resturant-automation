import http from 'node:http';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { migrate } from './migrate.js';
import { seed } from './seed.js';
import { ensureDefaultTables } from './reservations.js';
import { Bus } from './bus.js';
import { handle } from './routes.js';
import { startJobs, tick } from './jobs.js';

/** Builds the app context. Tests pass a temp DB path and manual-clock options. */
export function createCtx(over = {}, env = process.env) {
  const cfg = loadConfig(env, over.cfg || {});
  const db = openDb(over.db || cfg.dbPath);
  migrate(db);
  seed(db);
  ensureDefaultTables(db);
  return { cfg, db, bus: new Bus(), now: over.now || (() => new Date()), autoKick: over.autoKick, simReceipts: over.simReceipts, publicUrl: over.publicUrl || '' };
}

export function createServer(ctx) {
  const server = http.createServer((req, res) => { handle(ctx, req, res); });
  server.on('close', () => ctx.bus.closeAll());
  return server;
}
export { tick, startJobs };
