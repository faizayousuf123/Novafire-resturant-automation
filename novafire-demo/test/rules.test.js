import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot, order, templates } from './helpers.js';
import { tick } from '../src/jobs.js';

test('unavailable and sold-out products are rejected (and saved); stock is held and released', async () => {
  const t = await boot();
  try {
    const admin = await t.login('manager@novafire.demo');
    // Mixed grill is switched off at the London branch (radius mode, needs location)
    const lon = await t.api('POST', '/api/orders', order({ branch: 'LON', phone: '07700900123', area: undefined, lat: 51.525, lng: -0.078, address: '1 Test St, London', payment_method: 'card', items: [{ item: 'mixed-grill-skewers', qty: 1 }] }));
    assert.equal(lon.status, 422); assert.match(lon.body.error, /not available/i);
    // Ribeye has 12 in stock at Karachi
    const tooMany = await t.api('POST', '/api/orders', order({ items: [{ item: 'ribeye-plate', qty: 13 }] }));
    assert.equal(tooMany.status, 422); assert.match(tooMany.body.error, /only 12 left/i);
    const stock = () => t.q1("SELECT stock FROM branch_menu WHERE branch_id=1 AND item_id=(SELECT id FROM menu_items WHERE slug='ribeye-plate')").stock;
    const ok = await t.api('POST', '/api/orders', order({ items: [{ item: 'ribeye-plate', qty: 5 }] }));
    assert.equal(ok.status, 201); assert.equal(stock(), 7);
    const cancel = await t.api('POST', `/api/track/${ok.body.tracking_token}/cancel`, { reason: 'Changed my mind' });
    assert.equal(cancel.status, 200); assert.equal(stock(), 12, 'stock released on cancel');
    // admin switches an item off -> next order refused
    const pizza = t.q1("SELECT id FROM menu_items WHERE slug='supreme-veggie'").id;
    await t.api('PATCH', `/api/admin/menu/1/${pizza}`, { available: false }, admin);
    assert.equal((await t.api('POST', '/api/orders', order({ items: [{ item: 'supreme-veggie', qty: 1 }] }))).status, 422);
    const m = (await t.api('GET', '/api/branches/KHI/menu')).body;
    assert.equal(m.categories.find((c) => c.slug === 'pizza').items.find((i) => i.slug === 'supreme-veggie').available, false);
    // low stock alert shows on the dashboard
    const dash = (await t.api('GET', '/api/admin/dashboard?branch=KHI', undefined, admin)).body[0];
    assert.ok(dash.attention.some((a) => a.kind === 'stock' && /Heart Pepperoni.*low/.test(a.text)));
  } finally { await t.close(); }
});

test('delivery coverage: named areas, minimum order, free delivery, radius rings and per-branch currency', async () => {
  const t = await boot();
  try {
    const out = await t.api('POST', '/api/orders', order({ area: 'Gulshan' }));
    assert.equal(out.status, 422); assert.match(out.body.error, /do not deliver to "Gulshan"/);
    const small = await t.api('POST', '/api/orders', order({ items: [{ item: 'molten-lava-strawberry', qty: 1 }] }));
    assert.equal(small.status, 422); assert.match(small.body.error, /minimum.*PKR 1,000/);
    const ok = await t.api('POST', '/api/orders', order({ items: [{ item: 'meat-stack-smash', qty: 1 }] }));
    assert.equal(ok.status, 201);
    assert.equal(t.q1('SELECT delivery_fee f, total FROM orders WHERE order_no=?', ok.body.order_no).f, 10000);
    const free = await t.api('POST', '/api/orders', order({ items: [{ item: 'meat-stack-smash', qty: 2 }] }));
    assert.equal(t.q1('SELECT delivery_fee f FROM orders WHERE order_no=?', free.body.order_no).f, 0, 'free over threshold');
    // London radius mode
    const near = await t.api('POST', '/api/orders', order({ branch: 'LON', phone: '07700900111', area: undefined, lat: 51.525, lng: -0.078, address: '2 Near Rd', payment_method: 'card', items: [{ item: 'cheddar-double-hold', qty: 2 }] }));
    assert.equal(near.status, 201, JSON.stringify(near.body));
    const row = t.q1('SELECT currency, tax, total, delivery_fee FROM orders WHERE order_no=?', near.body.order_no);
    assert.equal(row.currency, 'GBP'); assert.equal(row.tax, Math.round((1900 * 20) / 100));
    const far = await t.api('POST', '/api/orders', order({ branch: 'LON', phone: '07700900112', area: undefined, lat: 51.7, lng: -0.3, address: '3 Far Rd', payment_method: 'card', items: [{ item: 'cheddar-double-hold', qty: 2 }] }));
    assert.equal(far.status, 422); assert.match(far.body.error, /km away/);
    const noloc = await t.api('POST', '/api/orders', order({ branch: 'LON', phone: '07700900113', area: undefined, address: '4 Far Rd, London', payment_method: 'card', items: [{ item: 'cheddar-double-hold', qty: 2 }] }));
    assert.equal(noloc.status, 422); assert.match(noloc.body.error, /share your location/i);
    // Dubai prices in AED
    const dxb = (await t.api('GET', '/api/branches/DXB/menu')).body;
    assert.equal(dxb.branch.currency, 'AED'); assert.equal(dxb.categories[1].items[0].price, 3800);
  } finally { await t.close(); }
});

