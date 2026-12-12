// Order engine: placement, validation, auto-confirmation, the status state machine, riders, delays, stock and reporting.
// Rule of thumb used everywhere: a valid request is NEVER lost. Business refusals (closed, sold out, outside area...) are
// saved as "rejected" orders and the customer is told why; only malformed input is refused with a 400 and nothing saved.
import { all, get, run, tx } from './db.js';
import { HttpError, rid, sha, normPhone, validPhone, fmtMoney, fmtLocal, j } from './util.js';
import { branchStatus, scheduleSlots, zoned, zonedToUtc, addDays, describeInstant } from './hours.js';
import { resolveDelivery } from './delivery.js';
import { queueTemplate } from './notifications.js';
import { createPayment } from './payments.js';
import { hasRole } from './auth.js';

export const SCHEDULE_LEAD_MIN = 45;
export const FINAL = ['delivered', 'collected', 'served', 'cancelled', 'rejected'];
export const ACTIVE_KITCHEN = ['confirmed', 'preparing', 'ready'];
const ONLINE = ['card', 'jazzcash', 'easypaisa'];

export const T = (ctx) => ctx.now().toISOString();
export const bset = (b) => j(b.settings, {});
export function branchOf(ctx, ref) {
  if (ref == null || ref === '') return null;
  return /^\d+$/.test(String(ref))
    ? get(ctx.db, 'SELECT * FROM branches WHERE id=? AND active=1', Number(ref))
    : get(ctx.db, 'SELECT * FROM branches WHERE code=? AND active=1', String(ref).toUpperCase());
}
export const SYSTEM = { type: 'system', name: 'system' };
export const CUSTOMER = { type: 'customer', name: 'customer' };
export const staffActor = (s) => ({ type: 'staff', id: s.id, name: s.name, staff: s });

export function audit(ctx, actor, action, entity, entityId, detail) {
  run(ctx.db, 'INSERT INTO audit_log(at,actor_id,actor_name,action,entity,entity_id,detail) VALUES(?,?,?,?,?,?,?)',
    T(ctx), actor && actor.id, actor ? actor.name : 'system', action, entity, entityId == null ? null : String(entityId), typeof detail === 'string' ? detail : JSON.stringify(detail || {}));
}
function addEvent(ctx, orderId, actor, from, to, note) {
  run(ctx.db, 'INSERT INTO order_events(order_id,at,actor_type,actor_id,actor_name,from_status,to_status,note) VALUES(?,?,?,?,?,?,?,?)', orderId, T(ctx), actor.type, actor.id, actor.name, from, to, note || null);
}
export const getOrder = (ctx, id) => get(ctx.db, 'SELECT * FROM orders WHERE id=?', id);
export function ping(ctx, o, extra = {}) {
  ctx.bus && ctx.bus.publish([`staff:${o.branch_id}`, 'staff:*', `track:${o.tracking_token}`], 'order', { id: o.id, order_no: o.order_no, status: o.status, ...extra });
}

// ---------- notifications for order events ----------
export function notifyStatus(ctx, order, kind, extra = {}) {
  const branch = get(ctx.db, 'SELECT * FROM branches WHERE id=?', order.branch_id);
  const tz = branch.timezone;
  const eta = order.eta_at ? fmtLocal(new Date(order.eta_at), tz) : '';
  const etaPhrase = order.scheduled_for && ['confirmed', 'scheduled'].includes(order.status) && new Date(order.scheduled_for) > ctx.now()
    ? describeInstant(new Date(order.scheduled_for), tz, ctx.now())
    : order.order_type === 'delivery' ? `delivery around ${eta}` : order.order_type === 'pickup' ? `ready for pickup around ${eta}` : `ready around ${eta}`;
  const params = {
    name: String(order.customer_name).split(' ')[0], order_no: order.order_no, total: fmtMoney(order.total, order.currency), branch: branch.name,
    eta, eta_phrase: etaPhrase, eta_min: (order.prep_minutes || 0) + (order.order_type === 'delivery' ? order.travel_minutes : 0),
    when: order.scheduled_for ? describeInstant(new Date(order.scheduled_for), tz, ctx.now()) : '', ...extra,
  };
  const map = {
    received: 'order_received', scheduled: 'order_scheduled', payment_pending: 'payment_pending', payment_received: 'payment_received', payment_failed: 'payment_failed', bank_pending: 'bank_transfer_pending', proof_rejected: 'bank_proof_rejected', invoice_ready: 'invoice_ready',
    confirmed: 'order_confirmed', preparing: 'order_preparing', dispatched: 'order_dispatched', delivered: 'order_delivered', completed: 'order_completed',
    delayed: 'order_delayed', cancelled: 'order_cancelled', rejected: 'order_rejected',
    ready: order.order_type === 'delivery' ? 'order_ready_delivery' : order.order_type === 'pickup' ? 'order_ready_pickup' : null,
  };
  const template = map[kind];
  if (!template) return null;
  const dedupe = kind === 'delayed' ? `delay:${order.id}:${order.eta_at}` : kind === 'payment_failed' ? `pf:${order.id}:${extra.attempt}` : `st:${order.id}:${kind}`;
  return queueTemplate(ctx, { branch, orderId: order.id, phone: order.phone, template, params, dedupe });
}

