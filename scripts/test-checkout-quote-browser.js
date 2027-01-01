'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'public/js/checkout.js'), 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;

function check(label, fn) {
  fn();
  passed += 1;
  console.log(`PASS  ${label}`);
}

async function checkAsync(label, fn) {
  await fn();
  passed += 1;
  console.log(`PASS  ${label}`);
}

async function waitFor(predicate, label) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function createHarness({
  cart = [{ beatId: 'beat-1', title: 'Fake Title', tier: 'basic', tierName: 'Fake Tier', amount: 0.01 }],
  quoteBody = {
    quoteId: 'q_test_123',
    currency: 'USD',
    items: [{ beatId: 'beat-1', title: 'Real Beat', tier: 'basic', tierName: 'Basic Lease', amount: 9.95 }],
    subtotal: 9.95,
    total: 9.95,
    expiresAt: '2026-01-01T00:15:00.000Z',
  },
  quoteStatus = 200,
  checkoutBody = { error: 'Mock decline' },
  checkoutStatus = 400,
  deferQuote = false,
} = {}) {
  const elements = new Map();
  const calls = [];
  const replacements = [];
  const stored = new Map();
  if (cart !== null) stored.set('sb_cart_v1', JSON.stringify(cart));
  let releaseQuote = () => {};
  const quoteGate = new Promise((resolve) => { releaseQuote = resolve; });

  function element(selector) {
    if (!elements.has(selector)) {
      elements.set(selector, {
        selector,
        innerHTML: '',
        textContent: '',
        value: '',
        checked: false,
        disabled: false,
        hidden: false,
        href: '',
        style: {},
        dataset: {},
        children: [],
        listeners: {},
        addEventListener(type, fn) {
          (this.listeners[type] ||= []).push(fn);
        },
        appendChild(child) { this.children.push(child); },
        remove() { this.removed = true; },
        focus() { this.focused = true; },
      });
    }
    return elements.get(selector);
  }

  const document = {
    querySelector: (selector) => element(selector),
    querySelectorAll: () => [],
    getElementById: (id) => element(`#${id}`),
    createElement: (tag) => element(`created-${tag}-${elements.size}`),
  };
  const localStorage = {
    getItem: (key) => stored.has(key) ? stored.get(key) : null,
    setItem: (key, value) => stored.set(key, String(value)),
    removeItem: (key) => stored.delete(key),
  };
  const location = {
    href: '',
    replace: (url) => replacements.push(url),
  };
  const window = { scrollTo: () => {} };

  const fetch = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url === '/api/config') {
      return response({
        name: 'SAFRONBEATS',
        currency: 'USD',
        email: 'store@example.com',
        providers: { demo: true, paypal: false, stripe: false },
        paypalMode: 'sandbox',
      });
    }
    if (url === '/api/checkout/quote') {
      if (deferQuote) await quoteGate;
      return response(quoteBody, quoteStatus);
    }
    if (url === '/api/checkout') return response(checkoutBody, checkoutStatus);
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const context = vm.createContext({
    document,
    localStorage,
    location,
    window,
    fetch,
    Intl,
    console,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
  });
  vm.runInContext(SOURCE, context, { filename: 'public/js/checkout.js' });

  return {
    context,
    calls,
    replacements,
    stored,
    element,
    releaseQuote: () => releaseQuote(),
    quoteCall: () => calls.find((call) => call.url === '/api/checkout/quote'),
    checkoutCall: () => calls.find((call) => call.url === '/api/checkout'),
    currentQuote: () => vm.runInContext('currentQuote', context),
    submit: async () => {
      element('#buyerName').value = 'Test Student';
      element('#buyerEmail').value = 'buyer@example.com';
      element('#buyerCountry').value = '';
      element('#agree').checked = true;
      const handler = element('#checkoutForm').listeners.submit[0];
      await handler({ preventDefault: () => {} });
    },
  };
}

