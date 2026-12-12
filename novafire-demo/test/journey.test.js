import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot, order, templates, CLOSED } from './helpers.js';

test('delivery journey: customer -> kitchen -> dispatch -> rider -> delivered, with the right WhatsApp messages', async () => {
  const t = await boot();
  try {
    const res = await t.api('POST', '/api/orders', order({ items: [{ item: 'meat-stack-smash', qty: 2 }, { item: 'classic-double-cheese', qty: 1 }] }));
    assert.equal(res.status, 201);
    assert.match(res.body.order_no, /^KHI-1202-\d{3}$/);
    assert.equal(res.body.status, 'confirmed', 'eligible order is auto-confirmed');
    const id = t.q1('SELECT id FROM orders WHERE order_no=?', res.body.order_no).id;

    const chef = await t.login('chef@novafire.demo'), disp = await t.login('dispatch@novafire.demo'), rider = await t.login('rider1@novafire.demo');
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'preparing' }, chef)).status, 200);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'ready' }, chef)).status, 200);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'dispatched' }, disp)).status, 409, 'cannot dispatch without a rider');
    const riders = await t.api('GET', '/api/staff/riders', undefined, disp);
    assert.ok(riders.body.length >= 2);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/assign`, { rider_id: riders.body[0].id }, disp)).status, 200);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'dispatched' }, disp)).status, 200);

    await t.tickWa();
    assert.ok(!templates(t, res.body.order_no).includes('order_delivered'), 'never claims delivered before the rider confirms');
    const del = await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'delivered' }, rider);
    assert.equal(del.status, 200);
    assert.equal(del.body.payment_status, 'paid', 'cash collected on delivery');
    await t.tickWa();
    assert.deepEqual(templates(t, res.body.order_no), ['order_confirmed', 'order_preparing', 'order_ready_delivery', 'order_dispatched', 'order_delivered']);
    assert.ok(t.q("SELECT 1 FROM wa_messages WHERE order_id=? AND status='sent'", id).length === 5);
    const events = t.q('SELECT to_status FROM order_events WHERE order_id=? ORDER BY id', id).map((e) => e.to_status);
    assert.ok(events.includes('delivered') && events.includes('dispatched'));
    assert.equal(t.q1("SELECT rider_status s FROM staff WHERE email='rider1@novafire.demo'").s, 'available');
  } finally { await t.close(); }
});

test('pickup and dine-in orders follow their own endings', async () => {
  const t = await boot();
  try {
    const chef = await t.login('chef@novafire.demo');
    const p = await t.api('POST', '/api/orders', order({ order_type: 'pickup', items: [{ item: 'heart-pepperoni', qty: 1 }] }));
    const d = await t.api('POST', '/api/orders', order({ order_type: 'dine_in', qr_token: t.q1("SELECT qr_token q FROM dining_tables WHERE branch_id=1 AND label='T1'").q, items: [{ item: 'supreme-veggie', qty: 1 }] }));
    const pid = t.q1('SELECT id FROM orders WHERE order_no=?', p.body.order_no).id, did = t.q1('SELECT id FROM orders WHERE order_no=?', d.body.order_no).id;
    for (const id of [pid, did]) for (const to of ['preparing', 'ready']) assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to }, chef)).status, 200);
    assert.equal((await t.api('POST', `/api/staff/orders/${pid}/transition`, { to: 'served' }, chef)).status, 409);
    assert.equal((await t.api('POST', `/api/staff/orders/${pid}/transition`, { to: 'dispatched' }, chef)).status, 403);
    assert.equal((await t.api('POST', `/api/staff/orders/${pid}/transition`, { to: 'collected' }, chef)).body.status, 'collected');
    assert.equal((await t.api('POST', `/api/staff/orders/${did}/transition`, { to: 'served' }, chef)).body.status, 'served');
    await t.tickWa();
    assert.ok(templates(t, p.body.order_no).includes('order_ready_pickup'));
    assert.ok(!templates(t, d.body.order_no).includes('order_ready_pickup'), 'dine-in gets no pickup message');
  } finally { await t.close(); }
});

test('closed branch: order is saved as rejected, customer is told when we open; scheduled orders work and are promoted later', async () => {
  const t = await boot({ at: CLOSED });
  try {
    const r = await t.api('POST', '/api/orders', order());
    assert.equal(r.status, 422);
    assert.equal(r.body.rejected, true);
    assert.match(r.body.error, /closed.*open today at 12:00 PM/i);
    assert.equal(t.q1('SELECT status FROM orders WHERE order_no=?', r.body.order_no).status, 'rejected', 'never silently lost');
    await t.tickWa();
    assert.deepEqual(templates(t, r.body.order_no), ['order_rejected']);

    const menu = (await t.api('GET', '/api/branches/KHI/menu')).body;
    assert.equal(menu.branch.status.open, false);
    assert.ok(menu.slots.length > 0);
    const slot = menu.slots[0].iso;
    const s = await t.api('POST', '/api/orders', order({ scheduled_for: slot }));
    assert.equal(s.status, 201);
    assert.equal(s.body.status, 'scheduled');
    assert.equal((await t.api('POST', '/api/orders', order({ scheduled_for: '2026-12-02T03:07:00Z' }))).status, 422, 'off-grid slot refused');
    const { tick } = await import('../src/jobs.js');
    await tick(t.ctx);
    assert.equal(t.q1('SELECT status FROM orders WHERE order_no=?', s.body.order_no).status, 'scheduled', 'not yet time');
    t.setClock(new Date(new Date(slot).getTime() - 44 * 60000).toISOString());
    await tick(t.ctx);
    const row = t.q1('SELECT status, eta_at FROM orders WHERE order_no=?', s.body.order_no);
    assert.equal(row.status, 'confirmed', 'promoted to the kitchen shortly before the slot');
    assert.equal(row.eta_at, slot);
  } finally { await t.close(); }
});

test('opening hours: overnight hours, other time zones, holiday override and emergency closure', async () => {
  const t = await boot();
  try {
    const admin = await t.login('manager@novafire.demo');
    t.setClock('2026-12-01T20:30:00Z'); // 01:30 Wed in Karachi: still open (12:00-02:00 overnight)
    assert.equal((await t.api('GET', '/api/branches/KHI/menu')).body.branch.status.open, true);
    t.setClock('2026-12-01T22:00:00Z'); // 03:00 Karachi
    assert.equal((await t.api('GET', '/api/branches/KHI/menu')).body.branch.status.open, false);
    t.setClock('2026-12-07T15:00:00Z'); // Monday 15:00 London: closed on Mondays
    const lon = (await t.api('GET', '/api/branches/LON/menu')).body.branch.status;
    assert.equal(lon.open, false);
    assert.match(lon.nextOpenLabel, /tomorrow at 12:00 PM/);
    t.setClock('2026-12-02T15:00:00Z');
    const dubai = (await t.api('GET', '/api/branches/DXB/menu')).body.branch.status; // 19:00 in Dubai
    assert.equal(dubai.open, true);

    // holiday override for Karachi today
    assert.equal((await t.api('POST', '/api/admin/branches/1/overrides', { date: '2026-12-02', closed: true, reason: 'Staff event' }, admin)).status, 200);
    const st = (await t.api('GET', '/api/branches/KHI/menu')).body.branch.status;
    assert.equal(st.open, false); assert.equal(st.reason, 'holiday');
    const rej = await t.api('POST', '/api/orders', order());
    assert.equal(rej.status, 422);
    const ov = t.q1('SELECT id FROM hours_overrides').id;
    await t.api('DELETE', `/api/admin/overrides/${ov}`, undefined, admin);
    assert.equal((await t.api('GET', '/api/branches/KHI/menu')).body.branch.status.open, true);

    // emergency closure, then reopen
    await t.api('POST', '/api/admin/branches/1/closure', { mode: 'closed', reason: 'Gas outage' }, admin);
    const closed = await t.api('POST', '/api/orders', order());
    assert.equal(closed.status, 422); assert.match(closed.body.error, /temporarily closed/i);
    await t.api('POST', '/api/admin/branches/1/closure', { mode: 'clear' }, admin);
    assert.equal((await t.api('POST', '/api/orders', order())).status, 201);
  } finally { await t.close(); }
});

test('allergy notes need staff review before confirmation', async () => {
  const t = await boot();
  try {
    const chef = await t.login('chef@novafire.demo');
    const r = await t.api('POST', '/api/orders', order({ notes: 'Severe nut allergy please' }));
    assert.equal(r.body.status, 'pending_review');
    const id = t.q1('SELECT id FROM orders WHERE order_no=?', r.body.order_no).id;
    await t.tickWa();
    assert.deepEqual(templates(t, r.body.order_no), ['order_received']);
    const ok = await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'confirmed' }, chef);
    assert.equal(ok.body.status, 'confirmed');
    await t.tickWa();
    assert.deepEqual(templates(t, r.body.order_no), ['order_received', 'order_confirmed']);
  } finally { await t.close(); }
});
