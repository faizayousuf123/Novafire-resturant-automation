import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot, order, templates } from './helpers.js';

const qr = (t, label = 'T1') => t.q1("SELECT qr_token q FROM dining_tables WHERE branch_id=1 AND label=?", label).q;
const dine = (t, over = {}) => order({ order_type: 'dine_in', qr_token: qr(t), items: [{ item: 'supreme-veggie', qty: 2 }], notes: 'no onions', ...over });
const MONEY = /"(total|subtotal|tax|delivery_fee|unit_price|line_total|price|base_price|payment_method|payment_status|payment_ref|paid_by|phone|customer_name|address|revenue)"/;

test('dine-in needs a valid table QR; website orders do not', async () => {
  const t = await boot();
  try {
    assert.equal((await t.api('POST', '/api/orders', order({ order_type: 'dine_in', table_no: '3', items: [{ item: 'supreme-veggie', qty: 1 }] }))).status, 400, 'typed table number is not enough');
    assert.equal((await t.api('POST', '/api/orders', dine(t, { qr_token: 'nope' }))).status, 400);
    const info = await t.api('GET', `/api/qr/${qr(t, 'T3')}`);
    assert.equal(info.body.table, 'T3');
    assert.equal((await t.api('GET', '/api/qr/bad')).status, 404);
    const ok = await t.api('POST', '/api/orders', dine(t, { qr_token: qr(t, 'T3') }));
    assert.equal(ok.status, 201);
    const row = t.q1('SELECT table_no, source FROM orders WHERE order_no=?', ok.body.order_no);
    assert.deepEqual({ ...row }, { table_no: 'T3', source: 'qr' });
    assert.equal((await t.api('POST', '/api/orders', order())).status, 201);
  } finally { await t.close(); }
});

test('kitchen API never returns money, payment or customer contact data', async () => {
  const t = await boot();
  try {
    const r = await t.api('POST', '/api/orders', dine(t));
    const id = t.q1('SELECT id FROM orders WHERE order_no=?', r.body.order_no).id;
    const chef = await t.login('chef@novafire.demo');
    const urls = ['/api/staff/orders?scope=active', '/api/staff/orders?scope=all', `/api/staff/orders/${id}`, '/api/admin/menu'];
    for (const u of urls) { const x = await t.api('GET', u, undefined, chef); assert.equal(x.status, 200, u); assert.ok(!MONEY.test(x.text), `${u} leaked: ${(x.text.match(MONEY) || [])[1]}`); }
    const list = (await t.api('GET', '/api/staff/orders', undefined, chef)).body;
    const k = (list.orders || list)[0];
    assert.equal(k.table_no, 'T1'); assert.equal(k.notes, 'no onions'); assert.equal(k.items[0].qty, 2); assert.ok(k.order_no);
    for (const u of ['/api/admin/dashboard', '/api/admin/reports?branch=1', '/api/admin/invoices', '/api/admin/proofs', '/api/admin/table-bill?branch=1&table=T1', '/api/admin/branches', '/api/admin/reservations?branch=1']) {
      assert.equal((await t.api('GET', u, undefined, chef)).status, 403, `kitchen must not open ${u}`);
    }
    for (const [m, u, b] of [['POST', '/api/admin/invoices', { branch_id: 1, table: 'T1' }], ['POST', `/api/admin/orders/${id}/record-payment`, { method: 'cash' }], ['POST', '/api/admin/proofs/1/verify', { confirm_amount: 1 }]]) {
      assert.equal((await t.api(m, u, b, chef)).status, 403, u);
    }
    assert.equal((await t.api('GET', '/api/staff/orders')).status, 401);
  } finally { await t.close(); }
});

