// HTTP API. Every staff route checks the session and role on the server; the screens only hide buttons for convenience.
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, tx, getState, setState } from './db.js';
import { HttpError, fmtMoney, j, normPhone, validPhone } from './util.js';
import { branchStatus, hoursSentence, weeklyHours, scheduleSlots } from './hours.js';
import { zonesFor, deliveryMode } from './delivery.js';
import * as auth from './auth.js';
import * as orders from './orders.js';
import * as pay from './payments.js';
import * as wa from './notifications.js';
import * as assistant from './assistant.js';
import * as rsv from './reservations.js';
import * as fin from './finance.js';
import * as screens from './screens.js';
import { qrSvg } from './qr.js';

const COOKIE = 'nf_session';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.woff2': 'font/woff2' };
const SETTINGS_KEYS = ['bank_details', 'accept_orders', 'scheduled_orders_enabled', 'auto_delay_notify', 'auto_delay_minutes', 'kitchen_capacity', 'load_extra_minutes', 'late_grace_minutes', 'prep_base', 'payment_methods', 'delivery_mode', 'review_over'];
const ALL_METHODS = ['cod', 'card', 'jazzcash', 'easypaisa', 'bank_transfer'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const routes = [];
const route = (method, pattern, opts, fn) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  routes.push({ method, re, keys, opts, fn });
};
const R = {
  get: (p, o, f) => route('GET', p, o, f), post: (p, o, f) => route('POST', p, o, f),
  patch: (p, o, f) => route('PATCH', p, o, f), put: (p, o, f) => route('PUT', p, o, f), del: (p, o, f) => route('DELETE', p, o, f),
};
const STREAM = Symbol('stream');

