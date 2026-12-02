// Delivery coverage. A branch is configured with either named areas or distance rings (radius).
import { all } from './db.js';
import { j, fmtMoney } from './util.js';

export function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371, rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function deliveryMode(branch) { return j(branch.settings, {}).delivery_mode || 'area'; }

export function zonesFor(db, branch) {
  return all(db, 'SELECT * FROM delivery_zones WHERE branch_id=? AND active=1 AND kind=? ORDER BY radius_km, name', branch.id, deliveryMode(branch));
}

export function resolveDelivery(db, branch, { area, lat, lng }, subtotal) {
  const mode = deliveryMode(branch);
  const zones = zonesFor(db, branch);
  let zone = null, distance = null;
  if (mode === 'area') {
    if (!area) return { ok: false, code: 'area_required', message: 'Please choose your delivery area.' };
    zone = zones.find((z) => z.name.toLowerCase() === String(area).toLowerCase());
    if (!zone) return { ok: false, code: 'outside_delivery_area', message: `Sorry, we do not deliver to "${area}" yet.` };
  } else {
    if (lat == null || lng == null || branch.lat == null) return { ok: false, code: 'location_required', message: 'Please share your location so we can check delivery coverage.' };
    distance = haversineKm(branch.lat, branch.lng, Number(lat), Number(lng));
    zone = zones.find((z) => distance <= z.radius_km);
    if (!zone) return { ok: false, code: 'outside_delivery_area', message: `Sorry, you are ${distance.toFixed(1)} km away and we deliver up to ${zones.length ? zones[zones.length - 1].radius_km : 0} km.`, distance };
  }
  if (subtotal < zone.min_order) {
    return { ok: false, code: 'below_minimum', minimum: zone.min_order, message: `The minimum delivery order for ${zone.name} is ${fmtMoney(zone.min_order, branch.currency)}.` };
  }
  const fee = zone.free_over != null && subtotal >= zone.free_over ? 0 : zone.fee;
  return { ok: true, zone, fee, eta: zone.eta_minutes, distance };
}