// ---------- estimates, stock ----------
function estimate(ctx, branch, order) {
  const s = bset(branch);
  const base = (s.prep_base || {})[order.order_type] ?? 10;
  const lines = all(ctx.db, `SELECT COALESCE(bm.prep_minutes, mi.prep_minutes) AS p FROM order_items oi JOIN menu_items mi ON mi.id=oi.item_id
    LEFT JOIN branch_menu bm ON bm.item_id=oi.item_id AND bm.branch_id=? WHERE oi.order_id=?`, branch.id, order.id);
  const maxItem = Math.max(0, ...lines.map((l) => l.p || 0));
  const load = get(ctx.db, "SELECT COUNT(*) n FROM orders WHERE branch_id=? AND status IN ('confirmed','preparing') AND id<>?", branch.id, order.id).n;
  const extra = Math.floor(load / (s.kitchen_capacity || 6)) * (s.load_extra_minutes || 8);
  return Math.max(base, maxItem) + extra;
}
function holdStock(ctx, order, lines) {
  for (const l of lines) {
    if (l.stock == null) continue;
    const r = run(ctx.db, 'UPDATE branch_menu SET stock=stock-? WHERE branch_id=? AND item_id=? AND stock IS NOT NULL AND stock>=?', l.qty, order.branch_id, l.item_id, l.qty);
    if (!r.changes) throw new HttpError(409, `${l.name} just sold out. Please try again.`);
  }
  run(ctx.db, 'UPDATE orders SET stock_held=1 WHERE id=?', order.id);
}
function releaseStock(ctx, order) {
  if (!order.stock_held) return;
  run(ctx.db, `UPDATE branch_menu SET stock=stock+COALESCE((SELECT SUM(qty) FROM order_items WHERE order_id=? AND item_id=branch_menu.item_id),0)
    WHERE branch_id=? AND stock IS NOT NULL AND item_id IN (SELECT item_id FROM order_items WHERE order_id=?)`, order.id, order.branch_id, order.id);
  run(ctx.db, 'UPDATE orders SET stock_held=0 WHERE id=?', order.id);
}

// ---------- admission (what happens to a valid order once payment is settled / not required) ----------
function needsReview(ctx, branch, o) {
  const s = bset(branch);
  if (/allerg|gluten|\bnuts?\b|dairy|lactose|vegan|halal certificate/i.test(o.notes || '')) return 'Allergy or dietary note: staff must confirm with the kitchen';
  if (s.review_over && o.total > s.review_over) return `Large order over ${fmtMoney(s.review_over, o.currency)}`;
  return null;
}
const futureScheduled = (ctx, o) => o.scheduled_for && new Date(o.scheduled_for).getTime() - ctx.now().getTime() > SCHEDULE_LEAD_MIN * 60000;

function setStatus(ctx, o, to, actor, note, cols = {}) {
  const sets = ['status=?', ...Object.keys(cols).map((k) => `${k}=?`)];
  run(ctx.db, `UPDATE orders SET ${sets.join(', ')} WHERE id=?`, to, ...Object.values(cols), o.id);
  addEvent(ctx, o.id, actor, o.status, to, note);
  return getOrder(ctx, o.id);
}
/** Confirm: sets the kitchen estimate and tells the customer. */
function doConfirm(ctx, o, actor, note) {
  const branch = get(ctx.db, 'SELECT * FROM branches WHERE id=?', o.branch_id);
  const prep = estimate(ctx, branch, o);
  const travel = o.order_type === 'delivery' ? o.travel_minutes : 0;
  const now = ctx.now();
  let eta = new Date(now.getTime() + (prep + travel) * 60000);
  if (o.scheduled_for && new Date(o.scheduled_for) > eta) eta = new Date(o.scheduled_for);
  const n = setStatus(ctx, o, 'confirmed', actor, note, { confirmed_at: now.toISOString(), prep_minutes: prep, eta_at: eta.toISOString(), is_late: 0 });
  notifyStatus(ctx, n, 'confirmed');
  ping(ctx, n);
  return n;
}
function admit(ctx, o, actor = SYSTEM) {
  const branch = get(ctx.db, 'SELECT * FROM branches WHERE id=?', o.branch_id);
  const why = needsReview(ctx, branch, o);
  if (why) { const n = setStatus(ctx, o, 'pending_review', actor, why); notifyStatus(ctx, n, 'received'); ping(ctx, n); return n; }
  if (futureScheduled(ctx, o)) {
    const n = setStatus(ctx, o, 'scheduled', actor, 'Booked for later', { eta_at: o.scheduled_for });
    notifyStatus(ctx, n, 'scheduled'); ping(ctx, n); return n;
  }
  return doConfirm(ctx, o, actor, 'Auto-confirmed: open, items available, address covered');
}

// ---------- placing an order ----------
function validate(ctx, input, branch) {
  const s = bset(branch);
  const bad = (m) => { throw new HttpError(400, m); };
  const name = String(input.name || '').trim();
  if (name.length < 2 || name.length > 80) bad('Please enter your name.');
  const phone = normPhone(input.phone, branch.dial_code);
  if (!validPhone(phone)) bad('Please enter a valid phone number with country code.');
  const type = input.order_type;
  if (!['delivery', 'pickup', 'dine_in'].includes(type)) bad('Choose delivery, pickup or dine-in.');
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 30) bad('Your bag is empty.');
  const merged = new Map();
  for (const it of input.items) {
    const ref = String(it.item ?? it.slug ?? it.item_id ?? '');
    const qty = Number(it.qty);
    if (!ref || !Number.isInteger(qty) || qty < 1 || qty > 20) bad('Each item needs a quantity from 1 to 20.');
    merged.set(ref, (merged.get(ref) || 0) + qty);
  }
  const method = String(input.payment_method || 'cod');
  if (!(s.payment_methods || ['cod']).includes(method)) bad('That payment method is not available at this branch.');
  if (type === 'dine_in' && !['cod', 'bank_transfer'].includes(method)) bad('At the table you can pay by cash or by bank transfer / wallet after your meal.');
  const address = String(input.address || '').trim().slice(0, 250);
  if (type === 'delivery' && address.length < 5) bad('Please enter your delivery address.');
  let table = '';
  if (type === 'dine_in') {
    // Dine-in is only possible by scanning the table's own QR code; a typed table number is not accepted.
    const qr = input.qr_token ? String(input.qr_token).slice(0, 40) : '';
    const t = qr && get(ctx.db, 'SELECT * FROM dining_tables WHERE qr_token=? AND active=1', qr);
    if (!t || t.branch_id !== branch.id) bad('Dine-in orders are placed by scanning the QR code on your table.');
    table = t.label;
  }
  let key = input.idempotency_key ? String(input.idempotency_key) : null;
  if (key && !/^[\w.-]{8,80}$/.test(key)) bad('Invalid idempotency key.');
  let scheduled = null;
  if (input.scheduled_for) { const d = new Date(input.scheduled_for); if (isNaN(d)) bad('Invalid scheduled time.'); scheduled = d.toISOString(); }
  return { name, phone, type, merged, method, address, table, key, scheduled, notes: String(input.notes || '').trim().slice(0, 300), area: input.area ? String(input.area).slice(0, 80) : null,
    lat: input.lat != null && input.lat !== '' ? Number(input.lat) : null, lng: input.lng != null && input.lng !== '' ? Number(input.lng) : null };
}

