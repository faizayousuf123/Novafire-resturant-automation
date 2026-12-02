import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot, order } from './helpers.js';
import { loadConfig } from '../src/config.js';

test('roles are enforced on the server for every sensitive route', async () => {
  const t = await boot();
  try {
    const anon = (m, p, b) => t.api(m, p, b);
    for (const [m, p] of [['GET', '/api/staff/orders'], ['GET', '/api/admin/dashboard'], ['GET', '/api/admin/staff'], ['GET', '/api/admin/audit'], ['GET', '/api/admin/notifications'], ['POST', '/api/staff/orders/1/transition']]) {
      assert.equal((await anon(m, p, m === 'POST' ? { to: 'preparing' } : undefined)).status, 401, `${m} ${p}`);
    }
    const chef = await t.login('chef@novafire.demo'), disp = await t.login('dispatch@novafire.demo'), r1 = await t.login('rider1@novafire.demo'), r2 = await t.login('rider2@novafire.demo'), admin = await t.login('manager@novafire.demo'), owner = await t.login('owner@novafire.demo');
    const o = await t.api('POST', '/api/orders', order());
    const id = t.q1('SELECT id FROM orders WHERE order_no=?', o.body.order_no).id;
    // kitchen
    assert.equal((await t.api('GET', '/api/admin/dashboard', undefined, chef)).status, 403);
    assert.equal((await t.api('GET', '/api/admin/audit', undefined, chef)).status, 403);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/assign`, { rider_id: 5 }, chef)).status, 403);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'preparing' }, disp)).status, 403, 'dispatch cannot cook');
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'preparing' }, r1)).status, 403, 'rider cannot cook');
    const item = t.q1("SELECT id FROM menu_items WHERE slug='meat-stack-smash'").id;
    assert.equal((await t.api('PATCH', `/api/admin/menu/1/${item}`, { price: 1 }, chef)).status, 403, 'kitchen cannot change prices');
    assert.equal((await t.api('PATCH', `/api/admin/menu/1/${item}`, { stock: 30 }, chef)).status, 200, 'kitchen can set stock');
    assert.equal((await t.api('PATCH', `/api/admin/menu/1/${item}`, { price: 175000 }, admin)).status, 200);
    // run to dispatched with rider1; rider2 cannot touch it
    await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'preparing' }, chef);
    await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'ready' }, chef);
    await t.api('POST', `/api/staff/orders/${id}/assign`, { rider_id: 5 }, disp);
    await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'dispatched' }, disp);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'delivered' }, r2)).status, 403, "another rider's order");
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'delivered' }, disp)).status, 403, 'dispatch cannot mark delivered');
    assert.equal((await t.api('GET', `/api/staff/orders/${id}`, undefined, r2)).status, 403);
    assert.equal((await t.api('GET', '/api/staff/orders', undefined, r2)).body.length, 0, 'riders only see their own jobs');
    assert.equal((await t.api('GET', '/api/staff/orders', undefined, r1)).body.length, 1);
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'delivered' }, r1)).status, 200);
    // multi-role account can do kitchen + dispatch + admin things
    const o2 = await t.api('POST', '/api/orders', order());
    const id2 = t.q1('SELECT id FROM orders WHERE order_no=?', o2.body.order_no).id;
    assert.equal((await t.api('POST', `/api/staff/orders/${id2}/transition`, { to: 'preparing' }, owner)).status, 200);
    assert.equal((await t.api('GET', '/api/admin/dashboard', undefined, owner)).status, 200);
    // logout kills the session; deactivating a user kills theirs
    await t.api('POST', '/api/auth/logout', {}, chef);
    assert.equal((await t.api('GET', '/api/staff/orders', undefined, chef)).status, 401);
    await t.api('PATCH', '/api/admin/staff/6', { active: false }, admin);
    assert.equal((await t.api('GET', '/api/staff/orders', undefined, r2)).status, 401);
    assert.equal((await t.api('PATCH', '/api/admin/staff/1', { active: false }, admin)).status, 400, 'cannot lock yourself out');
    // audit trail captured the sensitive actions
    const audit = (await t.api('GET', '/api/admin/audit', undefined, admin)).body.map((a) => a.action);
    for (const a of ['menu.update', 'order.assign_rider', 'order.delivered', 'staff.update']) assert.ok(audit.includes(a), a);
  } finally { await t.close(); }
});

test('login: wrong password, rate limiting, no password hashes leaked, JSON-only mutations', async () => {
  const t = await boot();
  try {
    const bad = await t.api('POST', '/api/auth/login', { email: 'chef@novafire.demo', password: 'nope' });
    assert.equal(bad.status, 401);
    const me = await t.login('chef@novafire.demo');
    const raw = (await t.api('GET', '/api/auth/me', undefined, me)).text;
    assert.ok(!/pass|hash/i.test(raw));
    assert.ok(!/pass_hash/.test((await t.api('GET', '/api/admin/staff', undefined, await t.login('manager@novafire.demo'))).text));
    const form = await fetch(`${t.base}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(order()) });
    assert.equal(form.status, 415, 'cross-site form posts are refused');
    let last;
    for (let i = 0; i < 10; i++) last = await t.api('POST', '/api/auth/login', { email: 'ratelimit@novafire.demo', password: 'x' });
    assert.equal(last.status, 429);
    const trav = await fetch(`${t.base}/..%2f..%2fserver.js`);
    assert.equal(trav.status, 404);
    const cookie = (await t.api('POST', '/api/auth/login', { email: 'chef@novafire.demo', password: 'demo1234' })).headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Lax/);
  } finally { await t.close(); }
});