const cookieOf = (req, name) => (req.headers.cookie || '').split(';').map((s) => s.trim().split('=')).find(([k]) => k === name)?.[1] || null;
const branchOrFail = (ctx, ref) => { const b = orders.branchOf(ctx, ref); if (!b) throw new HttpError(404, 'Unknown branch.'); return b; };
const int = (v, name, min = 0, max = 1e9) => { const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be a whole number between ${min} and ${max}.`); return n; };

function branchPublic(ctx, b) {
  const s = orders.bset(b);
  return {
    id: b.id, code: b.code, name: b.name, country: b.country, currency: b.currency, timezone: b.timezone, language: b.language, address: b.address, phone: b.phone, wa_number: b.wa_number,
    tax_percent: b.tax_percent, delivery_mode: deliveryMode(b), payment_methods: s.payment_methods || ['cod'], scheduled_orders_enabled: !!s.scheduled_orders_enabled,
    accepting: s.accept_orders !== false, status: branchStatus(ctx.db, b, ctx.now()), hours: hoursSentence(ctx.db, b),
  };
}
const zonePublic = (b, z) => ({ id: z.id, name: z.name, radius_km: z.radius_km, fee: z.fee, min_order: z.min_order, free_over: z.free_over, eta_minutes: z.eta_minutes, fee_text: fmtMoney(z.fee, b.currency), min_text: fmtMoney(z.min_order, b.currency) });

// ================= public =================
R.get('/api/health', {}, (c) => ({ ok: true, time: c.ctx.now().toISOString(), wa_provider: c.ctx.cfg.waProvider, payments: 'sandbox', assistant: c.ctx.cfg.assistant.mode }));
R.get('/api/branches', {}, (c) => all(c.ctx.db, 'SELECT * FROM branches WHERE active=1 ORDER BY id').map((b) => branchPublic(c.ctx, b)));
R.get('/api/branches/:code/menu', {}, (c) => {
  const b = branchOrFail(c.ctx, c.params.code), db = c.ctx.db;
  const rows = all(db, `SELECT mi.*, cat.slug AS cat_slug, cat.name AS cat_name, bm.available, bm.stock, bm.low_stock_at, COALESCE(bm.price, mi.base_price) AS price
    FROM menu_items mi JOIN menu_categories cat ON cat.id=mi.category_id JOIN branch_menu bm ON bm.item_id=mi.id AND bm.branch_id=? WHERE mi.active=1 ORDER BY cat.sort, mi.sort`, b.id);
  const cats = [];
  for (const r of rows) {
    let cat = cats.find((x) => x.slug === r.cat_slug);
    if (!cat) cats.push((cat = { slug: r.cat_slug, name: r.cat_name, items: [] }));
    cat.items.push({ slug: r.slug, name: r.name, description: r.description, price: r.price, price_text: fmtMoney(r.price, b.currency), image: r.image, img_pos: r.img_pos, img_zoom: r.img_zoom,
      available: !!r.available && r.stock !== 0, sold_out: r.stock === 0, low_stock: r.stock != null && r.stock > 0 && r.stock <= r.low_stock_at ? r.stock : null });
  }
  const s = orders.bset(b);
  return { branch: branchPublic(c.ctx, b), categories: cats, zones: zonesFor(db, b).map((z) => zonePublic(b, z)),
    slots: s.scheduled_orders_enabled ? scheduleSlots(db, b, c.ctx.now(), { days: 2, leadMin: orders.SCHEDULE_LEAD_MIN, max: 24 }) : [] };
});
R.post('/api/orders', {}, (c) => {
  const input = { ...c.body };
  if (!input.idempotency_key && c.req.headers['idempotency-key']) input.idempotency_key = c.req.headers['idempotency-key'];
  const res = orders.placeOrder(c.ctx, input);
  const o = res.order;
  const body = { order_no: o.order_no, status: o.status, tracking_token: o.tracking_token, track_url: `/track/${o.tracking_token}`, total: o.total, currency: o.currency, duplicate: !!res.duplicate };
  if (res.rejected) { c.status = 422; return { ...body, rejected: true, error: res.message }; }
  if (res.payment) body.payment = res.payment;
  else if (res.duplicate && o.status === 'awaiting_payment') { const p = get(c.ctx.db, "SELECT ref, expires_at FROM payments WHERE order_id=? AND status='created'", o.id); if (p) body.payment = { ref: p.ref, pay_url: `/pay/${p.ref}`, expires_at: p.expires_at }; }
  c.status = res.duplicate ? 200 : 201;
  return body;
});
R.get('/api/track/:token', {}, (c) => { const v = orders.trackView(c.ctx, c.params.token); if (!v) throw new HttpError(404, 'Order not found.'); return v; });
R.get('/api/track/:token/stream', {}, (c) => {
  if (!orders.trackView(c.ctx, c.params.token)) throw new HttpError(404, 'Order not found.');
  c.ctx.bus.subscribe(c.req, c.res, [`track:${c.params.token}`]); return STREAM;
});
R.post('/api/track/:token/cancel', {}, (c) => {
  const o = get(c.ctx.db, 'SELECT * FROM orders WHERE tracking_token=?', c.params.token);
  if (!o) throw new HttpError(404, 'Order not found.');
  orders.transition(c.ctx, o.id, 'cancelled', orders.CUSTOMER, { reason: String(c.body.reason || 'Cancelled by customer').slice(0, 200) });
  return orders.trackView(c.ctx, c.params.token);
});
R.get('/api/branches/:code/reservation-slots', {}, (c) => { const b = branchOrFail(c.ctx, c.params.code); return { duration_minutes: rsv.DURATION_MIN, max_party: rsv.MAX_PARTY, slots: rsv.slots(c.ctx, b, String(c.query.date || ''), c.query.party) }; });
R.post('/api/reservations', {}, (c) => {
  const input = { ...c.body };
  if (!input.idempotency_key && c.req.headers['idempotency-key']) input.idempotency_key = c.req.headers['idempotency-key'];
  const r = rsv.request(c.ctx, input);
  c.status = r.duplicate ? 200 : 201;
  return { ...r.reservation, duplicate: r.duplicate };
});
R.get('/api/reservations/:token', {}, (c) => { const v = rsv.byToken(c.ctx, c.params.token); if (!v) throw new HttpError(404, 'Reservation not found.'); return v; });
R.post('/api/reservations/:token/cancel', {}, (c) => {
  const r = get(c.ctx.db, 'SELECT id FROM reservations WHERE token=?', c.params.token);
  if (!r) throw new HttpError(404, 'Reservation not found.');
  return rsv.setStatus(c.ctx, orders.CUSTOMER, r.id, 'cancelled', { reason: String(c.body.reason || '').slice(0, 200) });
});
R.post('/api/assistant', {}, async (c) => {
  const b = branchOrFail(c.ctx, c.body.branch);
  const text = String(c.body.message || '').slice(0, 500);
  const phone = c.body.phone ? normPhone(c.body.phone, b.dial_code) : null;
  const out = await assistant.reply(c.ctx, { branch: b, text, phone: phone && validPhone(phone) ? phone : null, sessionId: String(c.body.session_id || 'web').slice(0, 60), channel: 'web', name: c.body.name });
  return { reply: out.text, intent: out.intent, escalated: !!out.escalated, ticket: out.ticket || null };
});

// ---- sandbox payments ----
R.get('/api/pay/:ref', {}, (c) => { const v = pay.paymentView(c.ctx, c.params.ref); if (!v) throw new HttpError(404, 'Payment not found.'); return v; });
R.post('/api/pay/:ref/submit', {}, (c) => pay.gatewaySubmit(c.ctx, c.params.ref, String(c.body.outcome || '')));
R.post('/api/webhooks/payments', { raw: true }, (c) => pay.processWebhook(c.ctx, c.raw, c.req.headers['x-sandbox-signature']));

// ---- WhatsApp: Cloud API webhook (used when WA_PROVIDER=cloud) ----
R.get('/api/webhooks/whatsapp', { text: true }, (c) => {
  const ch = wa.verifyChallenge(c.ctx.cfg, c.query);
  if (ch == null) throw new HttpError(403, 'Verification failed.');
  return { __text: ch };
});
R.post('/api/webhooks/whatsapp', { raw: true }, async (c) => {
  if (!wa.verifySignature(c.ctx.cfg, c.raw, c.req.headers['x-hub-signature-256'])) throw new HttpError(401, 'Invalid signature.');
  let payload; try { payload = JSON.parse(c.raw); } catch { throw new HttpError(400, 'Bad JSON.'); }
  return wa.handleCloudWebhook(c.ctx, payload);
});

// ---- WhatsApp simulator (the demo customer phone) ----
const simOnly = (c) => { if (c.ctx.cfg.waProvider !== 'simulator') throw new HttpError(404, 'Simulator is disabled when WA_PROVIDER=cloud.'); };
const simPhone = (c, b, v) => { const p = normPhone(v, b ? b.dial_code : ''); if (!validPhone(p)) throw new HttpError(400, 'Enter a valid phone number with country code.'); return p; };
const simBranch = (c, ref) => (ref ? orders.branchOf(c.ctx, ref) : null);
R.get('/api/sim/messages', {}, (c) => {
  simOnly(c);
  const p = simPhone(c, simBranch(c, c.query.branch), c.query.phone);
  return { phone: p, window_open: wa.windowOpen(c.ctx, p), messages: all(c.ctx.db, 'SELECT id, branch_id, direction, kind, template, body, status, last_error, created_at, sent_at, delivered_at, read_at FROM wa_messages WHERE phone=? ORDER BY id DESC LIMIT 200', p).reverse() };
});
R.post('/api/sim/send', {}, async (c) => {
  simOnly(c);
  const b = branchOrFail(c.ctx, c.body.branch);
  const p = simPhone(c, b, c.body.phone);
  const r = await wa.handleInbound(c.ctx, { branch: b, phone: p, text: String(c.body.text || '').slice(0, 500), providerId: `sim-in-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` });
  return { ok: true, escalated: !!(r && r.reply.escalated) };
});
R.post('/api/sim/read', {}, (c) => { simOnly(c); return { read: wa.markChatRead(c.ctx, simPhone(c, simBranch(c, c.body.branch), c.body.phone)) }; });
R.get('/api/sim/stream', {}, (c) => { simOnly(c); c.ctx.bus.subscribe(c.req, c.res, [`phone:${simPhone(c, simBranch(c, c.query.branch), c.query.phone)}`]); return STREAM; });

// ================= auth =================
R.post('/api/auth/login', {}, (c) => {
  const r = auth.login(c.ctx, c.body.email, c.body.password, c.ip);
  c.setCookie = `${COOKIE}=${r.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${c.ctx.cfg.sessionHours * 3600}`;
  return { staff: r.staff };
});
R.post('/api/auth/logout', {}, (c) => { auth.logout(c.ctx, cookieOf(c.req, COOKIE)); c.setCookie = `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`; return { ok: true }; });
R.get('/api/auth/me', {}, (c) => ({ staff: c.staff }));
R.get('/api/demo-accounts', {}, (c) => {
  if (!c.ctx.cfg.demo) throw new HttpError(404, 'Not found.');
  return { password: 'demo1234', accounts: all(c.ctx.db, "SELECT email, name, roles FROM staff WHERE active=1 AND email NOT LIKE '%@screen.local' ORDER BY id").map((s) => ({ email: s.email, name: s.name, roles: j(s.roles, []) })) };
});

// ================= staff: orders =================
const ST = { auth: ['admin', 'kitchen', 'dispatch', 'rider', 'waiter'] };
R.get('/api/staff/stream', ST, (c) => { c.ctx.bus.subscribe(c.req, c.res, [c.staff.branch_id != null ? `staff:${c.staff.branch_id}` : 'staff:*']); return STREAM; });
R.get('/api/staff/orders', ST, (c) => orders.listOrders(c.ctx, c.staff, { branch: c.query.branch, scope: c.query.scope || 'active', status: c.query.status, q: c.query.q }));
R.get('/api/staff/orders/:id', ST, (c) => {
  const o = orders.getOrder(c.ctx, int(c.params.id, 'id'));
  if (!o) throw new HttpError(404, 'Order not found.');
  auth.needBranch(c.staff, o.branch_id);
  const prof = orders.profileOf(c.staff);
  if (prof === 'rider' && o.rider_id !== c.staff.id) throw new HttpError(403, 'This order is not assigned to you.');
  if (prof === 'waiter' && o.order_type !== 'dine_in') throw new HttpError(403, 'Waiters only see dine-in orders.');
  return orders.orderViewFor(c.ctx, o, c.staff);
});
R.post('/api/staff/orders/:id/transition', ST, (c) => {
  const o = orders.transition(c.ctx, int(c.params.id, 'id'), String(c.body.to || ''), orders.staffActor(c.staff), { note: c.body.note, reason: c.body.reason });
  if (o.status === 'served') { try { fin.draftTableInvoice(c.ctx, o.id); } catch (e) { console.error('[invoice draft]', e.message); } }
  return orders.orderViewFor(c.ctx, o, c.staff);
});
R.post('/api/staff/orders/:id/finish-meal', { auth: ['admin', 'waiter'] }, (c) => fin.finishMeal(c.ctx, c.staff, int(c.params.id, 'id')));
R.get('/api/invoice/:token', {}, (c) => fin.publicInvoice(c.ctx, c.params.token));
R.post('/api/staff/orders/:id/accept', { auth: ['admin', 'kitchen'] }, (c) => orders.orderViewFor(c.ctx, orders.acceptOrder(c.ctx, int(c.params.id, 'id'), orders.staffActor(c.staff), c.body.prep_minutes), c.staff));
R.post('/api/staff/orders/:id/ack', { auth: ['admin', 'kitchen'] }, (c) => orders.orderViewFor(c.ctx, orders.ackOrder(c.ctx, int(c.params.id, 'id'), orders.staffActor(c.staff)), c.staff));
R.post('/api/staff/orders/:id/assign', { auth: ['admin', 'dispatch'] }, (c) => orders.orderViewFor(c.ctx, orders.assignRider(c.ctx, int(c.params.id, 'id'), c.body.rider_id, orders.staffActor(c.staff)), c.staff));
R.post('/api/staff/orders/:id/delay', { auth: ['admin', 'kitchen', 'dispatch'] }, (c) => orders.orderViewFor(c.ctx, orders.notifyDelay(c.ctx, int(c.params.id, 'id'), orders.staffActor(c.staff), c.body.minutes), c.staff));
R.get('/api/staff/riders', { auth: ['admin', 'dispatch'] }, (c) => {
  const bid = c.staff.branch_id != null ? c.staff.branch_id : c.query.branch ? branchOrFail(c.ctx, c.query.branch).id : null;
  return all(c.ctx.db, 'SELECT id, name, phone, branch_id, rider_status, roles FROM staff WHERE active=1', ).filter((s) => j(s.roles, []).includes('rider') && (!bid || s.branch_id == null || s.branch_id === bid))
    .map((s) => ({ id: s.id, name: s.name, phone: s.phone, status: s.rider_status, active_orders: get(c.ctx.db, "SELECT COUNT(*) n FROM orders WHERE rider_id=? AND status IN ('confirmed','preparing','ready','dispatched')", s.id).n }));
});

// ================= admin / back-office =================
const ADM = { auth: ['admin'] };
R.get('/api/admin/dashboard', ADM, (c) => orders.dashboard(c.ctx, c.staff, c.query.branch));
R.get('/api/admin/branches', ADM, (c) => all(c.ctx.db, 'SELECT * FROM branches ORDER BY id').filter((b) => c.staff.branch_id == null || b.id === c.staff.branch_id).map((b) => ({ ...branchPublic(c.ctx, b), active: !!b.active, lat: b.lat, lng: b.lng, settings: orders.bset(b) })));
R.get('/api/admin/branches/:id', ADM, (c) => {
  const b = get(c.ctx.db, 'SELECT * FROM branches WHERE id=?', int(c.params.id, 'id')); if (!b) throw new HttpError(404, 'Unknown branch.');
  auth.needBranch(c.staff, b.id);
  return { ...branchPublic(c.ctx, b), settings: orders.bset(b), lat: b.lat, lng: b.lng, weekly: weeklyHours(c.ctx.db, b.id),
    overrides: all(c.ctx.db, 'SELECT * FROM hours_overrides WHERE branch_id=? ORDER BY date DESC LIMIT 30', b.id),
    zones: all(c.ctx.db, 'SELECT * FROM delivery_zones WHERE branch_id=? ORDER BY kind, radius_km, name', b.id), manual_override: orders.bset(b).manual_override || null };
});
R.post('/api/admin/branches', { auth: ['admin'] }, (c) => {
  if (c.staff.branch_id != null) throw new HttpError(403, 'Only head-office admins can add branches.');
  const x = c.body, bad = (m) => { throw new HttpError(400, m); };
  const code = String(x.code || '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) bad('Branch code must be 3 letters.');
  if (get(c.ctx.db, 'SELECT id FROM branches WHERE code=?', code)) bad('That branch code already exists.');
  if (!/^[A-Z]{3}$/.test(String(x.currency || '').toUpperCase())) bad('Currency must be a 3-letter code.');
  try { new Intl.DateTimeFormat('en', { timeZone: x.timezone }); } catch { bad('Unknown time zone (use e.g. Europe/London).'); }
  if (!/^\d{1,4}$/.test(String(x.dial_code || ''))) bad('Dial code must be digits, e.g. 44.');
  if (!String(x.name || '').trim()) bad('Branch name is required.');
  const settings = { delivery_mode: 'area', kitchen_capacity: 6, load_extra_minutes: 8, late_grace_minutes: 5, prep_base: { delivery: 12, pickup: 10, dine_in: 8 }, scheduled_orders_enabled: false, accept_orders: true, auto_delay_notify: false, payment_methods: ['cod'] };
  return tx(c.ctx.db, () => {
    const r = run(c.ctx.db, 'INSERT INTO branches(code,name,country,currency,timezone,dial_code,language,address,lat,lng,phone,wa_number,tax_percent,settings) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      code, String(x.name).trim(), String(x.country || '').toUpperCase().slice(0, 2) || 'XX', String(x.currency).toUpperCase(), x.timezone, String(x.dial_code), wa.LANGS.includes(x.language) ? x.language : 'en',
      x.address || null, x.lat ?? null, x.lng ?? null, x.phone || null, x.wa_number || null, Number(x.tax_percent) || 0, JSON.stringify(settings));
    const id = Number(r.lastInsertRowid);
    for (const d of [0, 1, 2, 3, 4, 5, 6]) run(c.ctx.db, 'INSERT INTO opening_hours(branch_id,weekday,open,close) VALUES(?,?,?,?)', id, d, '11:00', '23:00');
    for (const it of all(c.ctx.db, 'SELECT id FROM menu_items')) run(c.ctx.db, 'INSERT INTO branch_menu(branch_id,item_id,available,stock,price) VALUES(?,?,0,NULL,NULL)', id, it.id);
    orders.audit(c.ctx, c.staff, 'branch.create', 'branch', id, code);
    c.status = 201;
    return { id, note: 'Branch created with default hours. Set item prices in its currency and switch items on in Menu & stock.' };
  });
});
R.patch('/api/admin/branches/:id', ADM, (c) => {
  const b = get(c.ctx.db, 'SELECT * FROM branches WHERE id=?', int(c.params.id, 'id')); if (!b) throw new HttpError(404, 'Unknown branch.');
  auth.needBranch(c.staff, b.id);
  const x = c.body, s = orders.bset(b);
  if (x.settings) {
    for (const k of SETTINGS_KEYS) if (k in x.settings) s[k] = x.settings[k];
    if (!Array.isArray(s.payment_methods) || !s.payment_methods.length || s.payment_methods.some((m) => !ALL_METHODS.includes(m))) throw new HttpError(400, 'Invalid payment methods.');
    if (!['area', 'radius'].includes(s.delivery_mode)) throw new HttpError(400, 'Delivery mode must be area or radius.');
  }
  const lang = x.language && wa.LANGS.includes(x.language) ? x.language : b.language;
  run(c.ctx.db, 'UPDATE branches SET name=?, language=?, tax_percent=?, phone=?, wa_number=?, address=?, settings=? WHERE id=?',
    x.name ? String(x.name).trim() : b.name, lang, x.tax_percent != null ? Number(x.tax_percent) : b.tax_percent, x.phone ?? b.phone, x.wa_number ?? b.wa_number, x.address ?? b.address, JSON.stringify(s), b.id);
  orders.audit(c.ctx, c.staff, 'branch.update', 'branch', b.id, x);
  return { ok: true };
});
R.put('/api/admin/branches/:id/hours', ADM, (c) => {
  const b = get(c.ctx.db, 'SELECT * FROM branches WHERE id=?', int(c.params.id, 'id')); if (!b) throw new HttpError(404, 'Unknown branch.');
  auth.needBranch(c.staff, b.id);
  if (!Array.isArray(c.body.weekly)) throw new HttpError(400, 'weekly is required.');
  tx(c.ctx.db, () => {
    run(c.ctx.db, 'DELETE FROM opening_hours WHERE branch_id=?', b.id);
    for (const d of c.body.weekly) {
      const wd = int(d.weekday, 'weekday', 0, 6);
      for (const iv of d.intervals || []) { if (!HHMM.test(iv.open) || !HHMM.test(iv.close) || iv.open === iv.close) throw new HttpError(400, 'Times must be HH:MM and different.'); run(c.ctx.db, 'INSERT INTO opening_hours(branch_id,weekday,open,close) VALUES(?,?,?,?)', b.id, wd, iv.open, iv.close); }
    }
    orders.audit(c.ctx, c.staff, 'hours.update', 'branch', b.id, c.body.weekly);
  });
  return { ok: true, weekly: weeklyHours(c.ctx.db, b.id) };
});
R.post('/api/admin/branches/:id/overrides', ADM, (c) => {
  const b = get(c.ctx.db, 'SELECT * FROM branches WHERE id=?', int(c.params.id, 'id')); if (!b) throw new HttpError(404, 'Unknown branch.');
  auth.needBranch(c.staff, b.id);
  const x = c.body;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(x.date || '')) throw new HttpError(400, 'Date must be YYYY-MM-DD.');
  const closed = x.closed !== false;
  if (!closed && (!HHMM.test(x.open) || !HHMM.test(x.close))) throw new HttpError(400, 'Special hours need open and close times.');
  run(c.ctx.db, 'INSERT INTO hours_overrides(branch_id,date,closed,open,close,reason,created_by) VALUES(?,?,?,?,?,?,?) ON CONFLICT(branch_id,date) DO UPDATE SET closed=excluded.closed, open=excluded.open, close=excluded.close, reason=excluded.reason',
    b.id, x.date, closed, closed ? null : x.open, closed ? null : x.close, String(x.reason || '').slice(0, 120), c.staff.id);
  orders.audit(c.ctx, c.staff, 'hours.override', 'branch', b.id, x);
  return { ok: true };
});
R.del('/api/admin/overrides/:id', ADM, (c) => {
  const o = get(c.ctx.db, 'SELECT * FROM hours_overrides WHERE id=?', int(c.params.id, 'id')); if (!o) throw new HttpError(404, 'Not found.');
  auth.needBranch(c.staff, o.branch_id);
  run(c.ctx.db, 'DELETE FROM hours_overrides WHERE id=?', o.id); orders.audit(c.ctx, c.staff, 'hours.override_delete', 'branch', o.branch_id, o.date);
  return { ok: true };
});
/** Emergency / manual open-close switch, independent of the weekly timetable. */
R.post('/api/admin/branches/:id/closure', ADM, (c) => {
  const b = get(c.ctx.db, 'SELECT * FROM branches WHERE id=?', int(c.params.id, 'id')); if (!b) throw new HttpError(404, 'Unknown branch.');
  auth.needBranch(c.staff, b.id);
  const s = orders.bset(b), mode = c.body.mode;
  if (mode === 'clear') delete s.manual_override;
  else if (mode === 'closed' || mode === 'open') {
    let until = null;
    if (c.body.until) { const d = new Date(c.body.until); if (isNaN(d)) throw new HttpError(400, 'Invalid until time.'); until = d.toISOString(); }
    s.manual_override = { mode, reason: String(c.body.reason || '').slice(0, 120), until, by: c.staff.name };
  } else throw new HttpError(400, 'mode must be closed, open or clear.');
  run(c.ctx.db, 'UPDATE branches SET settings=? WHERE id=?', JSON.stringify(s), b.id);
  orders.audit(c.ctx, c.staff, 'branch.closure', 'branch', b.id, s.manual_override || 'cleared');
  return { ok: true, status: branchStatus(c.ctx.db, { ...b, settings: JSON.stringify(s) }, c.ctx.now()) };
});
// delivery zones
const zoneBody = (x, kind) => {
  if (!String(x.name || '').trim()) throw new HttpError(400, 'Zone name is required.');
  return { name: String(x.name).trim().slice(0, 60), radius_km: kind === 'radius' ? Number(x.radius_km) : null, fee: int(x.fee ?? 0, 'fee'), min_order: int(x.min_order ?? 0, 'min_order'), free_over: x.free_over === '' || x.free_over == null ? null : int(x.free_over, 'free_over'), eta: int(x.eta_minutes ?? 25, 'eta_minutes', 1, 240) };
};
R.post('/api/admin/branches/:id/zones', ADM, (c) => {
  const b = get(c.ctx.db, 'SELECT * FROM branches WHERE id=?', int(c.params.id, 'id')); if (!b) throw new HttpError(404, 'Unknown branch.');
  auth.needBranch(c.staff, b.id);
  const kind = c.body.kind === 'radius' ? 'radius' : 'area', z = zoneBody(c.body, kind);
  if (kind === 'radius' && !(z.radius_km > 0)) throw new HttpError(400, 'Radius must be above 0 km.');
  const r = run(c.ctx.db, 'INSERT INTO delivery_zones(branch_id,kind,name,radius_km,fee,min_order,free_over,eta_minutes) VALUES(?,?,?,?,?,?,?,?)', b.id, kind, z.name, z.radius_km, z.fee, z.min_order, z.free_over, z.eta);
  orders.audit(c.ctx, c.staff, 'zone.create', 'zone', r.lastInsertRowid, { branch: b.code, ...z }); c.status = 201;
  return { id: Number(r.lastInsertRowid) };
});
R.patch('/api/admin/zones/:id', ADM, (c) => {
  const zr = get(c.ctx.db, 'SELECT * FROM delivery_zones WHERE id=?', int(c.params.id, 'id')); if (!zr) throw new HttpError(404, 'Zone not found.');
  auth.needBranch(c.staff, zr.branch_id);
  const z = zoneBody({ ...zr, ...c.body, eta_minutes: c.body.eta_minutes ?? zr.eta_minutes }, zr.kind);
  run(c.ctx.db, 'UPDATE delivery_zones SET name=?, radius_km=?, fee=?, min_order=?, free_over=?, eta_minutes=?, active=? WHERE id=?', z.name, z.radius_km, z.fee, z.min_order, z.free_over, z.eta, c.body.active === false ? 0 : 1, zr.id);
  orders.audit(c.ctx, c.staff, 'zone.update', 'zone', zr.id, c.body);
  return { ok: true };
});
R.del('/api/admin/zones/:id', ADM, (c) => {
  const zr = get(c.ctx.db, 'SELECT * FROM delivery_zones WHERE id=?', int(c.params.id, 'id')); if (!zr) throw new HttpError(404, 'Zone not found.');
  auth.needBranch(c.staff, zr.branch_id);
  run(c.ctx.db, 'DELETE FROM delivery_zones WHERE id=?', zr.id); orders.audit(c.ctx, c.staff, 'zone.delete', 'zone', zr.id, zr.name);
  return { ok: true };
});

// menu & stock: kitchen can switch items on/off and set stock; only admin can change prices
R.get('/api/admin/menu', { auth: ['admin', 'kitchen'] }, (c) => {
  const b = branchOrFail(c.ctx, c.staff.branch_id != null ? c.staff.branch_id : c.query.branch);
  auth.needBranch(c.staff, b.id);
  const hidePrices = !c.staff.roles.includes('admin');
  const strip = (rows) => (hidePrices ? rows.map(({ price, base_price, ...rest }) => rest) : rows);
  return { branch: { id: b.id, code: b.code, ...(hidePrices ? {} : { currency: b.currency }) }, items: strip(all(c.ctx.db, `SELECT mi.id, mi.slug, mi.name, cat.name AS category, mi.image, bm.available, bm.stock, bm.low_stock_at, COALESCE(bm.price, mi.base_price) AS price, mi.base_price, bm.price AS override_price
    FROM menu_items mi JOIN menu_categories cat ON cat.id=mi.category_id JOIN branch_menu bm ON bm.item_id=mi.id AND bm.branch_id=? ORDER BY cat.sort, mi.sort`, b.id)) };
});
R.patch('/api/admin/menu/:branch/:item', { auth: ['admin', 'kitchen'] }, (c) => {
  const b = branchOrFail(c.ctx, c.params.branch); auth.needBranch(c.staff, b.id);
  const bm = get(c.ctx.db, 'SELECT * FROM branch_menu WHERE branch_id=? AND item_id=?', b.id, int(c.params.item, 'item'));
  if (!bm) throw new HttpError(404, 'Item is not on this branch menu.');
  const x = c.body;
  if ('price' in x && !c.staff.roles.includes('admin')) throw new HttpError(403, 'Only admin can change prices.');
  const price = 'price' in x ? (x.price === null || x.price === '' ? null : int(x.price, 'price', 1, 1e9)) : bm.price;
  const stock = 'stock' in x ? (x.stock === null || x.stock === '' ? null : int(x.stock, 'stock', 0, 100000)) : bm.stock;
  const available = 'available' in x ? (x.available ? 1 : 0) : bm.available;
  const low = 'low_stock_at' in x ? int(x.low_stock_at, 'low_stock_at', 0, 1000) : bm.low_stock_at;
  run(c.ctx.db, 'UPDATE branch_menu SET available=?, stock=?, price=?, low_stock_at=? WHERE branch_id=? AND item_id=?', available, stock, price, low, b.id, bm.item_id);
  orders.audit(c.ctx, c.staff, 'menu.update', 'menu_item', bm.item_id, { branch: b.code, ...x });
  c.ctx.bus.publish([`staff:${b.id}`, 'staff:*'], 'menu', {});
  return { ok: true };
});

// staff accounts
R.get('/api/admin/staff', ADM, (c) => all(c.ctx.db, "SELECT * FROM staff WHERE email NOT LIKE '%@screen.local' ORDER BY id").filter((s) => c.staff.branch_id == null || s.branch_id === c.staff.branch_id).map((s) => ({ ...auth.publicStaff(s), active: !!s.active })));
R.post('/api/admin/staff', ADM, (c) => {
  const x = c.body, roles = [...new Set(x.roles || [])];
  if (!/^\S+@\S+\.\S+$/.test(x.email || '')) throw new HttpError(400, 'Valid email required.');
  if (!String(x.name || '').trim()) throw new HttpError(400, 'Name required.');
  if (String(x.password || '').length < 8) throw new HttpError(400, 'Password must be at least 8 characters.');
  if (!roles.length || roles.some((r) => !auth.ROLES.includes(r))) throw new HttpError(400, 'Choose at least one valid role.');
  if (c.staff.branch_id != null && x.branch_id !== c.staff.branch_id) throw new HttpError(403, 'You can only add staff to your own branch.');
  if (get(c.ctx.db, 'SELECT id FROM staff WHERE email=?', String(x.email).toLowerCase())) throw new HttpError(409, 'That email is already used.');
  const r = run(c.ctx.db, 'INSERT INTO staff(email,name,pass_hash,roles,branch_id,phone) VALUES(?,?,?,?,?,?)', String(x.email).toLowerCase(), String(x.name).trim(), auth.hashPassword(String(x.password)), JSON.stringify(roles), x.branch_id ?? null, x.phone || null);
  orders.audit(c.ctx, c.staff, 'staff.create', 'staff', r.lastInsertRowid, { email: x.email, roles }); c.status = 201;
  return { id: Number(r.lastInsertRowid) };
});
R.patch('/api/admin/staff/:id', ADM, (c) => {
  const s = get(c.ctx.db, 'SELECT * FROM staff WHERE id=?', int(c.params.id, 'id')); if (!s) throw new HttpError(404, 'Staff not found.');
  if (c.staff.branch_id != null && s.branch_id !== c.staff.branch_id) throw new HttpError(403, 'You do not have access to this person.');
  const x = c.body;
  let roles = j(s.roles, []);
  if ('roles' in x) { roles = [...new Set(x.roles)]; if (!roles.length || roles.some((r) => !auth.ROLES.includes(r))) throw new HttpError(400, 'Invalid roles.'); }
  const active = 'active' in x ? (x.active ? 1 : 0) : s.active;
  if (s.id === c.staff.id && (!active || !roles.includes('admin'))) throw new HttpError(400, "You can't remove your own admin access.");
  const hash = x.password ? (String(x.password).length >= 8 ? auth.hashPassword(String(x.password)) : (() => { throw new HttpError(400, 'Password must be at least 8 characters.'); })()) : s.pass_hash;
  run(c.ctx.db, 'UPDATE staff SET roles=?, active=?, name=?, phone=?, pass_hash=? WHERE id=?', JSON.stringify(roles), active, x.name ? String(x.name).trim() : s.name, x.phone ?? s.phone, hash, s.id);
  if (!active || x.password) run(c.ctx.db, 'DELETE FROM sessions WHERE staff_id=?', s.id);
  orders.audit(c.ctx, c.staff, 'staff.update', 'staff', s.id, { roles, active, password_changed: !!x.password });
  return { ok: true };
});

// notifications, tickets, payments, audit
R.get('/api/admin/notifications', ADM, (c) => {
  const w = ["m.direction='out'"], p = [];
  if (c.staff.branch_id != null) { w.push('m.branch_id=?'); p.push(c.staff.branch_id); } else if (c.query.branch) { w.push('m.branch_id=?'); p.push(branchOrFail(c.ctx, c.query.branch).id); }
  if (c.query.status) { w.push('m.status=?'); p.push(String(c.query.status)); }
  return { outage: getState(c.ctx.db, 'wa_outage') === '1', provider: c.ctx.cfg.waProvider,
    messages: all(c.ctx.db, `SELECT m.id, m.phone, m.template, m.kind, m.body, m.status, m.attempts, m.last_error, m.next_attempt_at, m.created_at, m.sent_at, m.delivered_at, m.read_at, o.order_no
      FROM wa_messages m LEFT JOIN orders o ON o.id=m.order_id WHERE ${w.join(' AND ')} ORDER BY m.id DESC LIMIT 150`, ...p) };
});
R.post('/api/admin/notifications/:id/retry', ADM, (c) => {
  const m = get(c.ctx.db, 'SELECT branch_id FROM wa_messages WHERE id=?', int(c.params.id, 'id')); if (!m) throw new HttpError(404, 'Message not found.');
  auth.needBranch(c.staff, m.branch_id);
  if (!wa.retryMessage(c.ctx, Number(c.params.id))) throw new HttpError(409, 'Only failed messages can be retried.');
  orders.audit(c.ctx, c.staff, 'wa.retry', 'wa_message', c.params.id, ''); return { ok: true };
});
R.post('/api/admin/sim/outage', ADM, (c) => {
  if (c.ctx.cfg.waProvider !== 'simulator') throw new HttpError(404, 'Only available in simulator mode.');
  setState(c.ctx.db, 'wa_outage', c.body.on ? '1' : '0'); orders.audit(c.ctx, c.staff, 'wa.sim_outage', 'system', null, c.body.on ? 'ON' : 'OFF');
  return { outage: !!c.body.on };
});
R.get('/api/admin/reservations', ADM, (c) => rsv.list(c.ctx, c.staff, { branch: c.query.branch, scope: c.query.scope || 'upcoming', q: c.query.q }));
R.post('/api/admin/reservations/:id/status', ADM, (c) => {
  const r = get(c.ctx.db, 'SELECT * FROM reservations WHERE id=?', int(c.params.id, 'id'));
  if (!r) throw new HttpError(404, 'Reservation not found.');
  auth.needBranch(c.staff, r.branch_id);
  return rsv.setStatus(c.ctx, orders.staffActor(c.staff), r.id, String(c.body.status || ''), { table_id: c.body.table_id, reason: c.body.reason });
});
R.get('/api/admin/branches/:id/tables', ADM, (c) => { const b = branchOrFail(c.ctx, c.params.id); auth.needBranch(c.staff, b.id); return rsv.tablesFor(c.ctx.db, b.id); });
R.post('/api/admin/branches/:id/tables', ADM, (c) => { const b = branchOrFail(c.ctx, c.params.id); auth.needBranch(c.staff, b.id); c.status = 201; return rsv.saveTable(c.ctx, c.staff, b.id, null, c.body); });
R.patch('/api/admin/tables/:id', ADM, (c) => {
  const t = get(c.ctx.db, 'SELECT * FROM dining_tables WHERE id=?', int(c.params.id, 'id'));
  if (!t) throw new HttpError(404, 'Unknown table.');
  auth.needBranch(c.staff, t.branch_id);
  return rsv.saveTable(c.ctx, c.staff, t.branch_id, t.id, c.body);
});
R.get('/api/admin/tickets', ADM, (c) => all(c.ctx.db, `SELECT t.*, o.order_no FROM support_tickets t LEFT JOIN orders o ON o.id=t.order_id ${c.staff.branch_id != null ? 'WHERE t.branch_id=' + Number(c.staff.branch_id) : ''} ORDER BY (t.status='open') DESC, t.id DESC LIMIT 100`));
R.post('/api/admin/tickets/:id/resolve', ADM, (c) => {
  const t = get(c.ctx.db, 'SELECT * FROM support_tickets WHERE id=?', int(c.params.id, 'id')); if (!t) throw new HttpError(404, 'Ticket not found.');
  auth.needBranch(c.staff, t.branch_id);
  const res = String(c.body.resolution || '').trim(); if (res.length < 3) throw new HttpError(400, 'Write a short resolution note.');
  run(c.ctx.db, "UPDATE support_tickets SET status='resolved', resolved_by=?, resolution=?, resolved_at=? WHERE id=?", c.staff.name, res.slice(0, 500), c.ctx.now().toISOString(), t.id);
  orders.audit(c.ctx, c.staff, 'ticket.resolve', 'ticket', t.id, res); return { ok: true };
});
R.get('/api/admin/payments', ADM, (c) => all(c.ctx.db, `SELECT p.ref, p.method, p.provider, p.amount, p.currency, p.status, p.attempts, p.provider_txn, p.created_at, p.expires_at, o.order_no FROM payments p JOIN orders o ON o.id=p.order_id
  ${c.staff.branch_id != null ? 'WHERE o.branch_id=' + Number(c.staff.branch_id) : ''} ORDER BY p.id DESC LIMIT 100`));
R.get('/api/admin/audit', ADM, (c) => all(c.ctx.db, 'SELECT * FROM audit_log ORDER BY id DESC LIMIT 200'));

// ================= dispatcher =================

// ================= kitchen / waiter screens (private link, no password) =================
R.post('/api/screen/:token', {}, (c) => { limit(c.ctx, c.ip); const r = screens.open(c.ctx, c.params.token); c.setCookie = `${COOKIE}=${r.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${r.maxAge}`; return { ok: true, role: r.role }; });
R.get('/api/admin/screens', ADM, (c) => screens.listScreens(c.ctx, c.staff, c.ctx.publicUrl || `http://${c.req.headers.host || 'localhost'}`));
R.get('/api/admin/qr-svg', ADM, (c) => ({ svg: qrSvg(String(c.query.text || '').slice(0, 200), { scale: 6, margin: 2 }) }));
R.post('/api/admin/screens/rotate', ADM, (c) => screens.rotate(c.ctx, c.staff, c.body.branch_id, String(c.body.role || '')));

// ================= table QR (dine-in) =================
R.get('/api/qr/:token', {}, (c) => {
  const t = get(c.ctx.db, 'SELECT t.label, t.branch_id FROM dining_tables t WHERE t.qr_token=? AND t.active=1', c.params.token);
  if (!t) throw new HttpError(404, 'This QR code is not valid any more. Please ask a team member.');
  const b = get(c.ctx.db, 'SELECT code, name FROM branches WHERE id=? AND active=1', t.branch_id);
  if (!b) throw new HttpError(404, 'This restaurant branch is not available.');
  return { table: t.label, branch_code: b.code, branch_name: b.name };
});
R.get('/api/admin/branches/:id/tables/qr', ADM, (c) => {
  const b = branchOrFail(c.ctx, c.params.id); auth.needBranch(c.staff, b.id);
  const base = c.ctx.publicUrl || `http://${c.req.headers.host || 'localhost'}`;
  return rsv.tablesFor(c.ctx.db, b.id).filter((t) => t.qr_token).map((t) => { const url = `${base}/t/${t.qr_token}`; return { id: t.id, label: t.label, seats: t.seats, area: t.area, url, svg: qrSvg(url, { scale: 6, margin: 2 }) }; });
});

// ================= bank transfer proof (customer) =================
R.post('/api/track/:token/proof', {}, (c) => { limit(c.ctx, c.ip); return fin.submitProof(c.ctx, c.params.token, c.body); });

// ================= money: admin only =================
R.get('/api/admin/proofs', ADM, (c) => fin.listProofs(c.ctx, c.staff, c.query));
R.get('/api/admin/proofs/:id/screenshot', ADM, (c) => ({ screenshot: fin.proofShot(c.ctx, c.staff, int(c.params.id, 'id')) }));
R.post('/api/admin/proofs/:id/verify', ADM, (c) => { const o = fin.verifyProof(c.ctx, c.staff, int(c.params.id, 'id'), c.body); return { ok: true, order_status: o.status, payment_status: o.payment_status }; });
R.post('/api/admin/proofs/:id/reject', ADM, (c) => fin.rejectProof(c.ctx, c.staff, int(c.params.id, 'id'), c.body.note));
R.post('/api/admin/orders/:id/record-payment', ADM, (c) => { const o = fin.recordPayment(c.ctx, c.staff, int(c.params.id, 'id'), c.body); return { ok: true, payment_status: o.payment_status }; });
R.get('/api/admin/table-bill', ADM, (c) => fin.tableBill(c.ctx, c.staff, Number(c.query.branch) || c.staff.branch_id, c.query.table, { day: c.query.day }));
R.post('/api/admin/invoices', ADM, (c) => { c.status = 201; return fin.createInvoice(c.ctx, c.staff, c.body); });
R.get('/api/admin/invoices', ADM, (c) => fin.listInvoices(c.ctx, c.staff, c.query.branch));
R.get('/api/admin/invoices/:id', ADM, (c) => fin.invoiceView(c.ctx, c.staff, int(c.params.id, 'id')));
R.get('/api/admin/reports', ADM, (c) => fin.report(c.ctx, c.staff, c.query));

export async function handle(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const pathname = decodeURIComponent(url.pathname);
  const headers = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN' };
  if (!pathname.startsWith('/api/')) return serveStatic(ctx, pathname, req, res, headers);

  const ip = req.socket.remoteAddress || '';
  const out = (status, body, extra = {}) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers, ...extra }); res.end(JSON.stringify(body)); };
  try {
    let match = null, params = {};
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(pathname);
      if (m) { match = r; r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]))); break; }
    }
    if (!match) { if (routes.some((r) => r.re.test(pathname))) return out(405, { error: 'Method not allowed.' }); return out(404, { error: 'Not found.' }); }
    let raw = '', body = {};
    if (!['GET', 'HEAD'].includes(req.method)) {
      raw = await readBody(req);
      if (!/application\/json/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Content-Type must be application/json.');
      if (raw) { try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'Request body is not valid JSON.'); } }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Request body must be a JSON object.');
      if (!match.opts.auth && (pathname === '/api/orders' || pathname === '/api/assistant' || pathname.startsWith('/api/sim/'))) limit(ctx, ip);
    }
    const staff = auth.sessionStaff(ctx, cookieOf(req, COOKIE));
    if (match.opts.auth) auth.need(staff, ...match.opts.auth);
    const c = { ctx, req, res, params, query: Object.fromEntries(url.searchParams), body, raw, staff, ip, status: 200, setCookie: null };
    const result = await match.fn(c);
    if (result === STREAM) return;
    const extra = c.setCookie ? { 'Set-Cookie': c.setCookie } : {};
    if (result && result.__text != null) { res.writeHead(200, { 'Content-Type': 'text/plain', ...headers }); return res.end(result.__text); }
    return out(c.status, result, extra);
  } catch (e) {
    if (e instanceof HttpError) return out(e.status, { error: e.message, ...e.extra });
    console.error('[error]', req.method, pathname, e);
    if (res.headersSent) return res.end();
    return out(500, { error: 'Something went wrong on our side. Your request was not lost if you received an order number.' });
  }
}

