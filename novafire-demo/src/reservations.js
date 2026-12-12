// Table reservations. A customer requests a table; staff confirm (assigning a table) or reject with a reason.
// Rules are checked on the server: opening hours, lead time, party size, and no double-booking of a table.
//   requested -> confirmed | rejected | cancelled      confirmed -> seated | no_show | cancelled      seated -> completed
import { all, get, run, tx } from './db.js';
import { HttpError, rid, normPhone, validPhone } from './util.js';
import { intervalsFor, zonedToUtc, zoned, addDays, describeInstant } from './hours.js';
import * as wa from './notifications.js';
import { audit, branchOf, staffActor, CUSTOMER } from './orders.js';

export const DURATION_MIN = 90, LEAD_MIN = 60, MAX_DAYS = 30, MAX_PARTY = 20, AREAS = ['indoor', 'outdoor', 'private'];
const NEXT = { requested: ['confirmed', 'rejected', 'cancelled'], confirmed: ['seated', 'no_show', 'cancelled'], seated: ['completed'] };
const ACTIVE = "('requested','confirmed','seated')";
const iso = (ctx) => ctx.now().toISOString();

/** Gives every branch that has no tables a small default floor plan (so existing databases keep working). */
export function ensureDefaultTables(db) {
  for (const b of all(db, 'SELECT id FROM branches')) {
    if (get(db, 'SELECT id FROM dining_tables WHERE branch_id=? LIMIT 1', b.id)) continue;
    for (const [label, seats, area] of [['T1', 2, 'indoor'], ['T2', 2, 'indoor'], ['T3', 4, 'indoor'], ['T4', 4, 'indoor'], ['T5', 6, 'indoor'], ['P1', 8, 'private'], ['O1', 4, 'outdoor']]) {
      run(db, 'INSERT INTO dining_tables(branch_id,label,seats,area,qr_token) VALUES(?,?,?,?,?)', b.id, label, seats, area, rid(9));
    }
  }
  for (const t of all(db, 'SELECT id FROM dining_tables WHERE qr_token IS NULL')) run(db, 'UPDATE dining_tables SET qr_token=? WHERE id=?', rid(9), t.id);
}

function fitsOpen(db, b, start, dur) {
  const tz = b.timezone, z = zoned(start, tz), end = new Date(start.getTime() + dur * 60000);
  for (const ymd of [addDays(z.ymd, -1), z.ymd]) {
    for (const iv of intervalsFor(db, b.id, ymd)) {
      if (start >= zonedToUtc(ymd, iv.s, tz) && end <= zonedToUtc(ymd, iv.e, tz)) return true;
    }
  }
  return false;
}
const overlapping = (db, branchId, startIso, endIso, exceptId = 0) =>
  all(db, `SELECT * FROM reservations WHERE branch_id=? AND status IN ${ACTIVE} AND starts_at<? AND ends_at>? AND id<>?`, branchId, endIso, startIso, exceptId);
const fittingTables = (db, branchId, party) => all(db, 'SELECT * FROM dining_tables WHERE branch_id=? AND active=1 AND seats>=? ORDER BY seats, id', branchId, party);
/** Tables of a suitable size that no confirmed or seated booking holds during this window. */
function freeTables(db, branchId, party, startIso, endIso, exceptId = 0) {
  const taken = new Set(overlapping(db, branchId, startIso, endIso, exceptId).filter((r) => r.table_id && ['confirmed', 'seated'].includes(r.status)).map((r) => r.table_id));
  return fittingTables(db, branchId, party).filter((t) => !taken.has(t.id));
}
// Conservative: every pending request may need a table, so a slot is offered only while tables outnumber overlapping bookings.
const hasCapacity = (db, branchId, party, startIso, endIso) => fittingTables(db, branchId, party).length > overlapping(db, branchId, startIso, endIso).length;