test('invalid input is refused without saving; duplicates are caught by key and by fingerprint', async () => {
  const t = await boot();
  try {
    const before = t.q1('SELECT COUNT(*) n FROM orders').n;
    for (const bad of [order({ phone: '12' }), order({ name: '' }), order({ items: [] }), order({ items: [{ item: 'meat-stack-smash', qty: 0 }] }), order({ order_type: 'teleport' }), order({ address: '' }), order({ payment_method: 'bitcoin' }), order({ items: [{ item: 'nope', qty: 1 }] })]) {
      assert.equal((await t.api('POST', '/api/orders', bad)).status, 400);
    }
    assert.equal(t.q1('SELECT COUNT(*) n FROM orders').n, before);
    const key = 'idem-key-12345678';
    const o = order();
    const [a, b] = await Promise.all([t.api('POST', '/api/orders', { ...o, idempotency_key: key }), t.api('POST', '/api/orders', { ...o, idempotency_key: key })]);
    assert.equal(a.body.order_no, b.body.order_no);
    assert.equal(t.q1('SELECT COUNT(*) n FROM orders').n, before + 1);
    // same customer/items again within a minute (double click without key) is a duplicate...
    const dup = await t.api('POST', '/api/orders', { ...o });
    assert.equal(dup.body.duplicate, true); assert.equal(dup.body.order_no, a.body.order_no);
    // ...but is allowed after the guard window
    t.advance(2 * 60000);
    const again = await t.api('POST', '/api/orders', { ...o });
    assert.notEqual(again.body.order_no, a.body.order_no);
    await t.tickWa();
    assert.equal(t.q1("SELECT COUNT(*) n FROM wa_messages WHERE order_id=(SELECT id FROM orders WHERE order_no=?) AND template='order_confirmed'", a.body.order_no).n, 1, 'one confirmation only');
    assert.equal((await t.api('POST', '/api/orders', 'not json at all')).status, 400);
  } finally { await t.close(); }
});

test('WhatsApp outage: orders still save, messages retry with back-off, then send; permanent failure is surfaced and retryable', async () => {
  const t = await boot({ cfg: { waMaxAttempts: 3 } });
  try {
    const admin = await t.login('manager@novafire.demo');
    assert.equal((await t.api('POST', '/api/admin/sim/outage', { on: true }, admin)).body.outage, true);
    const r = await t.api('POST', '/api/orders', order());
    assert.equal(r.status, 201); assert.equal(r.body.status, 'confirmed', 'order unaffected by WhatsApp being down');
    await t.tickWa();
    let m = t.q1("SELECT status, attempts, last_error FROM wa_messages WHERE template='order_confirmed'");
    assert.equal(m.status, 'queued'); assert.equal(m.attempts, 1); assert.match(m.last_error, /outage/i);
    await t.tickWa(); // too early: back-off not elapsed
    assert.equal(t.q1("SELECT attempts a FROM wa_messages WHERE template='order_confirmed'").a, 1);
    t.advance(1500); await t.tickWa();
    t.advance(2500); await t.tickWa();
    m = t.q1("SELECT status, attempts FROM wa_messages WHERE template='order_confirmed'");
    assert.equal(m.status, 'failed'); assert.equal(m.attempts, 3);
    const dash = (await t.api('GET', '/api/admin/dashboard?branch=KHI', undefined, admin)).body[0];
    assert.ok(dash.attention.some((a) => a.kind === 'whatsapp'));
    await t.api('POST', '/api/admin/sim/outage', { on: false }, admin);
    const list = (await t.api('GET', '/api/admin/notifications?status=failed', undefined, admin)).body.messages;
    assert.equal(list.length, 1);
    assert.equal((await t.api('POST', `/api/admin/notifications/${list[0].id}/retry`, {}, admin)).status, 200);
    await t.tickWa();
    assert.equal(t.q1("SELECT status FROM wa_messages WHERE template='order_confirmed'").status, 'sent');
  } finally { await t.close(); }
});

