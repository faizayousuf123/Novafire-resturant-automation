import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** All configuration comes from environment variables (see .env.example). Nothing secret is hard-coded. */
export function loadConfig(env = process.env, over = {}) {
  if (env.PAYMENT_MODE && env.PAYMENT_MODE !== 'sandbox') {
    throw new Error('This portfolio demo only supports PAYMENT_MODE=sandbox. Real payments are intentionally not implemented.');
  }
  return {
    root,
    port: Number(env.PORT || 3000),
    dbPath: env.DB_PATH || path.join(root, 'data', 'novafire.db'),
    publicDir: path.join(root, 'public'),
    demo: env.DEMO_MODE !== '0',                    // shows demo logins on the staff screen
    sessionHours: Number(env.SESSION_HOURS || 168),
    tickMs: Number(env.TICK_MS || 4000),            // background job interval

    waProvider: env.WA_PROVIDER || 'simulator',     // 'simulator' | 'cloud'
    wa: {
      token: env.WA_TOKEN || '',
      phoneId: env.WA_PHONE_NUMBER_ID || '',
      verifyToken: env.WA_VERIFY_TOKEN || '',
      appSecret: env.WA_APP_SECRET || '',
      apiVersion: env.WA_API_VERSION || 'v21.0',
      graphBase: env.WA_GRAPH_BASE || 'https://graph.facebook.com',
    },
    waMaxAttempts: Number(env.WA_MAX_ATTEMPTS || 5),
    waRetryBaseMs: Number(env.WA_RETRY_BASE_MS || 5000),
    simReceiptMs: Number(env.SIM_RECEIPT_MS || 1200), // simulated delivery receipt delay

    paymentMode: 'sandbox',
    gatewaySecret: env.SANDBOX_GATEWAY_SECRET || 'sandbox-only-secret',
    paymentExpiryMin: Number(env.PAYMENT_EXPIRY_MIN || 15),
    bankExpiryMin: Number(env.BANK_EXPIRY_MIN || 180),

    assistant: {
      mode: env.ANTHROPIC_API_KEY ? 'llm' : 'rules',
      key: env.ANTHROPIC_API_KEY || '',
      model: env.ASSISTANT_MODEL || 'claude-sonnet-5-5',
      baseUrl: env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
    },
    ...over,
  };
}
