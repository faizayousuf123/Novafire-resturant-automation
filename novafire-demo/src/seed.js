// Sample data for the portfolio demo. Every business detail here (names, prices, areas, phone numbers) is fictional.
import { openDb, run, get, all, tx } from './db.js';
import { hashPassword } from './auth.js';
import { loadConfig } from './config.js';
import { nowIso } from './util.js';
import { pathToFileURL } from 'node:url';

const CATS = [['steaks', 'Steaks'], ['burgers', 'Burgers'], ['pizza', 'Pizza'], ['sweets', 'Sweets']];
// slug, category, name, description, image, pos, zoom, prep, prices in major units {PKR, AED, GBP, USD}
const ITEMS = [
  ['flame-grilled-steak-platter', 'steaks', 'Flame-Grilled Steak Platter', 'Sirloin strips over charcoal with grilled peppers', 'steak1', '50% 50%', 1, 18, { PKR: 3290, AED: 78, GBP: 18.5, USD: 24 }],
  ['ribeye-plate', 'steaks', 'Ribeye Plate', 'Grill-marked ribeye, crispy bites, two dipping sauces', 'steak2', '50% 60%', 1, 20, { PKR: 3890, AED: 92, GBP: 22, USD: 28 }],
  ['mixed-grill-skewers', 'steaks', 'Mixed Grill & Skewers', 'Charcoal steak with onion and pepper skewers', 'steak1', '92% 62%', 1.7, 22, { PKR: 3590, AED: 85, GBP: 20, USD: 26 }],
  ['meat-stack-smash', 'burgers', 'Meat Stack Smash', 'Smashed double patty, melted cheese, bacon', 'burger1', '30% 60%', 1, 12, { PKR: 1590, AED: 38, GBP: 9, USD: 12 }],
  ['cheddar-double-hold', 'burgers', 'Cheddar Double Hold', 'Two patties, molten cheddar, toasted bun', 'burger2', '50% 40%', 1, 12, { PKR: 1690, AED: 40, GBP: 9.5, USD: 13 }],
  ['classic-double-cheese', 'burgers', 'Classic Double Cheese', 'Double beef, cheese, tomato, onion, pickles', 'burger3', '50% 50%', 1, 12, { PKR: 1490, AED: 35, GBP: 8.5, USD: 11 }],
  ['heart-pepperoni', 'pizza', 'Heart Pepperoni', 'Mozzarella, heart-cut pepperoni, fresh basil', 'pizza1', '50% 45%', 1, 15, { PKR: 1590, AED: 38, GBP: 9.5, USD: 12 }],
  ['beef-pepperoni', 'pizza', 'Beef & Pepperoni', 'Spiced beef, pepperoni, stretchy cheese', 'pizza2', '50% 50%', 1, 15, { PKR: 1690, AED: 40, GBP: 10, USD: 13 }],
  ['supreme-veggie', 'pizza', 'Supreme Veggie', 'Mushrooms, olives, peppers, red onion', 'pizza3', '50% 50%', 1, 15, { PKR: 1490, AED: 35, GBP: 9, USD: 11 }],
  ['giant-cookie-pizza', 'sweets', 'Giant Cookie Pizza', 'Chocolate chip cookie, sliced to share', 'sweet1', '50% 50%', 1, 8, { PKR: 1190, AED: 28, GBP: 7, USD: 9 }],
  ['molten-lava-strawberry', 'sweets', 'Molten Lava & Strawberry', 'Warm chocolate centre, fresh strawberry', 'sweet2', '50% 50%', 1, 10, { PKR: 890, AED: 21, GBP: 5.5, USD: 7 }],
  ['lava-cake-gelato', 'sweets', 'Lava Cake & Gelato', 'Vanilla gelato, chocolate drizzle', 'sweet3', '50% 50%', 1, 10, { PKR: 990, AED: 24, GBP: 6, USD: 8 }],
];

