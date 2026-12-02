# API summary

All request bodies are JSON (`Content-Type: application/json` is required on every POST/PUT/PATCH/DELETE). Staff routes use an HttpOnly session cookie from `POST /api/auth/login`. Money is always integer **minor units** (paisa, fils, pence, cents).

## Public
| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | provider/mode info |
| GET | `/api/branches` | branches with currency, time zone, open/closed status, payment methods |
| GET | `/api/branches/:code/menu` | live menu (price, availability, low stock), delivery zones, schedule slots |
| POST | `/api/orders` | place an order. `Idempotency-Key` header or `idempotency_key`. 201 created, 200 duplicate, 422 saved-but-rejected (with `error`), 400 invalid |
| GET | `/api/track/:token` (+ `/stream` SSE) | customer order view |
| POST | `/api/track/:token/cancel` | customer cancel (only before cooking starts) |
| POST | `/api/assistant` | `{branch, message, session_id}` grounded assistant |
| GET | `/api/pay/:ref` · POST `/api/pay/:ref/submit` | sandbox payment page data / outcome |
| POST | `/api/webhooks/payments` | signed (`X-Sandbox-Signature`, HMAC-SHA256) payment events |
| GET/POST | `/api/webhooks/whatsapp` | Cloud API verification + signed events (`X-Hub-Signature-256`) |
| GET/POST | `/api/sim/*` | WhatsApp demo phone (simulator mode only) |

`POST /api/orders` body: `branch, name, phone, order_type (delivery|pickup|dine_in), items[{item: slug, qty}], payment_method, area | lat+lng, address, table_no, notes, scheduled_for`.

## Staff (roles in brackets; admin can do everything)
| Path | Roles |
|---|---|
| `GET /api/staff/orders`, `/api/staff/orders/:id`, `/api/staff/stream` | all staff (riders see only their jobs) |
| `POST /api/staff/orders/:id/transition {to, reason?}` | kitchen: confirm/reject/preparing/ready/collected/served · dispatch: dispatched · assigned rider: delivered · admin: any · cancel rules by stage |
| `POST /api/staff/orders/:id/assign {rider_id}` | dispatch, admin |
| `POST /api/staff/orders/:id/delay {minutes}` | kitchen, dispatch, admin (sends the delay message) |
| `GET /api/staff/riders` | dispatch, admin |
| `GET/PATCH /api/admin/menu…` | kitchen: availability + stock · admin: also prices |
| `/api/admin/dashboard, branches, hours, overrides, closure, zones, staff, notifications, tickets, payments, audit` | admin |

## Environment variables
See `.env.example`. None are required for the demo. WhatsApp and AI credentials are read only from the environment and never reach the browser.
