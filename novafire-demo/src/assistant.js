// Customer assistant. Every fact comes from the database through read-only lookups (menu, hours, delivery, order status).
// It cannot change prices, stock or orders. Complaints, refunds, cancellations and anything it cannot answer become support tickets.
// Default engine is rule-based (no key needed). If ANTHROPIC_API_KEY is set, an LLM drives the same read-only tools.
import { all, get, run } from './db.js';
import { fmtMoney, j, fmtLocal, nowIso } from './util.js';
import { branchStatus, hoursSentence, describeInstant } from './hours.js';
import { zonesFor, deliveryMode } from './delivery.js';

const ORDER_NO = /\b([A-Z]{3}-\d{4}-\d{3})\b/i;

// ---------- read-only tools ----------
export function toolMenu(ctx, branch) {
  return all(ctx.db, `SELECT c.name AS category, mi.name, mi.description, COALESCE(bm.price, mi.base_price) AS price, bm.available, bm.stock
    FROM menu_items mi JOIN menu_categories c ON c.id=mi.category_id JOIN branch_menu bm ON bm.item_id=mi.id AND bm.branch_id=?
    WHERE mi.active=1 ORDER BY c.sort, mi.sort`, branch.id)
    .map((r) => ({ ...r, price_text: fmtMoney(r.price, branch.currency), in_stock: !!r.available && r.stock !== 0 }));
}
export function toolHours(ctx, branch) {
  const st = branchStatus(ctx.db, branch, ctx.now());
  return { open_now: st.open, weekly: hoursSentence(ctx.db, branch), timezone: branch.timezone, next_open: st.open ? null : st.nextOpenLabel, closes: st.open ? st.closesLabel || null : null, note: st.note || null };
}
export function toolDelivery(ctx, branch) {
  const mode = deliveryMode(branch);
  return { mode, zones: zonesFor(ctx.db, branch).map((z) => ({ name: z.name, radius_km: z.radius_km, fee: fmtMoney(z.fee, branch.currency), minimum_order: fmtMoney(z.min_order, branch.currency), free_over: z.free_over != null ? fmtMoney(z.free_over, branch.currency) : null, eta_minutes: z.eta_minutes })) };
}
export function toolPayments(branch) { return j(branch.settings, {}).payment_methods || ['cod']; }

