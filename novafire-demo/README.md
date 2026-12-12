# NOVAFIRE: restaurant order automation (portfolio demo)

A working end-to-end restaurant system: **customer website → order API → kitchen → dispatch → rider → delivered**, with automatic WhatsApp messages (simulated), sandbox payments, a grounded AI assistant, opening hours, delivery coverage and multi-branch / multi-country configuration.

> **This is a demo, not a live restaurant.** WhatsApp is simulated, payments are sandbox only (no real money, no card numbers collected), and every name, price, phone number and address is fictional.

## Run it (2 minutes, no installs)

Requires **Node.js 22.5 or newer**. There is nothing to `npm install`: it uses only Node's built-in SQLite, HTTP and crypto.

```bash
node server.js          # then open http://localhost:3000
npm test                # 24 automated tests
```

| Open | What it is |
|---|---|
| `/` | The NOVAFIRE website, now backed by the live API (menu, prices, stock, branch, hours, checkout, assistant chat) |
| `/staff` | Staff app: Kitchen, Dispatch, Rider, Admin. Demo logins are shown on the sign-in screen (password `demo1234`) |
| `/phone` | **WhatsApp demo phone**: the customer's side. Messages, delivery ticks, replies to questions |
| `/track/<token>` | Customer order tracking (link is shown after ordering) |
| `/pay/<ref>` | Sandbox hosted payment page (card / JazzCash / Easypaisa look-alikes) |

Demo logins: `manager@novafire.demo` (admin), `chef@novafire.demo` (kitchen), `dispatch@novafire.demo`, `rider1@novafire.demo`, `rider2@novafire.demo`, `owner@novafire.demo` (admin + kitchen + dispatch).

### Suggested 5-minute demo
1. Open `/phone` in one tab and `/staff` (as chef) in another.
2. On `/`, add dishes, choose delivery area *DHA Phase 7*, use phone `03001234567`, place the order. If Karachi is closed at that moment, either schedule it, switch to another open branch, or sign in as manager → Admin → Hours → *Manual open*.
3. Watch the WhatsApp **confirmed** message arrive on `/phone`. In `/staff`: Start preparing → Mark ready. Sign in as dispatch: assign a rider → Dispatch. Sign in as rider: Mark delivered. Each step sends its own message.
4. Ask the phone chat "Where is my order …?", "Opening hours?" or "I want a refund" (the refund becomes a support ticket, not a promise).
5. Admin → Notifications → *Simulate WhatsApp outage*, place an order: the order still saves, the message retries with back-off and is sent when you switch the outage off.
6. Pay with JazzCash/Easypaisa/card (sandbox) and try the *declined* outcomes.

## What is real and what is simulated

| Real (working code, tested) | Simulated |
|---|---|
| Order API, validation, idempotency, order numbers, stock | The WhatsApp *network*: the simulator plays Meta's side, including delivery/read receipts |
| Status workflow, roles/permissions, audit log | The payment *gateway*: a sandbox page + signed webhook, no provider is contacted |
| Opening hours in each branch's time zone, closures, holidays, scheduled orders | Demo data (menu, riders, branches) |
| Delivery by area or radius, fees, minimums | |
| WhatsApp outbox, retry/back-off, duplicate prevention, 24-hour window rule | |
| Official WhatsApp Cloud API adapter + webhook signature check (tested against a mock Graph server) | Not tested against Meta's live servers |
| Optional LLM assistant engine (tested against a mock server) | Not tested against the live API |

## Architecture

* **Node.js 22 + SQLite** (`node:sqlite`), zero dependencies. Money is stored as integer minor units, times as UTC ISO strings and JSON in text columns, so the schema ports cleanly to **PostgreSQL/Supabase** when this becomes a hosted product.
* `src/schema.sql` the database · `src/orders.js` order engine and state machine · `src/hours.js` opening hours · `src/delivery.js` coverage · `src/notifications.js` WhatsApp templates, queue, providers · `src/payments.js` sandbox gateway · `src/assistant.js` grounded assistant · `src/auth.js` roles · `src/routes.js` HTTP API · `src/jobs.js` background rules (queue, payment expiry, scheduled orders, late detection).
* Realtime screens use Server-Sent Events (no WebSocket server needed).

### Order workflow
`received → (pending_review) → confirmed → preparing → ready → dispatched → delivered` (delivery) · `… → collected` (pickup) · `… → served` (dine-in) · plus `scheduled`, `awaiting_payment`, `cancelled`, `rejected`.

* Eligible orders **auto-confirm** (open, items available, address covered, no allergy note). Allergy notes go to staff review.
* Business refusals (closed, sold out, outside area, below minimum) are **saved as `rejected`** and the customer is told why. Only malformed input is refused without saving. An order is never silently lost, and a WhatsApp failure never blocks an order.
* Duplicate submissions are caught by an idempotency key and a 60-second content fingerprint.
* The customer is told a delay **only after staff confirm it** (or if an admin opts into `auto_delay_notify`). "Delivered" is sent only when the assigned rider marks it delivered.

### WhatsApp
`wa_messages` is both outbox and chat log. Messages are queued inside the order transaction, sent by a worker with exponential back-off, and move `queued → sent → delivered → read` **only from provider status events**. Free-text replies are allowed only inside the 24-hour window; order updates use templates. Template wording (English and Urdu) lives in `src/notifications.js`; the variable order is exactly what Meta template placeholders need.