const BASE_SETTINGS = {
  delivery_mode: 'area', kitchen_capacity: 6, load_extra_minutes: 8, late_grace_minutes: 5,
  prep_base: { delivery: 12, pickup: 10, dine_in: 8 },
  scheduled_orders_enabled: false, accept_orders: true, auto_delay_notify: false,
  payment_methods: ['cod', 'card', 'bank_transfer'],
  bank_details: { account_title: 'NOVAFIRE DEMO (not a real account)', bank: 'Demo Bank', account_no: '0000-0000000000', iban: 'XX00DEMO0000000000000000', easypaisa: '0300-0000000', jazzcash: '0300-0000000', note: 'Demo placeholders only. Replace in Admin > Branches before real use.' },
};
const BRANCHES = [
  { code: 'KHI', name: 'NOVAFIRE DHA Karachi', country: 'PK', currency: 'PKR', timezone: 'Asia/Karachi', dial: '92', lang: 'en', address: 'Phase 7, DHA, Karachi', lat: 24.7985, lng: 67.0552, phone: '+92 300 0000000', wa: '923001234567', tax: 0,
    settings: { ...BASE_SETTINGS, payment_methods: ['cod', 'card', 'jazzcash', 'easypaisa', 'bank_transfer'], scheduled_orders_enabled: true },
    zones: [['DHA Phase 7', 10000, 100000, 300000, 20], ['DHA Phase 6', 15000, 100000, 300000, 25], ['DHA Phase 5', 15000, 100000, 300000, 25], ['DHA Phase 8', 20000, 100000, 300000, 30], ['Clifton', 20000, 100000, 300000, 30]],
    hours: [[0, 6, '12:00', '02:00']] },
  { code: 'DXB', name: 'NOVAFIRE Dubai Marina', country: 'AE', currency: 'AED', timezone: 'Asia/Dubai', dial: '971', lang: 'en', address: 'Marina Walk, Dubai', lat: 25.0805, lng: 55.1403, phone: '+971 4 000 0000', wa: '97140000000', tax: 5,
    settings: { ...BASE_SETTINGS, payment_methods: ['cod', 'card', 'bank_transfer'] },
    zones: [['Dubai Marina', 800, 4000, 12000, 25], ['JLT', 800, 4000, 12000, 25], ['Business Bay', 1200, 5000, 15000, 35]],
    hours: [[0, 6, '11:00', '01:00']] },
  { code: 'LON', name: 'NOVAFIRE London Shoreditch', country: 'GB', currency: 'GBP', timezone: 'Europe/London', dial: '44', lang: 'en', address: 'Shoreditch High St, London', lat: 51.5246, lng: -0.0777, phone: '+44 20 0000 0000', wa: '442000000000', tax: 20,
    settings: { ...BASE_SETTINGS, delivery_mode: 'radius', payment_methods: ['card'], scheduled_orders_enabled: true },
    zones: [['Within 2 km', 250, 1500, 4000, 25, 2], ['Within 5 km', 400, 2000, 5000, 40, 5]],
    hours: [[2, 4, '12:00', '23:00'], [5, 6, '12:00', '00:00'], [0, 0, '12:00', '22:00']] }, // Monday closed
  { code: 'NYC', name: 'NOVAFIRE New York', country: 'US', currency: 'USD', timezone: 'America/New_York', dial: '1', lang: 'en', address: 'Lower East Side, New York', lat: 40.7203, lng: -73.9885, phone: '+1 212 000 0000', wa: '12120000000', tax: 8.875,
    settings: { ...BASE_SETTINGS, delivery_mode: 'radius', payment_methods: ['card', 'bank_transfer'] },
    zones: [['Within 3 km', 300, 2000, 5000, 25, 3], ['Within 8 km', 500, 2500, 6000, 40, 8]],
    hours: [[0, 6, '11:00', '23:00']] },
];

const STAFF = [
  ['manager@novafire.demo', 'Maryam (Manager)', ['admin'], null, null],
  ['owner@novafire.demo', 'Owner (all roles)', ['admin', 'kitchen', 'dispatch'], null, null],
  ['chef@novafire.demo', 'Chef Bilal', ['kitchen'], 1, null],
  ['dispatch@novafire.demo', 'Dispatcher Sana', ['dispatch'], 1, null],
  ['rider1@novafire.demo', 'Rider Ahmed', ['rider'], 1, '923001110001'],
  ['rider2@novafire.demo', 'Rider Hamza', ['rider'], 1, '923001110002'],
  ['waiter@novafire.demo', 'Waiter Imran', ['waiter'], 1, null],
];
export const DEMO_PASSWORD = 'demo1234';

const FAQ = [
  ['Can I cancel my order?', 'Orders can be cancelled before the kitchen starts preparing them. Tell us your order number and our team will check straight away.', 'cancel cancellation change'],
  ['Do you handle allergies?', 'Please write any allergy in the order notes. Our team will confirm with the kitchen. For serious allergies, contact the branch directly before ordering.', 'allergy allergies allergic gluten nuts dairy'],
  ['How do I get a refund?', 'Refund requests are reviewed by our team. Share your order number and the problem and we will follow up with you.', 'refund money back charged'],
  ['How can I contact the restaurant?', 'You can message us here on WhatsApp or call the branch phone number shown on the website.', 'contact phone call number reach'],
];

