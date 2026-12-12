// Admin-only money handling: bank-transfer / wallet proofs, manual payment reconciliation, table bills, invoices, reports.
// Nothing here is reachable by kitchen, waiter or rider roles (routes use auth:['admin']).
// A payment is only ever marked paid by (a) the signed sandbox-gateway webhook, or (b) an authorised admin below.
import { all, get, run, tx } from './db.js';
import { rid, HttpError, fmtMoney, j } from './util.js';
import { zoned, zonedToUtc, addDays } from './hours.js';
import { getOrder, onPaymentSuccess, audit, notifyStatus, ping, transition, SYSTEM } from './orders.js';

const bad = (m, s = 400) => { throw new HttpError(s, m); };
export const BANK_METHODS = ['bank_transfer'];
const MAX_SHOT = 700_000; // ~500KB image once base64-decoded

// ---------- amount in words ----------
const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
function below1000(n) {
  const out = [];
  if (n >= 100) { out.push(ONES[Math.floor(n / 100)], 'hundred'); n %= 100; if (n) out.push('and'); }
  if (n >= 20) { out.push(TENS[Math.floor(n / 10)] + (n % 10 ? '-' + ONES[n % 10] : '')); } else if (n) out.push(ONES[n]);
  return out.join(' ');
}
export function numberToWords(n) {
  n = Math.floor(Math.abs(n));
  if (n === 0) return 'zero';
  const parts = [];
  for (const [v, name] of [[1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']]) if (n >= v) { parts.push(below1000(Math.floor(n / v)) + ' ' + name); n %= v; }
  if (n) parts.push(below1000(n));
  return parts.join(' ');
}
const CUR = { PKR: ['rupee', 'rupees', 'paisa', 'paisa'], AED: ['dirham', 'dirhams', 'fils', 'fils'], GBP: ['pound', 'pounds', 'penny', 'pence'], USD: ['dollar', 'dollars', 'cent', 'cents'] };
export function amountInWords(minor, currency) {
  const [s1, p1, s2, p2] = CUR[currency] || [currency, currency, 'minor unit', 'minor units'];
  const major = Math.floor(minor / 100), cents = minor % 100;
  let t = `${numberToWords(major)} ${major === 1 ? s1 : p1}`;
  if (cents) t += ` and ${numberToWords(cents)} ${cents === 1 ? s2 : p2}`;
  t += ' only';
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// ---------- bank transfer / wallet proof ----------
export const bankDetails = (b) => { const s = j(b.settings, {}); return s.bank_details || null; };

/** Customer says "I paid" and gives a reference. This NEVER marks the order paid; an admin must verify it. */
export function submitProof(ctx, token, body) {
  const o = get(ctx.db, 'SELECT * FROM orders WHERE tracking_token=?', String(token));
  if (!o) bad('Order not found.', 404);
  const dine = o.order_type === 'dine_in';
  if (o.payment_method !== 'bank_transfer' && !dine) bad('This order is not a bank-transfer order.', 409);
  if (o.payment_status === 'paid' || ['cancelled', 'rejected'].includes(o.status)) bad('This order does not need a payment.', 409);
  if (!dine && o.status !== 'awaiting_payment') bad('This order is not waiting for payment.', 409);
  const txn = String(body.txn_ref || '').trim().slice(0, 60), payer = String(body.payer_name || '').trim().slice(0, 80);
  if (txn.length < 4) bad('Enter the transaction ID / reference from your bank or wallet receipt.');
  const via = ['bank', 'easypaisa', 'jazzcash', 'cash_deposit', 'other'].includes(body.via) ? body.via : 'bank';
  let shot = null;
  if (body.screenshot) {
    shot = String(body.screenshot);
    if (!/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(shot)) bad('Screenshot must be a PNG, JPG or WebP image.');
    if (shot.length > MAX_SHOT) bad('Screenshot is too large (max about 500 KB).');
  }
  if (get(ctx.db, "SELECT id FROM payment_proofs WHERE order_id=? AND status='submitted'", o.id)) bad('A proof is already waiting for review for this order.', 409);
  const now = ctx.now().toISOString();
  run(ctx.db, 'INSERT INTO payment_proofs(order_id,method,txn_ref,payer_name,amount_claimed,screenshot,status,created_at) VALUES(?,?,?,?,?,?,?,?)', o.id, via, txn, payer || null, o.total, shot, 'submitted', now);
  audit(ctx, { type: 'customer', name: 'customer' }, 'proof.submit', 'order', o.id, `${via} ${txn}`);
  ping(ctx, o);
  return { ok: true, message: 'Thanks. Your payment details were sent to the restaurant. Your order starts once they confirm the money has arrived.' };
}

export function listProofs(ctx, staff, { status = 'submitted', branch } = {}) {
  const w = [], a = [];
  if (status !== 'all') { w.push('p.status=?'); a.push(status); }
  const bid = staff.branch_id != null ? staff.branch_id : branch ? Number(branch) : null;
  if (bid) { w.push('o.branch_id=?'); a.push(bid); }
  return all(ctx.db, `SELECT p.id, p.order_id, p.method, p.txn_ref, p.payer_name, p.amount_claimed, p.status, p.review_note, p.reviewed_by, p.reviewed_at, p.created_at,
      (p.screenshot IS NOT NULL) has_screenshot, o.order_no, o.customer_name, o.phone, o.total, o.currency, o.payment_status, o.status order_status
      FROM payment_proofs p JOIN orders o ON o.id=p.order_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY p.id DESC LIMIT 200`, ...a);
}
export function proofShot(ctx, staff, id) {
  const p = get(ctx.db, 'SELECT p.screenshot, o.branch_id FROM payment_proofs p JOIN orders o ON o.id=p.order_id WHERE p.id=?', id);
  if (!p || !p.screenshot) bad('No screenshot.', 404);
  if (staff.branch_id != null && staff.branch_id !== p.branch_id) bad('Not allowed for this branch.', 403);
  return p.screenshot;
}

/** Admin confirms the money really arrived (checked against the bank/wallet statement). */
export function verifyProof(ctx, staff, id, { confirm_amount } = {}) {
  return tx(ctx.db, () => {
    const p = get(ctx.db, 'SELECT * FROM payment_proofs WHERE id=?', id); if (!p) bad('Proof not found.', 404);
    const o = getOrder(ctx, p.order_id);
    if (staff.branch_id != null && staff.branch_id !== o.branch_id) bad('Not allowed for this branch.', 403);
    if (p.status !== 'submitted') bad(`This proof is already ${p.status}.`, 409);
    if (Number(confirm_amount) !== o.total) bad(`Type the exact amount you received (${(o.total / 100).toFixed(2)}) to confirm.`);
    const now = ctx.now().toISOString();
    run(ctx.db, "UPDATE payment_proofs SET status='verified', reviewed_by=?, reviewed_at=? WHERE id=?", staff.name, now, p.id);
    run(ctx.db, 'UPDATE orders SET paid_at=?, paid_by=?, payment_ref=? WHERE id=?', now, staff.name, p.txn_ref, o.id);
    audit(ctx, { type: 'staff', id: staff.id, name: staff.name, staff }, 'payment.verify', 'order', o.id, `${p.method} ${p.txn_ref}`);
    if (o.status === 'awaiting_payment') return onPaymentSuccess(ctx, o.id);
    run(ctx.db, "UPDATE orders SET payment_status='paid', payment_method=? WHERE id=?", p.method === 'cash_deposit' ? o.payment_method : 'bank_transfer', o.id);
    const n = getOrder(ctx, o.id); notifyStatus(ctx, n, 'payment_received'); ping(ctx, n); return n;
  });
}
export function rejectProof(ctx, staff, id, note) {
  const p = get(ctx.db, 'SELECT * FROM payment_proofs WHERE id=?', id); if (!p) bad('Proof not found.', 404);
  const o = getOrder(ctx, p.order_id);
  if (staff.branch_id != null && staff.branch_id !== o.branch_id) bad('Not allowed for this branch.', 403);
  if (p.status !== 'submitted') bad(`This proof is already ${p.status}.`, 409);
  note = String(note || '').trim().slice(0, 200); if (note.length < 3) bad('Give a short reason so the customer knows what to fix.');
  run(ctx.db, "UPDATE payment_proofs SET status='rejected', review_note=?, reviewed_by=?, reviewed_at=? WHERE id=?", note, staff.name, ctx.now().toISOString(), p.id);
  audit(ctx, { type: 'staff', id: staff.id, name: staff.name, staff }, 'payment.reject', 'order', o.id, note);
  notifyStatus(ctx, o, 'proof_rejected', { reason: note });
  ping(ctx, o);
  return { ok: true };
}

/** Admin records money received for a pay-at-venue order (cash / card machine / transfer at the table). */
export function recordPayment(ctx, staff, orderId, { method, reference } = {}) {
  return tx(ctx.db, () => {
    const o = getOrder(ctx, orderId); if (!o) bad('Order not found.', 404);
    if (staff.branch_id != null && staff.branch_id !== o.branch_id) bad('Not allowed for this branch.', 403);
    if (o.payment_status === 'paid') bad('This order is already marked paid.', 409);
    if (['cancelled', 'rejected'].includes(o.status)) bad('This order was cancelled.', 409);
    if (o.status === 'awaiting_payment') bad('Verify the submitted proof instead (Payments tab).', 409);
    if (!['cash', 'bank_transfer', 'easypaisa', 'jazzcash', 'card_machine'].includes(method)) bad('Choose how the money was received.');
    const now = ctx.now().toISOString();
    run(ctx.db, "UPDATE orders SET payment_status='paid', paid_at=?, paid_by=?, payment_ref=? WHERE id=?", now, staff.name, `${method}${reference ? ':' + String(reference).slice(0, 60) : ''}`, o.id);
    audit(ctx, { type: 'staff', id: staff.id, name: staff.name, staff }, 'payment.record', 'order', o.id, `${method} ${reference || ''}`);
    const n = getOrder(ctx, o.id);
    notifyStatus(ctx, n, 'payment_received');
    ping(ctx, n);
    return n;
  });
}

/** Bank-transfer orders with no proof waiting for review are cancelled after the window; this never touches orders under review. */
export function expireBank(ctx) {
  const cutoff = new Date(ctx.now().getTime() - (ctx.cfg.bankExpiryMin || 180) * 60000).toISOString();
  const due = all(ctx.db, "SELECT id FROM orders WHERE status='awaiting_payment' AND payment_method='bank_transfer' AND created_at<? AND id NOT IN (SELECT order_id FROM payment_proofs WHERE status='submitted')", cutoff);
  for (const d of due) transition(ctx, d.id, 'cancelled', SYSTEM, { reason: 'No payment was received in time' });
  return due.length;
}

// ---------- table bill & invoices ----------
const isCounted = (o) => !['cancelled', 'rejected'].includes(o.status);
function linesOf(ctx, ids) {
  const m = new Map();
  for (const id of ids) for (const l of all(ctx.db, 'SELECT name, unit_price, qty, line_total FROM order_items WHERE order_id=?', id)) {
    const k = l.name + '|' + l.unit_price; const e = m.get(k) || { name: l.name, unit_price: l.unit_price, qty: 0, total: 0 };
    e.qty += l.qty; e.total += l.line_total; m.set(k, e);
  }
  return [...m.values()];
}
/** Everything a table has ordered today (or in `from..to`) that is not cancelled. */
export function tableBill(ctx, staff, branchId, table, { day } = {}) {
  const b = get(ctx.db, 'SELECT * FROM branches WHERE id=?', branchId); if (!b) bad('Unknown branch.', 404);
  if (staff.branch_id != null && staff.branch_id !== b.id) bad('Not allowed for this branch.', 403);
  const ymd = day || zoned(ctx.now(), b.timezone).ymd;
  const from = zonedToUtc(ymd, 0, b.timezone).toISOString(), to = zonedToUtc(addDays(ymd, 1), 0, b.timezone).toISOString();
  const os = all(ctx.db, "SELECT * FROM orders WHERE branch_id=? AND order_type='dine_in' AND table_no=? AND created_at>=? AND created_at<? ORDER BY id", b.id, String(table), from, to).filter(isCounted);
  if (!os.length) bad('No orders for this table on that day.', 404);
  return billFrom(ctx, b, os, String(table), ymd);
}
function billFrom(ctx, b, os, table, ymd) {
  const sum = (k) => os.reduce((a, o) => a + (o[k] || 0), 0);
  const total = sum('total'), paid = os.filter((o) => o.payment_status === 'paid').reduce((a, o) => a + o.total, 0);
  return {
    branch: { name: b.name, address: b.address, phone: b.phone, currency: b.currency, tax_percent: b.tax_percent }, table, day: ymd,
    order_ids: os.map((o) => o.id), order_nos: os.map((o) => o.order_no), lines: linesOf(ctx, os.map((o) => o.id)),
    subtotal: sum('subtotal'), delivery_fee: sum('delivery_fee'), tax: sum('tax'), discount: 0, total, paid, due: total - paid,
    total_words: amountInWords(total, b.currency), payment_status: paid === total ? 'paid' : paid ? 'partial' : 'unpaid',
  };
}
export function createInvoice(ctx, staff, { branch_id, table, order_id, day }) {
  return tx(ctx.db, () => {
    let bill, bid = branch_id;
    if (order_id) {
      const o = getOrder(ctx, Number(order_id)); if (!o) bad('Order not found.', 404);
      const b = get(ctx.db, 'SELECT * FROM branches WHERE id=?', o.branch_id);
      if (staff.branch_id != null && staff.branch_id !== b.id) bad('Not allowed for this branch.', 403);
      if (!isCounted(o)) bad('Cancelled orders cannot be invoiced.', 409);
      bid = b.id; bill = billFrom(ctx, b, [o], o.table_no || '', zoned(new Date(o.created_at), b.timezone).ymd);
    } else {
      if (!table) bad('Choose a table or an order.');
      bid = Number(bid) || staff.branch_id; if (!bid) bad('Choose a branch.');
      bill = tableBill(ctx, staff, bid, table, { day });
    }
    const b = get(ctx.db, 'SELECT * FROM branches WHERE id=?', bid);
    const ymd = zoned(ctx.now(), b.timezone).ymd.replaceAll('-', '');
    const n = get(ctx.db, 'SELECT COUNT(*) n FROM invoices WHERE branch_id=?', bid).n + 1;
    const number = `INV-${b.code}-${ymd}-${String(n).padStart(4, '0')}`;
    const now = ctx.now().toISOString();
    const r = run(ctx.db, 'INSERT INTO invoices(branch_id,number,table_no,order_ids,lines,subtotal,tax,delivery_fee,discount,total,currency,total_words,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      bid, number, bill.table || null, JSON.stringify(bill.order_ids), JSON.stringify(bill.lines), bill.subtotal, bill.tax, bill.delivery_fee, bill.discount, bill.total, b.currency, bill.total_words, staff.name, now);
    audit(ctx, { type: 'staff', id: staff.id, name: staff.name, staff }, 'invoice.create', 'invoice', Number(r.lastInsertRowid), number);
    return invoiceView(ctx, staff, Number(r.lastInsertRowid));
  });
}
export function invoiceView(ctx, staff, id) {
  const i = get(ctx.db, 'SELECT * FROM invoices WHERE id=?', id); if (!i) bad('Invoice not found.', 404);
  if (staff.branch_id != null && staff.branch_id !== i.branch_id) bad('Not allowed for this branch.', 403);
  const b = get(ctx.db, 'SELECT * FROM branches WHERE id=?', i.branch_id);
  const ids = j(i.order_ids, []); const os = ids.map((x) => getOrder(ctx, x)).filter(Boolean);
  const paid = os.filter((o) => o.payment_status === 'paid').reduce((a, o) => a + o.total, 0);
  return { id: i.id, number: i.number, created_at: i.created_at, created_by: i.created_by, table: i.table_no, order_nos: os.map((o) => o.order_no), branch: { name: b.name, address: b.address, phone: b.phone, timezone: b.timezone },
    currency: i.currency, lines: j(i.lines, []), subtotal: i.subtotal, delivery_fee: i.delivery_fee, tax: i.tax, tax_percent: b.tax_percent, discount: i.discount, total: i.total, total_words: i.total_words,
    paid, due: i.total - paid, payment_status: paid >= i.total ? 'paid' : paid ? 'partial' : 'unpaid', payment_methods: [...new Set(os.map((o) => o.payment_method))] };
}
export function listInvoices(ctx, staff, branch) {
  const bid = staff.branch_id != null ? staff.branch_id : branch ? Number(branch) : null;
  return all(ctx.db, `SELECT id, number, branch_id, table_no, total, currency, created_at, created_by FROM invoices ${bid ? 'WHERE branch_id=' + bid : ''} ORDER BY id DESC LIMIT 100`);
}

// ---------- reports (admin only; revenue = verified-paid orders only) ----------
export function report(ctx, staff, { branch, from, to } = {}) {
  const bid = staff.branch_id != null ? staff.branch_id : branch ? Number(branch) : null;
  if (!bid) bad('Choose a branch for the report.');
  const b = get(ctx.db, 'SELECT * FROM branches WHERE id=?', bid); if (!b) bad('Unknown branch.', 404);
  const today = zoned(ctx.now(), b.timezone).ymd;
  const d1 = /^\d{4}-\d{2}-\d{2}$/.test(from || '') ? from : today, d2 = /^\d{4}-\d{2}-\d{2}$/.test(to || '') ? to : d1;
  const start = zonedToUtc(d1, 0, b.timezone).toISOString(), end = zonedToUtc(addDays(d2, 1), 0, b.timezone).toISOString();
  const os = all(ctx.db, 'SELECT * FROM orders WHERE branch_id=? AND created_at>=? AND created_at<? ORDER BY id DESC', bid, start, end);
  const live = os.filter(isCounted);
  const paid = live.filter((o) => o.payment_status === 'paid'), pend = live.filter((o) => o.payment_status !== 'paid');
  const sum = (a) => a.reduce((x, o) => x + o.total, 0);
  const grp = (key) => { const m = {}; for (const o of paid) { const k = key(o); m[k] = m[k] || { orders: 0, revenue: 0 }; m[k].orders++; m[k].revenue += o.total; } return m; };
  return {
    branch: { id: b.id, name: b.name, currency: b.currency }, from: d1, to: d2,
    total_orders: os.length, counted_orders: live.length, cancelled: os.length - live.length,
    revenue: sum(paid), paid_orders: paid.length, pending_amount: sum(pend), pending_orders: pend.length,
    by_table: grp((o) => o.table_no || '-'), by_channel: grp((o) => o.source === 'qr' ? 'QR dine-in' : o.order_type === 'delivery' ? 'Website delivery' : 'Website pickup'),
    by_method: grp((o) => o.payment_method),
    note: 'Revenue counts only orders whose payment was verified or recorded by an authorised user. Pending payments are listed separately.',
    orders: os.map((o) => ({ id: o.id, order_no: o.order_no, created_at: o.created_at, customer: o.customer_name, phone: o.phone, table: o.table_no, type: o.order_type, source: o.source, status: o.status,
      payment_method: o.payment_method, payment_status: o.payment_status, total: o.total, paid_at: o.paid_at, paid_by: o.paid_by })),
  };
}

// ---------- automatic table invoice: drafted when food is served, sent when the meal is finished ----------
/** Keeps one open (not yet sent) invoice per table per day and refreshes it every time an order of that table is served. */
export function draftTableInvoice(ctx, orderId) {
  const o = getOrder(ctx, orderId);
  if (!o || o.order_type !== 'dine_in' || !o.table_no) return null;
  const b = get(ctx.db, 'SELECT * FROM branches WHERE id=?', o.branch_id);
  const day = zoned(new Date(o.created_at), b.timezone).ymd;
  const from = zonedToUtc(day, 0, b.timezone).toISOString(), to = zonedToUtc(addDays(day, 1), 0, b.timezone).toISOString();
  const os = all(ctx.db, "SELECT * FROM orders WHERE branch_id=? AND order_type='dine_in' AND table_no=? AND created_at>=? AND created_at<? ORDER BY id", b.id, o.table_no, from, to).filter(isCounted);
  const bill = billFrom(ctx, b, os, o.table_no, day);
  const open = get(ctx.db, "SELECT * FROM invoices WHERE branch_id=? AND table_no=? AND day=? AND status='open'", b.id, o.table_no, day);
  if (open) {
    run(ctx.db, 'UPDATE invoices SET order_ids=?, lines=?, subtotal=?, tax=?, total=?, total_words=? WHERE id=?', JSON.stringify(bill.order_ids), JSON.stringify(bill.lines), bill.subtotal, bill.tax, bill.total, bill.total_words, open.id);
    return open.id;
  }
  const ymd = day.replaceAll('-', '');
  const n = get(ctx.db, 'SELECT COUNT(*) n FROM invoices WHERE branch_id=?', b.id).n + 1;
  const r = run(ctx.db, "INSERT INTO invoices(branch_id,number,table_no,order_ids,lines,subtotal,tax,delivery_fee,discount,total,currency,total_words,created_by,created_at,token,status,day) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'open',?)",
    b.id, `INV-${b.code}-${ymd}-${String(n).padStart(4, '0')}`, o.table_no, JSON.stringify(bill.order_ids), JSON.stringify(bill.lines), bill.subtotal, bill.tax, bill.delivery_fee, 0, bill.total, b.currency, bill.total_words, 'system', ctx.now().toISOString(), rid(12), day);
  return Number(r.lastInsertRowid);
}
/** Waiter or admin: the guests have finished. Marks the invoice sent and messages every customer at the table with the link. */
export function finishMeal(ctx, staff, orderId) {
  return tx(ctx.db, () => {
    const o = getOrder(ctx, orderId); if (!o) bad('Order not found.', 404);
    if (staff.branch_id != null && staff.branch_id !== o.branch_id) bad('Not allowed for this branch.', 403);
    if (o.order_type !== 'dine_in') bad('Only dine-in tables have a table bill.', 409);
    if (o.status !== 'served') bad('Serve the food first.', 409);
    const done = all(ctx.db, "SELECT * FROM invoices WHERE status='sent' AND branch_id=? AND table_no=?", o.branch_id, o.table_no).find((i) => j(i.order_ids, []).includes(o.id));
    if (done) return { ok: true, number: done.number, already: true };
    const id = draftTableInvoice(ctx, o.id);
    const inv = get(ctx.db, 'SELECT * FROM invoices WHERE id=?', id);
    if (inv.status === 'sent') return { ok: true, number: inv.number, already: true };
    const ids = j(inv.order_ids, []).map((x) => getOrder(ctx, x));
    if (ids.some((x) => !['served', 'collected'].includes(x.status))) bad('Some orders on this table are not served yet.', 409);
    run(ctx.db, "UPDATE invoices SET status='sent', sent_at=? WHERE id=?", ctx.now().toISOString(), inv.id);
    const base = ctx.publicUrl || '';
    const seen = new Set();
    for (const x of ids) if (!seen.has(x.phone)) { seen.add(x.phone); notifyStatus(ctx, x, 'invoice_ready', { invoice_no: inv.number, invoice_url: `${base}/invoice/${inv.token}`, total: fmtMoney(inv.total, inv.currency) }); }
    audit(ctx, { type: 'staff', id: staff.id, name: staff.name, staff }, 'invoice.send', 'invoice', inv.id, inv.number);
    const first = ids[0], text = [`${b0(ctx, inv.branch_id)} - Bill ${inv.number}`, `Table ${inv.table_no}`, '', ...j(inv.lines, []).map((l) => `${l.qty} x ${l.name} - ${fmtMoney(l.total, inv.currency)}`), '', `Total: ${fmtMoney(inv.total, inv.currency)}`, inv.total_words, 'Thank you for dining with us!'].join('\n');
    return { ok: true, number: inv.number, sent_to: seen.size, share: { phone: first.phone, text } };
  });
}
/** Customer-facing invoice by secret link (no staff data). */
export function publicInvoice(ctx, token) {
  const i = get(ctx.db, "SELECT id, branch_id FROM invoices WHERE token=? AND status='sent'", String(token));
  if (!i) bad('Invoice not found.', 404);
  const v = invoiceView(ctx, { branch_id: null }, i.id);
  const os = j(get(ctx.db, 'SELECT order_ids FROM invoices WHERE id=?', i.id).order_ids, []).map((x) => getOrder(ctx, x));
  v.customer = os[0] ? { name: os[0].customer_name, phone: os[0].phone } : null;
  return v;
}
const b0 = (ctx, id) => get(ctx.db, 'SELECT name FROM branches WHERE id=?', id).name;