export function view(ctx, r) {
  const b = get(ctx.db, 'SELECT * FROM branches WHERE id=?', r.branch_id);
  const t = r.table_id ? get(ctx.db, 'SELECT label, seats, area FROM dining_tables WHERE id=?', r.table_id) : null;
  return { id: r.id, ref: r.ref, token: r.token, status: r.status, name: r.name, phone: r.phone, party_size: r.party_size, starts_at: r.starts_at, ends_at: r.ends_at,
    when: describeInstant(new Date(r.starts_at), b.timezone, ctx.now()), table: t, notes: r.notes, reason: r.reason, created_at: r.created_at,
    branch: { code: b.code, name: b.name, timezone: b.timezone } };
}
const ping = (ctx, r, extra = {}) => ctx.bus && ctx.bus.publish([`staff:${r.branch_id}`, 'staff:*'], 'reservation', { id: r.id, ref: r.ref, status: r.status, ...extra });
const say = (ctx, b, r, template, extra = {}) => wa.queueTemplate(ctx, { branch: b, phone: r.phone, template,
  params: { name: r.name, ref: r.ref, when: describeInstant(new Date(r.starts_at), b.timezone, ctx.now()), party: String(r.party_size), branch: b.name, ...extra }, dedupe: `rsv:${r.id}:${template}` });

