// One-tap kitchen / waiter screens: the admin shares a private link once; that device stays signed in (30 days)
// into a limited, hidden screen account. The account has the normal kitchen / waiter role, so the API still hides money and contact data.
import { all, get, run } from './db.js';
import { rid, sha, HttpError } from './util.js';
import { hashPassword } from './auth.js';

export const SCREEN_ROLES = ['kitchen', 'waiter'];
export const SCREEN_DOMAIN = '@screen.local';
const DAYS = 30;

function ensure(ctx, branch, role) {
  let l = get(ctx.db, 'SELECT * FROM screen_links WHERE branch_id=? AND role=?', branch.id, role);
  if (l) return l;
  const email = `${role}-${branch.code.toLowerCase()}${SCREEN_DOMAIN}`;
  let st = get(ctx.db, 'SELECT id FROM staff WHERE email=?', email);
  if (!st) {
    const r = run(ctx.db, 'INSERT INTO staff(email,name,pass_hash,roles,branch_id,phone) VALUES(?,?,?,?,?,NULL)', email, `${role === 'kitchen' ? 'Kitchen' : 'Waiter'} screen`, hashPassword(rid(24)), JSON.stringify([role]), branch.id);
    st = { id: Number(r.lastInsertRowid) };
  }
  run(ctx.db, 'INSERT INTO screen_links(branch_id,role,staff_id,token,created_at) VALUES(?,?,?,?,?)', branch.id, role, st.id, rid(18), ctx.now().toISOString());
  return get(ctx.db, 'SELECT * FROM screen_links WHERE branch_id=? AND role=?', branch.id, role);
}
export function listScreens(ctx, staff, base) {
  const out = [];
  for (const b of all(ctx.db, 'SELECT * FROM branches WHERE active=1 ORDER BY id')) {
    if (staff.branch_id != null && staff.branch_id !== b.id) continue;
    for (const role of SCREEN_ROLES) { const l = ensure(ctx, b, role); out.push({ branch_id: b.id, branch: b.name, role, url: `${base}/s/${l.token}` }); }
  }
  return out;
}
export function rotate(ctx, staff, branchId, role) {
  const b = get(ctx.db, 'SELECT * FROM branches WHERE id=?', Number(branchId));
  if (!b || !SCREEN_ROLES.includes(role)) throw new HttpError(400, 'Unknown branch or screen.');
  if (staff.branch_id != null && staff.branch_id !== b.id) throw new HttpError(403, 'Not allowed for this branch.');
  const l = ensure(ctx, b, role);
  run(ctx.db, 'UPDATE screen_links SET token=? WHERE id=?', rid(18), l.id);
  run(ctx.db, 'DELETE FROM sessions WHERE staff_id=?', l.staff_id); // every device using the old link is signed out
  return { ok: true };
}
/** Opening the private link signs this device in as the screen account. */
export function open(ctx, token) {
  const l = get(ctx.db, 'SELECT * FROM screen_links WHERE token=?', String(token));
  if (!l) throw new HttpError(404, 'This screen link is not valid any more. Ask the manager for the new one.');
  const t = rid(32), exp = new Date(ctx.now().getTime() + DAYS * 86400e3).toISOString();
  run(ctx.db, 'INSERT INTO sessions(token_hash,staff_id,created_at,expires_at) VALUES(?,?,?,?)', sha(t), l.staff_id, ctx.now().toISOString(), exp);
  return { token: t, maxAge: DAYS * 86400, role: l.role };
}
