// WhatsApp notifications.
//  - wa_messages is the outbox AND the chat log. Orders never wait on it: a message is queued inside the
//    order's own transaction and delivered later by the queue worker, with retries and back-off.
//  - A message is only "delivered"/"read" when the provider says so (status events). "sent" means accepted.
//  - Providers: 'simulator' (default, no account needed) and 'cloud' (official WhatsApp Business Cloud API).
import { all, get, run, getState } from './db.js';
import { rid, hmac, safeEq, j, normPhone, validPhone } from './util.js';
import * as assistant from './assistant.js';

export const TEMPLATES = {
  en: {
    order_received: "Hi {{name}}, we've received your order {{order_no}} ({{total}}). Our team is reviewing it and will confirm shortly.",
    order_scheduled: "Hi {{name}}, your order {{order_no}} is booked for {{when}}. We'll start preparing it closer to the time. Total {{total}}.",
    payment_pending: 'Hi {{name}}, order {{order_no}} is waiting for payment of {{total}}. Please pay within {{minutes}} minutes: {{pay_url}}',
    bank_transfer_pending: 'Hi {{name}}, order {{order_no}} ({{total}}) is reserved. Please send the amount by bank transfer, Easypaisa or JazzCash and submit your transaction ID on your order page within {{minutes}} minutes. We start cooking once we confirm the money arrived.',
    bank_proof_rejected: "We couldn't confirm your payment for order {{order_no}} ({{reason}}). Please check and submit the details again from your order page.",
    invoice_ready: 'Thank you for dining at {{branch}}, {{name}}! Your bill {{invoice_no}} ({{total}}) is ready: {{invoice_url}}',
    payment_received: 'Payment of {{total}} received for order {{order_no}}. Thank you!',
    payment_failed: "Payment for order {{order_no}} didn't go through ({{reason}}). You can try again: {{pay_url}}",
    order_confirmed: 'Hi {{name}}, order {{order_no}} is confirmed ✅ Estimated {{eta_phrase}}. Total {{total}}.',
    order_preparing: 'Your order {{order_no}} is now being prepared 🔥',
    order_ready_delivery: 'Your order {{order_no}} is ready and waiting for our rider.',
    order_ready_pickup: 'Your order {{order_no}} is ready for pickup at {{branch}}.',
    order_dispatched: 'Your order {{order_no}} is on its way 🛵 Rider: {{rider}}. Estimated arrival around {{eta}}.',
    order_delivered: 'Your order {{order_no}} was marked delivered. Enjoy your meal! If anything is wrong, just reply here.',
    order_completed: 'Thanks for visiting {{branch}}! Order {{order_no}} is complete.',
    order_delayed: 'Sorry {{name}}, order {{order_no}} is taking longer than expected. New estimate: {{new_eta}}. Thank you for your patience.',
    order_cancelled: 'Your order {{order_no}} has been cancelled. Reason: {{reason}}.{{refund_note}}',
    order_rejected: "Sorry {{name}}, we couldn't accept order {{order_no}}: {{reason}}",
    reservation_received: 'Hi {{name}}, we got your table request {{ref}} for {{party}} on {{when}} at {{branch}}. We will confirm shortly.',
    reservation_confirmed: 'Hi {{name}}, your table is confirmed ✅ {{ref}}: {{party}} guests, {{when}}, table {{table}} at {{branch}}. See you soon!',
    reservation_rejected: "Sorry {{name}}, we couldn't confirm table request {{ref}}: {{reason}}",
    reservation_cancelled: 'Your table booking {{ref}} ({{when}}) has been cancelled. Reason: {{reason}}.',
  },
  ur: {
    order_received: '{{name}}، آپ کا آرڈر {{order_no}} ({{total}}) موصول ہو گیا ہے۔ ہمارا عملہ اسے جلد کنفرم کرے گا۔',
    order_scheduled: '{{name}}، آپ کا آرڈر {{order_no}} {{when}} کے لیے بُک ہو گیا ہے۔ کل رقم {{total}}۔',
    order_confirmed: '{{name}}، آپ کا آرڈر {{order_no}} کنفرم ہو گیا ہے ✅ متوقع وقت: {{eta_phrase}}۔ کل رقم {{total}}۔',
    order_preparing: 'آپ کا آرڈر {{order_no}} تیار کیا جا رہا ہے 🔥',
    order_ready_delivery: 'آپ کا آرڈر {{order_no}} تیار ہے اور رائیڈر کا انتظار کر رہا ہے۔',
    order_ready_pickup: 'آپ کا آرڈر {{order_no}} تیار ہے۔ براہ کرم {{branch}} سے وصول کر لیں۔',
    order_dispatched: 'آپ کا آرڈر {{order_no}} روانہ ہو گیا ہے 🛵 رائیڈر: {{rider}}۔ متوقع وقت: {{eta}}۔',
    order_delivered: 'آپ کا آرڈر {{order_no}} ڈیلیور ہو گیا ہے۔ نوش فرمائیں! کوئی مسئلہ ہو تو یہیں جواب دیں۔',
    order_delayed: 'معذرت {{name}}، آپ کے آرڈر {{order_no}} میں تاخیر ہو رہی ہے۔ نیا متوقع وقت: {{new_eta}}۔',
    order_cancelled: 'آپ کا آرڈر {{order_no}} منسوخ کر دیا گیا ہے۔ وجہ: {{reason}}۔{{refund_note}}',
    order_rejected: 'معذرت {{name}}، ہم آرڈر {{order_no}} قبول نہیں کر سکے: {{reason}}',
  },
};
export const LANGS = Object.keys(TEMPLATES);

