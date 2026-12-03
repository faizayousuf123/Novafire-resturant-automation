import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './helpers.js';

let seq = 0;
const rsv = (over = {}) => ({ branch: 'KHI', name: 'Sara Ahmed', phone: `0301${String(2000000 + ++seq)}`, party_size: 2, date: '2026-12-03', time: '19:00', ...over });

test('a table request is validated, confirmed with a table, messaged and cannot double-book', async () => {
  const t = await boot();
  try {
    const admin = await t.login('manager@novafire.demo');
    // slots exist and show availability
    const sl = await t.api('GET', '/api/branches/KHI/reservation-slots?date=2026-12-03&party=2');
    assert.equal(sl.status, 200);
    assert.ok(sl.body.slots.some((s) => s.time === '19:00' && s.available));
    assert.ok(!sl.body.slots.some((s) => s.time === '05:00'), 'no slots while closed');

    // validation
    assert.equal((await t.api('POST', '/api/reservations', rsv({ phone: '12' }))).status, 400, 'bad phone');
    assert.equal((await t.api('POST', '/api/reservations', rsv({ party_size: 25 }))).status, 400, 'party too large for the form');
    assert.equal((await t.api('POST', '/api/reservations', rsv({ party_size: 9 }))).status, 422, 'bigger than any table');
    assert.equal((await t.api('POST', '/api/reservations', rsv({ time: '05:00' }))).status, 422, 'outside opening hours');
    assert.equal((await t.api('POST', '/api/reservations', rsv({ date: '2026-12-02', time: '20:30' }))).status, 422, 'less than an hour ahead');
    assert.equal((await t.api('POST', '/api/reservations', rsv({ date: '2027-03-01' }))).status, 422, 'too far ahead');

    // request, duplicate guard and the received message
    const a = await t.api('POST', '/api/reservations', rsv({ phone: '03012345678' }));
    assert.equal(a.status, 201);
    assert.equal(a.body.status, 'requested');
    assert.match(a.body.ref, /^KHI-R1203-\d{3}$/);
    const again = await t.api('POST', '/api/reservations', rsv({ phone: '03012345678' }));
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.ref, a.body.ref);
    assert.deepEqual(t.q("SELECT template FROM wa_messages WHERE phone='923012345678' ORDER BY id").map((m) => m.template), ['reservation_received']);

    // staff only
    assert.equal((await t.api('GET', '/api/admin/reservations')).status, 401);
    const chef = await t.login('chef@novafire.demo');
    assert.equal((await t.api('GET', '/api/admin/reservations', undefined, chef)).status, 403);
    assert.equal((await t.api('POST', `/api/admin/reservations/${a.body.id}/status`, { status: 'confirmed' }, chef)).status, 403);

    // confirm: a table is assigned automatically, smallest suitable first
    const ok = await t.api('POST', `/api/admin/reservations/${a.body.id}/status`, { status: 'confirmed' }, admin);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.status, 'confirmed');
    assert.equal(ok.body.table.label, 'T1');
    assert.ok(t.q("SELECT template FROM wa_messages WHERE phone='923012345678'").some((m) => m.template === 'reservation_confirmed'));
    // the same table cannot be given to an overlapping booking
    const b = await t.api('POST', '/api/reservations', rsv({ time: '19:30' }));
    const clash = await t.api('POST', `/api/admin/reservations/${b.body.id}/status`, { status: 'confirmed', table_id: ok.body.table ? t.q1('SELECT id FROM dining_tables WHERE branch_id=1 AND label=?', 'T1').id : 0 }, admin);
    assert.equal(clash.status, 409);
    const auto = await t.api('POST', `/api/admin/reservations/${b.body.id}/status`, { status: 'confirmed' }, admin);
    assert.equal(auto.body.table.label, 'T2', 'next free table');
    // a table too small for the party is refused
    const big = await t.api('POST', '/api/reservations', rsv({ party_size: 6, time: '21:00' }));
    const small = await t.api('POST', `/api/admin/reservations/${big.body.id}/status`, { status: 'confirmed', table_id: t.q1('SELECT id FROM dining_tables WHERE branch_id=1 AND label=?', 'T3').id }, admin);
    assert.equal(small.status, 422);

    // reject needs a reason; invalid steps are refused
    const r = await t.api('POST', `/api/admin/reservations/${big.body.id}/status`, { status: 'rejected' }, admin);
    assert.equal(r.status, 400);
    assert.equal((await t.api('POST', `/api/admin/reservations/${big.body.id}/status`, { status: 'rejected', reason: 'Private event that night' }, admin)).body.status, 'rejected');
    assert.equal((await t.api('POST', `/api/admin/reservations/${big.body.id}/status`, { status: 'confirmed' }, admin)).status, 409, 'rejected is final');

    // seating flow
    assert.equal((await t.api('POST', `/api/admin/reservations/${a.body.id}/status`, { status: 'completed' }, admin)).status, 409, 'must be seated first');
    assert.equal((await t.api('POST', `/api/admin/reservations/${a.body.id}/status`, { status: 'seated' }, admin)).body.status, 'seated');
    assert.equal((await t.api('POST', `/api/admin/reservations/${a.body.id}/status`, { status: 'completed' }, admin)).body.status, 'completed');

    // audit trail and listing
    assert.ok(t.q("SELECT 1 FROM audit_log WHERE action='reservation.confirmed'").length >= 2);
    const up = await t.api('GET', '/api/admin/reservations?scope=upcoming', undefined, admin);
    assert.ok(up.body.some((x) => x.id === b.body.id));
    assert.ok(!up.body.some((x) => x.id === big.body.id), 'rejected one is not upcoming');
  } finally { await t.close(); }
});

