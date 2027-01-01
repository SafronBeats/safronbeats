'use strict';

// Preloaded only into disposable test servers. All unexpected network access is blocked.
const fs = require('fs');
const path = require('path');

const stateFile = path.join(process.env.MOCK_DIR, 'state.json');
const scenario = process.env.MOCK_SCENARIO || '';

function readState() {
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
}

function writeState(state) {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

function updateState(mutator) {
  const state = readState();
  mutator(state);
  writeState(state);
  return state;
}

function json(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function paypalCaptureData(order, overrides = {}) {
  const capture = {
    id: `capture_${order.id}`,
    status: 'COMPLETED',
    amount: { value: order.amount, currency_code: order.currency },
    ...(overrides.capture || {}),
  };
  if (overrides.amount) capture.amount.value = overrides.amount;
  if (overrides.currency) capture.amount.currency_code = overrides.currency;
  return {
    id: overrides.orderId || order.id,
    status: overrides.status || 'COMPLETED',
    payer: { email_address: 'buyer@example.com', name: { given_name: 'Test', surname: 'Buyer' } },
    purchase_units: [{
      reference_id: overrides.referenceId || order.referenceId,
      payments: { captures: [capture] },
    }],
  };
}

global.fetch = async (url, opts = {}) => {
  const target = new URL(String(url));
  const pathname = target.pathname;
  const method = String(opts.method || 'GET').toUpperCase();

  if (pathname === '/v1/oauth2/token') {
    updateState((s) => { s.paypalTokens += 1; });
    return json({ access_token: 'TESTTOKEN', expires_in: 3600 });
  }

  if (pathname === '/v1/checkout/sessions' && method === 'POST') {
    const params = new URLSearchParams(String(opts.body || ''));
    const orderId = params.get('client_reference_id');
    const createdSessionId = `cs_test_${orderId}`;
    let amountTotal = 0;
    let currency = 'usd';
    for (let i = 0; params.has(`line_items[${i}][price_data][unit_amount]`); i++) {
      amountTotal += Number(params.get(`line_items[${i}][price_data][unit_amount]`));
      currency = params.get(`line_items[${i}][price_data][currency]`);
    }
    updateState((s) => {
      s.stripeCreates.push({ orderId, amountTotal, currency, body: String(opts.body || '') });
      s.createdStripeSessionId = createdSessionId;
      s.currentStripeSession = {
        id: createdSessionId,
        status: 'complete',
        payment_status: 'paid',
        amount_total: amountTotal,
        currency,
        client_reference_id: orderId,
        metadata: { orderId },
        payment_intent: `pi_${orderId}`,
        customer_email: params.get('customer_email'),
      };
      if (scenario === 'stripe_amount_mismatch' || scenario === 'stripe_unpaid_mismatch') {
        s.currentStripeSession.amount_total = 1;
      }
      if (scenario === 'stripe_reference_mismatch') s.currentStripeSession.client_reference_id = 'wrong-order';
      if (scenario === 'stripe_currency_mismatch') s.currentStripeSession.currency = 'cad';
      if (scenario === 'stripe_session_mismatch') s.currentStripeSession.id = 'cs_wrong';
      if (scenario === 'stripe_unpaid_mismatch' || scenario === 'stripe_unpaid_valid') {
        s.currentStripeSession.payment_status = 'unpaid';
        s.currentStripeSession.status = 'open';
      }
    });
    return json({ id: createdSessionId, url: `https://example.invalid/checkout/${createdSessionId}` });
  }

  if (pathname.startsWith('/v1/checkout/sessions/')) {
    const state = updateState((s) => { s.stripeRetrieves += 1; });
    if (scenario === 'stripe_retrieve_error') return json({ error: { message: 'mock retrieve failure' } }, 500);
    return json(state.currentStripeSession);
  }

  if (pathname === '/v2/checkout/orders' && method === 'POST') {
    const body = JSON.parse(String(opts.body || '{}'));
    const unit = body.purchase_units[0];
    const order = {
      id: `pp_${unit.reference_id}`,
      referenceId: unit.reference_id,
      amount: unit.amount.value,
      currency: unit.amount.currency_code,
    };
    updateState((s) => {
      s.paypalCreates.push({ order, body });
      s.currentPayPalOrder = order;
    });
    return json({ id: order.id, status: 'CREATED', links: [{ rel: 'approve', href: `https://example.invalid/paypal/${order.id}` }] });
  }

  if (pathname.startsWith('/v2/checkout/orders/') && pathname.endsWith('/capture') && method === 'POST') {
    const parts = pathname.split('/').filter(Boolean);
    const orderId = decodeURIComponent(parts[parts.length - 2]);
    const state = updateState((s) => {
      s.paypalCaptures += 1;
      s.lastCaptureHeaders = opts.headers || {};
    });
    const order = state.currentPayPalOrder;
    if (!order || order.id !== orderId) return json({ name: 'RESOURCE_NOT_FOUND' }, 404);
    if (scenario === 'paypal_transport_error' || scenario === 'paypal_show_error') {
      throw new Error('mock PayPal capture transport failure');
    }
    if (scenario === 'paypal_transport_approved_retry' && state.paypalCaptures === 1) {
      throw new Error('mock first PayPal capture transport failure');
    }
    if (scenario === 'paypal_5xx_approved_retry' && state.paypalCaptures === 1) {
      return json({ name: 'MOCK_CAPTURE_5XX' }, 500);
    }
    if (scenario === 'paypal_already_captured') {
      return json({ name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] }, 422);
    }
    if (scenario === 'paypal_minimal_fallback') return json({ id: order.id, status: 'COMPLETED' });
    const overrides = {};
    if (scenario === 'paypal_capture_pending' && state.paypalCaptures === 1) overrides.capture = { status: 'PENDING' };
    if (scenario === 'paypal_identity_mismatch') overrides.orderId = 'pp_wrong_identity';
    if (scenario === 'paypal_amount_mismatch') overrides.amount = '1.00';
    if (scenario === 'paypal_currency_mismatch') overrides.currency = 'CAD';
    if (scenario === 'paypal_reference_mismatch') overrides.referenceId = 'wrong-order';
    return json(paypalCaptureData(order, overrides));
  }

  if (pathname.startsWith('/v2/checkout/orders/')) {
    const orderId = decodeURIComponent(pathname.split('/').filter(Boolean).pop());
    const state = updateState((s) => { s.paypalShows += 1; });
    const order = state.currentPayPalOrder;
    if (!order || order.id !== orderId) return json({ name: 'RESOURCE_NOT_FOUND' }, 404);
    if (scenario === 'paypal_show_error') return json({ name: 'MOCK_LOOKUP_FAILURE' }, 500);
    if ((scenario === 'paypal_transport_approved_retry' || scenario === 'paypal_5xx_approved_retry') && state.paypalShows === 1) {
      return json({ id: order.id, status: 'APPROVED', purchase_units: [{ reference_id: order.referenceId, payments: { captures: [] } }] });
    }
    return json(paypalCaptureData(order));
  }

  throw new Error(`Unexpected external request blocked by payment integrity mock: ${method} ${target}`);
};
