// NOVAFIRE order-automation demo. Start with:  node server.js   (needs Node 22.5+; no npm install required)
import { createCtx, createServer, startJobs } from './src/app.js';

const ctx = createCtx();
ctx.publicUrl = process.env.PUBLIC_URL || `http://localhost:${ctx.cfg.port}`;
const server = createServer(ctx);
server.listen(ctx.cfg.port, () => {
  startJobs(ctx);
  console.log(`\n  NOVAFIRE demo running at ${ctx.publicUrl}`);
  console.log(`    Website ........ ${ctx.publicUrl}/`);
  console.log(`    Staff app ...... ${ctx.publicUrl}/staff   (demo logins are shown on the sign-in screen)`);
  console.log(`    Customer phone . ${ctx.publicUrl}/phone   (WhatsApp ${ctx.cfg.waProvider} mode)`);
  console.log(`    Payments ....... sandbox only, no real money`);
  console.log(`    Assistant ...... ${ctx.cfg.assistant.mode} engine\n`);
});
process.on('SIGINT', () => { server.close(); process.exit(0); });