test('lifecycle New -> Accepted -> Preparing -> Ready -> Served across roles, with ack and waiter permissions', async () => {
  const t = await boot();
  try {
    const r = await t.api('POST', '/api/orders', dine(t));
    const id = t.q1('SELECT id FROM orders WHERE order_no=?', r.body.order_no).id;
    const chef = await t.login('chef@novafire.demo'), admin = await t.login('manager@novafire.demo'), waiter = await t.login('waiter@novafire.demo');
    const seen = (await t.api('GET', '/api/staff/orders', undefined, admin)).body;
    assert.ok(JSON.stringify(seen).includes(r.body.order_no), 'admin sees the new order at once');
    const w0 = await t.api('GET', '/api/staff/orders', undefined, waiter); assert.equal(w0.status, 200);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/accept`, { prep_minutes: 3 }, chef)).status, 400, 'prep time bounds');
    const acc = await t.api('POST', `/api/staff/orders/${id}/accept`, { prep_minutes: 25 }, chef);
    assert.equal(acc.status, 200); assert.ok(acc.body.accepted_at); assert.equal(acc.body.status, 'confirmed');
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/ack`, {}, chef)).status, 200);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/accept`, { prep_minutes: 20 }, waiter)).status, 403);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'served' }, waiter)).status, 409, 'cannot serve before ready');
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'preparing' }, waiter)).status, 403, 'waiter cannot cook');
    for (const to of ['preparing', 'ready']) assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to }, chef)).status, 200);
    const wv = await t.api('GET', `/api/staff/orders/${id}`, undefined, waiter);
    assert.ok(!MONEY.test(wv.text), 'waiter view has no money or contact data');
    const served = await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'served' }, waiter);
    assert.equal(served.body.status, 'served');
    assert.equal(t.q1('SELECT served_by s, payment_status p FROM orders WHERE id=?', id).s, 'Waiter Imran');
    assert.equal(t.q1('SELECT payment_status p FROM orders WHERE id=?', id).p, 'unpaid', 'serving does not mark paid');
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/record-payment`, {}, waiter)).status, 404);
    assert.equal((await t.api('POST', `/api/admin/orders/${id}/record-payment`, { method: 'cash' }, waiter)).status, 403);
    await t.tickWa();
    assert.ok(templates(t, r.body.order_no).includes('order_completed'), 'thank-you message queued');
  } finally { await t.close(); }
});

test('bank transfer: a claim never marks paid; only an admin verification does; rejection notifies', async () => {
  const t = await boot();
  try {
    const admin = await t.login('manager@novafire.demo'), chef = await t.login('chef@novafire.demo');
    const r = await t.api('POST', '/api/orders', order({ payment_method: 'bank_transfer', order_type: 'pickup' }));
    assert.equal(r.status, 201); assert.equal(r.body.status, 'awaiting_payment');
    const id = t.q1('SELECT id FROM orders WHERE order_no=?', r.body.order_no).id, tok = r.body.tracking_token;
    assert.equal((await t.api('GET', '/api/staff/orders?scope=active', undefined, chef)).body.orders?.some?.((o) => o.id === id) ?? false, false, 'kitchen does not see unpaid bank orders');
    const tv = await t.api('GET', `/api/track/${tok}`); assert.ok(tv.body.bank.details.account_no); assert.equal(tv.body.bank.can_submit, true);
    assert.equal((await t.api('POST', `/api/track/${tok}/proof`, { txn_ref: '1' })).status, 400);
    const sub = await t.api('POST', `/api/track/${tok}/proof`, { txn_ref: 'TID123456', via: 'easypaisa', payer_name: 'Ali', screenshot: 'data:image/png;base64,iVBORw0KGgo=' });
    assert.equal(sub.status, 200);
    assert.equal(t.q1('SELECT payment_status p, status s FROM orders WHERE id=?', id).p, 'pending', 'claim alone is not payment');
    assert.equal((await t.api('POST', `/api/track/${tok}/proof`, { txn_ref: 'TID999999' })).status, 409, 'one open proof at a time');
    const pid = (await t.api('GET', '/api/admin/proofs', undefined, admin)).body[0].id;
    assert.equal((await t.api('POST', `/api/admin/proofs/${pid}/verify`, { confirm_amount: 1 }, admin)).status, 400, 'must type exact amount');
    assert.equal((await t.api('POST', `/api/admin/proofs/${pid}/reject`, { note: 'amount differs' }, admin)).status, 200);
    await t.tickWa(); assert.ok(templates(t, r.body.order_no).includes('bank_proof_rejected'));
    assert.equal(t.q1('SELECT payment_status p FROM orders WHERE id=?', id).p, 'pending');
    await t.api('POST', `/api/track/${tok}/proof`, { txn_ref: 'TID777777' });
    const p2 = (await t.api('GET', '/api/admin/proofs', undefined, admin)).body[0];
    const total = t.q1('SELECT total FROM orders WHERE id=?', id).total;
    const v = await t.api('POST', `/api/admin/proofs/${p2.id}/verify`, { confirm_amount: total }, admin);
    assert.equal(v.status, 200); assert.equal(v.body.payment_status, 'paid');
    const row = t.q1('SELECT status, paid_by, payment_ref FROM orders WHERE id=?', id);
    assert.ok(row.paid_by); assert.equal(row.payment_ref, 'TID777777'); assert.notEqual(row.status, 'awaiting_payment');
    assert.equal((await t.api('POST', `/api/admin/proofs/${p2.id}/verify`, { confirm_amount: total }, admin)).status, 409);
  } finally { await t.close(); }
});

