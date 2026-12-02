// Tiny Server-Sent Events hub. Screens subscribe to topics and refetch when something changes.
export class Bus {
  constructor() { this.clients = new Set(); }
  subscribe(req, res, topics) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const c = { res, topics: new Set(topics) };
    this.clients.add(c);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20000);
    ping.unref?.();
    req.on('close', () => { clearInterval(ping); this.clients.delete(c); });
    return c;
  }
  publish(topics, event, data = {}) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of this.clients) {
      if (topics.some((t) => c.topics.has(t))) { try { c.res.write(msg); } catch { this.clients.delete(c); } }
    }
  }
  closeAll() { for (const c of this.clients) { try { c.res.end(); } catch {} } this.clients.clear(); }
}