export function seed(db, { reset = false } = {}) {
  if (reset) {
    for (const t of ['screen_links','payment_proofs', 'invoices', 'reservations', 'dining_tables', 'assistant_log', 'support_tickets', 'wa_status_events', 'wa_messages', 'payments', 'order_events', 'order_items', 'order_counters', 'orders', 'customers', 'sessions', 'audit_log', 'faq', 'branch_menu', 'menu_items', 'menu_categories', 'delivery_zones', 'hours_overrides', 'opening_hours', 'staff', 'branches', 'app_state']) run(db, `DELETE FROM ${t}`);
  }
  if (get(db, 'SELECT id FROM branches LIMIT 1')) return false;
  tx(db, () => {
    CATS.forEach(([slug, name], i) => run(db, 'INSERT INTO menu_categories(slug,name,sort) VALUES(?,?,?)', slug, name, i));
    ITEMS.forEach((it, i) => {
      const cat = get(db, 'SELECT id FROM menu_categories WHERE slug=?', it[1]);
      run(db, 'INSERT INTO menu_items(category_id,slug,name,description,base_price,image,img_pos,img_zoom,prep_minutes,sort) VALUES(?,?,?,?,?,?,?,?,?,?)',
        cat.id, it[0], it[2], it[3], Math.round(it[8].PKR * 100), `img/${it[4]}.jpg`, it[5], it[6], it[7], i);
    });
    for (const b of BRANCHES) {
      const r = run(db, `INSERT INTO branches(code,name,country,currency,timezone,dial_code,language,address,lat,lng,phone,wa_number,tax_percent,settings) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        b.code, b.name, b.country, b.currency, b.timezone, b.dial, b.lang, b.address, b.lat, b.lng, b.phone, b.wa, b.tax, JSON.stringify(b.settings));
      const id = Number(r.lastInsertRowid);
      for (const [from, to, open, close] of b.hours) for (let d = from; d <= to; d++) run(db, 'INSERT INTO opening_hours(branch_id,weekday,open,close) VALUES(?,?,?,?)', id, d, open, close);
      for (const z of b.zones) run(db, 'INSERT INTO delivery_zones(branch_id,kind,name,radius_km,fee,min_order,free_over,eta_minutes) VALUES(?,?,?,?,?,?,?,?)',
        id, b.settings.delivery_mode, z[0], z[5] ?? null, z[1], z[2], z[3], z[4]);
      for (const it of all(db, 'SELECT id, slug FROM menu_items')) {
        const def = ITEMS.find((x) => x[0] === it.slug);
        const price = b.currency === 'PKR' ? null : Math.round(def[8][b.currency] * 100);
        // demo stock levels: a couple of tracked items so the low-stock alert and sold-out handling can be shown
        const stock = { 'ribeye-plate': 12, 'heart-pepperoni': 4, 'molten-lava-strawberry': 20 }[it.slug] ?? null;
        const available = b.code === 'LON' && it.slug === 'mixed-grill-skewers' ? 0 : 1;
        run(db, 'INSERT INTO branch_menu(branch_id,item_id,available,stock,price) VALUES(?,?,?,?,?)', id, it.id, available, stock, price);
      }
    }
    const demoHash = hashPassword(DEMO_PASSWORD); // one hash for all demo accounts keeps start-up fast
    for (const [email, name, roles, branch, phone] of STAFF) {
      run(db, 'INSERT INTO staff(email,name,pass_hash,roles,branch_id,phone) VALUES(?,?,?,?,?,?)', email, name, demoHash, JSON.stringify(roles), branch, phone);
    }
    for (const [q, a, k] of FAQ) run(db, 'INSERT INTO faq(branch_id,question,answer,keywords) VALUES(NULL,?,?,?)', q, a, k);
    run(db, 'INSERT INTO audit_log(at,action,entity,detail) VALUES(?,?,?,?)', nowIso(), 'seed', 'system', 'Demo data created');
  });
  return true;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const cfg = loadConfig();
  const db = openDb(cfg.dbPath);
  const did = seed(db, { reset: process.argv.includes('--reset') });
  console.log(did ? `Seeded demo data into ${cfg.dbPath}` : 'Database already has data (use --reset to start over).');
}
