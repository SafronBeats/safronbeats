'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const MOCK = path.join(__dirname, 'payment-integrity.mock.cjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let nextPort = 3400;
let passed = 0;

function makeBeats() {
  return Array.from({ length: 4 }, (_, i) => ({
    id: `beat-${i + 1}`,
    slug: `beat-${i + 1}`,
    title: `TEST BEAT ${i + 1}`,
    kind: 'beat',
    published: true,
    exclusiveSold: false,
    mp3: 'unused.mp3',
    wav: null,
    stems: null,
    prices: { basic: 9.95 },
    sales: 0,
  }));
}

function initialState(legacy) {
  return {
    stripeCreates: [],
    stripeRetrieves: 0,
    createdStripeSessionId: null,
    currentStripeSession: legacy ? {
      id: 'cs_legacy',
      status: 'complete',
      payment_status: 'paid',
      amount_total: 3980,
      currency: 'usd',
      client_reference_id: 'legacy-order',
      metadata: { orderId: 'legacy-order' },
      payment_intent: 'pi_legacy',
      customer_email: 'buyer@example.com',
    } : null,
    paypalTokens: 0,
    paypalCreates: [],
    paypalCaptures: 0,
    paypalShows: 0,
    currentPayPalOrder: null,
    lastCaptureHeaders: null,
  };
}

