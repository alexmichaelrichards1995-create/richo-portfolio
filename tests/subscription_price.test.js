// Verify the normal subscription entry point retains a free plan's known price.
const assert = require('node:assert/strict');
const { randomInt } = require('node:crypto');
const service = require('../subscriptions_service');

(async () => {
  const account = randomInt(100000000, 999999999);
  const plan = { id: 123, name: 'Price regression fixture' };
  await service.upsertSubscription(account, { ...plan, monthly_price_in_cents: 2900 });
  await service.upsertSubscription(account, { ...plan, monthly_price_in_cents: 0 });
  assert.strictEqual((await service.getSubscription(account)).monthly_price_in_cents, 0);
  await service.upsertSubscription(account, plan);
  assert.strictEqual((await service.getSubscription(account)).monthly_price_in_cents, null);
  console.log('OK: zero and unspecified subscription prices round-trip independently');
})().catch(error => { console.error(error); process.exitCode = 1; });