const hits = new Map();
function limit(ctx, ip) {
  const max = ctx.cfg.rateLimitPerMin || 120, now = Date.now();
  const h = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (h.length >= max) throw new HttpError(429, 'Too many requests. Please slow down.');
  h.push(now); hits.set(ip, h);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (d) => { size += d.length; if (size > 200_000) { reject(new HttpError(413, 'Request too large.')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const PAGES = { '/': 'index.html', '/staff': 'staff/index.html', '/staff/': 'staff/index.html', '/phone': 'phone.html' };
function serveStatic(ctx, pathname, req, res, headers) {
  if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, headers); return res.end(); }
  let rel = PAGES[pathname] || (/^\/pay\/[\w-]+$/.test(pathname) ? 'pay.html' : /^\/track\/[\w-]+$/.test(pathname) ? 'track.html' : /^\/t\/[\w-]+$/.test(pathname) ? 'index.html' : /^\/invoice\/[\w-]+$/.test(pathname) ? 'invoice.html' : /^\/s\/[\w-]+$/.test(pathname) ? 'screen.html' : pathname.slice(1));
  const file = path.resolve(ctx.cfg.publicDir, rel);
  if (!file.startsWith(ctx.cfg.publicDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain', ...headers }); return res.end('Not found'); }
  const ext = path.extname(file).toLowerCase();
  const csp = ext === '.html' ? { 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self'" } : {};
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600', ...headers, ...csp });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}