test('bank-transfer orders without proof expire; orders under review do not', async () => {
  const t = await boot();
  try {
    const a = await t.api('POST', '/api/orders', order({ payment_method: 'bank_transfer', order_type: 'pickup' }));
    const b = await t.api('POST', '/api/orders', order({ payment_method: 'bank_transfer', order_type: 'pickup' }));
    await t.api('POST', `/api/track/${b.body.tracking_token}/proof`, { txn_ref: 'TID555555' });
    t.advance(4 * 3600e3);
    const { tick } = await import('../src/jobs.js'); await tick(t.ctx);
    assert.equal(t.q1('SELECT status s FROM orders WHERE order_no=?', a.body.order_no).s, 'cancelled');
    assert.equal(t.q1('SELECT status s FROM orders WHERE order_no=?', b.body.order_no).s, 'awaiting_payment');
  } finally { await t.close(); }
});

test('table bill, invoice with amount in words, and revenue that counts only paid orders', async () => {
  const t = await boot();
  try {
    const admin = await t.login('manager@novafire.demo');
    const a = await t.api('POST', '/api/orders', dine(t)), b = await t.api('POST', '/api/orders', dine(t, { items: [{ item: 'heart-pepperoni', qty: 1 }] }));
    const ida = t.q1('SELECT id, total FROM orders WHERE order_no=?', a.body.order_no);
    const rep0 = (await t.api('GET', '/api/admin/reports?branch=1', undefined, admin)).body;
    assert.equal(rep0.revenue, 0, 'unpaid orders are not revenue'); assert.ok(rep0.pending_amount > 0); assert.equal(rep0.total_orders, 2);
    const bill = (await t.api('GET', '/api/admin/table-bill?branch=1&table=T1', undefined, admin)).body;
    assert.equal(bill.order_ids.length, 2); assert.equal(bill.due, bill.total); assert.match(bill.total_words, /only$/);
    const inv = await t.api('POST', '/api/admin/invoices', { branch_id: 1, table: 'T1' }, admin);
    assert.equal(inv.status, 201); assert.match(inv.body.number, /^INV-KHI-\d{8}-0001$/); assert.equal(inv.body.total, bill.total); assert.equal(inv.body.payment_status, 'unpaid');
    assert.equal((await t.api('POST', `/api/admin/orders/${ida.id}/record-payment`, { method: 'cash' }, admin)).status, 200);
    assert.equal((await t.api('POST', `/api/admin/orders/${ida.id}/record-payment`, { method: 'cash' }, admin)).status, 409);
    const rep = (await t.api('GET', '/api/admin/reports?branch=1', undefined, admin)).body;
    assert.equal(rep.revenue, ida.total); assert.equal(rep.paid_orders, 1); assert.equal(rep.by_table.T1.orders, 1); assert.ok(rep.by_channel['QR dine-in']);
    assert.equal((await t.api('GET', '/api/admin/dashboard', undefined, admin)).status, 200);
    assert.equal((await t.api('GET', `/api/admin/invoices/${inv.body.id}`, undefined, admin)).body.paid, ida.total);
  } finally { await t.close(); }
});

test('amount in words', async () => {
  const { amountInWords } = await import('../src/finance.js');
  assert.equal(amountInWords(123450, 'PKR'), 'One thousand two hundred and thirty-four rupees and fifty paisa only');
  assert.equal(amountInWords(100, 'USD'), 'One dollar only');
  assert.equal(amountInWords(250000000, 'PKR'), 'Two million five hundred thousand rupees only');
});