export function slots(ctx, b, ymd, party) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || '')) throw new HttpError(400, 'Date must look like 2026-12-05.');
  party = Number(party || 2);
  const out = [], now = ctx.now(), earliest = now.getTime() + LEAD_MIN * 60000, latest = now.getTime() + MAX_DAYS * 86400000;
  for (const iv of intervalsFor(ctx.db, b.id, ymd)) {
    for (let m = iv.s; m + DURATION_MIN <= iv.e; m += 30) {
      const start = zonedToUtc(ymd, m, b.timezone), end = new Date(start.getTime() + DURATION_MIN * 60000);
      if (start.getTime() < earliest || start.getTime() > latest) continue;
      out.push({ iso: start.toISOString(), time: `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, available: hasCapacity(ctx.db, b.id, party, start.toISOString(), end.toISOString()) });
    }
  }
  return out;
}

export function request(ctx, input) {
  const b = branchOf(ctx, input.branch);
  if (!b) throw new HttpError(404, 'Unknown branch.');
  const name = String(input.name || '').trim();
  if (name.length < 2 || name.length > 80) throw new HttpError(400, 'Please enter your name.');
  const phone = normPhone(input.phone, b.dial_code);
  if (!validPhone(phone)) throw new HttpError(400, 'Please enter a valid phone number.');
  const party = Number(input.party_size);
  if (!Number.isInteger(party) || party < 1 || party > MAX_PARTY) throw new HttpError(400, `Party size must be between 1 and ${MAX_PARTY}.`);
  let start;
  if (input.date && input.time) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new HttpError(400, 'Please choose a valid date and time.');
    const [h, mi] = input.time.split(':').map(Number);
    start = zonedToUtc(input.date, h * 60 + mi, b.timezone);
  } else if (input.starts_at) start = new Date(input.starts_at);
  if (!start || isNaN(start)) throw new HttpError(400, 'Please choose a date and time.');
  const now = ctx.now(), end = new Date(start.getTime() + DURATION_MIN * 60000);
  if (start.getTime() < now.getTime() + LEAD_MIN * 60000) throw new HttpError(422, `Please book at least ${LEAD_MIN} minutes ahead.`);
  if (start.getTime() > now.getTime() + MAX_DAYS * 86400000) throw new HttpError(422, `We take bookings up to ${MAX_DAYS} days ahead.`);
  const notes = String(input.notes || '').trim().slice(0, 300) || null;
  const idem = input.idempotency_key ? `${b.id}:${String(input.idempotency_key).slice(0, 80)}` : null;
  return tx(ctx.db, () => {
    const dup = (idem && get(ctx.db, 'SELECT * FROM reservations WHERE idem=?', idem))
      || get(ctx.db, `SELECT * FROM reservations WHERE branch_id=? AND phone=? AND starts_at=? AND status IN ${ACTIVE}`, b.id, phone, start.toISOString());
    if (dup) return { reservation: view(ctx, dup), duplicate: true };
    if (!fitsOpen(ctx.db, b, start, DURATION_MIN)) throw new HttpError(422, 'We are not open for the whole booking at that time. Please choose a time within opening hours.');
    const biggest = all(ctx.db, 'SELECT MAX(seats) AS m FROM dining_tables WHERE branch_id=? AND active=1', b.id)[0].m || 0;
    if (party > biggest) throw new HttpError(422, biggest ? `Our largest table seats ${biggest}. For bigger groups please call the restaurant.` : 'Table booking is not available at this branch.');
    if (!hasCapacity(ctx.db, b.id, party, start.toISOString(), end.toISOString())) throw new HttpError(409, 'Sorry, we are fully booked at that time. Please try another time.');
    const day = zoned(start, b.timezone), at = iso(ctx);
    const n = get(ctx.db, 'SELECT COUNT(*) AS c FROM reservations WHERE branch_id=? AND substr(created_at,1,10)=?', b.id, at.slice(0, 10)).c + 1;
    const ref = `${b.code}-R${String(day.mo).padStart(2, '0')}${String(day.d).padStart(2, '0')}-${String(n).padStart(3, '0')}`;
    run(ctx.db, 'INSERT INTO customers(phone,name,created_at) VALUES(?,?,?) ON CONFLICT(phone) DO UPDATE SET name=excluded.name', phone, name, at);
    const cust = get(ctx.db, 'SELECT id FROM customers WHERE phone=?', phone);
    const res = run(ctx.db, `INSERT INTO reservations(ref,token,branch_id,customer_id,name,phone,party_size,starts_at,ends_at,status,notes,idem,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,'requested',?,?,?,?)`, ref, rid(12), b.id, cust.id, name, phone, party, start.toISOString(), end.toISOString(), notes, idem, at, at);
    const r = get(ctx.db, 'SELECT * FROM reservations WHERE id=?', Number(res.lastInsertRowid));
    say(ctx, b, r, 'reservation_received');
    ping(ctx, r);
    return { reservation: view(ctx, r), duplicate: false };
  });
}

/** One status change. Staff actors may do any allowed step; a customer may only cancel before the booking time. */
export function setStatus(ctx, actor, id, to, { table_id, reason } = {}) {
  return tx(ctx.db, () => {
    const r = get(ctx.db, 'SELECT * FROM reservations WHERE id=?', id);
    if (!r) throw new HttpError(404, 'Reservation not found.');
    const b = get(ctx.db, 'SELECT * FROM branches WHERE id=?', r.branch_id);
    if (!(NEXT[r.status] || []).includes(to)) throw new HttpError(409, `A ${r.status.replace('_', ' ')} reservation can't be changed to ${to.replace('_', ' ')}.`);
    if (actor.type !== 'staff' && (to !== 'cancelled' || new Date(r.starts_at) <= ctx.now())) throw new HttpError(409, 'This booking can no longer be cancelled online. Please contact the restaurant.');
    let tableId = r.table_id, why = r.reason;
    if (to === 'confirmed') {
      const free = freeTables(ctx.db, r.branch_id, r.party_size, r.starts_at, r.ends_at, r.id);
      if (table_id != null) {
        const t = get(ctx.db, 'SELECT * FROM dining_tables WHERE id=? AND branch_id=? AND active=1', Number(table_id), r.branch_id);
        if (!t) throw new HttpError(400, 'Unknown table for this branch.');
        if (t.seats < r.party_size) throw new HttpError(422, `Table ${t.label} seats ${t.seats}, but the party is ${r.party_size}.`);
        if (!free.some((x) => x.id === t.id)) throw new HttpError(409, `Table ${t.label} is already booked at that time.`);
        tableId = t.id;
      } else {
        if (!free.length) throw new HttpError(409, 'No suitable table is free at that time.');
        tableId = free[0].id;
      }
    }
    if (to === 'rejected') { why = String(reason || '').trim(); if (why.length < 3) throw new HttpError(400, 'Please give the customer a reason.'); }
    if (to === 'cancelled') why = String(reason || (actor.type === 'staff' ? 'Cancelled by the restaurant' : 'Cancelled by customer')).trim().slice(0, 200);
    run(ctx.db, 'UPDATE reservations SET status=?, table_id=?, reason=?, updated_at=? WHERE id=?', to, tableId, why, iso(ctx), r.id);
    const n = get(ctx.db, 'SELECT * FROM reservations WHERE id=?', r.id);
    if (actor.type === 'staff') audit(ctx, actor, `reservation.${to}`, 'reservation', r.id, `${r.ref}${why ? ': ' + why : ''}`);
    const label = tableId ? get(ctx.db, 'SELECT label FROM dining_tables WHERE id=?', tableId).label : '';
    if (to === 'confirmed') say(ctx, b, n, 'reservation_confirmed', { table: label });
    if (to === 'rejected') say(ctx, b, n, 'reservation_rejected', { reason: why });
    if (to === 'cancelled') say(ctx, b, n, 'reservation_cancelled', { reason: why });
    ping(ctx, n);
    return view(ctx, n);
  });
}

export function byToken(ctx, token) { const r = get(ctx.db, 'SELECT * FROM reservations WHERE token=?', token); return r ? view(ctx, r) : null; }

export function list(ctx, staff, { branch, scope = 'upcoming', q } = {}) {
  const where = [], p = [];
  if (staff.branch_id != null) { where.push('r.branch_id=?'); p.push(staff.branch_id); }
  else if (branch) { const b = branchOf(ctx, branch); if (b) { where.push('r.branch_id=?'); p.push(b.id); } }
  if (scope === 'upcoming') { where.push(`r.status IN ${ACTIVE} AND r.ends_at>=?`); p.push(iso(ctx)); }
  else if (scope === 'past') { where.push(`(r.status NOT IN ${ACTIVE} OR r.ends_at<?)`); p.push(iso(ctx)); }
  if (q) { where.push('(r.ref LIKE ? OR r.name LIKE ? OR r.phone LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  const rows = all(ctx.db, `SELECT r.* FROM reservations r ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY r.starts_at ${scope === 'past' ? 'DESC' : 'ASC'} LIMIT 200`, ...p);
  return rows.map((r) => view(ctx, r));
}

export const tablesFor = (db, branchId) => all(db, 'SELECT * FROM dining_tables WHERE branch_id=? ORDER BY active DESC, label', branchId);
export function saveTable(ctx, staff, branchId, id, x) {
  const label = String(x.label ?? '').trim(), seats = Number(x.seats), area = x.area || 'indoor';
  if (id == null && (!label || label.length > 20)) throw new HttpError(400, 'Table name is required (up to 20 characters).');
  if (x.seats != null && (!Number.isInteger(seats) || seats < 1 || seats > 30)) throw new HttpError(400, 'Seats must be between 1 and 30.');
  if (!AREAS.includes(area)) throw new HttpError(400, `Area must be one of: ${AREAS.join(', ')}.`);
  try {
    if (id == null) {
      const r = run(ctx.db, 'INSERT INTO dining_tables(branch_id,label,seats,area,qr_token) VALUES(?,?,?,?,?)', branchId, label, seats, area, rid(9));
      audit(ctx, staffActor(staff), 'table.create', 'table', Number(r.lastInsertRowid), `${label} (${seats})`);
      return get(ctx.db, 'SELECT * FROM dining_tables WHERE id=?', Number(r.lastInsertRowid));
    }
    const t = get(ctx.db, 'SELECT * FROM dining_tables WHERE id=?', id);
    if (!t) throw new HttpError(404, 'Unknown table.');
    run(ctx.db, 'UPDATE dining_tables SET label=?, seats=?, area=?, active=? WHERE id=?', label || t.label, x.seats != null ? seats : t.seats, x.area ? area : t.area, x.active != null ? +!!x.active : t.active, id);
    audit(ctx, staffActor(staff), 'table.update', 'table', id, x);
    return get(ctx.db, 'SELECT * FROM dining_tables WHERE id=?', id);
  } catch (e) { if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'A table with that name already exists.'); throw e; }
}
export { CUSTOMER };
