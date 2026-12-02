// Opening hours engine. Everything is evaluated in the branch's own time zone,
// so a London branch and a Karachi branch each open and close at their own local time.
import { all, get } from './db.js';
import { j } from './util.js';

const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function zoned(date, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
  }).formatToParts(date);
  const o = {};
  for (const p of parts) o[p.type] = p.value;
  return {
    y: +o.year, mo: +o.month, d: +o.day, h: +o.hour, mi: +o.minute, s: +o.second,
    wd: WD[o.weekday], ymd: `${o.year}-${o.month}-${o.day}`, minutes: +o.hour * 60 + +o.minute,
  };
}
const tzOffsetMs = (date, tz) => {
  const z = zoned(date, tz);
  return Date.UTC(z.y, z.mo - 1, z.d, z.h, z.mi, z.s) - Math.floor(date.getTime() / 1000) * 1000;
};
/** Converts a local date + minutes-after-midnight in a time zone to a real instant. */
export function zonedToUtc(ymd, minutes, tz) {
  const [y, mo, d] = ymd.split('-').map(Number);
  const guess = Date.UTC(y, mo - 1, d, 0, 0, 0) + minutes * 60000;
  let t = guess - tzOffsetMs(new Date(guess), tz);
  t = guess - tzOffsetMs(new Date(t), tz);
  return new Date(t);
}
export const addDays = (ymd, n) => {
  const [y, mo, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10);
};
const weekdayOf = (ymd) => { const [y, mo, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, d)).getUTCDay(); };
const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
export const minLabel = (m) => {
  m = ((m % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60), mi = m % 60, ap = h >= 12 ? 'PM' : 'AM';
  return `${((h + 11) % 12) + 1}:${String(mi).padStart(2, '0')} ${ap}`;
};

/** Open intervals for one local date, as minutes after midnight. An interval may end after 1440 (past midnight). */
export function intervalsFor(db, branchId, ymd) {
  const ov = get(db, 'SELECT * FROM hours_overrides WHERE branch_id=? AND date=?', branchId, ymd);
  const rows = ov
    ? (ov.closed ? [] : [{ open: ov.open, close: ov.close }])
    : all(db, 'SELECT open, close FROM opening_hours WHERE branch_id=? AND weekday=? ORDER BY open', branchId, weekdayOf(ymd));
  return rows.map((r) => { const s = toMin(r.open); let e = toMin(r.close); if (e <= s) e += 1440; return { s, e }; });
}

export function nextOpen(db, branch, from) {
  const z = zoned(from, branch.timezone);
  for (let off = 0; off <= 8; off++) {
    const ymd = addDays(z.ymd, off);
    for (const iv of intervalsFor(db, branch.id, ymd)) {
      const t = zonedToUtc(ymd, iv.s, branch.timezone);
      if (t > from) return t;
    }
  }
  return null;
}

export function describeInstant(date, tz, now = new Date()) {
  const a = zoned(date, tz), b = zoned(now, tz);
  const time = minLabel(a.minutes);
  if (a.ymd === b.ymd) return `today at ${time}`;
  if (a.ymd === addDays(b.ymd, 1)) return `tomorrow at ${time}`;
  return `${DAYS[a.wd]} at ${time}`;
}

/** Is the branch taking orders right now? Honours emergency/holiday overrides. */
export function branchStatus(db, branch, at = new Date()) {
  const tz = branch.timezone;
  const settings = j(branch.settings, {});
  const mo = settings.manual_override;
  const moActive = mo && (!mo.until || new Date(mo.until) > at);
  if (moActive && mo.mode === 'closed') {
    const base = mo.until ? new Date(mo.until) : null;
    const nxt = base ? nextOpen(db, branch, base) : null;
    return { open: false, reason: 'manual_closed', note: mo.reason || 'Temporarily closed', nextOpen: nxt && nxt.toISOString(), nextOpenLabel: nxt ? describeInstant(nxt, tz, at) : null, until_further_notice: !mo.until };
  }
  if (moActive && mo.mode === 'open') return { open: true, reason: 'manual_open', note: mo.reason || 'Open (override)', closesAt: mo.until || null };

  const z = zoned(at, tz);
  let cur = null;
  for (const iv of intervalsFor(db, branch.id, z.ymd)) if (z.minutes >= iv.s && z.minutes < iv.e) cur = zonedToUtc(z.ymd, iv.e, tz);
  const py = addDays(z.ymd, -1);
  for (const iv of intervalsFor(db, branch.id, py)) if (iv.e > 1440 && z.minutes < iv.e - 1440) cur = zonedToUtc(py, iv.e, tz);
  if (cur) return { open: true, reason: 'hours', closesAt: cur.toISOString(), closesLabel: describeInstant(cur, tz, at) };

  const nxt = nextOpen(db, branch, at);
  const ov = get(db, 'SELECT * FROM hours_overrides WHERE branch_id=? AND date=?', branch.id, z.ymd);
  return {
    open: false, reason: ov && ov.closed ? 'holiday' : 'hours', note: ov && ov.closed ? ov.reason : null,
    nextOpen: nxt && nxt.toISOString(), nextOpenLabel: nxt ? describeInstant(nxt, tz, at) : null,
  };
}

export function weeklyHours(db, branchId) {
  const out = [];
  for (let wd = 0; wd < 7; wd++) {
    const rows = all(db, 'SELECT open, close FROM opening_hours WHERE branch_id=? AND weekday=? ORDER BY open', branchId, wd);
    out.push({ weekday: wd, day: DAYS[wd], intervals: rows.map((r) => ({ open: r.open, close: r.close, label: `${minLabel(toMin(r.open))} – ${minLabel(toMin(r.close))}` })) });
  }
  return out;
}
export function hoursSentence(db, branch) {
  const w = weeklyHours(db, branch.id);
  const groups = [];
  for (const d of w) {
    const label = d.intervals.length ? d.intervals.map((i) => i.label).join(', ') : 'Closed';
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.to = d.day; else groups.push({ from: d.day, to: d.day, label });
  }
  return groups.map((g) => `${g.from === g.to ? g.from : g.from + '–' + g.to}: ${g.label}`).join('; ');
}

/** Bookable time slots for scheduled orders (inside opening hours, 30-minute steps, last slot 30 min before close). */
export function scheduleSlots(db, branch, from = new Date(), { days = 3, leadMin = 60, stepMin = 30, max = 60 } = {}) {
  const tz = branch.timezone, z = zoned(from, tz), out = [];
  const earliest = from.getTime() + leadMin * 60000;
  for (let off = 0; off <= days && out.length < max; off++) {
    const ymd = addDays(z.ymd, off);
    for (const iv of intervalsFor(db, branch.id, ymd)) {
      for (let m = iv.s; m <= iv.e - 30; m += stepMin) {
        const t = zonedToUtc(ymd, m, tz);
        if (t.getTime() >= earliest && out.length < max) out.push({ iso: t.toISOString(), label: `${describeInstant(t, tz, from)}` });
      }
    }
  }
  return out;
}
