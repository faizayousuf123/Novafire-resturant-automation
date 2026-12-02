// SANDBOX payments only. No card numbers are collected and no real gateway is contacted.
// The flow mirrors a real hosted-checkout integration so it can be swapped for JazzCash / Easypaisa / Stripe later:
//   order -> payment record + hosted pay page -> customer finishes -> gateway sends a SIGNED webhook -> we verify,
//   check amount, process once (idempotent) -> order moves on. Browser redirects are never trusted, only the webhook.
import { all, get, run, getState, setState, tx } from './db.js';
import { rid, hmac, safeEq, HttpError, fmtMoney } from './util.js';
import { onPaymentSuccess, transition, notifyStatus, getOrder, SYSTEM, audit } from './orders.js';

export const MAX_ATTEMPTS = 3;
export const OUTCOMES = {
  success: { type: 'payment.succeeded', label: 'Approve payment' },
  declined: { type: 'payment.failed', reason: 'declined by the bank', label: 'Card declined' },
  insufficient_funds: { type: 'payment.failed', reason: 'insufficient funds', label: 'Insufficient funds' },
  wallet_timeout: { type: 'payment.failed', reason: 'wallet confirmation timed out', label: 'Wallet PIN timed out' },
};
const PROVIDER = { card: 'sandbox-card', jazzcash: 'sandbox-jazzcash', easypaisa: 'sandbox-easypaisa' };

export function createPayment(ctx, order) {
  const ref = `PAY-${rid(5).toUpperCase()}`;
  const now = ctx.now();
  const expires = new Date(now.getTime() + ctx.cfg.paymentExpiryMin * 60000).toISOString();
  run(ctx.db, 'INSERT INTO payments(order_id,method,provider,ref,amount,currency,status,attempts,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,0,?,?,?)',
    order.id, order.payment_method, PROVIDER[order.payment_method] || 'sandbox', ref, order.total, order.currency, 'created', now.toISOString(), now.toISOString(), expires);
  return { ref, pay_url: `/pay/${ref}`, expires_at: expires };
}

export function paymentView(ctx, ref) {
  const p = get(ctx.db, 'SELECT * FROM payments WHERE ref=?', ref);
  if (!p) return null;
  const o = getOrder(ctx, p.order_id);
  const b = get(ctx.db, 'SELECT name FROM branches WHERE id=?', o.branch_id);
  return {
    ref: p.ref, method: p.method, status: p.status, amount: p.amount, currency: p.currency, amount_text: fmtMoney(p.amount, p.currency), order_no: o.order_no, order_status: o.status,
    branch: b.name, expires_at: p.expires_at, attempts_left: Math.max(0, MAX_ATTEMPTS - p.attempts), tracking_token: o.tracking_token, sandbox: true,
    outcomes: Object.entries(OUTCOMES).filter(([k]) => (p.method === 'card' ? k !== 'wallet_timeout' : k !== 'declined')).map(([k, v]) => ({ id: k, label: v.label })),
  };
}

export const signEvent = (cfg, evt) => { const raw = JSON.stringify(evt); return { raw, signature: hmac(cfg.gatewaySecret, raw) }; };

/** The sandbox "gateway": what the hosted pay page calls when the customer presses an outcome button. */
export function gatewaySubmit(ctx, ref, outcome) {
  const p = get(ctx.db, 'SELECT * FROM payments WHERE ref=?', ref);
  if (!p) throw new HttpError(404, 'Payment not found.');
  const spec = OUTCOMES[outcome];
  if (!spec) throw new HttpError(400, 'Unknown sandbox outcome.');
  if (p.status !== 'created') throw new HttpError(409, `This payment is already ${p.status}.`);
  const evt = { id: `evt_${rid(8)}`, type: spec.type, ref: p.ref, amount: p.amount, currency: p.currency, reason: spec.reason || null, txn: `SBX${rid(5).toUpperCase()}`, created: ctx.now().toISOString() };
  const { raw, signature } = signEvent(ctx.cfg, evt);
  return processWebhook(ctx, raw, signature);
}

/** Same function the public POST /api/webhooks/payments route uses. */
export function processWebhook(ctx, raw, signature) {
  if (!signature || !safeEq(hmac(ctx.cfg.gatewaySecret, raw), signature)) throw new HttpError(401, 'Invalid webhook signature.');
  let evt;
  try { evt = JSON.parse(raw); } catch { throw new HttpError(400, 'Malformed webhook body.'); }
  return tx(ctx.db, () => {
    if (!evt.id || getState(ctx.db, `evt:${evt.id}`)) return { ok: true, duplicate: true };
    const p = get(ctx.db, 'SELECT * FROM payments WHERE ref=?', evt.ref);
    if (!p) throw new HttpError(404, 'Unknown payment reference.');
    setState(ctx.db, `evt:${evt.id}`, ctx.now().toISOString());
    if (p.status !== 'created') return { ok: true, ignored: `payment already ${p.status}` };
    if (evt.amount !== p.amount || evt.currency !== p.currency) {
      audit(ctx, null, 'payment.amount_mismatch', 'payment', p.ref, `expected ${p.amount} ${p.currency}, got ${evt.amount} ${evt.currency}`);
      throw new HttpError(400, 'Amount or currency does not match this payment.');
    }
    const now = ctx.now().toISOString();
    if (evt.type === 'payment.succeeded') {
      run(ctx.db, "UPDATE payments SET status='paid', attempts=attempts+1, provider_txn=?, updated_at=? WHERE id=?", evt.txn || null, now, p.id);
      const o = onPaymentSuccess(ctx, p.order_id);
      return { ok: true, status: 'paid', order_status: o.status };
    }
    const attempts = p.attempts + 1;
    const o = getOrder(ctx, p.order_id);
    if (attempts >= MAX_ATTEMPTS) {
      run(ctx.db, "UPDATE payments SET status='failed', attempts=?, updated_at=? WHERE id=?", attempts, now, p.id);
      transition(ctx, o.id, 'cancelled', SYSTEM, { reason: `Payment failed ${MAX_ATTEMPTS} times (${evt.reason || 'declined'})` });
      return { ok: true, status: 'failed', order_status: 'cancelled' };
    }
    run(ctx.db, 'UPDATE payments SET attempts=?, updated_at=? WHERE id=?', attempts, now, p.id);
    notifyStatus(ctx, o, 'payment_failed', { reason: evt.reason || 'declined', pay_url: `${ctx.publicUrl || ''}/pay/${p.ref}`, attempt: attempts });
    return { ok: true, status: 'retry', attempts_left: MAX_ATTEMPTS - attempts, order_status: o.status };
  });
}

/** Unpaid orders are cancelled and their stock released after the payment window. */
export function expirePayments(ctx) {
  const due = all(ctx.db, "SELECT * FROM payments WHERE status='created' AND expires_at<?", ctx.now().toISOString());
  for (const p of due) {
    tx(ctx.db, () => {
      run(ctx.db, "UPDATE payments SET status='expired', updated_at=? WHERE id=?", ctx.now().toISOString(), p.id);
      const o = getOrder(ctx, p.order_id);
      if (o && o.status === 'awaiting_payment') transition(ctx, o.id, 'cancelled', SYSTEM, { reason: 'Payment was not completed in time' });
    });
  }
  return due.length;
}
