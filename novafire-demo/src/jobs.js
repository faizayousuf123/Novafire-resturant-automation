// Background rules, run every few seconds by the server (and called directly by the tests).
import { run } from './db.js';
import { processQueue } from './notifications.js';
import { expirePayments } from './payments.js';
import { expireBank } from './finance.js';
import { promoteScheduled, detectLate } from './orders.js';

export async function tick(ctx) {
  const r = { sent: 0, expired: 0, promoted: 0, late: 0 };
  try { r.expired = expirePayments(ctx); } catch (e) { console.error('[job expire]', e.message); }
  try { r.expired += expireBank(ctx); } catch (e) { console.error('[job bank]', e.message); }
  try { r.promoted = promoteScheduled(ctx); } catch (e) { console.error('[job schedule]', e.message); }
  try { r.late = detectLate(ctx); } catch (e) { console.error('[job late]', e.message); }
  try { r.sent = await processQueue(ctx); } catch (e) { console.error('[job wa]', e.message); }
  try { run(ctx.db, 'DELETE FROM sessions WHERE expires_at<?', ctx.now().toISOString()); } catch {}
  return r;
}
export function startJobs(ctx) {
  const t = setInterval(() => tick(ctx), ctx.cfg.tickMs);
  t.unref?.();
  return () => clearInterval(t);
}