export function placeOrder(ctx, input) {
  const branch = branchOf(ctx, input.branch);
  if (!branch) throw new HttpError(404, 'Unknown branch.');
  const v = validate(ctx, input, branch);
  if ((v.lat != null && !isFinite(v.lat)) || (v.lng != null && !isFinite(v.lng))) throw new HttpError(400, 'Invalid location.');
  const s = bset(branch);
  const now = ctx.now();

  return tx(ctx.db, () => {
    if (v.key) { const ex = get(ctx.db, 'SELECT * FROM orders WHERE idempotency_key=?', v.key); if (ex) return { order: ex, duplicate: true }; }
    const fp = sha([branch.id, v.phone, v.type, [...v.merged].sort().map(([k, q]) => `${k}:${q}`).join(',')].join('|'));
    const recent = get(ctx.db, "SELECT * FROM orders WHERE fingerprint=? AND created_at>? AND status NOT IN ('cancelled','rejected') ORDER BY id DESC LIMIT 1", fp, new Date(now.getTime() - 60000).toISOString());
    if (recent) return { order: recent, duplicate: true };

    // resolve items against this branch's menu
    const lines = [];
    const problems = [];
    for (const [ref, qty] of v.merged) {
      const row = get(ctx.db, `SELECT mi.id AS item_id, mi.name, mi.base_price, mi.active, bm.available, bm.stock, bm.price FROM menu_items mi
        LEFT JOIN branch_menu bm ON bm.item_id=mi.id AND bm.branch_id=? WHERE mi.slug=? OR CAST(mi.id AS TEXT)=?`, branch.id, ref, ref);
      if (!row) throw new HttpError(400, `Unknown item "${ref}".`);
      const unit = row.price ?? row.base_price;
      lines.push({ ...row, qty, unit, total: unit * qty });
      if (!row.active || row.available == null || !row.available) problems.push(`${row.name} is not available right now`);
      else if (row.stock != null && row.stock < qty) problems.push(row.stock === 0 ? `${row.name} is sold out` : `Only ${row.stock} left of ${row.name}`);
    }
    const subtotal = lines.reduce((a, l) => a + l.total, 0);

    // business rules -> reject (saved + customer notified)
    let reject = null;
    const st = branchStatus(ctx.db, branch, now);
    if (s.accept_orders === false) reject = 'We are not taking orders right now.';
    else if (st.reason === 'manual_closed' && st.until_further_notice) reject = `We're temporarily closed${st.note ? ` (${st.note})` : ''}.`;
    else if (v.scheduled) {
      if (!s.scheduled_orders_enabled) reject = 'Scheduled orders are not available at this branch.';
      else if (!scheduleSlots(ctx.db, branch, now, { days: 4, leadMin: SCHEDULE_LEAD_MIN, max: 500 }).some((x) => x.iso === v.scheduled)) reject = 'Please choose one of the available time slots.';
    } else if (!st.open) {
      reject = `We're closed right now${st.nextOpenLabel ? `. We open ${st.nextOpenLabel}` : ''}.${s.scheduled_orders_enabled ? ' You can schedule an order for later.' : ''}`;
    }
    if (!reject && problems.length) reject = problems.join('; ') + '.';
    let del = null;
    if (!reject && v.type === 'delivery') {
      del = resolveDelivery(ctx.db, branch, { area: v.area, lat: v.lat, lng: v.lng }, subtotal);
      if (!del.ok) reject = del.message;
    }

    const fee = del && del.ok ? del.fee : 0;
    const tax = Math.round((subtotal * branch.tax_percent) / 100);
    const total = subtotal + fee + tax;
    const ymd = zoned(now, branch.timezone).ymd;
    run(ctx.db, 'INSERT INTO order_counters(branch_id,ymd,n) VALUES(?,?,1) ON CONFLICT(branch_id,ymd) DO UPDATE SET n=n+1', branch.id, ymd);
    const n = get(ctx.db, 'SELECT n FROM order_counters WHERE branch_id=? AND ymd=?', branch.id, ymd).n;
    const orderNo = `${branch.code}-${ymd.slice(5, 7)}${ymd.slice(8, 10)}-${String(n).padStart(3, '0')}`;
    run(ctx.db, 'INSERT INTO customers(phone,name,created_at) VALUES(?,?,?) ON CONFLICT(phone) DO UPDATE SET name=excluded.name', v.phone, v.name, T(ctx));
    const cust = get(ctx.db, 'SELECT id FROM customers WHERE phone=?', v.phone);
    const hold = v.method === 'bank_transfer' && v.type !== 'dine_in'; // dine-in pays after the meal: the kitchen never waits
    const online = ONLINE.includes(v.method) || hold;
    const r = run(ctx.db, `INSERT INTO orders(order_no,tracking_token,branch_id,customer_id,customer_name,phone,order_type,status,payment_method,payment_status,subtotal,delivery_fee,tax,total,currency,
      address,area,lat,lng,table_no,notes,idempotency_key,fingerprint,scheduled_for,travel_minutes,reject_reason,created_at,source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    orderNo, rid(12), branch.id, cust.id, v.name, v.phone, v.type, reject ? 'rejected' : online ? 'awaiting_payment' : 'pending_review', v.method, reject ? 'none' : online ? 'pending' : 'unpaid',
    subtotal, fee, tax, total, branch.currency, v.type === 'delivery' ? v.address : null, del && del.zone && s.delivery_mode === 'area' ? del.zone.name : v.area, v.lat, v.lng, v.type === 'dine_in' ? v.table : null,
    v.notes || null, v.key, fp, v.scheduled, del && del.ok ? del.eta : 0, reject, T(ctx), v.type === 'dine_in' ? 'qr' : 'web');
    const id = Number(r.lastInsertRowid);
    for (const l of lines) run(ctx.db, 'INSERT INTO order_items(order_id,item_id,name,qty,unit_price,line_total) VALUES(?,?,?,?,?,?)', id, l.item_id, l.name, l.qty, l.unit, l.total);
    let o = getOrder(ctx, id);
    addEvent(ctx, id, CUSTOMER, null, reject ? 'rejected' : online ? 'awaiting_payment' : 'received', reject ? `Rejected: ${reject}` : 'Order placed');

    if (reject) {
      notifyStatus(ctx, o, 'rejected', { reason: reject });
      ping(ctx, o);
      return { order: o, rejected: true, message: reject };
    }
    holdStock(ctx, o, lines);
    o = getOrder(ctx, id);
    if (hold) {
      notifyStatus(ctx, o, 'bank_pending', { minutes: ctx.cfg.bankExpiryMin || 180 });
      ping(ctx, o);
      return { order: o, bank: true };
    }
    if (online) {
      const pay = createPayment(ctx, o);
      notifyStatus(ctx, o, 'payment_pending', { pay_url: `${ctx.publicUrl || ''}${pay.pay_url}`, minutes: ctx.cfg.paymentExpiryMin });
      ping(ctx, o);
      return { order: o, payment: pay };
    }
    o = admit(ctx, o);
    return { order: o };
  });
}

/** Called by the payment webhook after a verified successful payment. */
export function onPaymentSuccess(ctx, orderId) {
  return tx(ctx.db, () => {
    let o = getOrder(ctx, orderId);
    if (!o || o.status !== 'awaiting_payment') return o;
    run(ctx.db, "UPDATE orders SET payment_status='paid' WHERE id=?", o.id);
    o = getOrder(ctx, o.id);
    notifyStatus(ctx, o, 'payment_received');
    return admit(ctx, o);
  });
}

// ---------- state machine ----------
const NEXT = {
  pending_review: ['confirmed', 'rejected', 'cancelled'], scheduled: ['confirmed', 'cancelled'], awaiting_payment: ['confirmed', 'cancelled'],
  confirmed: ['preparing', 'cancelled'], preparing: ['ready', 'cancelled'], ready: ['dispatched', 'collected', 'served', 'cancelled'], dispatched: ['delivered', 'cancelled'],
};
function permitted(actor, o, to) {
  if (actor.type === 'system') return true;
  if (actor.type === 'customer') return to === 'cancelled' && ['pending_review', 'scheduled', 'awaiting_payment', 'confirmed'].includes(o.status);
  const st = actor.staff;
  if (st.branch_id != null && st.branch_id !== o.branch_id) return false;
  if (st.roles.includes('admin')) return true;
  switch (to) {
    case 'confirmed': case 'rejected': case 'preparing': case 'ready': case 'collected': return hasRole(st, 'kitchen');
    case 'served': return hasRole(st, 'kitchen') || (hasRole(st, 'waiter') && o.order_type === 'dine_in');
    case 'dispatched': return hasRole(st, 'dispatch');
    case 'delivered': return st.roles.includes('rider') && o.rider_id === st.id;
    case 'cancelled': return ['pending_review', 'scheduled', 'awaiting_payment', 'confirmed'].includes(o.status) && (hasRole(st, 'kitchen') || hasRole(st, 'dispatch'));
    default: return false;
  }
}

export function transition(ctx, orderId, to, actor, { note = null, reason = null } = {}) {
  return tx(ctx.db, () => {
    let o = getOrder(ctx, orderId);
    if (!o) throw new HttpError(404, 'Order not found.');
    if (!(NEXT[o.status] || []).includes(to)) throw new HttpError(409, `An order that is ${o.status.replace('_', ' ')} cannot be moved to ${to}.`);
    if (!permitted(actor, o, to)) {
      if (actor.type === 'customer') throw new HttpError(409, 'This order can no longer be cancelled online. Please contact the restaurant.');
      throw new HttpError(403, 'Your role does not allow this action on this order.');
    }
    if (to === 'dispatched' && o.order_type !== 'delivery') throw new HttpError(409, 'Only delivery orders can be dispatched.');
    if (to === 'collected' && o.order_type !== 'pickup') throw new HttpError(409, 'Only pickup orders can be marked collected.');
    if (to === 'served' && o.order_type !== 'dine_in') throw new HttpError(409, 'Only dine-in orders can be marked served.');
    if (to === 'delivered' && o.order_type !== 'delivery') throw new HttpError(409, 'Only delivery orders can be marked delivered.');
    if (to === 'dispatched' && !o.rider_id) throw new HttpError(409, 'Assign a rider before dispatching.');
    const text = String(reason || '').trim();
    if (['cancelled', 'rejected'].includes(to) && text.length < 3) throw new HttpError(400, 'A reason is required.');
    const now = T(ctx);

    if (to === 'confirmed') {
      if (o.status === 'awaiting_payment' && actor.type !== 'system') throw new HttpError(409, 'This order is waiting for payment.');
      if (o.status === 'pending_review' && futureScheduled(ctx, o)) {
        const n = setStatus(ctx, o, 'scheduled', actor, note || 'Approved, booked for later', { eta_at: o.scheduled_for });
        notifyStatus(ctx, n, 'scheduled'); ping(ctx, n);
        if (actor.type === 'staff') audit(ctx, actor, 'order.approve', 'order', o.id, o.order_no);
        return n;
      }
      const n = doConfirm(ctx, o, actor, note || 'Confirmed');
      if (actor.type === 'staff') audit(ctx, actor, 'order.confirm', 'order', o.id, o.order_no);
      return n;
    }
    if (to === 'preparing') { o = setStatus(ctx, o, to, actor, note, { preparing_at: now, ...(o.accepted_at ? {} : { accepted_at: now, accepted_by: actor.type === 'staff' ? actor.staff.name : 'system' }) }); notifyStatus(ctx, o, 'preparing'); }
    else if (to === 'ready') { o = setStatus(ctx, o, to, actor, note, { ready_at: now }); notifyStatus(ctx, o, 'ready'); }
    else if (to === 'dispatched') {
      const eta = new Date(ctx.now().getTime() + Math.max(o.travel_minutes, 5) * 60000).toISOString();
      o = setStatus(ctx, o, to, actor, note, { dispatched_at: now, eta_at: eta, is_late: 0 });
      run(ctx.db, "UPDATE staff SET rider_status='busy' WHERE id=?", o.rider_id);
      const rider = get(ctx.db, 'SELECT name FROM staff WHERE id=?', o.rider_id);
      notifyStatus(ctx, o, 'dispatched', { rider: rider ? rider.name : 'our rider' });
    } else if (to === 'delivered') {
      o = setStatus(ctx, o, to, actor, note, { delivered_at: now, completed_at: now, ...(o.payment_status === 'unpaid' ? { payment_status: 'paid', cash_collected: 1 } : {}) });
      if (o.rider_id) run(ctx.db, "UPDATE staff SET rider_status='available' WHERE id=?", o.rider_id);
      notifyStatus(ctx, o, 'delivered');
    } else if (to === 'collected' || to === 'served') {
      o = setStatus(ctx, o, to, actor, note, { completed_at: now, ...(to === 'served' && actor.type === 'staff' ? { served_by: actor.staff.name } : {}) });
      notifyStatus(ctx, o, 'completed');
    } else if (to === 'cancelled' || to === 'rejected') {
      releaseStock(ctx, o);
      let refundNote = '';
      const cols = to === 'cancelled' ? { cancel_reason: text } : { reject_reason: text };
      if (o.payment_status === 'paid' && (ONLINE.includes(o.payment_method) || o.payment_method === 'bank_transfer')) {
        cols.payment_status = 'refunded';
        run(ctx.db, "UPDATE payments SET status='refunded', updated_at=? WHERE order_id=? AND status='paid'", now, o.id);
        refundNote = o.payment_method === 'bank_transfer' ? ` The restaurant will refund ${fmtMoney(o.total, o.currency)} to your account manually.` : ` Your payment of ${fmtMoney(o.total, o.currency)} will be refunded (sandbox demo: no real money moved).`;
      } else if (o.payment_status === 'pending') {
        cols.payment_status = 'none';
        run(ctx.db, "UPDATE payments SET status='expired', updated_at=? WHERE order_id=? AND status='created'", now, o.id);
      }
      if (o.rider_id) run(ctx.db, "UPDATE staff SET rider_status='available' WHERE id=?", o.rider_id);
      o = setStatus(ctx, o, to, actor, text, cols);
      notifyStatus(ctx, o, to, { reason: text, refund_note: refundNote });
    }
    if (actor.type === 'staff') audit(ctx, actor, `order.${to}`, 'order', o.id, `${o.order_no}${text ? ': ' + text : ''}`);
    ping(ctx, o);
    return o;
  });
}

export function assignRider(ctx, orderId, riderId, actor) {
  return tx(ctx.db, () => {
    const o = getOrder(ctx, orderId);
    if (!o) throw new HttpError(404, 'Order not found.');
    if (o.order_type !== 'delivery') throw new HttpError(409, 'Only delivery orders need a rider.');
    if (!['confirmed', 'preparing', 'ready'].includes(o.status)) throw new HttpError(409, 'A rider can be assigned once the order is confirmed and until it is dispatched.');
    const st = actor.staff;
    if (!st || !(st.roles.includes('admin') || st.roles.includes('dispatch'))) throw new HttpError(403, 'Only dispatch or admin can assign riders.');
    if (st.branch_id != null && st.branch_id !== o.branch_id) throw new HttpError(403, 'You do not have access to this branch.');
    const r = get(ctx.db, 'SELECT * FROM staff WHERE id=? AND active=1', Number(riderId));
    if (!r || !j(r.roles, []).includes('rider') || (r.branch_id != null && r.branch_id !== o.branch_id)) throw new HttpError(400, 'That person is not an available rider for this branch.');
    if (o.rider_id && o.rider_id !== r.id) run(ctx.db, "UPDATE staff SET rider_status='available' WHERE id=?", o.rider_id);
    run(ctx.db, 'UPDATE orders SET rider_id=?, assigned_at=? WHERE id=?', r.id, T(ctx), o.id);
    addEvent(ctx, o.id, actor, o.status, o.status, `Rider assigned: ${r.name}`);
    audit(ctx, actor, 'order.assign_rider', 'order', o.id, `${o.order_no} -> ${r.name}`);
    const n = getOrder(ctx, o.id);
    ping(ctx, n);
    return n;
  });
}

/** Staff-confirmed delay: pushes the ETA back and (only now) tells the customer. */
export function notifyDelay(ctx, orderId, actor, minutes) {
  return tx(ctx.db, () => {
    const o = getOrder(ctx, orderId);
    if (!o) throw new HttpError(404, 'Order not found.');
    if (!['confirmed', 'preparing', 'ready', 'dispatched'].includes(o.status)) throw new HttpError(409, 'Only active orders can be delayed.');
    if (actor.type === 'staff') {
      const st = actor.staff;
      if (!(st.roles.includes('admin') || st.roles.includes('kitchen') || st.roles.includes('dispatch'))) throw new HttpError(403, 'Your role does not allow this action.');
      if (st.branch_id != null && st.branch_id !== o.branch_id) throw new HttpError(403, 'You do not have access to this branch.');
    }
    const m = Number(minutes);
    if (!Number.isInteger(m) || m < 5 || m > 120) throw new HttpError(400, 'Delay must be between 5 and 120 minutes.');
    const base = Math.max(new Date(o.eta_at || ctx.now()).getTime(), ctx.now().getTime());
    const eta = new Date(base + m * 60000).toISOString();
    run(ctx.db, 'UPDATE orders SET eta_at=?, is_late=0, delay_notified=1 WHERE id=?', eta, o.id);
    const n = getOrder(ctx, o.id);
    const branch = get(ctx.db, 'SELECT timezone FROM branches WHERE id=?', o.branch_id);
    addEvent(ctx, o.id, actor, o.status, o.status, `Delay confirmed: +${m} min`);
    notifyStatus(ctx, n, 'delayed', { new_eta: fmtLocal(new Date(eta), branch.timezone) });
    if (actor.type === 'staff') audit(ctx, actor, 'order.delay', 'order', o.id, `${o.order_no} +${m}min`);
    ping(ctx, n);
    return n;
  });
}

// ---------- background rules ----------
export function promoteScheduled(ctx) {
  const due = all(ctx.db, "SELECT * FROM orders WHERE status='scheduled' AND scheduled_for<=?", new Date(ctx.now().getTime() + SCHEDULE_LEAD_MIN * 60000).toISOString());
  for (const o of due) tx(ctx.db, () => { const cur = getOrder(ctx, o.id); if (cur.status === 'scheduled') doConfirm(ctx, cur, SYSTEM, 'Scheduled time is near: sent to the kitchen'); });
  return due.length;
}
export function detectLate(ctx) {
  let n = 0;
  const rows = all(ctx.db, "SELECT * FROM orders WHERE status IN ('confirmed','preparing','ready','dispatched') AND is_late=0 AND eta_at IS NOT NULL");
  for (const o of rows) {
    const branch = get(ctx.db, 'SELECT * FROM branches WHERE id=?', o.branch_id);
    const s = bset(branch);
    if (ctx.now().getTime() <= new Date(o.eta_at).getTime() + (s.late_grace_minutes ?? 5) * 60000) continue;
    run(ctx.db, 'UPDATE orders SET is_late=1 WHERE id=?', o.id);
    addEvent(ctx, o.id, SYSTEM, o.status, o.status, 'Running late: estimate passed. Kitchen/dispatch alerted. Customer is NOT told unless staff confirm a delay.');
    ctx.bus && ctx.bus.publish([`staff:${o.branch_id}`, 'staff:*'], 'alert', { id: o.id, order_no: o.order_no, kind: 'late' });
    if (s.auto_delay_notify === true && !o.delay_notified) notifyDelay(ctx, o.id, SYSTEM, s.auto_delay_minutes || 10); // explicit rule opted in by admin
    n++;
  }
  return n;
}

// ---------- views ----------
function itemsOf(ctx, id) { return all(ctx.db, 'SELECT name, qty, unit_price, line_total FROM order_items WHERE order_id=? ORDER BY id', id); }
export function orderView(ctx, o, { staff = false } = {}) {
  const branch = get(ctx.db, 'SELECT code,name,timezone,currency FROM branches WHERE id=?', o.branch_id);
  const rider = o.rider_id ? get(ctx.db, 'SELECT id,name,phone FROM staff WHERE id=?', o.rider_id) : null;
  const v = {
    order_no: o.order_no, status: o.status, order_type: o.order_type, payment_method: o.payment_method, payment_status: o.payment_status,
    subtotal: o.subtotal, delivery_fee: o.delivery_fee, tax: o.tax, total: o.total, currency: o.currency,
    scheduled_for: o.scheduled_for, eta_at: o.eta_at, is_late: !!o.is_late, address: o.address, area: o.area, table_no: o.table_no, notes: o.notes,
    reject_reason: o.reject_reason, cancel_reason: o.cancel_reason, created_at: o.created_at, items: itemsOf(ctx, o.id), branch,
    customer_first_name: String(o.customer_name).split(' ')[0],
    rider_name: rider && ['dispatched', 'delivered'].includes(o.status) ? rider.name : null,
  };
  if (!staff) {
    v.timeline = all(ctx.db, 'SELECT at, to_status FROM order_events WHERE order_id=? AND to_status IS NOT NULL AND (from_status IS NULL OR from_status<>to_status) ORDER BY id', o.id);
    return v;
  }
  return {
    ...v, id: o.id, branch_id: o.branch_id, customer_name: o.customer_name, phone: o.phone, tracking_token: o.tracking_token, lat: o.lat, lng: o.lng,
    prep_minutes: o.prep_minutes, travel_minutes: o.travel_minutes, delay_notified: !!o.delay_notified, cash_collected: !!o.cash_collected,
    rider: rider && { id: rider.id, name: rider.name, phone: rider.phone }, rider_id: o.rider_id,
    confirmed_at: o.confirmed_at, preparing_at: o.preparing_at, ready_at: o.ready_at, dispatched_at: o.dispatched_at, delivered_at: o.delivered_at,
    source: o.source, accepted_at: o.accepted_at, accepted_by: o.accepted_by, kitchen_ack_at: o.kitchen_ack_at, served_by: o.served_by, paid_at: o.paid_at, paid_by: o.paid_by, payment_ref: o.payment_ref,
    events: all(ctx.db, 'SELECT at, actor_type, actor_name, from_status, to_status, note FROM order_events WHERE order_id=? ORDER BY id', o.id),
    messages: all(ctx.db, 'SELECT id, template, kind, body, status, attempts, last_error, created_at, sent_at, delivered_at, read_at FROM wa_messages WHERE order_id=? ORDER BY id', o.id),
  };
}

// ---------- who sees what ----------
/** admin = everything; ops (dispatch) = operational view; kitchen / waiter / rider get narrow views with NO money fields. */
export function profileOf(staff) {
  const r = staff.roles || [];
  if (r.includes('admin')) return 'admin';
  if (r.includes('dispatch')) return 'ops';
  if (r.includes('kitchen')) return 'kitchen';
  if (r.includes('waiter')) return 'waiter';
  return 'rider';
}
const plainItems = (ctx, id) => all(ctx.db, 'SELECT name, qty FROM order_items WHERE order_id=? ORDER BY id', id);
/** The order as a given staff member is allowed to see it. Money, payments and customer contact details never reach kitchen or waiter. */
export function orderViewFor(ctx, o, staff) {
  const p = profileOf(staff);
  if (p === 'admin' || p === 'ops') return orderView(ctx, o, { staff: true });
  const b = get(ctx.db, 'SELECT name, timezone FROM branches WHERE id=?', o.branch_id);
  const base = { id: o.id, order_no: o.order_no, status: o.status, order_type: o.order_type, table_no: o.table_no, notes: o.notes, items: plainItems(ctx, o.id),
    created_at: o.created_at, scheduled_for: o.scheduled_for, eta_at: o.eta_at, is_late: !!o.is_late, branch: b };
  if (p === 'kitchen') return { ...base, prep_minutes: o.prep_minutes, confirmed_at: o.confirmed_at, accepted_at: o.accepted_at, preparing_at: o.preparing_at, ready_at: o.ready_at, acknowledged: !!o.kitchen_ack_at };
  if (p === 'waiter') return { ...base, ready_at: o.ready_at, served_by: o.served_by };
  const rider = o.rider_id ? get(ctx.db, 'SELECT id,name,phone FROM staff WHERE id=?', o.rider_id) : null;
  return { ...base, customer_name: o.customer_name, phone: o.phone, address: o.address, area: o.area, lat: o.lat, lng: o.lng, currency: o.currency,
    payment_status: o.payment_status, cash_due: o.payment_status === 'unpaid' ? o.total : 0, rider_id: o.rider_id, rider: rider && { id: rider.id, name: rider.name },
    dispatched_at: o.dispatched_at, delivered_at: o.delivered_at };
}

/** Kitchen accepts an incoming order and may set the preparation time. */
export function acceptOrder(ctx, orderId, actor, prepMinutes) {
  return tx(ctx.db, () => {
    const o = getOrder(ctx, orderId);
    if (!o) throw new HttpError(404, 'Order not found.');
    const st = actor.staff;
    if (st.branch_id != null && st.branch_id !== o.branch_id) throw new HttpError(403, 'You do not have access to this branch.');
    if (!(st.roles.includes('admin') || st.roles.includes('kitchen'))) throw new HttpError(403, 'Only the kitchen can accept orders.');
    if (o.status !== 'confirmed') throw new HttpError(409, 'Only a new, confirmed order can be accepted.');
    const mins = prepMinutes == null || prepMinutes === '' ? o.prep_minutes : Number(prepMinutes);
    if (!Number.isInteger(mins) || mins < 5 || mins > 180) throw new HttpError(400, 'Preparation time must be between 5 and 180 minutes.');
    const now = T(ctx), eta = new Date(ctx.now().getTime() + (mins + (o.order_type === 'delivery' ? o.travel_minutes || 0 : 0)) * 60000).toISOString();
    run(ctx.db, 'UPDATE orders SET accepted_at=COALESCE(accepted_at,?), accepted_by=COALESCE(accepted_by,?), kitchen_ack_at=COALESCE(kitchen_ack_at,?), prep_minutes=?, eta_at=?, is_late=0 WHERE id=?', now, st.name, now, mins, eta, o.id);
    addEvent(ctx, o.id, actor, o.status, o.status, `Accepted by kitchen, preparation time ${mins} min`);
    audit(ctx, actor, 'order.accept', 'order', o.id, `${o.order_no} (${mins} min)`);
    const n = getOrder(ctx, o.id);
    ping(ctx, n);
    return n;
  });
}
/** A staff member confirms they have seen a new order (silences the bell on that order). */
export function ackOrder(ctx, orderId, actor) {
  const o = getOrder(ctx, orderId);
  if (!o) throw new HttpError(404, 'Order not found.');
  const st = actor.staff;
  if (st.branch_id != null && st.branch_id !== o.branch_id) throw new HttpError(403, 'You do not have access to this branch.');
  if (!['admin', 'kitchen'].some((r) => st.roles.includes(r))) throw new HttpError(403, 'Only the kitchen can acknowledge orders.');
  run(ctx.db, 'UPDATE orders SET kitchen_ack_at=COALESCE(kitchen_ack_at,?) WHERE id=?', T(ctx), o.id);
  ping(ctx, getOrder(ctx, o.id));
  return getOrder(ctx, o.id);
}
export function trackView(ctx, token) {
  const o = get(ctx.db, 'SELECT * FROM orders WHERE tracking_token=?', token);
  if (!o) return null;
  const v = orderView(ctx, o);
  const inv = all(ctx.db, "SELECT token, order_ids FROM invoices WHERE status='sent' AND branch_id=? AND table_no IS ?", o.branch_id, o.table_no).find((i) => j(i.order_ids, []).includes(o.id));
  if (inv) v.invoice_token = inv.token;
  if (o.payment_method === 'bank_transfer' || (o.order_type === 'dine_in' && o.payment_status !== 'paid')) {
    const b = get(ctx.db, 'SELECT settings FROM branches WHERE id=?', o.branch_id);
    const last = get(ctx.db, 'SELECT status, review_note FROM payment_proofs WHERE order_id=? ORDER BY id DESC LIMIT 1', o.id);
    const live = !['cancelled', 'rejected'].includes(o.status) && o.payment_status !== 'paid';
    v.bank = { details: live ? bset(b).bank_details || null : null, proof_status: last ? last.status : null, review_note: last && last.status === 'rejected' ? last.review_note : null, can_submit: live && (!last || last.status !== 'submitted') };
  }
  return v;
}

export function listOrders(ctx, staff, { branch, scope = 'active', status, q, limit = 150 } = {}) {
  const w = [], p = [];
  const bid = staff.branch_id != null ? staff.branch_id : branch ? (branchOf(ctx, branch) || {}).id : null;
  if (bid) { w.push('branch_id=?'); p.push(bid); }
  const onlyRider = staff.roles.includes('rider') && !staff.roles.some((r) => ['admin', 'kitchen', 'dispatch'].includes(r));
  if (onlyRider) { w.push('rider_id=?'); p.push(staff.id); }
  if (scope === 'active') w.push(`status NOT IN ('${FINAL.join("','")}')`);
  else if (scope === 'done') w.push(`status IN ('${FINAL.join("','")}')`);
  if (status) { w.push('status=?'); p.push(status); }
  const prof = profileOf(staff);
  if (prof === 'waiter') w.push("order_type='dine_in'");
  if (q) {
    if (prof === 'kitchen' || prof === 'waiter') { w.push('order_no LIKE ?'); p.push(`%${q}%`); } // no searching by customer phone or name
    else { w.push('(order_no LIKE ? OR phone LIKE ? OR customer_name LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  }
  const rows = all(ctx.db, `SELECT * FROM orders ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT ${Math.min(Number(limit) || 150, 500)}`, ...p);
  return rows.map((o) => orderViewFor(ctx, o, staff));
}

/** Admin overview: attention items and today's sales (today = the branch's own local day). */
export function dashboard(ctx, staff, branchRef) {
  const bid = staff.branch_id != null ? staff.branch_id : branchRef ? (branchOf(ctx, branchRef) || {}).id : null;
  const branches = all(ctx.db, `SELECT * FROM branches WHERE active=1 ${bid ? 'AND id=' + Number(bid) : ''} ORDER BY id`);
  const out = [];
  for (const b of branches) {
    const z = zoned(ctx.now(), b.timezone);
    const from = zonedToUtc(z.ymd, 0, b.timezone).toISOString();
    const to = zonedToUtc(addDays(z.ymd, 1), 0, b.timezone).toISOString();
    const today = all(ctx.db, 'SELECT * FROM orders WHERE branch_id=? AND created_at>=? AND created_at<?', b.id, from, to);
    const sold = today.filter((o) => !['cancelled', 'rejected'].includes(o.status));
    const revenue = today.filter((o) => o.payment_status === 'paid' && !['cancelled', 'rejected'].includes(o.status)).reduce((a, o) => a + o.total, 0);
    const byType = {}, byStatus = {};
    for (const o of today) { byStatus[o.status] = (byStatus[o.status] || 0) + 1; if (!['cancelled', 'rejected'].includes(o.status)) byType[o.order_type] = (byType[o.order_type] || 0) + 1; }
    const top = all(ctx.db, `SELECT oi.name, SUM(oi.qty) qty, SUM(oi.line_total) revenue FROM order_items oi JOIN orders o ON o.id=oi.order_id
      WHERE o.branch_id=? AND o.created_at>=? AND o.created_at<? AND o.status NOT IN ('cancelled','rejected') GROUP BY oi.name ORDER BY qty DESC LIMIT 5`, b.id, from, to);
    const attention = [];
    const add = (rows, kind, text) => rows.forEach((o) => attention.push({ kind, order_no: o.order_no, order_id: o.id, text: text(o) }));
    add(all(ctx.db, "SELECT * FROM orders WHERE branch_id=? AND status='pending_review'", b.id), 'review', (o) => `${o.order_no} needs staff confirmation`);
    add(all(ctx.db, "SELECT * FROM orders WHERE branch_id=? AND is_late=1 AND status IN ('confirmed','preparing','ready','dispatched')", b.id), 'late', (o) => `${o.order_no} is running late (${o.status})`);
    add(all(ctx.db, "SELECT * FROM orders WHERE branch_id=? AND status='ready' AND order_type='delivery' AND rider_id IS NULL", b.id), 'unassigned', (o) => `${o.order_no} is ready but has no rider`);
    add(all(ctx.db, "SELECT * FROM orders WHERE branch_id=? AND status='awaiting_payment'", b.id), 'payment', (o) => `${o.order_no} is waiting for payment`);
    const failed = get(ctx.db, "SELECT COUNT(*) n FROM wa_messages WHERE branch_id=? AND direction='out' AND status='failed'", b.id).n;
    const queued = get(ctx.db, "SELECT COUNT(*) n FROM wa_messages WHERE branch_id=? AND direction='out' AND status='queued' AND attempts>0", b.id).n;
    if (failed) attention.push({ kind: 'whatsapp', text: `${failed} WhatsApp message(s) failed to send` });
    if (queued) attention.push({ kind: 'whatsapp_retry', text: `${queued} WhatsApp message(s) are being retried` });
    const stock = all(ctx.db, `SELECT mi.name, bm.stock, bm.available, bm.low_stock_at FROM branch_menu bm JOIN menu_items mi ON mi.id=bm.item_id WHERE bm.branch_id=? AND ((bm.stock IS NOT NULL AND bm.stock<=bm.low_stock_at) OR bm.available=0)`, b.id);
    for (const s of stock) attention.push({ kind: 'stock', text: !s.available ? `${s.name} is switched off` : s.stock === 0 ? `${s.name} is sold out` : `${s.name} is low on stock (${s.stock} left)` });
    const tickets = get(ctx.db, "SELECT COUNT(*) n FROM support_tickets WHERE branch_id=? AND status='open'", b.id).n;
    if (tickets) attention.push({ kind: 'ticket', text: `${tickets} open support ticket(s)` });
    out.push({
      branch: { id: b.id, code: b.code, name: b.name, currency: b.currency, timezone: b.timezone, status: branchStatus(ctx.db, b, ctx.now()) },
      today: { orders: today.length, accepted: sold.length, revenue, avg_order: sold.length ? Math.round(sold.reduce((a, o) => a + o.total, 0) / sold.length) : 0, by_type: byType, by_status: byStatus, top_items: top },
      attention,
    });
  }
  return out;
}