const STATUS_TEXT = {
  pending_review: 'is being reviewed by our team', awaiting_payment: 'is waiting for payment', confirmed: 'is confirmed and waiting for the kitchen',
  preparing: 'is being prepared', ready: 'is ready', dispatched: 'is out for delivery', delivered: 'was marked delivered', collected: 'was collected',
  served: 'was served', cancelled: 'was cancelled', rejected: 'could not be accepted',
};
/** Order lookup is verified: WhatsApp checks the sender's number; the web chat needs the last 4 digits of the phone on the order. */
export function toolOrderStatus(ctx, branch, orderNo, { phone = null, last4 = null } = {}) {
  const o = get(ctx.db, 'SELECT * FROM orders WHERE order_no=? COLLATE NOCASE', orderNo);
  const verified = o && ((phone && o.phone === phone) || (last4 && o.phone.endsWith(String(last4))));
  if (!o || !verified) return { found: false };
  const tz = (get(ctx.db, 'SELECT timezone FROM branches WHERE id=?', o.branch_id) || {}).timezone || branch.timezone;
  const rider = o.rider_id && o.status === 'dispatched' ? (get(ctx.db, 'SELECT name FROM staff WHERE id=?', o.rider_id) || {}).name : null;
  return { found: true, order_no: o.order_no, status: o.status, status_text: STATUS_TEXT[o.status] || o.status, scheduled_for: o.scheduled_for, eta: o.eta_at ? fmtLocal(new Date(o.eta_at), tz) : null, is_late: !!o.is_late, rider, reason: o.reject_reason || o.cancel_reason || null, total: fmtMoney(o.total, o.currency), id: o.id };
}
export function toolTicket(ctx, branch, { kind, message, phone = null, name = null, orderId = null, source = 'assistant' }) {
  const r = run(ctx.db, 'INSERT INTO support_tickets(branch_id,order_id,phone,name,kind,message,source,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    branch.id, orderId, phone, name, kind, String(message).slice(0, 1000), source, 'open', ctx.now().toISOString());
  const id = Number(r.lastInsertRowid);
  ctx.bus && ctx.bus.publish([`staff:${branch.id}`, 'staff:*'], 'ticket', { id, kind });
  return { ticket_id: id };
}

// ---------- rule engine ----------
const has = (t, re) => re.test(t);
function matchItems(menu, t) {
  const toks = new Set(t.toLowerCase().match(/[a-z]{4,}/g) || []);
  const stop = new Set(['plate', 'with', 'giant', 'classic', 'double']);
  const scored = menu.map((m) => ({ m, s: (m.name.toLowerCase().match(/[a-z]{4,}/g) || []).filter((w) => !stop.has(w) && toks.has(w)).length })).filter((x) => x.s > 0);
  const best = Math.max(0, ...scored.map((x) => x.s));
  // one shared word (e.g. "cheese") is only a match when the customer is clearly asking about an item
  if (best < 2 && !/\b(price|cost|how much|have|got|available|serve)\b/.test(t.toLowerCase())) return [];
  return scored.filter((x) => x.s === best).map((x) => x.m).slice(0, 4);
}
const closedNote = (h) => (h.open_now ? '' : `\n\nWe're closed right now${h.next_open ? ` and open again ${h.next_open}` : ''}.`);

function rules(ctx, { branch, text, phone, channel, name }) {
  const t = String(text || '').trim();
  const low = t.toLowerCase();
  const orderNo = (t.match(ORDER_NO) || [])[1];
  const last4 = (t.replace(ORDER_NO, '').match(/\b(\d{4})\b/) || [])[1];
  const ticket = (kind, order) => toolTicket(ctx, branch, { kind, message: t, phone, name, orderId: order ? order.id : null, source: channel });
  const linked = orderNo ? get(ctx.db, 'SELECT id FROM orders WHERE order_no=? COLLATE NOCASE', orderNo) : null;

  if (!t) return { text: 'Hi! Ask me about our menu, opening hours, delivery areas, payments or an order status.', intent: 'empty' };

  if (has(low, /refund|money back|charged twice|double charged|complain|complaint|food poison|got sick|rude|wrong order|missing item|cold food|damaged|never arrived|did not arrive|didn't arrive/)) {
    const kind = has(low, /refund|money back|charged/) ? 'refund' : 'complaint';
    const tk = ticket(kind, linked);
    return { text: `I'm sorry about that. I can't issue refunds or make decisions on complaints myself, so I've passed this to our team as ticket #${tk.ticket_id}${orderNo ? ` for order ${orderNo.toUpperCase()}` : ''}. A staff member will follow up with you.${orderNo ? '' : ' If you share your order number it helps them find it faster.'}`, intent: kind, escalated: true, ticket: tk.ticket_id };
  }
  if (orderNo || has(low, /where('?s| is) my (order|food)|order status|track(ing)? (my )?order|how long/)) {
    if (!orderNo) return { text: 'Sure. Please send your order number (it looks like KHI-1202-001).' + (channel === 'whatsapp' ? '' : ' Add the last 4 digits of the phone number you ordered with.'), intent: 'order_status' };
    if (has(low, /cancel/)) { /* falls through to cancellation below */ } else {
      const s = toolOrderStatus(ctx, branch, orderNo, channel === 'whatsapp' ? { phone } : { last4 });
      if (!s.found) return { text: channel === 'whatsapp' ? `I couldn't find order ${orderNo.toUpperCase()} for this number.` : `I couldn't match ${orderNo.toUpperCase()}. Please send the order number together with the last 4 digits of your phone number, for example "${orderNo.toUpperCase()} 4567".`, intent: 'order_status' };
      let out = `Order ${s.order_no} ${s.status_text}.`;
      if (['confirmed', 'preparing', 'ready'].includes(s.status) && s.eta) out += ` Estimated around ${s.eta}.`;
      if (s.status === 'dispatched') out += ` Rider: ${s.rider || 'on the way'}${s.eta ? `, estimated around ${s.eta}` : ''}.`;
      if (s.is_late && !['delivered', 'cancelled', 'rejected', 'collected', 'served'].includes(s.status)) out += " It's running later than first estimated. Our team can see this, but I can't promise a new time.";
      if (s.reason) out += ` Reason: ${s.reason}.`;
      return { text: out, intent: 'order_status' };
    }
  }
  if (has(low, /cancel/)) {
    const tk = ticket('cancellation_request', linked);
    return { text: `Orders can be cancelled before the kitchen starts preparing them. I can't cancel for you, so I've asked our team (ticket #${tk.ticket_id}). If you still have your tracking link, the Cancel button there is the fastest way.`, intent: 'cancellation', escalated: true, ticket: tk.ticket_id };
  }
  if (has(low, /\b(open|close|closing|hours|timing|opening|time)\b|when do you/)) {
    const h = toolHours(ctx, branch);
    return { text: `${h.open_now ? `We're open now${h.closes ? ` until ${h.closes}` : ''}.` : `We're closed right now${h.next_open ? ` and open again ${h.next_open}` : ''}.`}\nHours (${branch.timezone}): ${h.weekly}.${h.note ? `\nNote: ${h.note}` : ''}`, intent: 'hours' };
  }
  if (has(low, /deliver|delivery|area|areas|fee|minimum|coverage|do you (come|reach)/)) {
    const d = toolDelivery(ctx, branch);
    const asked = d.zones.find((z) => low.includes(z.name.toLowerCase()));
    if (asked) return { text: `Yes, we deliver to ${asked.name}: fee ${asked.fee}, minimum order ${asked.minimum_order}${asked.free_over ? `, free delivery over ${asked.free_over}` : ''}, usually about ${asked.eta_minutes} minutes once dispatched.`, intent: 'delivery' };
    if (d.mode === 'radius') return { text: 'We deliver by distance from the branch:\n' + d.zones.map((z) => `• ${z.name}: fee ${z.fee}, minimum ${z.minimum_order}`).join('\n'), intent: 'delivery' };
    return { text: `We deliver to: ${d.zones.map((z) => z.name).join(', ')}.\n` + d.zones.map((z) => `• ${z.name}: fee ${z.fee}, minimum ${z.minimum_order}`).join('\n'), intent: 'delivery' };
  }
  if (has(low, /pay|jazzcash|jazz cash|easypaisa|easy paisa|card|cash|cod/)) {
    const m = toolPayments(branch).map((x) => ({ cod: 'cash on delivery / at the branch', card: 'card', jazzcash: 'JazzCash', easypaisa: 'Easypaisa' }[x] || x));
    return { text: `At this branch you can pay by: ${m.join(', ')}. (This is a demo system, so online payments run in a sandbox and no real money moves.)`, intent: 'payments' };
  }
  const menu = toolMenu(ctx, branch);
  const cat = menu.find((m) => low.includes(m.category.toLowerCase().replace(/s$/, '')));
  const items = matchItems(menu, t);
  if (items.length && !has(low, /\bmenu\b/)) {
    return { text: items.map((m) => `${m.name}: ${m.price_text}. ${m.description}.${m.in_stock ? '' : ' Currently unavailable.'}`).join('\n'), intent: 'menu_item' };
  }
  if (has(low, /menu|price|cost|how much|steak|burger|pizza|sweet|dessert|eat|food|hungry|recommend/)) {
    const list = cat ? menu.filter((m) => m.category === cat.category) : menu;
    return { text: (cat ? `${cat.category}:\n` : 'Our menu:\n') + list.map((m) => `• ${m.name}: ${m.price_text}${m.in_stock ? '' : ' (unavailable now)'}`).join('\n') + closedNote(toolHours(ctx, branch)), intent: 'menu' };
  }
  const faqs = all(ctx.db, 'SELECT * FROM faq WHERE branch_id IS NULL OR branch_id=?', branch.id);
  const f = faqs.find((x) => x.keywords.split(/\s+/).some((k) => k && low.includes(k.toLowerCase())));
  if (f) return { text: f.answer, intent: 'faq' };
  if (has(low, /^(hi|hello|hey|salam|assalam|aoa)\b/)) {
    return { text: `Hi! Welcome to ${branch.name}. I can help with the menu, opening hours, delivery areas, payments and order status.${closedNote(toolHours(ctx, branch))}`, intent: 'greeting' };
  }
  if (has(low, /order|buy|want|book|reserve|table/)) {
    return { text: `You can place an order on our website, where you'll see live availability and prices.${closedNote(toolHours(ctx, branch))}\nI can answer questions about the menu, delivery or an existing order.`, intent: 'order' };
  }
  const tk = ticket('question', null);
  return { text: `I don't have a reliable answer for that, so I've passed your question to our team (ticket #${tk.ticket_id}). They'll reply as soon as they can.`, intent: 'unknown', escalated: true, ticket: tk.ticket_id };
}

// ---------- optional LLM engine (same read-only tools) ----------
const TOOLS = [
  { name: 'get_menu', description: 'Current menu with prices and availability for this branch.', input_schema: { type: 'object', properties: {} } },
  { name: 'get_hours', description: 'Opening hours and whether the branch is open now.', input_schema: { type: 'object', properties: {} } },
  { name: 'get_delivery', description: 'Delivery areas/radius, fees and minimum orders.', input_schema: { type: 'object', properties: {} } },
  { name: 'get_payment_methods', description: 'Payment methods accepted at this branch.', input_schema: { type: 'object', properties: {} } },
  { name: 'get_order_status', description: 'Status of one order. Requires the order number and the last 4 digits of the customer phone (not needed on WhatsApp).', input_schema: { type: 'object', properties: { order_no: { type: 'string' }, last4: { type: 'string' } }, required: ['order_no'] } },
  { name: 'escalate_to_staff', description: 'Create a support ticket for a complaint, refund request, cancellation request or any question you cannot answer from tool data.', input_schema: { type: 'object', properties: { kind: { type: 'string', enum: ['complaint', 'refund', 'cancellation_request', 'question'] }, summary: { type: 'string' } }, required: ['kind', 'summary'] } },
];
async function llm(ctx, input) {
  const { branch, text, phone, channel, name } = input;
  const a = ctx.cfg.assistant;
  const system = `You are the customer assistant for ${branch.name}. Use ONLY the tools for facts. Never invent prices, policies, hours or order details. You cannot change prices, stock or orders and cannot issue refunds: for complaints, refunds, cancellations or anything you cannot verify, call escalate_to_staff and tell the customer a team member will follow up. Never say an order is delivered unless the tool status says so. Keep answers short and friendly. Currency: ${branch.currency}.`;
  const messages = [{ role: 'user', content: String(text).slice(0, 1000) }];
  let escalated = false, ticket = null;
  for (let step = 0; step < 5; step++) {
    const res = await fetch(`${a.baseUrl}/v1/messages`, {
      method: 'POST', headers: { 'x-api-key': a.key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: a.model, max_tokens: 500, system, tools: TOOLS, messages }), signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`LLM ${res.status}`);
    const data = await res.json();
    const uses = (data.content || []).filter((b) => b.type === 'tool_use');
    if (!uses.length || data.stop_reason !== 'tool_use') {
      const out = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      return { text: out || "Sorry, I couldn't answer that.", intent: 'llm', escalated, ticket };
    }
    messages.push({ role: 'assistant', content: data.content });
    const results = uses.map((u) => {
      let out;
      if (u.name === 'get_menu') out = toolMenu(ctx, branch);
      else if (u.name === 'get_hours') out = toolHours(ctx, branch);
      else if (u.name === 'get_delivery') out = toolDelivery(ctx, branch);
      else if (u.name === 'get_payment_methods') out = toolPayments(branch);
      else if (u.name === 'get_order_status') out = toolOrderStatus(ctx, branch, String(u.input.order_no || ''), channel === 'whatsapp' ? { phone } : { last4: u.input.last4 });
      else if (u.name === 'escalate_to_staff') { const o = ORDER_NO.exec(text); const lk = o ? get(ctx.db, 'SELECT id FROM orders WHERE order_no=? COLLATE NOCASE', o[1]) : null; out = toolTicket(ctx, branch, { kind: u.input.kind, message: `${u.input.summary}\n---\n${text}`, phone, name, orderId: lk && lk.id, source: channel }); escalated = true; ticket = out.ticket_id; }
      else out = { error: 'unknown tool' };
      return { type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out) };
    });
    messages.push({ role: 'user', content: results });
  }
  return { text: "Sorry, I couldn't finish that. I've asked our team to help.", intent: 'llm' };
}

export async function reply(ctx, input) {
  const { branch, text, sessionId = null } = input;
  let out;
  if (ctx.cfg.assistant.mode === 'llm') {
    try { out = await llm(ctx, input); } catch (e) { out = rules(ctx, input); out.llm_error = e.message; }
  } else out = rules(ctx, input);
  const at = nowIso();
  run(ctx.db, 'INSERT INTO assistant_log(session_id,branch_id,role,content,intent,at) VALUES(?,?,?,?,?,?)', sessionId, branch.id, 'user', String(text || '').slice(0, 1000), null, at);
  run(ctx.db, 'INSERT INTO assistant_log(session_id,branch_id,role,content,intent,at) VALUES(?,?,?,?,?,?)', sessionId, branch.id, 'assistant', out.text, out.intent, at);
  return out;
}