test('receipts only come from provider status events and never go backwards', async () => {
  const t = await boot();
  try {
    const { applyStatus, markChatRead } = await import('../src/notifications.js');
    const r = await t.api('POST', '/api/orders', order());
    await t.tickWa();
    const m = t.q1("SELECT * FROM wa_messages WHERE template='order_confirmed'");
    assert.equal(m.status, 'sent'); assert.equal(m.delivered_at, null);
    assert.ok(applyStatus(t.ctx, m.provider_msg_id, 'delivered'));
    assert.equal(applyStatus(t.ctx, m.provider_msg_id, 'sent'), false);
    assert.equal(markChatRead(t.ctx, m.phone), 1);
    const f = t.q1('SELECT status, delivered_at, read_at FROM wa_messages WHERE id=?', m.id);
    assert.equal(f.status, 'read'); assert.ok(f.delivered_at && f.read_at);
    assert.equal(applyStatus(t.ctx, m.provider_msg_id, 'delivered'), false, 'no downgrade');
    assert.equal(t.q("SELECT * FROM wa_status_events WHERE message_id=?", m.id).length, 4);
    assert.ok(r.body.order_no);
  } finally { await t.close(); }
});

test('sandbox payments: success, declines then cancel, bad signature, amount mismatch, replay and expiry', async () => {
  const t = await boot();
  try {
    const { signEvent } = await import('../src/payments.js');
    const place = (method, extra = {}) => t.api('POST', '/api/orders', order({ payment_method: method, ...extra }));
    const jc = await place('jazzcash');
    assert.equal(jc.body.status, 'awaiting_payment'); assert.ok(jc.body.payment.pay_url);
    await t.tickWa();
    assert.deepEqual(templates(t, jc.body.order_no), ['payment_pending']);
    const view = (await t.api('GET', `/api${jc.body.payment.pay_url.replace('/pay/', '/pay/')}`)).body;
    assert.equal(view.sandbox, true); assert.equal(view.method, 'jazzcash');
    // forged webhook
    const evt = { id: 'evt_forged1', type: 'payment.succeeded', ref: view.ref, amount: view.amount, currency: view.currency };
    const raw = JSON.stringify(evt);
    const forged = await fetch(`${t.base}/api/webhooks/payments`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sandbox-Signature': 'deadbeef' }, body: raw });
    assert.equal(forged.status, 401);
    assert.equal(t.q1('SELECT status FROM orders WHERE order_no=?', jc.body.order_no).status, 'awaiting_payment');
    // wrong amount, correctly signed
    const wrong = signEvent(t.ctx.cfg, { ...evt, id: 'evt_wrong1', amount: 100 });
    const w = await fetch(`${t.base}/api/webhooks/payments`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sandbox-Signature': wrong.signature }, body: wrong.raw });
    assert.equal(w.status, 400);
    assert.equal(t.q1('SELECT status FROM payments WHERE ref=?', view.ref).status, 'created');
    // real success
    const ok = await t.api('POST', `/api/pay/${view.ref}/submit`, { outcome: 'success' });
    assert.equal(ok.body.order_status, 'confirmed');
    const row = t.q1('SELECT status, payment_status FROM orders WHERE order_no=?', jc.body.order_no);
    assert.deepEqual({ ...row }, { status: 'confirmed', payment_status: 'paid' });
    await t.tickWa();
    assert.deepEqual(templates(t, jc.body.order_no), ['payment_pending', 'payment_received', 'order_confirmed']);
    // replaying a genuine signed event does nothing twice
    const good = signEvent(t.ctx.cfg, { id: 'evt_replay1', type: 'payment.succeeded', ref: view.ref, amount: view.amount, currency: view.currency });
    const hdr = { 'Content-Type': 'application/json', 'X-Sandbox-Signature': good.signature };
    await fetch(`${t.base}/api/webhooks/payments`, { method: 'POST', headers: hdr, body: good.raw });
    const rep = await (await fetch(`${t.base}/api/webhooks/payments`, { method: 'POST', headers: hdr, body: good.raw })).json();
    assert.equal(rep.duplicate, true);
    assert.equal((await t.api('POST', `/api/pay/${view.ref}/submit`, { outcome: 'success' })).status, 409, 'already paid');

    // three declines cancel the order and free stock
    const card = await place('card');
    const ref = card.body.payment.ref;
    let r1 = await t.api('POST', `/api/pay/${ref}/submit`, { outcome: 'declined' });
    assert.equal(r1.body.status, 'retry'); assert.equal(r1.body.attempts_left, 2);
    await t.api('POST', `/api/pay/${ref}/submit`, { outcome: 'insufficient_funds' });
    const r3 = await t.api('POST', `/api/pay/${ref}/submit`, { outcome: 'declined' });
    assert.equal(r3.body.order_status, 'cancelled');
    await t.tickWa();
    assert.ok(templates(t, card.body.order_no).includes('payment_failed') && templates(t, card.body.order_no).includes('order_cancelled'));

    // expiry
    const slow = await place('easypaisa');
    t.advance(16 * 60000);
    await tick(t.ctx);
    assert.equal(t.q1('SELECT status FROM orders WHERE order_no=?', slow.body.order_no).status, 'cancelled');
    assert.equal(t.q1('SELECT status FROM payments WHERE order_id=(SELECT id FROM orders WHERE order_no=?)', slow.body.order_no).status, 'expired');
    // method not offered at this branch
    assert.equal((await t.api('POST', '/api/orders', order({ branch: 'LON', payment_method: 'jazzcash', phone: '07700900999', area: undefined, lat: 51.525, lng: -0.078, address: '5 Rd' }))).status, 400);
  } finally { await t.close(); }
});

test('refund on cancel after online payment (sandbox), and cancellation rules', async () => {
  const t = await boot();
  try {
    const chef = await t.login('chef@novafire.demo'), admin = await t.login('manager@novafire.demo');
    const p = await t.api('POST', '/api/orders', order({ payment_method: 'card' }));
    await t.api('POST', `/api/pay/${p.body.payment.ref}/submit`, { outcome: 'success' });
    const id = t.q1('SELECT id FROM orders WHERE order_no=?', p.body.order_no).id;
    await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'preparing' }, chef);
    const late = await t.api('POST', `/api/track/${p.body.tracking_token}/cancel`, { reason: 'x' });
    assert.equal(late.status, 409, 'customer cannot cancel once cooking started');
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'cancelled', reason: 'Out of something' }, chef)).status, 403, 'kitchen cannot cancel a cooking order');
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'cancelled' }, admin)).status, 400, 'reason required');
    const done = await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'cancelled', reason: 'Kitchen equipment failure' }, admin);
    assert.equal(done.status, 200); assert.equal(done.body.payment_status, 'refunded');
    await t.tickWa();
    const msg = t.q1("SELECT body FROM wa_messages WHERE template='order_cancelled' AND order_id=?", id).body;
    assert.match(msg, /refunded \(sandbox demo/);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'preparing' }, chef)).status, 409, 'final states are final');
  } finally { await t.close(); }
});