async function testPendingAndDisplay() {
  const h = createHarness({ deferQuote: true });
  await waitFor(() => h.quoteCall(), 'quote request');

  check('Pay is disabled while the server quote is pending', () => {
    assert.equal(h.element('#payBtn').disabled, true);
    assert.equal(h.element('#payBtn').textContent, 'Loading checkout…');
    assert.equal(h.element('#mobileTotalWrap').hidden, true);
    assert.equal(h.element('#mobileTotal').textContent, '');
  });

  h.releaseQuote();
  await waitFor(() => h.element('#summary').innerHTML.includes('Real Beat'), 'quote rendering');

  check('quote request contains only beat IDs and tiers', () => {
    const body = JSON.parse(h.quoteCall().opts.body);
    assert.deepEqual(body, { items: [{ beatId: 'beat-1', tier: 'basic' }] });
  });

  check('summary total and Pay label use the server quote', () => {
    const summary = h.element('#summary').innerHTML;
    assert.ok(summary.includes('Real Beat'));
    assert.ok(summary.includes('Basic Lease'));
    assert.ok(summary.includes('$9.95'));
    assert.ok(!summary.includes('Fake Title'));
    assert.ok(!summary.includes('Fake Tier'));
    assert.ok(!summary.includes('$0.01'));
    assert.equal(h.element('#total').textContent, '$9.95');
    assert.equal(h.element('#mobileTotal').textContent, '$9.95');
    assert.equal(h.element('#mobileTotalWrap').hidden, false);
    assert.equal(h.element('#payBtn').textContent, 'Pay $9.95');
    assert.equal(h.element('#payBtn').disabled, false);
    assert.equal(h.currentQuote().quoteId, 'q_test_123');
  });
}

async function testSubmitError() {
  const h = createHarness({
    checkoutBody: { error: 'Checkout quote is invalid or has expired. Refresh checkout and try again.' },
  });
  await waitFor(() => h.element('#payBtn').textContent === 'Pay $9.95', 'initial quote display');
  await h.submit();

  check('submit references the current quote without sending cart items', () => {
    const body = JSON.parse(h.checkoutCall().opts.body);
    assert.deepEqual(body, {
      quoteId: 'q_test_123',
      buyer: { name: 'Test Student', email: 'buyer@example.com', country: '' },
      provider: 'demo',
    });
    assert.equal(body.items, undefined);
  });

  check('failed submit restores the server-quoted Pay label and preserves cart', () => {
    assert.equal(h.element('#payBtn').disabled, false);
    assert.equal(h.element('#payBtn').textContent, 'Pay $9.95');
    assert.equal(h.element('#checkoutError').textContent, 'Checkout quote is invalid or has expired. Refresh checkout and try again.');
    assert.ok(h.stored.has('sb_cart_v1'));
  });
}

async function testQuoteFailure() {
  const h = createHarness({ quoteStatus: 503, quoteBody: { error: 'Catalog unavailable' } });
  await waitFor(() => h.element('#checkoutError').textContent === 'Catalog unavailable', 'quote failure state');

  check('quote failure disables Pay and shows the server error', () => {
    assert.equal(h.element('#payBtn').disabled, true);
    assert.equal(h.element('#payBtn').textContent, 'Checkout unavailable');
    assert.equal(h.element('#summary').innerHTML, '');
    assert.equal(h.element('#payMethods').innerHTML, '');
    assert.equal(h.element('#mobileTotalWrap').hidden, true);
    assert.equal(h.element('#mobileTotal').textContent, '');
  });
}

async function testEmptyCart() {
  const h = createHarness({ cart: [] });
  await waitFor(() => h.replacements.includes('/'), 'empty-cart redirect');

  check('empty cart redirects without requesting a quote', () => {
    assert.equal(h.quoteCall(), undefined);
  });
}

async function testSubmitSuccess() {
  const h = createHarness({ checkoutStatus: 200, checkoutBody: { orderId: 'order-1', redirect: '/order/order-1?new=1' } });
  await waitFor(() => h.element('#payBtn').textContent === 'Pay $9.95', 'initial quote display');
  await h.submit();

  check('successful quoted submit retains cart clearing and redirect behavior', () => {
    assert.equal(h.stored.has('sb_cart_v1'), false);
    assert.equal(h.context.location.href, '/order/order-1?new=1');
    const body = JSON.parse(h.checkoutCall().opts.body);
    assert.equal(body.quoteId, 'q_test_123');
    assert.equal(body.items, undefined);
  });
}

async function run() {
  await testPendingAndDisplay();
  await testSubmitError();
  await testQuoteFailure();
  await testEmptyCart();
  await testSubmitSuccess();
  console.log(`\n${passed} checkout browser-harness checks passed.`);
}

run().catch((err) => {
  console.error(err.stack || err);
  process.exitCode = 1;
});
