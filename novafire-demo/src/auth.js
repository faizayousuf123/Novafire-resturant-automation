// Staff authentication and role checks. Passwords use scrypt, sessions are random tokens
// stored only as SHA-256 hashes, and every protected route re-checks roles on the server.
import crypto from 'node:crypto';
import { get, run } from './db.js';
import { rid, sha, nowIso, HttpError, safeEq, j } from './util.js';

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
export function verifyPassword(pw, stored) {
  const [alg, salt, h] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !h) return false;
  return safeEq(crypto.scryptSync(pw, salt, 64).toString('hex'), h);
}
const DUMMY = hashPassword('not-a-real-password');

export const ROLES = ['admin', 'kitchen', 'dispatch', 'rider', 'waiter'];
export const publicStaff = (s) => ({
  id: s.id, name: s.name, email: s.email, phone: s.phone, roles: j(s.roles, []),
  branch_id: s.branch_id, rider_status: s.rider_status,
});

const tries = new Map();
function rateLimit(key) {
  const now = Date.now(), t = tries.get(key) || { n: 0, at: now };
  if (now - t.at > 5 * 60000) { t.n = 0; t.at = now; }
  tries.set(key, t);
  if (t.n >= 8) throw new HttpError(429, 'Too many login attempts. Please wait a few minutes.');
  return t;
}

export function login(ctx, email, password, ip = '') {
  email = String(email || '').trim().toLowerCase();
  if (!email || !password) throw new HttpError(400, 'Email and password are required.');
  const t = rateLimit(`${ip}|${email}`);
  const s = get(ctx.db, 'SELECT * FROM staff WHERE email=? AND active=1', email);
  const ok = verifyPassword(String(password), s ? s.pass_hash : DUMMY);
  if (!s || !ok) { t.n++; throw new HttpError(401, 'Invalid email or password.'); }
  t.n = 0;
  const token = rid(32);
  const exp = new Date(ctx.now().getTime() + ctx.cfg.sessionHours * 3600e3).toISOString();
  run(ctx.db, 'INSERT INTO sessions(token_hash,staff_id,created_at,expires_at) VALUES(?,?,?,?)', sha(token), s.id, ctx.now().toISOString(), exp);
  return { token, staff: publicStaff(s) };
}
export function logout(ctx, token) { if (token) run(ctx.db, 'DELETE FROM sessions WHERE token_hash=?', sha(token)); }

export function sessionStaff(ctx, token) {
  if (!token) return null;
  const r = get(ctx.db, `SELECT st.* FROM sessions se JOIN staff st ON st.id=se.staff_id
                         WHERE se.token_hash=? AND se.expires_at>? AND st.active=1`, sha(token), ctx.now().toISOString());
  return r ? publicStaff(r) : null;
}

/** Admin can do everything; other roles only what they hold. A person may hold several roles. */
export const hasRole = (staff, ...roles) => staff.roles.includes('admin') || roles.some((r) => staff.roles.includes(r));
export function need(staff, ...roles) {
  if (!staff) throw new HttpError(401, 'Please sign in.');
  if (!hasRole(staff, ...roles)) throw new HttpError(403, 'Your role does not allow this action.');
}
export const canAccessBranch = (staff, branchId) => staff.branch_id == null || staff.branch_id === branchId;
export function needBranch(staff, branchId) {
  if (!canAccessBranch(staff, branchId)) throw new HttpError(403, 'You do not have access to this branch.');
}