export function render(name, lang, params = {}) {
  const t = (TEMPLATES[lang] && TEMPLATES[lang][name]) || TEMPLATES.en[name];
  if (!t) throw new Error(`Unknown WhatsApp template: ${name}`);
  return t.replace(/\{\{(\w+)\}\}/g, (_, k) => (params[k] == null ? '' : String(params[k])));
}
/** Ordered variable list: this is exactly the order Meta's template placeholders {{1}}, {{2}} ... must follow. */
export const templateVars = (name) => [...new Set([...TEMPLATES.en[name].matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))];

const iso = (ctx) => ctx.now().toISOString();
const publish = (ctx, m) => ctx.bus && ctx.bus.publish([`phone:${m.phone}`, `staff:${m.branch_id}`, 'staff:*'], 'wa', { id: m.id, phone: m.phone, order_id: m.order_id });
export function kick(ctx) {
  if (ctx.autoKick === false) return;
  setImmediate(() => processQueue(ctx).catch((e) => console.error('[wa queue]', e.message)));
}

/** Queue a template message. A repeated dedupe key silently returns null, so the same event never sends twice. */
export function queueTemplate(ctx, { branch, orderId = null, phone, template, params, dedupe = null }) {
  const lang = branch.language || 'en';
  const body = render(template, lang, params);
  const at = iso(ctx);
  const r = run(ctx.db, `INSERT INTO wa_messages(branch_id,order_id,phone,direction,kind,template,params,body,dedupe_key,status,attempts,next_attempt_at,created_at)
    VALUES(?,?,?,'out','template',?,?,?,?,'queued',0,?,?) ON CONFLICT(dedupe_key) DO NOTHING`,
  branch.id, orderId, phone, template, JSON.stringify({ ...params, _lang: lang }), body, dedupe, at, at);
  if (!r.changes) return null;
  const m = get(ctx.db, 'SELECT * FROM wa_messages WHERE id=?', Number(r.lastInsertRowid));
  kick(ctx);
  return m;
}
/** Free-text reply. WhatsApp only allows these inside 24 hours of the customer's last message. */
export function queueSession(ctx, { branchId, orderId = null, phone, body, dedupe = null }) {
  const at = iso(ctx);
  const r = run(ctx.db, `INSERT INTO wa_messages(branch_id,order_id,phone,direction,kind,body,dedupe_key,status,attempts,next_attempt_at,created_at)
    VALUES(?,?,?,'out','session',?,?,'queued',0,?,?) ON CONFLICT(dedupe_key) DO NOTHING`, branchId, orderId, phone, body, dedupe, at, at);
  if (!r.changes) return null;
  kick(ctx);
  return get(ctx.db, 'SELECT * FROM wa_messages WHERE id=?', Number(r.lastInsertRowid));
}

export function windowOpen(ctx, phone) {
  const since = new Date(ctx.now().getTime() - 24 * 3600e3).toISOString();
  return !!get(ctx.db, "SELECT id FROM wa_messages WHERE phone=? AND direction='in' AND created_at>? LIMIT 1", phone, since);
}

