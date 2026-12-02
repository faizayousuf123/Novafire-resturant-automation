import http from 'node:http';
import { createCtx, createServer } from '../src/app.js';
import { processQueue } from '../src/notifications.js';
import { all, get } from '../src/db.js';

export const OPEN = '2026-12-02T15:00:00Z';   // Wed 20:00 in Karachi (open), 15:00 in London (open)
export const CLOSED = '2026-12-02T03:00:00Z'; // Wed 08:00 in Karachi (closed until noon)

export async function boot(opts = {}) {
  const state = { clock: new Date(opts.at || OPEN) };
  const ctx = createCtx({ db: ':memory:', autoKick: false, simReceipts: false, now: () => state.clock, cfg: { waRetryBaseMs: 1000, rateLimitPerMin: 100000, ...(opts.cfg || {}) } }, opts.env || {});
  const server = createServer(ctx);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function api(method, path, body, cookie) {
    const res = await fetch(base + path, { method, headers: { ...(body !== undefined || method !== 'GET' ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : method === 'GET' ? undefined : '{}' });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, body: json, text, headers: res.headers };
  }
  async function login(email) {
    const r = await api('POST', '/api/auth/login', { email, password: 'demo1234' });
    if (r.status !== 200) throw new Error(`login failed for ${email}: ${r.text}`);
    return r.headers.get('set-cookie').split(';')[0];
  }
  const tickWa = () => processQueue(ctx);
  const advance = (ms) => { state.clock = new Date(state.clock.getTime() + ms); };
  const setClock = (iso) => { state.clock = new Date(iso); };
  const close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  const q = (sql, ...p) => all(ctx.db, sql, ...p);
  const q1 = (sql, ...p) => get(ctx.db, sql, ...p);
  return { ctx, server, base, api, login, tickWa, advance, setClock, close, q, q1, state };
}

let seq = 0;
export const order = (over = {}) => ({
  branch: 'KHI', name: 'Ali Khan', phone: `0300${String(1000000 + ++seq)}`, order_type: 'delivery', area: 'DHA Phase 7', address: 'House 5, Street 3, DHA Phase 7',
  payment_method: 'cod', items: [{ item: 'meat-stack-smash', qty: 1 }], ...over,
});
export const templates = (t, orderNo) => t.q("SELECT template FROM wa_messages WHERE direction='out' AND order_id=(SELECT id FROM orders WHERE order_no=?) ORDER BY id", orderNo).map((m) => m.template);