async function withServer(scenario, provider, options, fn) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), `sb-${scenario}-`));
  const dataDir = path.join(runtime, 'data');
  const uploadDir = path.join(runtime, 'uploads');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });
  const dbPath = path.join(dataDir, 'db.json');
  const statePath = path.join(runtime, 'state.json');
  const beats = makeBeats();
  const orders = [];

  if (options.exclusive) {
    beats[0].wav = 'unused.wav';
    beats[0].stems = 'unused.stems';
    beats[0].prices.exclusive = 99.95;
  }
  const seedOrder = (id, tier, amount, files, createdAt = new Date().toISOString()) => ({
    id,
    items: [{ beatId: beats[0].id, slug: beats[0].slug, title: beats[0].title, kind: 'beat', tier, tierName: tier === 'exclusive' ? 'Exclusive Rights' : 'Basic Lease', amount, files, licenseNo: `SB-${id}` }],
    subtotal: amount,
    bundleDiscount: 0,
    total: amount,
    currency: 'USD',
    buyer: { name: 'Seed Buyer', email: 'buyer@example.com', country: '' },
    provider: 'demo',
    providerRef: 'manual',
    status: 'pending',
    createdAt,
  });
  if (options.seedExclusiveConflict) {
    beats[0].exclusiveSold = true;
    orders.push(
      seedOrder('seed-exclusive', 'exclusive', 99.95, ['mp3', 'wav', 'stems']),
      seedOrder('seed-basic', 'basic', 9.95, ['mp3']),
    );
  }
  if (options.seedStaleExclusive) {
    orders.push(seedOrder('seed-stale-exclusive', 'exclusive', 99.95, ['mp3', 'wav', 'stems'], new Date(Date.now() - 16 * 60 * 1000).toISOString()));
  }
  if (options.seedStripeExclusiveConflict) {
    beats[0].exclusiveSold = true;
    const order = seedOrder('seed-stripe-exclusive', 'exclusive', 99.95, ['mp3', 'wav', 'stems']);
    Object.assign(order, { provider: 'stripe', providerSessionId: 'cs_seed_exclusive', providerRef: 'cs_seed_exclusive' });
    orders.push(order);
  }

  if (options.legacy || options.legacyValid) {
    orders.push({
      id: 'legacy-order',
      items: beats.map((b, i) => ({
        beatId: b.id,
        slug: b.slug,
        title: b.title,
        kind: 'beat',
        tier: 'basic',
        tierName: 'Basic Lease',
        amount: 9.95,
        files: ['mp3'],
        licenseNo: `SB-LEGACY-${i + 1}`,
      })),
      subtotal: 39.8,
      bundleDiscount: options.legacyValid ? 0 : 19.9,
      total: options.legacyValid ? 39.8 : 19.9,
      currency: 'USD',
      buyer: { name: 'Legacy Buyer', email: 'buyer@example.com', country: '' },
      provider: 'stripe',
      providerRef: 'cs_legacy',
      ...(options.legacyValid ? {} : { providerSessionId: 'cs_legacy' }),
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
  }

  fs.writeFileSync(dbPath, JSON.stringify({ beats, orders, meta: { secret: 'test-only-secret' } }, null, 2));
  const mockState = initialState(options.legacy || options.legacyValid);
  if (options.seedStripeExclusiveConflict) {
    mockState.currentStripeSession = {
      id: 'cs_seed_exclusive', status: 'complete', payment_status: 'paid', amount_total: 9995, currency: 'usd',
      client_reference_id: 'seed-stripe-exclusive', metadata: { orderId: 'seed-stripe-exclusive' },
      payment_intent: 'pi_seed_exclusive', customer_email: 'buyer@example.com',
    };
  }
  fs.writeFileSync(statePath, JSON.stringify(mockState, null, 2));

  const port = nextPort++;
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: runtime,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      UPLOAD_DIR: uploadDir,
      NODE_PATH: process.env.NODE_PATH || '',
      NODE_OPTIONS: `--require=${MOCK}`,
      MOCK_DIR: runtime,
      MOCK_SCENARIO: scenario,
      STRIPE_SECRET_KEY: provider === 'stripe' || options.stripeConfigured ? 'sk_test_only' : '',
      PAYPAL_CLIENT_ID: provider === 'paypal' ? 'test-client' : '',
      PAYPAL_SECRET: provider === 'paypal' ? 'test-secret' : '',
      ALLOW_DEMO_CHECKOUT: options.allowDemo ? 'true' : 'false',
      ADMIN_PASSWORD: 'test-admin',
      STORE_URL: '',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d; });
  child.stderr.on('data', (d) => { serverLog += d; });

  const readDb = () => JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const request = async (pathname, opts = {}) => {
    const res = await fetch(base + pathname, { redirect: 'manual', ...opts });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text, location: res.headers.get('location') || '', setCookie: res.headers.get('set-cookie') || '' };
  };
  const checkout = (chosenProvider, count = 4) => request('/api/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: beats.slice(0, count).map((b) => ({ beatId: b.id, tier: 'basic' })),
      buyer: { name: 'Test Buyer', email: 'buyer@example.com', country: '' },
      provider: chosenProvider,
    }),
  });
  const checkoutTier = (tier, beatIndex = 0, chosenProvider = 'stripe') => request('/api/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: [{ beatId: beats[beatIndex].id, tier }],
      buyer: { name: 'Test Buyer', email: 'buyer@example.com', country: '' },
      provider: chosenProvider,
    }),
  });
  const latestOrder = () => {
    const db = readDb();
    return db.orders[db.orders.length - 1];
  };
  const ctx = { base, beats, checkout, checkoutTier, request, readDb, readState, latestOrder };

  try {
    let healthy = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${base}/health`);
        if (res.ok) { healthy = true; break; }
      } catch {}
      await sleep(250);
    }
    if (!healthy) throw new Error(`Server failed to start:\n${serverLog}`);
    await fn(ctx);
    passed += 1;
    console.log(`PASS  ${scenario}`);
  } catch (err) {
    console.error(`FAIL  ${scenario}\n${err.stack || err}\n${serverLog}`);
    throw err;
  } finally {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await Promise.race([exited, sleep(2000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    fs.rmSync(runtime, { recursive: true, force: true });
  }
}

function assertReview(order, reason) {
  assert.equal(order.status, 'pending');
  assert.equal(order.paymentReview.reason, reason);
}

async function run() {
  await withServer('stripe_valid', 'stripe', {}, async (ctx) => {
    const created = await ctx.checkout('stripe');
    assert.equal(created.status, 200);
    const order = ctx.latestOrder();
    assert.equal(order.subtotal, 39.8);
    assert.equal(order.bundleDiscount, 0);
    assert.equal(order.total, 39.8);
    const state = ctx.readState();
    assert.equal(state.stripeCreates[0].amountTotal, 3980);
    const sessionId = state.createdStripeSessionId;
    const pathName = `/checkout/stripe/success?order=${order.id}&session_id=${sessionId}`;
    const returned = await ctx.request(pathName);
    assert.equal(returned.status, 302);
    assert.match(returned.location, /new=1/);
    const paid = ctx.latestOrder();
    assert.equal(paid.status, 'paid');
    assert.equal(paid.paymentReview, null);
    assert.equal(paid.providerSessionId, sessionId);
    assert.equal(paid.providerPaymentId, `pi_${order.id}`);
    const retrieves = ctx.readState().stripeRetrieves;
    await ctx.request(pathName);
    assert.equal(ctx.readState().stripeRetrieves, retrieves);
    assert.ok(ctx.readDb().beats.every((b) => b.sales === 1));
  });

  await withServer('stripe_query_session_mismatch', 'stripe', {}, async (ctx) => {
    await ctx.checkout('stripe');
    const order = ctx.latestOrder();
    const sessionId = ctx.readState().createdStripeSessionId;
    const wrong = await ctx.request(`/checkout/stripe/success?order=${order.id}&session_id=cs_attacker_supplied`);
    assert.match(wrong.location, /error=verify/);
    assert.equal(ctx.latestOrder().status, 'pending');
    assert.equal(ctx.latestOrder().paymentReview, undefined);
    assert.equal(ctx.readState().stripeRetrieves, 0);
    const correct = await ctx.request(`/checkout/stripe/success?order=${order.id}&session_id=${sessionId}`);
    assert.match(correct.location, /new=1/);
    assert.equal(ctx.latestOrder().status, 'paid');
  });

  await withServer('stripe_concurrent', 'stripe', {}, async (ctx) => {
    await ctx.checkout('stripe');
    const order = ctx.latestOrder();
    const sessionId = ctx.readState().createdStripeSessionId;
    const pathName = `/checkout/stripe/success?order=${order.id}&session_id=${sessionId}`;
    await Promise.all([ctx.request(pathName), ctx.request(pathName)]);
    const paid = ctx.latestOrder();
    assert.equal(paid.status, 'paid');
    assert.equal(paid.paymentReview, null);
    assert.equal(ctx.readState().stripeRetrieves, 1);
    assert.ok(ctx.readDb().beats.every((b) => b.sales === 1));
  });

  await withServer('stripe_legacy_valid_concurrent', 'stripe', { legacyValid: true }, async (ctx) => {
    const pathName = '/checkout/stripe/success?order=legacy-order&session_id=cs_legacy';
    await Promise.all([ctx.request(pathName), ctx.request(pathName)]);
    const paid = ctx.latestOrder();
    assert.equal(paid.status, 'paid');
    assert.equal(paid.paymentReview, null);
    assert.equal(paid.providerSessionId, 'cs_legacy');
    assert.equal(paid.providerRef, 'pi_legacy');
    assert.equal(ctx.readState().stripeRetrieves, 1);
    assert.ok(ctx.readDb().beats.every((b) => b.sales === 1));
  });

  for (const [scenario, reason] of [
    ['stripe_amount_mismatch', 'amount_mismatch'],
    ['stripe_reference_mismatch', 'order_reference_mismatch'],
    ['stripe_currency_mismatch', 'currency_mismatch'],
    ['stripe_session_mismatch', 'session_mismatch'],
  ]) {
    await withServer(scenario, 'stripe', {}, async (ctx) => {
      await ctx.checkout('stripe');
      const order = ctx.latestOrder();
      const sessionId = ctx.readState().createdStripeSessionId;
      const pathName = `/checkout/stripe/success?order=${order.id}&session_id=${sessionId}`;
      const returned = await ctx.request(pathName);
      assert.match(returned.location, /error=verify/);
      assertReview(ctx.latestOrder(), reason);
      assert.equal(ctx.latestOrder().paymentReviewHistory.length, 1);
      const retrieves = ctx.readState().stripeRetrieves;
      await ctx.request(pathName);
      assert.equal(ctx.readState().stripeRetrieves, retrieves, 'review latch must block provider retry');
      assert.equal(ctx.latestOrder().paymentReviewHistory.length, 1);
    });
  }

  await withServer('stripe_unpaid_mismatch', 'stripe', {}, async (ctx) => {
    await ctx.checkout('stripe');
    const order = ctx.latestOrder();
    const sessionId = ctx.readState().createdStripeSessionId;
    const returned = await ctx.request(`/checkout/stripe/success?order=${order.id}&session_id=${sessionId}`);
    assert.match(returned.location, /error=verify/);
    assertReview(ctx.latestOrder(), 'amount_mismatch');
  });

  await withServer('stripe_unpaid_valid', 'stripe', {}, async (ctx) => {
    await ctx.checkout('stripe');
    const order = ctx.latestOrder();
    const sessionId = ctx.readState().createdStripeSessionId;
    const returned = await ctx.request(`/checkout/stripe/success?order=${order.id}&session_id=${sessionId}`);
    assert.match(returned.location, /error=unpaid/);
    assert.equal(ctx.latestOrder().status, 'pending');
    assert.equal(ctx.latestOrder().paymentReview, undefined);
  });

  await withServer('stripe_retrieve_error', 'stripe', {}, async (ctx) => {
    await ctx.checkout('stripe');
    const order = ctx.latestOrder();
    const sessionId = ctx.readState().createdStripeSessionId;
    const pathName = `/checkout/stripe/success?order=${order.id}&session_id=${sessionId}`;
    const returned = await ctx.request(pathName);
    assert.match(returned.location, /error=verify/);
    assert.equal(ctx.latestOrder().status, 'pending');
    assert.equal(ctx.latestOrder().paymentReview, undefined);
    await ctx.request(pathName);
    assert.equal(ctx.readState().stripeRetrieves, 2, 'transport failures must remain retryable');
    assert.equal(ctx.latestOrder().paymentReview, undefined);
  });

  await withServer('stripe_legacy_discount', 'stripe', { legacy: true }, async (ctx) => {
    const returned = await ctx.request('/checkout/stripe/success?order=legacy-order&session_id=cs_legacy');
    assert.match(returned.location, /error=verify/);
    const order = ctx.latestOrder();
    assertReview(order, 'amount_mismatch');
    assert.equal(order.bundleDiscount, 19.9);
    assert.equal(order.total, 19.9);
  });

  for (const scenario of ['paypal_valid', 'paypal_minimal_fallback', 'paypal_already_captured']) {
    await withServer(scenario, 'paypal', {}, async (ctx) => {
      const created = await ctx.checkout('paypal');
      assert.equal(created.status, 200);
      const order = ctx.latestOrder();
      assert.equal(order.total, 39.8);
      assert.equal(order.bundleDiscount, 0);
      const token = order.providerOrderId;
      const pathName = `/checkout/paypal/return?order=${order.id}&token=${encodeURIComponent(token)}`;
      const returned = await ctx.request(pathName);
      assert.equal(returned.status, 302);
      assert.match(returned.location, /new=1/);
      assert.equal(ctx.latestOrder().status, 'paid');
      const state = ctx.readState();
      assert.equal(state.lastCaptureHeaders.Prefer, 'return=representation');
      assert.equal(state.lastCaptureHeaders['PayPal-Request-Id'], `capture-${token}`);
      if (scenario !== 'paypal_valid') assert.equal(state.paypalShows, 1);
      const captures = state.paypalCaptures;
      await ctx.request(pathName);
      assert.equal(ctx.readState().paypalCaptures, captures);
      assert.ok(ctx.readDb().beats.every((b) => b.sales === 1));
    });
  }

  await withServer('paypal_transport_error', 'paypal', {}, async (ctx) => {
    await ctx.checkout('paypal');
    const order = ctx.latestOrder();
    const token = order.providerOrderId;
    const returned = await ctx.request(`/checkout/paypal/return?order=${order.id}&token=${encodeURIComponent(token)}`);
    assert.match(returned.location, /new=1/);
    assert.equal(ctx.latestOrder().status, 'paid');
    assert.equal(ctx.readState().paypalShows, 1, 'uncertain capture must be reconciled via order lookup');
  });

  for (const scenario of ['paypal_transport_approved_retry', 'paypal_5xx_approved_retry']) {
    await withServer(scenario, 'paypal', {}, async (ctx) => {
      await ctx.checkout('paypal');
      const order = ctx.latestOrder();
      const token = order.providerOrderId;
      const pathName = `/checkout/paypal/return?order=${order.id}&token=${encodeURIComponent(token)}`;
      const first = await ctx.request(pathName);
      assert.match(first.location, /error=capture/);
      assert.equal(ctx.latestOrder().status, 'pending');
      assert.equal(ctx.latestOrder().paymentReview, undefined, 'unconfirmed capture must not latch');
      assert.equal(ctx.readState().paypalShows, 1);
      const retry = await ctx.request(pathName);
      assert.match(retry.location, /new=1/);
      assert.equal(ctx.latestOrder().status, 'paid');
      assert.equal(ctx.readState().paypalCaptures, 2);
      assert.ok(ctx.readDb().beats.every((b) => b.sales === 1));
    });
  }

  await withServer('paypal_show_error', 'paypal', {}, async (ctx) => {
    await ctx.checkout('paypal');
    const order = ctx.latestOrder();
    const token = order.providerOrderId;
    const pathName = `/checkout/paypal/return?order=${order.id}&token=${encodeURIComponent(token)}`;
    await ctx.request(pathName);
    assert.equal(ctx.latestOrder().status, 'pending');
    assert.equal(ctx.latestOrder().paymentReview, undefined);
    await ctx.request(pathName);
    assert.equal(ctx.readState().paypalCaptures, 2, 'lookup failures must remain retryable');
    assert.equal(ctx.latestOrder().paymentReview, undefined);
  });

  await withServer('paypal_capture_pending', 'paypal', {}, async (ctx) => {
    await ctx.checkout('paypal');
    const order = ctx.latestOrder();
    const token = order.providerOrderId;
    const pathName = `/checkout/paypal/return?order=${order.id}&token=${encodeURIComponent(token)}`;
    const first = await ctx.request(pathName);
    assert.match(first.location, /error=capture/);
    assert.equal(ctx.latestOrder().status, 'pending');
    assert.equal(ctx.latestOrder().paymentReview, undefined, 'explicit PENDING must remain retryable');
    const retry = await ctx.request(pathName);
    assert.match(retry.location, /new=1/);
    assert.equal(ctx.latestOrder().status, 'paid');
    assert.equal(ctx.readState().paypalCaptures, 2);
    assert.ok(ctx.readDb().beats.every((b) => b.sales === 1));
    const captures = ctx.readState().paypalCaptures;
    await ctx.request(pathName);
    assert.equal(ctx.readState().paypalCaptures, captures, 'paid replay must not capture again');
    assert.ok(ctx.readDb().beats.every((b) => b.sales === 1));
  });

  for (const [scenario, reason] of [
    ['paypal_identity_mismatch', 'order_identity_mismatch'],
    ['paypal_amount_mismatch', 'amount_mismatch'],
    ['paypal_currency_mismatch', 'currency_mismatch'],
    ['paypal_reference_mismatch', 'order_reference_mismatch'],
  ]) {
    await withServer(scenario, 'paypal', {}, async (ctx) => {
      await ctx.checkout('paypal');
      const order = ctx.latestOrder();
      const token = order.providerOrderId;
      const pathName = `/checkout/paypal/return?order=${order.id}&token=${encodeURIComponent(token)}`;
      const returned = await ctx.request(pathName);
      assert.match(returned.location, /error=verify/);
      assertReview(ctx.latestOrder(), reason);
      const captures = ctx.readState().paypalCaptures;
      await ctx.request(pathName);
      assert.equal(ctx.readState().paypalCaptures, captures, 'review latch must block capture retry');
    });
  }

  await withServer('paypal_token_mismatch', 'paypal', {}, async (ctx) => {
    await ctx.checkout('paypal');
    const order = ctx.latestOrder();
    const token = order.providerOrderId;
    const returned = await ctx.request(`/checkout/paypal/return?order=${order.id}&token=wrong-token`);
    assert.match(returned.location, /error=verify/);
    assert.equal(ctx.latestOrder().status, 'pending');
    assert.equal(ctx.latestOrder().paymentReview, undefined);
    assert.equal(ctx.readState().paypalCaptures, 0);
    const correct = await ctx.request(`/checkout/paypal/return?order=${order.id}&token=${encodeURIComponent(token)}`);
    assert.match(correct.location, /new=1/);
    assert.equal(ctx.latestOrder().status, 'paid');
  });

  await withServer('exclusive_checkout_conflict', 'stripe', { exclusive: true }, async (ctx) => {
    const first = await ctx.checkoutTier('exclusive');
    assert.equal(first.status, 200);
    const order = ctx.latestOrder();
    const sessionId = ctx.readState().createdStripeSessionId;
    assert.equal((await ctx.checkoutTier('exclusive')).status, 409);
    assert.equal((await ctx.checkoutTier('basic')).status, 409);
    const quote = await ctx.request('/api/checkout/quote', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ beatId: ctx.beats[0].id, tier: 'basic' }] }),
    });
    assert.equal(quote.status, 409);
    assert.equal(ctx.readDb().orders.length, 1);
    const pathName = `/checkout/stripe/success?order=${order.id}&session_id=${sessionId}`;
    const returned = await ctx.request(pathName);
    assert.match(returned.location, /new=1/);
    assert.equal(ctx.readDb().orders[0].status, 'paid');
    assert.equal(ctx.readDb().beats[0].exclusiveSold, true);
    assert.equal(ctx.readDb().beats[0].sales, 1);
    const retrieves = ctx.readState().stripeRetrieves;
    await ctx.request(pathName);
    assert.equal(ctx.readState().stripeRetrieves, retrieves);
    assert.equal(ctx.readDb().beats[0].sales, 1);
    assert.equal((await ctx.checkoutTier('basic')).status, 400);
    assert.equal(ctx.readDb().orders.length, 1);
  });

  await withServer('exclusive_concurrent_checkout', 'stripe', { exclusive: true }, async (ctx) => {
    const responses = await Promise.all([ctx.checkoutTier('exclusive'), ctx.checkoutTier('exclusive')]);
    assert.deepEqual(responses.map((response) => response.status).sort((a, b) => a - b), [200, 409]);
    assert.equal(ctx.readDb().orders.length, 1);
  });

  await withServer('exclusive_existing_nonexclusive_allowed', 'stripe', { exclusive: true }, async (ctx) => {
    assert.equal((await ctx.checkoutTier('basic')).status, 200);
    assert.equal((await ctx.checkoutTier('exclusive')).status, 200, 'an existing non-exclusive checkout must not block an exclusive sale');
    assert.equal((await ctx.checkoutTier('basic')).status, 409, 'new leases must stop while an exclusive checkout is pending');
    assert.equal(ctx.readDb().orders.length, 2);
  });

  await withServer('exclusive_stale_checkout_expires', 'stripe', { exclusive: true, seedStaleExclusive: true }, async (ctx) => {
    assert.equal((await ctx.checkoutTier('exclusive')).status, 200, 'an abandoned hold must expire after the quote window');
    assert.equal(ctx.readDb().orders.length, 2);
    assert.equal((await ctx.checkoutTier('basic')).status, 409, 'the replacement active checkout must still block new leases');
  });

  await withServer('exclusive_duplicate_lines', 'stripe', { exclusive: true }, async (ctx) => {
    const checkoutLines = (tiers) => ctx.request('/api/checkout', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: tiers.map((tier) => ({ beatId: ctx.beats[0].id, tier })),
        buyer: { name: 'Test Buyer', email: 'buyer@example.com', country: '' }, provider: 'stripe',
      }),
    });
    assert.equal((await checkoutLines(['exclusive', 'basic'])).status, 400);
    assert.equal((await checkoutLines(['exclusive', 'exclusive'])).status, 400);
    assert.equal(ctx.readDb().orders.length, 0);
    assert.equal(ctx.readState().stripeCreates.length, 0);
  });

  await withServer('exclusive_fulfillment_conflict', 'none', { exclusive: true, seedExclusiveConflict: true }, async (ctx) => {
    const login = await ctx.request('/api/admin/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-admin' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.setCookie.split(';')[0];
    const basic = await ctx.request('/api/admin/orders/seed-basic/mark-paid', { method: 'POST', headers: { cookie } });
    assert.equal(basic.status, 200);
    assert.equal(basic.data.order.status, 'paid', 'existing non-exclusive licenses remain valid');
    assert.equal(ctx.readDb().beats[0].sales, 1);
    const exclusive = await ctx.request('/api/admin/orders/seed-exclusive/mark-paid', { method: 'POST', headers: { cookie } });
    assert.equal(exclusive.status, 200);
    assert.equal(exclusive.data.order.status, 'pending');
    assert.equal(exclusive.data.order.paymentReview.reason, 'exclusive_already_sold');
    assert.equal(exclusive.data.order.note, 'Marked paid manually in the admin panel.', 'confirmation evidence must survive a fulfillment conflict');
    assert.equal(ctx.readDb().beats[0].sales, 1, 'conflicting exclusive fulfillment must not increment sales');
  });

  await withServer('exclusive_provider_evidence_conflict', 'stripe', { exclusive: true, seedStripeExclusiveConflict: true }, async (ctx) => {
    const pathName = '/checkout/stripe/success?order=seed-stripe-exclusive&session_id=cs_seed_exclusive';
    const returned = await ctx.request(pathName);
    assert.match(returned.location, /error=verify/);
    const order = ctx.readDb().orders.find((entry) => entry.id === 'seed-stripe-exclusive');
    assert.equal(order.status, 'pending');
    assert.equal(order.paymentReview.reason, 'exclusive_already_sold');
    assert.equal(order.providerSessionId, 'cs_seed_exclusive');
    assert.equal(order.providerRef, 'pi_seed_exclusive');
    assert.equal(order.providerPaymentId, 'pi_seed_exclusive');
    assert.equal(order.payerEmail, 'buyer@example.com');
    assert.equal(ctx.readDb().beats[0].sales, 0);
    const retrieves = ctx.readState().stripeRetrieves;
    await ctx.request(pathName);
    assert.equal(ctx.readState().stripeRetrieves, retrieves, 'review latch must prevent duplicate provider retrieval');
  });

  await withServer('demo_rejected_with_stripe', 'stripe', { stripeConfigured: true }, async (ctx) => {
    const cfg = await ctx.request('/api/config');
    assert.equal(cfg.data.providers.demo, false);
    assert.equal(cfg.data.providers.stripe, true);
    assert.equal((await ctx.checkout('demo')).status, 400);
    assert.equal((await ctx.checkout(undefined)).status, 400);
    assert.equal(ctx.readDb().orders.length, 0);
  });

  await withServer('demo_not_explicit', 'none', {}, async (ctx) => {
    const cfg = await ctx.request('/api/config');
    assert.equal(cfg.data.providers.demo, false);
    assert.equal((await ctx.checkout('demo')).status, 400);
    assert.equal(ctx.readDb().orders.length, 0);
  });

  await withServer('demo_explicit_allowed', 'none', { allowDemo: true }, async (ctx) => {
    const cfg = await ctx.request('/api/config');
    assert.equal(cfg.data.providers.demo, true);
    const created = await ctx.checkout('demo');
    assert.equal(created.status, 200);
    const order = ctx.latestOrder();
    assert.equal(order.status, 'paid');
    assert.equal(order.total, 39.8);
    assert.equal(order.bundleDiscount, 0);
  });

  console.log(`\n${passed} payment integrity scenarios passed.`);
}

run().catch((err) => {
  console.error(err.stack || err);
  process.exitCode = 1;
});
