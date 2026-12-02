import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { boot, order, CLOSED } from './helpers.js';

const ask = (t, message, extra = {}) => t.api('POST', '/api/assistant', { branch: 'KHI', message, ...extra }).then((r) => r.body);

test('assistant answers only from database facts and escalates what it cannot or must not handle', async () => {
  const t = await boot();
  try {
    let r = await ask(t, 'How much is the Heart Pepperoni?');
    assert.match(r.reply, /PKR 1,590/);
    // change the price in the DB: the answer follows the database, not memory
    const admin = await t.login('manager@novafire.demo');
    const id = t.q1("SELECT id FROM menu_items WHERE slug='heart-pepperoni'").id;
    await t.api('PATCH', `/api/admin/menu/1/${id}`, { price: 177700 }, admin);
    r = await ask(t, 'price of heart pepperoni pizza?');
    assert.match(r.reply, /PKR 1,777/);
    r = await ask(t, 'What are your opening hours?');
    assert.match(r.reply, /12:00 PM – 2:00 AM/); assert.match(r.reply, /open now/i);
    r = await ask(t, 'Do you deliver to DHA Phase 6?');
    assert.match(r.reply, /DHA Phase 6.*PKR 150/);
    r = await ask(t, 'Do you deliver to Mars?');
    assert.ok(!/yes/i.test(r.reply));
    r = await ask(t, 'Can I pay with JazzCash?');
    assert.match(r.reply, /JazzCash/);
    r = await ask(t, 'Can I pay with JazzCash?', { branch: 'LON' });
    const lon = await t.api('POST', '/api/assistant', { branch: 'LON', message: 'Can I pay with JazzCash cash or card?' });
    assert.ok(!/JazzCash/.test(lon.body.reply.replace(/JazzCash cash or card/, '')), 'London does not offer JazzCash');
    // complaints, refunds, cancellation requests, unknown questions -> tickets, no promises
    r = await ask(t, 'I want a refund, I was charged twice');
    assert.equal(r.escalated, true); assert.ok(r.ticket); assert.ok(!/refunded|we will refund/i.test(r.reply));
    r = await ask(t, 'the food was cold and the rider was rude');
    assert.equal(r.escalated, true);
    r = await ask(t, 'Is the moon made of cheese?');
    assert.equal(r.escalated, true);
    assert.equal(t.q("SELECT * FROM support_tickets WHERE status='open'").length, 3);
    // assistant never modified prices/stock/orders: price is exactly what the admin set
    assert.equal(t.q1('SELECT price FROM branch_menu WHERE branch_id=1 AND item_id=?', id).price, 177700);
  } finally { await t.close(); }
});

test('assistant order status is verified, honest about delays, and never claims delivery early', async () => {
  const t = await boot();
  try {
    const o = await t.api('POST', '/api/orders', order({ phone: '03001234567' }));
    let r = await ask(t, `Where is my order ${o.body.order_no}?`);
    assert.match(r.reply, /last 4 digits/i, 'web chat asks for verification');
    r = await ask(t, `${o.body.order_no} 9999`);
    assert.match(r.reply, /couldn't match/i);
    r = await ask(t, `${o.body.order_no} 4567`);
    assert.match(r.reply, /is confirmed/); assert.ok(!/delivered/i.test(r.reply));
    // late: honest, no invented promise
    t.advance(60 * 60000);
    const { tick } = await import('../src/jobs.js'); await tick(t.ctx);
    r = await ask(t, `${o.body.order_no} 4567`);
    assert.match(r.reply, /later than first estimated/); assert.match(r.reply, /can't promise/);
  } finally { await t.close(); }
});

test('WhatsApp conversation through the simulator: auto-reply, status by sender number, closed-hours reply, 24h window', async () => {
  const t = await boot();
  try {
    const o = await t.api('POST', '/api/orders', order({ phone: '03007654321' }));
    await t.tickWa();
    const send = (phone, text) => t.api('POST', '/api/sim/send', { branch: 'KHI', phone, text });
    await send('03007654321', `status ${o.body.order_no}`);
    await t.tickWa();
    const msgs = (await t.api('GET', '/api/sim/messages?phone=923007654321')).body;
    assert.equal(msgs.window_open, true);
    const last = msgs.messages[msgs.messages.length - 1];
    assert.equal(last.direction, 'out'); assert.equal(last.kind, 'session'); assert.match(last.body, /is confirmed/);
    // a different number cannot read this order
    await send('03111111111', `status ${o.body.order_no}`); await t.tickWa();
    const other = (await t.api('GET', '/api/sim/messages?phone=923111111111')).body.messages.pop();
    assert.match(other.body, /couldn't find order/);
    // 25 hours later a free-text message is refused by the window rule
    const { queueSession } = await import('../src/notifications.js');
    t.advance(25 * 3600e3);
    const m = queueSession(t.ctx, { branchId: 1, phone: '923007654321', body: 'late free text' });
    await t.tickWa();
    const row = t.q1('SELECT status, last_error FROM wa_messages WHERE id=?', m.id);
    assert.equal(row.status, 'failed'); assert.match(row.last_error, /24-hour/);
    // closed hours: greeting includes the next opening time
    t.setClock(CLOSED);
    await send('03007654321', 'hello'); await t.tickWa();
    const hi = (await t.api('GET', '/api/sim/messages?phone=923007654321')).body.messages.pop();
    assert.match(hi.body, /closed right now and open again today at 12:00 PM/);
  } finally { await t.close(); }
});

test('LLM mode uses the same read-only tools (tested against a mock Anthropic server)', async () => {
  const calls = [];
  const mock = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
      const body = JSON.parse(b); calls.push(body);
      const lastUser = body.messages[body.messages.length - 1];
      res.setHeader('content-type', 'application/json');
      if (typeof lastUser.content === 'string') return res.end(JSON.stringify({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'get_menu', input: {} }] }));
      const menu = JSON.parse(lastUser.content[0].content);
      res.end(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: `Cheapest is ${menu[0].name} at ${menu[0].price_text}` }] }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const t = await boot({ env: { ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.address().port}` } });
  try {
    const r = await ask(t, 'what do you have?');
    assert.match(r.reply, /Flame-Grilled Steak Platter at PKR 3,290/);
    assert.equal(calls.length, 2); assert.ok(calls[0].system.includes('Never invent'));
    assert.ok(calls[0].tools.every((x) => !/(update|set|delete|cancel|refund)/.test(x.name)), 'no write tools are exposed to the model');
  } finally { await t.close(); mock.close(); }
  // LLM down -> rule engine takes over
  const t2 = await boot({ env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } });
  try { assert.match((await ask(t2, 'opening hours?')).reply, /12:00 PM/); } finally { await t2.close(); }
});