test('invoice drafts when served, is hidden until the meal is finished, then is sent by link', async () => {
  const t = await boot();
  try {
    const admin = await t.login('manager@novafire.demo'), chef = await t.login('chef@novafire.demo'), waiter = await t.login('waiter@novafire.demo');
    const r = await t.api('POST', '/api/orders', dine(t));
    const id = t.q1('SELECT id FROM orders WHERE order_no=?', r.body.order_no).id;
    for (const to of ['preparing', 'ready']) await t.api('POST', `/api/staff/orders/${id}/transition`, { to }, chef);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/finish-meal`, {}, waiter)).status, 409, 'not served yet');
    await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'served' }, waiter);
    const inv = t.q1("SELECT token, status FROM invoices WHERE table_no='T1'");
    assert.equal(inv.status, 'open');
    assert.equal((await t.api('GET', `/api/invoice/${inv.token}`)).status, 404, 'draft is not public');
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/finish-meal`, {}, chef)).status, 403);
    const fin = await t.api('POST', `/api/staff/orders/${id}/finish-meal`, {}, waiter);
    assert.equal(fin.status, 200); assert.equal(fin.body.sent_to, 1);
    const pub = await t.api('GET', `/api/invoice/${inv.token}`);
    assert.equal(pub.status, 200); assert.match(pub.body.total_words, /only$/); assert.equal(pub.body.table, 'T1');
    await t.tickWa(); assert.ok(templates(t, r.body.order_no).includes('invoice_ready'));
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/finish-meal`, {}, admin)).body.already, true);
  } finally { await t.close(); }
});

test('dine-in pay-later: kitchen gets the order at once; transfer proof afterwards is verified by admin', async () => {
  const t = await boot();
  try {
    const admin = await t.login('manager@novafire.demo');
    const r = await t.api('POST', '/api/orders', dine(t, { payment_method: 'bank_transfer' }));
    assert.equal(r.status, 201); assert.notEqual(r.body.status, 'awaiting_payment', 'kitchen is not blocked by payment');
    const tv = await t.api('GET', `/api/track/${r.body.tracking_token}`);
    assert.equal(tv.body.payment_status, 'unpaid'); assert.ok(tv.body.bank.details); assert.ok(tv.body.items.length);
    assert.equal((await t.api('POST', `/api/track/${r.body.tracking_token}/proof`, { txn_ref: 'EP12345678', via: 'easypaisa' })).status, 200);
    const p = (await t.api('GET', '/api/admin/proofs', undefined, admin)).body[0];
    const total = t.q1('SELECT total FROM orders WHERE order_no=?', r.body.order_no).total;
    assert.equal((await t.api('POST', `/api/admin/proofs/${p.id}/verify`, { confirm_amount: total }, admin)).body.payment_status, 'paid');
  } finally { await t.close(); }
});

test('private kitchen screen link: no password, kitchen-only data, rotates, hidden from staff list', async () => {
  const t = await boot();
  try {
    const admin = await t.login('manager@novafire.demo');
    assert.equal((await t.api('GET', '/api/admin/screens')).status, 401);
    const list = (await t.api('GET', '/api/admin/screens', undefined, admin)).body;
    const k = list.find((s) => s.role === 'kitchen' && s.branch_id === 1), tok = k.url.split('/s/')[1];
    await t.api('POST', '/api/orders', dine(t));
    const open = await t.api('POST', `/api/screen/${tok}`, {});
    assert.equal(open.status, 200);
    const cookie = open.headers.get('set-cookie').split(';')[0];
    assert.match(open.headers.get('set-cookie'), /Max-Age=2592000/);
    const orders = await t.api('GET', '/api/staff/orders?scope=active', undefined, cookie);
    assert.equal(orders.status, 200); assert.ok(orders.text.includes('T1')); assert.ok(!MONEY.test(orders.text));
    assert.equal((await t.api('GET', '/api/admin/reports?branch=1', undefined, cookie)).status, 403);
    assert.ok(!(await t.api('GET', '/api/admin/staff', undefined, admin)).text.includes('screen.local'));
    assert.ok(!(await t.api('GET', '/api/demo-accounts')).text.includes('screen.local'));
    assert.equal((await t.api('POST', '/api/admin/screens/rotate', { branch_id: 1, role: 'kitchen' }, admin)).status, 200);
    assert.equal((await t.api('GET', '/api/staff/orders', undefined, cookie)).status, 401, 'old device signed out');
    assert.equal((await t.api('POST', `/api/screen/${tok}`, {})).status, 404, 'old link dead');
  } finally { await t.close(); }
});