// ---------- providers ----------
const simProvider = {
  name: 'simulator',
  async send(ctx, m) {
    if (getState(ctx.db, 'wa_outage') === '1') throw new Error('Simulated WhatsApp outage: provider unreachable');
    if (!validPhone(m.phone)) { const e = new Error('Invalid recipient number'); e.permanent = true; throw e; }
    const id = `sim.${rid(8)}`;
    if (ctx.simReceipts !== false) {
      // The simulator plays the role of Meta's servers: it reports "delivered" back through the same status path a real webhook would use.
      const t = setTimeout(() => { try { applyStatus(ctx, id, 'delivered', { simulated: true }); } catch {} }, ctx.cfg.simReceiptMs);
      t.unref?.();
    }
    return { id };
  },
};
const cloudProvider = {
  name: 'cloud',
  async send(ctx, m) {
    const { wa } = ctx.cfg;
    if (!wa.token || !wa.phoneId) { const e = new Error('WhatsApp Cloud API credentials missing (WA_TOKEN / WA_PHONE_NUMBER_ID)'); e.permanent = true; throw e; }
    const params = j(m.params, {});
    const payload = m.kind === 'session'
      ? { messaging_product: 'whatsapp', to: m.phone, type: 'text', text: { body: m.body } }
      : { messaging_product: 'whatsapp', to: m.phone, type: 'template', template: { name: m.template, language: { code: params._lang || 'en' },
        components: [{ type: 'body', parameters: templateVars(m.template).map((k) => ({ type: 'text', text: String(params[k] ?? '') })) }] } };
    const res = await fetch(`${wa.graphBase}/${wa.apiVersion}/${wa.phoneId}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${wa.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(`Cloud API ${res.status}: ${data?.error?.message || 'request failed'}`); e.permanent = res.status >= 400 && res.status < 500 && res.status !== 429; throw e; }
    const id = data?.messages?.[0]?.id;
    if (!id) throw new Error('Cloud API returned no message id');
    return { id };
  },
};
export const providerFor = (ctx) => (ctx.cfg.waProvider === 'cloud' ? cloudProvider : simProvider);

// ---------- queue worker ----------
async function deliver(ctx, m) {
  const provider = providerFor(ctx);
  const attempts = m.attempts + 1;
  try {
    if (m.kind === 'session' && !windowOpen(ctx, m.phone)) {
      const e = new Error('Outside the 24-hour customer-service window: a template message is required'); e.permanent = true; throw e;
    }
    const { id } = await provider.send(ctx, m);
    run(ctx.db, "UPDATE wa_messages SET status='sent', attempts=?, sent_at=?, provider=?, provider_msg_id=?, last_error=NULL, next_attempt_at=NULL WHERE id=?", attempts, iso(ctx), provider.name, id, m.id);
  } catch (e) {
    if (e.permanent || attempts >= ctx.cfg.waMaxAttempts) {
      run(ctx.db, "UPDATE wa_messages SET status='failed', attempts=?, last_error=?, provider=?, next_attempt_at=NULL WHERE id=?", attempts, e.message, provider.name, m.id);
    } else {
      const wait = ctx.cfg.waRetryBaseMs * 2 ** (attempts - 1);
      run(ctx.db, "UPDATE wa_messages SET status='queued', attempts=?, last_error=?, provider=?, next_attempt_at=? WHERE id=?", attempts, e.message, provider.name, new Date(ctx.now().getTime() + wait).toISOString(), m.id);
    }
  }
  publish(ctx, get(ctx.db, 'SELECT * FROM wa_messages WHERE id=?', m.id));
}
export async function processQueue(ctx) {
  if (ctx.waBusy) return 0;
  ctx.waBusy = true;
  try {
    const due = all(ctx.db, "SELECT * FROM wa_messages WHERE direction='out' AND status='queued' AND next_attempt_at<=? ORDER BY id LIMIT 25", iso(ctx));
    for (const m of due) await deliver(ctx, m);
    return due.length;
  } finally { ctx.waBusy = false; }
}
/** Admin action: put a failed message back in the queue. */
export function retryMessage(ctx, id) {
  const r = run(ctx.db, "UPDATE wa_messages SET status='queued', attempts=0, next_attempt_at=?, last_error=NULL WHERE id=? AND status='failed' AND direction='out'", iso(ctx), id);
  if (r.changes) kick(ctx);
  return r.changes > 0;
}

// ---------- delivery receipts ----------
const RANK = { queued: 0, sent: 1, delivered: 2, read: 3 };
export function applyStatus(ctx, providerId, status, raw = null) {
  const m = get(ctx.db, "SELECT * FROM wa_messages WHERE provider_msg_id=? AND direction='out'", providerId);
  if (!m) return false;
  const at = iso(ctx);
  run(ctx.db, 'INSERT INTO wa_status_events(message_id,status,at,raw) VALUES(?,?,?,?)', m.id, status, at, raw ? JSON.stringify(raw) : null);
  if (status === 'failed') {
    run(ctx.db, "UPDATE wa_messages SET status='failed', last_error=? WHERE id=?", raw?.errors?.[0]?.title || 'Provider reported failure', m.id);
  } else if (RANK[status] > RANK[m.status]) {
    const col = status === 'delivered' ? 'delivered_at' : 'read_at';
    run(ctx.db, `UPDATE wa_messages SET status=?, ${col}=?, delivered_at=COALESCE(delivered_at, ?) WHERE id=?`, status, at, at, m.id);
  } else return false;
  publish(ctx, get(ctx.db, 'SELECT * FROM wa_messages WHERE id=?', m.id));
  return true;
}
/** Simulator only: the customer opened the chat on the demo phone, so delivered messages become read. */
export function markChatRead(ctx, phone) {
  let n = 0;
  for (const m of all(ctx.db, "SELECT provider_msg_id FROM wa_messages WHERE phone=? AND direction='out' AND status IN ('sent','delivered')", phone)) {
    if (m.provider_msg_id && applyStatus(ctx, m.provider_msg_id, 'read', { simulated: true })) n++;
  }
  return n;
}

// ---------- inbound ----------
export async function handleInbound(ctx, { branch, phone, text, providerId = null, name = null }) {
  const at = iso(ctx);
  const r = run(ctx.db, `INSERT INTO wa_messages(branch_id,phone,direction,kind,body,dedupe_key,status,created_at,provider_msg_id,provider)
    VALUES(?,?,'in','session',?,?,'received',?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`,
  branch.id, phone, String(text || '').slice(0, 1000), providerId ? `in:${providerId}` : null, at, providerId, providerFor(ctx).name);
  if (!r.changes) return null; // duplicate webhook delivery
  const inbound = get(ctx.db, 'SELECT * FROM wa_messages WHERE id=?', Number(r.lastInsertRowid));
  publish(ctx, inbound);
  const ans = await assistant.reply(ctx, { branch, text, phone, sessionId: `wa:${phone}`, channel: 'whatsapp', name });
  queueSession(ctx, { branchId: branch.id, phone, body: ans.text });
  return { inbound, reply: ans };
}

// ---------- Cloud API webhook ----------
export function verifyChallenge(cfg, q) {
  const tok = cfg.wa.verifyToken;
  return q['hub.mode'] === 'subscribe' && tok && safeEq(q['hub.verify_token'] || '', tok) ? String(q['hub.challenge'] || '') : null;
}
export function verifySignature(cfg, raw, header) {
  if (!cfg.wa.appSecret || !header) return false;
  return safeEq(String(header), `sha256=${hmac(cfg.wa.appSecret, raw)}`);
}
export async function handleCloudWebhook(ctx, payload) {
  let statuses = 0, inbound = 0;
  for (const e of payload.entry || []) for (const ch of e.changes || []) {
    const v = ch.value || {};
    for (const s of v.statuses || []) { if (applyStatus(ctx, s.id, s.status, s)) statuses++; }
    const shown = normPhone(v.metadata?.display_phone_number || '');
    const branch = get(ctx.db, 'SELECT * FROM branches WHERE wa_number=? AND active=1', shown) || get(ctx.db, 'SELECT * FROM branches WHERE active=1 ORDER BY id LIMIT 1');
    for (const msg of v.messages || []) {
      if (msg.type !== 'text') continue;
      const done = await handleInbound(ctx, { branch, phone: normPhone(msg.from), text: msg.text?.body, providerId: msg.id });
      if (done) inbound++;
    }
  }
  return { statuses, inbound };
}