test('branch-scoped staff cannot touch other branches; head office can add a new branch and country', async () => {
  const t = await boot();
  try {
    const admin = await t.login('manager@novafire.demo'), chef = await t.login('chef@novafire.demo');
    const lon = await t.api('POST', '/api/orders', order({ branch: 'DXB', phone: '0501234567', area: 'Dubai Marina', address: 'Marina Tower 5', items: [{ item: 'meat-stack-smash', qty: 2 }] }));
    assert.equal(lon.status, 201, JSON.stringify(lon.body));
    const id = t.q1('SELECT id FROM orders WHERE order_no=?', lon.body.order_no).id;
    assert.equal((await t.api('POST', `/api/staff/orders/${id}/transition`, { to: 'preparing' }, chef)).status, 403, 'Karachi chef cannot cook Dubai orders');
    assert.equal((await t.api('GET', `/api/staff/orders/${id}`, undefined, chef)).status, 403);
    assert.equal((await t.api('GET', '/api/staff/orders', undefined, chef)).body.some((x) => x.order_no === lon.body.order_no), false);
    // add a US-style branch through the admin API
    const nb = await t.api('POST', '/api/admin/branches', { code: 'CHI', name: 'NOVAFIRE Chicago', country: 'US', currency: 'USD', timezone: 'America/Chicago', dial_code: '1', tax_percent: 10.25 }, admin);
    assert.equal(nb.status, 201);
    assert.equal((await t.api('POST', '/api/admin/branches', { code: 'CHI', name: 'dup', currency: 'USD', timezone: 'America/Chicago', dial_code: '1' }, admin)).status, 400);
    assert.equal((await t.api('POST', '/api/admin/branches', { code: 'XXX', name: 'bad tz', currency: 'USD', timezone: 'Mars/Base', dial_code: '1' }, admin)).status, 400);
    const m = (await t.api('GET', '/api/branches/CHI/menu')).body;
    assert.equal(m.branch.currency, 'USD'); assert.equal(m.branch.status.open, false, '09:00 in Chicago is before the default 11:00 opening');
    assert.ok(m.categories.every((c) => c.items.every((i) => i.available === false)), 'new branches start with everything off until priced');
    const bid = nb.body.id;
    await t.api('POST', `/api/admin/branches/${bid}/zones`, { kind: 'radius', name: 'Within 4 km', radius_km: 4, fee: 399, min_order: 1500, eta_minutes: 30 }, admin);
    await t.api('PATCH', `/api/admin/branches/${bid}`, { settings: { delivery_mode: 'radius', payment_methods: ['card', 'cod'] } }, admin);
    assert.equal((await t.api('GET', '/api/branches')).body.length, 5);
  } finally { await t.close(); }
});

test('payments cannot be switched to live mode', () => {
  assert.throws(() => loadConfig({ PAYMENT_MODE: 'live' }), /sandbox/);
  assert.equal(loadConfig({}).paymentMode, 'sandbox');
  assert.equal(loadConfig({}).waProvider, 'simulator');
});