### Multi-branch / multi-country
Branches carry their own currency, time zone, calling code, language, tax, payment methods, opening hours, per-date overrides, delivery mode (**named areas** or **radius rings**), menu availability, stock and prices. Seeded: Karachi (PKR), Dubai (AED), London (GBP, radius), New York (USD, radius). Admin → Branch settings can add another branch with no code change.

## Going live later (checklist)
1. **WhatsApp:** create a Meta Business account and WhatsApp Business app, verify a number, create and approve the 15 templates in `src/notifications.js` (same names and variable order), then set `WA_PROVIDER=cloud`, `WA_TOKEN`, `WA_PHONE_NUMBER_ID`, `WA_VERIFY_TOKEN`, `WA_APP_SECRET`, and point Meta's webhook at `/api/webhooks/whatsapp`.
2. **Payments:** write a provider adapter (JazzCash / Easypaisa / Stripe) next to `src/payments.js`. The webhook, idempotency, amount check and expiry logic stay. Real payments are intentionally blocked (`PAYMENT_MODE` other than `sandbox` refuses to start).
3. **Hosting + database:** move SQLite to PostgreSQL/Supabase, put the app behind HTTPS, set `DEMO_MODE=0`, change every demo password, set a real `SANDBOX_GATEWAY_SECRET` or remove the sandbox.
4. **Content:** real menu, prices, delivery zones, hours, rider accounts, tax and legal pages.

## Known limits
Single-process (fine for a demo; add a shared queue and database for several servers). Rate limiting and login throttling are in-memory. The assistant's rule engine is keyword based; the LLM mode is optional. No customer accounts or saved addresses. Screens are tested in Chromium only.

See `docs/API.md` for the endpoints and `docs/screenshots/` for the screens.


## Table reservations

Customers request a table on the website (date, guests, time from live availability). The request is checked on the server
(opening hours, at least 60 minutes ahead, up to 30 days, party size, no double-booking). The admin confirms it
(a table is assigned automatically or chosen by hand) or rejects it with a reason, and the guest gets automatic WhatsApp
messages (simulated). Admin screen: **Admin → Reservations** (list, confirm/reject, seated, no-show, cancel, manage tables).
API: `GET /api/branches/:code/reservation-slots`, `POST /api/reservations`, `GET /api/reservations/:token`,
`POST /api/reservations/:token/cancel`, and `/api/admin/reservations`, `/api/admin/branches/:id/tables` for staff.
Not built: reminders before the booking and automatic no-show marking.

## Dine-in by QR, kitchen display, waiter, bills (v3)

**Flow.** Customer scans the QR on a table (`/t/<token>`) → orders (name + phone) → "Thank you" page shows the order, the total and where to send money (bank / Easypaisa / JazzCash) → the order appears at once on the admin and kitchen screens with a bell, banner and sound → kitchen *Accepts* (sets prep time), *Preparing*, *Ready* → waiter marks *Served* → a draft invoice for the table is created automatically → when the guests finish, the waiter or admin taps *Meal finished: send bill* → the bill appears on the customer's order page and can be shared as plain text on WhatsApp from the staff member's own phone (free, no link). Online customers use the normal website (no QR) with delivery or pickup and the same payment page. Cash on delivery stays available. There is no POS, cashier or counter ordering.

**Roles.** `admin` (super admin: everything), `kitchen` (table, food, quantity, instructions, prep status only), `waiter` (dine-in ready/serve, meal finished), `dispatch`, `rider` (own deliveries only). Restrictions are enforced in the API: the kitchen/waiter responses do not contain prices, totals, payment data or customer contact details (see `test/brief.test.js`). Sessions last 7 days, so staff log in once.

**Payments.** Bank transfer, Easypaisa and JazzCash are *manual*: the customer submits a transaction ID (and optional screenshot); an admin verifies it against the real statement by typing the exact amount received. A claim alone never marks an order paid. Admin can also record cash / card-machine payments. Reports count only verified/recorded payments as revenue; pending amounts are shown separately. Card/JazzCash/Easypaisa *online* buttons remain a sandbox.

**Admin screens.** Payment proofs, Table bills (create/print invoice with amount in words), Reports (by table, channel, method, CSV), Table QR codes (print), Reservations.

**Honest limits.** WhatsApp is a simulation (a real Business API account is needed for automatic messages). No real payment gateway: bank/wallet confirmation is manual. Menu items have no variations/modifiers (only free-text instructions). Waiters see all dine-in tables of the branch (no per-waiter table assignment yet). The demo bank details are placeholders.

## Status and next version

Complete and tested: website ordering, kitchen / dispatch / rider / admin screens, role-based access, simulated WhatsApp, sandbox payments, multi-branch settings, table reservations. Works on desktop, tablet and phone (checked at 390, 820 and 1440 px wide, no sideways scrolling).

Ideas for a next version (not built):
- Broadcast a ready order to nearby riders, who answer "I'm on my way" or "Out of route"; the nearest rider gets the job (needs live rider GPS).
- Customer feedback ratings and order history.
- Menu photo upload in admin; reminders before reservations.
- A real payment provider and the live WhatsApp Business API (both need live credentials).
