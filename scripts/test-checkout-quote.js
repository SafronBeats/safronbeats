'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  QUOTE_TTL_MS,
  MAX_QUOTE_ITEMS,
  createQuoteStore,
  publicQuote,
} = require('../lib/checkout-quotes');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
let nextPort = 3500;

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

function testQuoteStore() {
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  let nextId = 0;
  const store = createQuoteStore({ now: () => now, id: () => `test_${++nextId}` });
  const quote = store.create({
    items: [{ beatId: 'beat-1', title: 'Real Beat', tier: 'basic', tierName: 'Basic Lease', amount: 9.95, licenseNo: 'INTERNAL' }],
    subtotal: 9.95,
    total: 9.95,
    currency: 'USD',
  });

  check('quote TTL is exactly 15 minutes', () => assert.equal(QUOTE_TTL_MS, 15 * 60 * 1000));
  check('quote record is open with exact created/expiry lifetime', () => {
    assert.equal(quote.status, 'open');
    assert.equal(Date.parse(quote.expiresAt) - Date.parse(quote.createdAt), QUOTE_TTL_MS);
  });
  check('open quote is available before expiry', () => assert.strictEqual(store.get(quote.id), quote));
  check('public payload exposes only the mapped quote fields', () => {
    assert.deepEqual(publicQuote(quote), {
      quoteId: quote.id,
      currency: 'USD',
      items: [{ beatId: 'beat-1', title: 'Real Beat', tier: 'basic', tierName: 'Basic Lease', amount: 9.95 }],
      subtotal: 9.95,
      total: 9.95,
      expiresAt: quote.expiresAt,
    });
  });
  check('quote retrieval and consumption are rejected at the exact expiry boundary', () => {
    const expiring = store.create({ items: [], subtotal: 0, total: 0, currency: 'USD' });
    now += QUOTE_TTL_MS;
    assert.equal(store.get(quote.id), null);
    assert.equal(store.consume(expiring.id), null);
  });
  check('consumption is single-use and consumed quotes cannot be retrieved', () => {
    const consumed = store.create({ items: [], subtotal: 0, total: 0, currency: 'USD' });
    assert.strictEqual(store.consume(consumed.id), consumed);
    assert.equal(consumed.status, 'consumed');
    assert.equal(store.get(consumed.id), null);
    assert.equal(store.consume(consumed.id), null);
  });
  check('unknown quotes cannot be consumed', () => {
    assert.equal(store.consume('q_missing'), null);
  });
  check('quote item limit is enforced', () => {
    const limited = createQuoteStore({ maxItems: 2, now: () => now, id: () => 'limited' });
    assert.throws(
      () => limited.create({ items: [{}, {}, {}], subtotal: 0, total: 0, currency: 'USD' }),
      (err) => err.status === 400
    );
  });
  check('capacity evicts oldest quotes and retains the newest bounded set', () => {
    let capacityId = 0;
    const bounded = createQuoteStore({ maxQuotes: 8, maxItems: 1, now: () => now, id: () => `capacity_${++capacityId}` });
    const created = Array.from({ length: 50 }, () => bounded.create({
      items: [{ beatId: 'beat-1' }],
      subtotal: 9.95,
      total: 9.95,
      currency: 'USD',
    }));
    for (const old of created.slice(0, -8)) {
      assert.equal(bounded.get(old.id), null);
      assert.equal(bounded.consume(old.id), null);
    }
    const retained = created.slice(-8);
    for (const quote of retained) assert.strictEqual(bounded.get(quote.id), quote);
    assert.strictEqual(bounded.consume(retained[0].id), retained[0]);
    assert.equal(bounded.consume(retained[0].id), null);
  });
}

