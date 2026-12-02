import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { boot, order, templates } from './helpers.js';

function mockGraph(handler) {
  const seen = [];
  const s = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { const body = b ? JSON.parse(b) : null; seen.push({ url: req.url, auth: req.headers.authorization, body }); handler(seen.length, body, res); }); });
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r({ s, seen, base: `http://127.0.0.1:${s.address().port}` })));
}
const env = (base) => ({ WA_PROVIDER: 'cloud', WA_TOKEN: 'tok', WA_PHONE_NUMBER_ID: '555', WA_VERIFY_TOKEN: 'verify-me', WA_APP_SECRET: 'appsecret', WA_GRAPH_BASE: base });

test('Cloud API adapter: correct request shape, retry on 5xx, permanent failure on 4xx', async () => {
  const g = await mockGraph((n, body, res) => {
    res.setHeader('content-type', 'application/json');
    if (n === 1) { res.statusCode = 500; return res.end('{"error":{"message":"boom"}}'); }
    if (body.template?.name === 'order_confirmed' || n > 1) { res.statusCode = 200; return res.end(JSON.stringify({ messages: [{ id: 'wamid.ABC' }] })); }
  });
  const t = await boot({ env: env(g.base), cfg: {} });
  try {
    await t.api('POST', '/api/orders', order({ name: 'Sara Ahmed' }));
    await t.tickWa();
    assert.equal(t.q1('SELECT status, attempts FROM wa_messages').status, 'queued', '5xx is retried');
    t.advance(2000); await t.tickWa();
    const m = t.q1('SELECT status, provider, provider_msg_id FROM wa_messages');
    assert.deepEqual({ ...m }, { status: 'sent', provider: 'cloud', provider_msg_id: 'wamid.ABC' });
    const sent = g.seen[1];
    assert.equal(sent.url, '/v21.0/555/messages'); assert.equal(sent.auth, 'Bearer tok');
    assert.equal(sent.body.type, 'template'); assert.equal(sent.body.template.name, 'order_confirmed'); assert.equal(sent.body.to.length > 8, true);
    assert.equal(sent.body.template.components[0].parameters[0].text, 'Sara');
    assert.ok(t.q1('SELECT body FROM wa_messages').body.includes('Sara'));
  } finally { await t.close(); g.s.close(); }

  const bad = await mockGraph((n, b, res) => { res.statusCode = 400; res.setHeader('content-type', 'application/json'); res.end('{"error":{"message":"Recipient not in allowed list"}}'); });
  const t2 = await boot({ env: env(bad.base) });
  try {
    await t2.api('POST', '/api/orders', order());
    await t2.tickWa();
    const m = t2.q1('SELECT status, attempts, last_error FROM wa_messages');
    assert.equal(m.status, 'failed'); assert.equal(m.attempts, 1); assert.match(m.last_error, /allowed list/);
  } finally { await t2.close(); bad.s.close(); }

  const nocred = await boot({ env: { WA_PROVIDER: 'cloud' } });
  try {
    const r = await nocred.api('POST', '/api/orders', order()); assert.equal(r.status, 201, 'orders work without WhatsApp credentials');
    await nocred.tickWa(); assert.match(nocred.q1('SELECT last_error e FROM wa_messages').e, /credentials missing/);
  } finally { await nocred.close(); }
});

test('Cloud API webhook: verification handshake, signature check, delivery receipts and inbound messages', async () => {
  const g = await mockGraph((n, b, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ messages: [{ id: `wamid.${n}` }] })); });
  const t = await boot({ env: env(g.base) });
  try {
    assert.equal((await fetch(`${t.base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345`)).status, 200);
    assert.equal((await (await fetch(`${t.base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345`)).text()), '12345');
    assert.equal((await fetch(`${t.base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`)).status, 403);
    const o = await t.api('POST', '/api/orders', order({ phone: '03005550101' }));
    await t.tickWa();
    const wamid = t.q1('SELECT provider_msg_id p FROM wa_messages').p;
    const post = (payload, sig) => {
      const raw = JSON.stringify(payload);
      return fetch(`${t.base}/api/webhooks/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig === undefined ? 'sha256=' + crypto.createHmac('sha256', 'appsecret').update(raw).digest('hex') : sig }, body: raw });
    };
    const status = (s) => ({ entry: [{ changes: [{ value: { metadata: { display_phone_number: '923001234567' }, statuses: [{ id: wamid, status: s }] } }] }] });
    assert.equal((await post(status('delivered'), 'sha256=bad')).status, 401);
    assert.equal(t.q1('SELECT status FROM wa_messages').status, 'sent');
    assert.equal((await post(status('delivered'))).status, 200);
    assert.equal(t.q1('SELECT status FROM wa_messages').status, 'delivered');
    assert.equal((await post(status('read'))).status, 200);
    assert.equal(t.q1('SELECT status FROM wa_messages WHERE direction=\'out\'').status, 'read');
    const inbound = { entry: [{ changes: [{ value: { metadata: { display_phone_number: '923001234567' }, messages: [{ from: '923005550101', id: 'wamid.in1', type: 'text', text: { body: `status ${o.body.order_no}` } }] } }] }] };
    assert.equal((await post(inbound)).status, 200);
    assert.equal((await post(inbound)).status, 200, 'duplicate webhook delivery is ignored');
    assert.equal(t.q("SELECT * FROM wa_messages WHERE direction='in'").length, 1);
    await t.tickWa();
    const reply = t.q("SELECT body FROM wa_messages WHERE direction='out' AND kind='session'");
    assert.equal(reply.length, 1); assert.match(reply[0].body, /is confirmed/);
    assert.equal((await t.api('GET', '/api/sim/messages?phone=923005550101')).status, 404, 'simulator UI is off in cloud mode');
    assert.ok(templates(t, o.body.order_no).includes('order_confirmed'));
  } finally { await t.close(); g.s.close(); }
});