test('capacity, customer cancellation and table management', async () => {
  const t = await boot();
  try {
    const admin = await t.login('manager@novafire.demo');
    // only one table seats 8, so a second party of 8 at an overlapping time is turned away
    assert.equal((await t.api('POST', '/api/reservations', rsv({ party_size: 8 }))).status, 201);
    const full = await t.api('POST', '/api/reservations', rsv({ party_size: 8, time: '19:30' }));
    assert.equal(full.status, 409);
    assert.match(full.body.error, /fully booked/);
    assert.equal((await t.api('POST', '/api/reservations', rsv({ party_size: 8, time: '22:00' }))).status, 201, 'a later sitting is fine');

    // customer cancels with the private link; a message is sent
    const c = await t.api('POST', '/api/reservations', rsv({ phone: '03019998888', time: '20:00' }));
    const seen = await t.api('GET', `/api/reservations/${c.body.token}`);
    assert.equal(seen.body.ref, c.body.ref);
    assert.equal((await t.api('GET', '/api/reservations/not-a-token')).status, 404);
    const cx = await t.api('POST', `/api/reservations/${c.body.token}/cancel`, {});
    assert.equal(cx.body.status, 'cancelled');
    assert.ok(t.q("SELECT template FROM wa_messages WHERE phone='923019998888'").some((m) => m.template === 'reservation_cancelled'));
    assert.equal((await t.api('POST', `/api/reservations/${c.body.token}/cancel`, {})).status, 409, 'cannot cancel twice');

    // a confirmed booking cannot be cancelled online once its time has passed
    const d = await t.api('POST', '/api/reservations', rsv({ time: '23:00' }));
    await t.api('POST', `/api/admin/reservations/${d.body.id}/status`, { status: 'confirmed' }, admin);
    t.setClock('2026-12-03T19:00:00Z');
    assert.equal((await t.api('POST', `/api/reservations/${d.body.token}/cancel`, {})).status, 409);
    t.setClock('2026-12-02T15:00:00Z');

    // table management
    const tabs = await t.api('GET', '/api/admin/branches/1/tables', undefined, admin);
    assert.equal(tabs.body.length, 7);
    const n = await t.api('POST', '/api/admin/branches/1/tables', { label: 'T9', seats: 10, area: 'private' }, admin);
    assert.equal(n.status, 201);
    assert.equal((await t.api('POST', '/api/admin/branches/1/tables', { label: 'T9', seats: 4 }, admin)).status, 409, 'duplicate name');
    assert.equal((await t.api('POST', '/api/admin/branches/1/tables', { label: 'X', seats: 0 }, admin)).status, 400);
    assert.equal((await t.api('POST', '/api/reservations', rsv({ party_size: 9, date: '2026-12-04' }))).status, 201, 'new 10-seat table makes 9 possible');
    const off = await t.api('PATCH', `/api/admin/tables/${n.body.id}`, { active: false }, admin);
    assert.equal(off.body.active, 0);
    assert.equal((await t.api('POST', '/api/reservations', rsv({ party_size: 9, date: '2026-12-05' }))).status, 422, 'disabled table no longer counts');
  } finally { await t.close(); }
});