async function withQuoteServer(name, dbContent, fn, { now = null, allowDemo = false } = {}) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), `sb-quote-${name}-`));
  const nowFile = path.join(runtime, 'now.txt');
  if (now !== null) fs.writeFileSync(nowFile, String(now));
  const dataDir = path.join(runtime, 'data');
  const uploadDir = path.join(runtime, 'uploads');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });
  const dbPath = path.join(dataDir, 'db.json');
  if (dbContent !== null) {
    fs.writeFileSync(dbPath, typeof dbContent === 'string' ? dbContent : JSON.stringify(dbContent, null, 2));
  }

  const port = nextPort++;
  const base = `http://127.0.0.1:${port}`;
  let child = null;
  let serverLog = '';

  const stop = async () => {
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      child = null;
      return;
    }
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await Promise.race([exited, sleep(2000)]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await Promise.race([exited, sleep(2000)]);
    }
    child = null;
  };

  const start = async () => {
    serverLog = '';
    child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: runtime,
      env: {
        ...process.env,
        PORT: String(port),
        DATA_DIR: dataDir,
        UPLOAD_DIR: uploadDir,
        NODE_PATH: process.env.NODE_PATH || '',
        NODE_OPTIONS: `--require=${__filename}`,
        QUOTE_TEST_NETWORK_BLOCK: '1',
        QUOTE_TEST_NOW_FILE: now === null ? '' : nowFile,
        STRIPE_SECRET_KEY: '',
        PAYPAL_CLIENT_ID: '',
        PAYPAL_SECRET: '',
        ALLOW_DEMO_CHECKOUT: allowDemo ? 'true' : 'false',
        STORE_URL: '',
        NODE_ENV: 'test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => { serverLog += d; });
    child.stderr.on('data', (d) => { serverLog += d; });

    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${base}/api/config`);
        if (res.ok) { ready = true; break; }
      } catch {}
      await sleep(250);
    }
    if (!ready) throw new Error(`Server failed to start:\n${serverLog}`);
  };

  const request = async (pathname, body) => {
    const res = await fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const requestQuote = (body) => request('/api/checkout/quote', body);
  const requestCheckout = (body) => request('/api/checkout', body);

  try {
    await start();
    await fn({
      base,
      requestQuote,
      requestCheckout,
      dbPath,
      getLog: () => serverLog,
      setNow: (value) => fs.writeFileSync(nowFile, String(value)),
      readDb: () => JSON.parse(fs.readFileSync(dbPath, 'utf8')),
      restart: async () => {
        await stop();
        await start();
      },
    });
  } catch (err) {
    console.error(`FAIL  ${name}\n${err.stack || err}\n${serverLog}`);
    throw err;
  } finally {
    await stop();
    fs.rmSync(runtime, { recursive: true, force: true });
  }
}

async function testHttpEndpoint() {
  const beats = [
    { id: 'beat-1', slug: 'real-beat', title: 'Real Beat', kind: 'beat', published: true, exclusiveSold: false, mp3: 'unused.mp3', wav: null, stems: null, prices: { basic: 9.95 }, sales: 0 },
    { id: 'beat-2', slug: 'hidden-beat', title: 'Hidden Beat', kind: 'beat', published: false, exclusiveSold: false, mp3: 'unused.mp3', wav: null, stems: null, prices: { basic: 10 }, sales: 0 },
    { id: 'beat-3', slug: 'sold-beat', title: 'Sold Beat', kind: 'beat', published: true, exclusiveSold: true, mp3: 'unused.mp3', wav: null, stems: null, prices: { basic: 11 }, sales: 0 },
    { id: 'beat-4', slug: 'second-beat', title: 'Second Beat', kind: 'beat', published: true, exclusiveSold: false, mp3: 'unused.mp3', wav: null, stems: null, prices: { basic: 10.05 }, sales: 0 },
  ];

  await withQuoteServer('valid-cold-db-without-secret', { beats, orders: [], meta: {} }, async ({ requestQuote, dbPath, getLog }) => {
    const originalDb = fs.readFileSync(dbPath, 'utf8');
    let first;
    let firstBefore;
    let firstAfter;

    await checkAsync('HTTP quote uses server items and prices on a cold read-only DB', async () => {
      firstBefore = Date.now();
      const res = await requestQuote({ items: [{ beatId: 'beat-1', tier: 'basic' }] });
      firstAfter = Date.now();
      first = res.data;
      assert.equal(res.status, 201);
      assert.equal(typeof first.quoteId, 'string');
      assert.ok(first.quoteId.startsWith('q_'));
      assert.equal(first.currency, 'USD');
      assert.equal(first.subtotal, 9.95);
      assert.equal(first.total, 9.95);
      assert.deepEqual(first.items, [{ beatId: 'beat-1', title: 'Real Beat', tier: 'basic', tierName: 'Basic Lease', amount: 9.95 }]);
    });

    await checkAsync('HTTP quote expiry is 15 minutes from creation', () => {
      const expires = Date.parse(first.expiresAt);
      assert.ok(expires >= firstBefore + QUOTE_TTL_MS);
      assert.ok(expires <= firstAfter + QUOTE_TTL_MS);
    });

    await checkAsync('multi-item quote totals correctly and IDs are unique', async () => {
      const res = await requestQuote({ items: [{ beatId: 'beat-1', tier: 'basic' }, { beatId: 'beat-4', tier: 'basic' }] });
      assert.equal(res.status, 201);
      assert.equal(res.data.subtotal, 20);
      assert.equal(res.data.total, 20);
      assert.equal(res.data.items.length, 2);
      assert.notEqual(res.data.quoteId, first.quoteId);
    });

    await checkAsync('browser price title tier name and currency tampering are ignored', async () => {
      const res = await requestQuote({
        items: [{ beatId: 'beat-1', title: 'Fake Title', tier: 'basic', tierName: 'Fake Tier', amount: 0.01 }],
        subtotal: 0.01,
        total: 0.01,
        currency: 'CAD',
      });
      assert.equal(res.status, 201);
      assert.equal(res.data.currency, 'USD');
      assert.equal(res.data.subtotal, 9.95);
      assert.equal(res.data.total, 9.95);
      assert.equal(res.data.items[0].title, 'Real Beat');
      assert.equal(res.data.items[0].tierName, 'Basic Lease');
      assert.equal(res.data.items[0].amount, 9.95);
    });

    await checkAsync('empty and malformed carts are rejected', async () => {
      for (const body of [{}, { items: [] }, { items: 'not-an-array' }, { items: [null] }]) {
        const res = await requestQuote(body);
        assert.equal(res.status, 400, JSON.stringify(body));
      }
    });

    await checkAsync('unknown unpublished sold-out and invalid-tier items are rejected', async () => {
      const cases = [
        [{ beatId: 'missing', tier: 'basic' }],
        [{ beatId: 'beat-2', tier: 'basic' }],
        [{ beatId: 'beat-3', tier: 'basic' }],
        [{ beatId: 'beat-1', tier: 'not-a-tier' }],
      ];
      for (const items of cases) {
        const res = await requestQuote({ items });
        assert.equal(res.status, 400, JSON.stringify(items));
      }
    });

    await checkAsync('HTTP quote item limit is enforced', async () => {
      const items = Array.from({ length: MAX_QUOTE_ITEMS + 1 }, () => ({ beatId: 'beat-1', tier: 'basic' }));
      const res = await requestQuote({ items });
      assert.equal(res.status, 400);
    });

    await checkAsync('cold quote requests create no orders and perform no database writes', () => {
      assert.equal(fs.readFileSync(dbPath, 'utf8'), originalDb);
      assert.equal(JSON.parse(originalDb).orders.length, 0);
      assert.deepEqual(JSON.parse(originalDb).meta, {});
    });

    await checkAsync('quote requests make no external provider requests', () => {
      assert.ok(!getLog().includes('Unexpected external request blocked by quote test'));
    });
  });
}

async function testColdDatabaseFailures() {
  const validItem = { items: [{ beatId: 'beat-1', tier: 'basic' }] };

  await withQuoteServer('missing-cold-db', null, async ({ requestQuote, dbPath }) => {
    await checkAsync('missing cold DB returns 503 and creates no database file', async () => {
      const res = await requestQuote(validItem);
      assert.equal(res.status, 503);
      assert.equal(fs.existsSync(dbPath), false);
    });
  });

  await withQuoteServer('malformed-cold-db', '{not valid json', async ({ requestQuote, dbPath }) => {
    const original = fs.readFileSync(dbPath, 'utf8');
    await checkAsync('malformed cold DB returns 503 and preserves the original file', async () => {
      const res = await requestQuote(validItem);
      assert.equal(res.status, 503);
      assert.equal(fs.readFileSync(dbPath, 'utf8'), original);
    });
  });
}

async function testFinalCheckoutQuote() {
  const beat = {
    id: 'beat-1',
    slug: 'real-beat',
    title: 'Real Beat',
    kind: 'beat',
    published: true,
    exclusiveSold: false,
    mp3: 'unused.mp3',
    wav: null,
    stems: null,
    prices: { basic: 9.95 },
    sales: 0,
  };
  const buyer = { name: 'Test Student', email: 'student@example.com', country: '' };
  const checkoutBody = (quoteId) => ({ quoteId, buyer, provider: 'demo' });
  const database = () => ({ beats: [{ ...beat, prices: { ...beat.prices } }], orders: [], meta: {} });
  const createQuote = async (requestQuote) => {
    const res = await requestQuote({ items: [{ beatId: 'beat-1', tier: 'basic' }] });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data.quoteId;
  };

  await withQuoteServer('final-quoted-price', database(), async ({ requestQuote, requestCheckout, dbPath, readDb }) => {
    const quoteId = await createQuote(requestQuote);
    const changed = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    changed.beats[0].title = 'Changed Title';
    changed.beats[0].prices.basic = 20;
    fs.writeFileSync(dbPath, JSON.stringify(changed, null, 2));

    await checkAsync('final checkout preserves quoted items and total after a catalog price change', async () => {
      const res = await requestCheckout(checkoutBody(quoteId));
      assert.equal(res.status, 200, JSON.stringify(res.data));
      const orders = readDb().orders;
      assert.equal(orders.length, 1);
      const order = orders[0];
      assert.equal(order.subtotal, 9.95);
      assert.equal(order.total, 9.95);
      assert.equal(order.currency, 'USD');
      assert.equal(order.bundleDiscount, 0);
      assert.equal(order.items[0].title, 'Real Beat');
      assert.equal(order.items[0].amount, 9.95);
      assert.equal(order.buyer.name, 'Test Student');
      assert.equal(order.provider, 'demo');
      assert.equal(order.status, 'paid');
    });

    await checkAsync('unknown quote IDs are rejected without creating another order', async () => {
      const res = await requestCheckout(checkoutBody('q_missing'));
      assert.equal(res.status, 400);
      assert.match(res.data.error, /invalid or has expired/);
      assert.equal(readDb().orders.length, 1);
    });

    await checkAsync('replayed quotes reject mismatched buyer and cart data without DB writes', async () => {
      const before = fs.readFileSync(dbPath, 'utf8');
      const res = await requestCheckout({
        ...checkoutBody(quoteId),
        buyer: { name: 'Mismatched Buyer', email: 'other@example.com', country: 'US' },
        items: [{ beatId: 'beat-1', tier: 'basic', amount: 0.01 }],
        subtotal: 0.01,
        total: 0.01,
        currency: 'CAD',
      });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /invalid or has expired/);
      assert.equal(fs.readFileSync(dbPath, 'utf8'), before);
      assert.equal(readDb().orders.length, 1);
      assert.equal(readDb().orders[0].buyer.name, 'Test Student');
      assert.equal(readDb().orders[0].total, 9.95);
    });
  }, { allowDemo: true });

  await withQuoteServer('final-quoted-concurrent', database(), async ({ requestQuote, requestCheckout, readDb, getLog }) => {
    const quoteId = await createQuote(requestQuote);
    const responses = await Promise.all([
      requestCheckout(checkoutBody(quoteId)),
      requestCheckout({
        ...checkoutBody(quoteId),
        buyer: { name: 'Other Student', email: 'other@example.com', country: '' },
      }),
    ]);

    await checkAsync('simultaneous quoted checkouts consume once and create exactly one order', () => {
      assert.deepEqual(responses.map((res) => res.status).sort((a, b) => a - b), [200, 400]);
      const failure = responses.find((res) => res.status === 400);
      assert.match(failure.data.error, /invalid or has expired/);
      const orders = readDb().orders;
      assert.equal(orders.length, 1);
      assert.equal(orders[0].total, 9.95);
      assert.ok(['Test Student', 'Other Student'].includes(orders[0].buyer.name));
      assert.ok(!getLog().includes('Unexpected external request blocked by quote test'));
    });
  }, { allowDemo: true });

  await withQuoteServer('final-quoted-restart', database(), async ({ requestQuote, requestCheckout, dbPath, readDb, restart }) => {
    const quoteId = await createQuote(requestQuote);
    const originalDb = fs.readFileSync(dbPath, 'utf8');
    await restart();

    await checkAsync('server restart forgets in-memory quotes without order creation or DB writes', async () => {
      const res = await requestCheckout(checkoutBody(quoteId));
      assert.equal(res.status, 400);
      assert.match(res.data.error, /invalid or has expired/);
      assert.equal(readDb().orders.length, 0);
      assert.equal(fs.readFileSync(dbPath, 'utf8'), originalDb);
    });
  }, { allowDemo: true });

  const start = Date.parse('2026-02-01T00:00:00.000Z');
  await withQuoteServer('final-quoted-expiry', database(), async ({ requestQuote, requestCheckout, dbPath, setNow, readDb }) => {
    const quoteId = await createQuote(requestQuote);
    const originalDb = fs.readFileSync(dbPath, 'utf8');
    setNow(start + QUOTE_TTL_MS);

    await checkAsync('expired quotes are rejected at the exact boundary without order creation or DB writes', async () => {
      const res = await requestCheckout(checkoutBody(quoteId));
      assert.equal(res.status, 400);
      assert.match(res.data.error, /invalid or has expired/);
      assert.equal(readDb().orders.length, 0);
      assert.equal(fs.readFileSync(dbPath, 'utf8'), originalDb);
    });
  }, { allowDemo: true, now: start });

  await withQuoteServer('final-quoted-unavailable', database(), async ({ base, requestQuote, requestCheckout, dbPath, readDb }) => {
    const quoteId = await createQuote(requestQuote);
    const changed = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    changed.beats[0].published = false;
    fs.writeFileSync(dbPath, JSON.stringify(changed, null, 2));

    await checkAsync('final quoted checkout revalidates current availability', async () => {
      const res = await requestCheckout(checkoutBody(quoteId));
      assert.equal(res.status, 400);
      assert.match(res.data.error, /not on sale/i);
      assert.equal(readDb().orders.length, 0);
    });

    await checkAsync('rejected revalidation does not consume the quote', async () => {
      const login = await fetch(`${base}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'safron' }),
      });
      assert.equal(login.status, 200);
      const setCookie = login.headers.get('set-cookie');
      assert.ok(setCookie);
      const publish = await fetch(`${base}/api/admin/beats/beat-1/publish`, {
        method: 'POST',
        headers: { Cookie: setCookie.split(';')[0] },
      });
      assert.equal(publish.status, 200, await publish.text());

      const res = await requestCheckout(checkoutBody(quoteId));
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(readDb().orders.length, 1);
      assert.equal(readDb().orders[0].total, 9.95);
    });
  }, { allowDemo: true });
}

async function run() {
  testQuoteStore();
  await testHttpEndpoint();
  await testColdDatabaseFailures();
  await testFinalCheckoutQuote();
  console.log(`\n${passed} checkout quote checks passed.`);
}

if (process.env.QUOTE_TEST_NETWORK_BLOCK === '1') {
  if (process.env.QUOTE_TEST_NOW_FILE) {
    Date.now = () => Number(fs.readFileSync(process.env.QUOTE_TEST_NOW_FILE, 'utf8'));
  }
  global.fetch = async (url, opts = {}) => {
    throw new Error(`Unexpected external request blocked by quote test: ${String(opts.method || 'GET')} ${url}`);
  };
} else {
  run().catch((err) => {
    console.error(err.stack || err);
    process.exitCode = 1;
  });
}