test('late orders alert staff but the customer is only told after staff confirm a delay', async () => {
  const t = await boot();
  try {
    const chef = await t.login('chef@novafire.demo');
    const r = await t.api('POST', '/api/orders', order());
    const id = t.q1('SELECT id FROM orders WHERE order_no=?', r.body.order_no).id;
    await t.tickWa();
    t.advance(50 * 60000);
    await tick(t.ctx);
    assert.equal(t.q1('SELECT is_late FROM orders WHERE id=?', id).is_late, 1);
    await t.tickWa();
    assert.ok(!templates(t, r.body.order_no).includes('order_delayed'), 'no automatic apology');
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/delay`, { minutes: 2 }, chef)).status, 400);
    const d = await t.api('POST', `/api/staff/orders/${id}/delay`, { minutes: 20 }, chef);
    assert.equal(d.status, 200); assert.equal(d.body.is_late, false);
    await t.tickWa();
    assert.deepEqual(templates(t, r.body.order_no).filter((x) => x === 'order_delayed').length, 1);
    // explicit opt-in rule: auto notification
    const admin = await t.login('manager@novafire.demo');
    await t.api('PATCH', '/api/admin/branches/1', { settings: { auto_delay_notify: true, auto_delay_minutes: 15 } }, admin);
    const r2 = await t.api('POST', '/api/orders', order());
    t.advance(60 * 60000); await tick(t.ctx); await t.tickWa();
    assert.ok(templates(t, r2.body.order_no).includes('order_delayed'));
  } finally { await t.close(); }
});

test('prep estimate grows with kitchen load', async () => {
  const t = await boot({});
  try {
    const first = await t.api('POST', '/api/orders', order({ order_type: 'pickup' }));
    const base = t.q1('SELECT prep_minutes p FROM orders WHERE order_no=?', first.body.order_no).p;
    for (let i = 0; i < 6; i++) await t.api('POST', '/api/orders', order({ order_type: 'pickup', items: [{ item: 'cheddar-double-hold', qty: 1 }] }));
    const last = await t.api('POST', '/api/orders', order({ order_type: 'pickup', items: [{ item: 'classic-double-cheese', qty: 1 }] }));
    assert.ok(t.q1('SELECT prep_minutes p FROM orders WHERE order_no=?', last.body.order_no).p > base);
  } finally { await t.close(); }
});
