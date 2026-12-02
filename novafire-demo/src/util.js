import crypto from 'node:crypto';

export const nowIso = () => new Date().toISOString();
export const rid = (n = 16) => crypto.randomBytes(n).toString('hex');
export const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
export const safeEq = (a, b) => {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
};

export class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

/** Phone numbers are stored as digits with the country calling code, e.g. 923001234567. */
export function normPhone(p, dial = '') {
  let d = String(p || '').replace(/[^\d]/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0') && dial) d = dial + d.slice(1);
  return d;
}
export const validPhone = (d) => /^\d{8,15}$/.test(d);

/** Money is stored in minor units (cents/paisa/fils/pence). */
export function fmtMoney(minor, currency) {
  const v = (minor || 0) / 100;
  const frac = minor % 100 !== 0;
  return `${currency} ${v.toLocaleString('en-US', { minimumFractionDigits: frac ? 2 : 0, maximumFractionDigits: 2 })}`;
}

export const j = (v, d = null) => { try { return v == null ? d : JSON.parse(v); } catch { return d; } };

export function fmtLocal(date, tz, opts = {}) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true, ...opts }).format(date);
}
