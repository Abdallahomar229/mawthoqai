'use strict';
// Creates the PayPal product, subscription plans and webhook automatically
// once the owner has pasted PAYPAL_CLIENT_ID + PAYPAL_CLIENT_SECRET at /admin.
// Plan IDs are stored in the settings table, so nothing has to be made by hand.

const TIERS = {
  starter: { price: 299, label: 'Starter' },
  growth:  { price: 599, label: 'Growth' },
  lead:    { price: 999, label: 'Lead' },
};
// Setting keys per tier: monthly regular, monthly launch (30% off first 3 months), yearly (= 10 months).
const keyFor = (tier, variant) => 'PAYPAL_PLAN_' + tier.toUpperCase() + (variant === 'monthly' ? '' : '_' + variant.toUpperCase());

function host(env) { return env.PAYPAL_ENV === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com'; }

async function token(env) {
  const r = await fetch(host(env) + '/v1/oauth2/token', { method: 'POST', body: 'grant_type=client_credentials',
    headers: { Authorization: 'Basic ' + Buffer.from(env.PAYPAL_CLIENT_ID + ':' + env.PAYPAL_CLIENT_SECRET).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' } });
  const j = await r.json();
  if (!j.access_token) throw new Error('paypal auth: ' + (j.error_description || r.status));
  return j.access_token;
}

async function api(env, tok, path, body, idem) {
  const headers = { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  if (idem) headers['PayPal-Request-Id'] = idem;
  const r = await fetch(host(env) + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(path + ' ' + r.status + ' ' + (j.message || j.name || '') + ((j.details || [])[0] ? ' [' + (j.details[0].field || '') + ' ' + (j.details[0].issue || '') + ']' : ''));
  return j;
}

const money = (v) => ({ value: v.toFixed(2), currency_code: 'USD' });
const regular = (seq, unit, price) => ({ frequency: { interval_unit: unit, interval_count: 1 }, tenure_type: 'REGULAR', sequence: seq, total_cycles: 0, pricing_scheme: { fixed_price: money(price) } });

function planBody(productId, tier, variant) {
  const t = TIERS[tier];
  const base = { product_id: productId, status: 'ACTIVE',
    payment_preferences: { auto_bill_outstanding: true, setup_fee_failure_action: 'CONTINUE', payment_failure_threshold: 2 } };
  if (variant === 'yearly') return { ...base, name: `Mawthoq AI ${t.label} — yearly`, description: `${t.label} plan, billed yearly (10 months price)`, billing_cycles: [regular(1, 'YEAR', t.price * 10)] };
  if (variant === 'launch') return { ...base, name: `Mawthoq AI ${t.label} — launch offer`, description: `${t.label} plan, 30% off the first 3 months`,
    billing_cycles: [{ frequency: { interval_unit: 'MONTH', interval_count: 1 }, tenure_type: 'TRIAL', sequence: 1, total_cycles: 3, pricing_scheme: { fixed_price: money(Math.round(t.price * 0.7)) } }, regular(2, 'MONTH', t.price)] };
  return { ...base, name: `Mawthoq AI ${t.label} — monthly`, description: `${t.label} plan, billed monthly`, billing_cycles: [regular(1, 'MONTH', t.price)] };
}

let running = null;
// save(key, value) persists a setting and must also set process.env[key].
async function ensure(env, save, baseUrl) {
  if (!env.PAYPAL_CLIENT_ID || !env.PAYPAL_CLIENT_SECRET) return { skipped: 'no keys' };
  if (running) return running;
  running = (async () => {
    const tok = await token(env);
    const made = [];
    let productId = env.PAYPAL_PRODUCT_ID;
    const need = [];
    for (const tier of Object.keys(TIERS)) for (const v of ['monthly', 'launch', 'yearly']) if (!env[keyFor(tier, v)]) need.push([tier, v]);
    if (need.length && !productId) {
      const p = await api(env, tok, '/v1/catalogs/products', { name: 'Mawthoq AI', description: 'Arabic AI-answer visibility service', type: 'SERVICE', ...(/^https:\/\//.test(baseUrl || '') ? { home_url: baseUrl } : {}) }, 'mai-product-v2');
      productId = p.id; await save('PAYPAL_PRODUCT_ID', productId); made.push('product');
    }
    for (const [tier, v] of need) {
      const p = await api(env, tok, '/v1/billing/plans', planBody(productId, tier, v), 'mai-plan-' + tier + '-' + v + '-v2');
      await save(keyFor(tier, v), p.id); made.push(keyFor(tier, v));
    }
    if (!env.PAYPAL_WEBHOOK_ID) {
      try {
        const w = await api(env, tok, '/v1/notifications/webhooks', { url: baseUrl + '/webhooks/paypal',
          event_types: ['BILLING.SUBSCRIPTION.ACTIVATED', 'BILLING.SUBSCRIPTION.CANCELLED', 'BILLING.SUBSCRIPTION.SUSPENDED', 'BILLING.SUBSCRIPTION.EXPIRED', 'PAYMENT.SALE.COMPLETED'].map((name) => ({ name })) });
        await save('PAYPAL_WEBHOOK_ID', w.id); made.push('webhook');
      } catch (e) { console.error('paypal webhook', e.message); }
    }
    return { made };
  })();
  try { return await running; } finally { running = null; }
}

module.exports = { ensure, keyFor, TIERS };
