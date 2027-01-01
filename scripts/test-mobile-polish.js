'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { once } = require('events');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;

function check(label, fn) {
  fn();
  passed += 1;
  console.log(`PASS  ${label}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForHttp(url, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch {}
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  await Promise.race([once(child, 'exit'), sleep(2000)]);
}

function channels(color) {
  return (color.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
}
function luminance(color) {
  const values = channels(color).map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722;
}
function contrast(foreground, background) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

async function run() {
  const port = await freePort();
  const debugPort = await freePort();
  const BASE = `http://127.0.0.1:${port}`;
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mobile-polish-'));
  const dataDir = path.join(runtime, 'data');
  const uploadDir = path.join(runtime, 'uploads');
  const beatDir = path.join(uploadDir, 'mobile-beat');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(beatDir, { recursive: true });
  await sharp({
    create: { width: 600, height: 600, channels: 3, background: '#b98545' },
  }).png().toFile(path.join(beatDir, 'cover.png'));

  fs.writeFileSync(path.join(beatDir, 'preview.mp3'), Buffer.from('disposable mobile test audio'));
  const createdAt = new Date().toISOString();
  const beat = {
    id: 'mobile-beat', slug: 'mobile-beat', title: 'Mobile Test Beat', kind: 'beat',
    published: true, exclusiveSold: false, mp3: 'mobile-beat/preview.mp3', wav: null, stems: null,
    cover: 'mobile-beat/cover.png', prices: { basic: 9.95, premium: 49.95 },
    bpm: 90, key: 'GM', genre: 'Boom Bap', duration: 120, tags: ['dark', 'grimey'],
    sales: 0, plays: 0, createdAt,
  };
  const kit = {
    id: 'mobile-kit', slug: 'mobile-kit', title: 'Mobile Test Kit', kind: 'kit',
    published: true, mp3: null, wav: null, stems: 'mobile-beat/preview.mp3',
    cover: 'mobile-beat/cover.png', prices: { single: 19.95 }, format: 'ZIP',
    sales: 0, plays: 0, createdAt,
  };
  const plugin = {
    id: 'mobile-plugin', slug: 'mobile-plugin', title: 'Mobile Test Plugin', kind: 'plugin',
    published: true, mp3: null, wav: null, stems: 'mobile-beat/preview.mp3',
    cover: null, prices: { single: 29.95 }, format: 'VST3',
    sales: 0, plays: 0, createdAt,
  };
  const existingOrder = {
    id: 'mobile-order-12345', status: 'paid', provider: 'demo', providerRef: 'mobile-fixture',
    buyer: { name: 'Mobile Test Buyer', email: 'buyer@example.com' },
    items: [{
      beatId: beat.id, slug: beat.slug, title: beat.title, kind: 'beat', tier: 'basic',
      tierName: 'Basic Lease', licenseNo: 'SB-MOBILE-TEST', amount: 9.95, files: ['mp3'],
    }],
    subtotal: 9.95, bundleDiscount: 0, total: 9.95, currency: 'USD', createdAt,
  };
  const dbPath = path.join(dataDir, 'db.json');
  fs.writeFileSync(dbPath, JSON.stringify({ beats: [beat, kit, plugin], orders: [existingOrder], meta: { secret: 'mobile-test' } }, null, 2));

  let server;
  let chrome;
  let ws;
  let succeeded = false;
  const requests = [];
  const blocked = [];
  const errors = [];

  try {
    server = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port), DATA_DIR: dataDir, UPLOAD_DIR: uploadDir,
        MEDIA_PREWARM: '0', ADMIN_PASSWORD: 'local-test-only',
        PAYPAL_CLIENT_ID: '', PAYPAL_SECRET: '', STRIPE_SECRET_KEY: '',
        ALLOW_DEMO_CHECKOUT: 'true', STORE_URL: BASE,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let serverLog = '';
    server.stdout.on('data', (chunk) => { serverLog += chunk.toString(); });
    server.stderr.on('data', (chunk) => { serverLog += chunk.toString(); });
    await waitForHttp(`${BASE}/health`);

    chrome = spawn(CHROME, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-background-networking',
      '--disable-component-update', '--no-first-run', `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${path.join(runtime, 'chrome')}`, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let chromeLog = '';
    chrome.stderr.on('data', (chunk) => { chromeLog += chunk.toString(); });

    const targets = await (await waitForHttp(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const page = targets.find((target) => target.type === 'page');
    assert.ok(page, 'No headless Chrome page target');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    function send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    }
    let quoteBehavior = 'continue';
    let heldQuoteRequest = null;
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
        else entry.resolve(message.result);
        return;
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const detail = message.params.exceptionDetails;
        errors.push(detail.exception?.description || detail.text || 'Runtime exception');
      }
      if (message.method === 'Network.requestWillBeSent') {
        requests.push({ method: message.params.request.method, url: message.params.request.url });
      }
      if (message.method === 'Fetch.requestPaused') {
        const { requestId, request } = message.params;
        const url = new URL(request.url);
        const localQuote = url.origin === BASE && request.method === 'POST' && url.pathname === '/api/checkout/quote';
        const harmless = ['data:', 'blob:', 'about:'].includes(url.protocol);
        if (localQuote && quoteBehavior === 'hold') {
          heldQuoteRequest = requestId;
          return;
        }
        if (localQuote && quoteBehavior === 'fail') {
          send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 503,
            responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
            body: Buffer.from(JSON.stringify({ error: 'Disposable quote failure' })).toString('base64'),
          }).catch(() => {});
          return;
        }
        if (harmless || (url.origin === BASE && (request.method === 'GET' || localQuote))) {
          send('Fetch.continueRequest', { requestId }).catch(() => {});
        } else {
          blocked.push({ method: request.method, url: request.url });
          send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        }
      }
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });

    async function evaluate(expression) {
      const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (response.exceptionDetails) {
        throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || 'Evaluation failed');
      }
      return response.result.value;
    }
    async function waitFor(expression, label, timeout = 12000) {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        try {
          if (await evaluate(expression)) return;
        } catch {}
        await sleep(100);
      }
      throw new Error(`Timed out waiting for ${label}`);
    }
    async function viewport(width, mobile = true, height) {
      await send('Emulation.setDeviceMetricsOverride', {
        width, height: height || (mobile ? 844 : 1000), deviceScaleFactor: 1, mobile,
      });
      await sleep(180);
    }
    async function navigate(pathname) {
      await send('Page.navigate', { url: BASE + pathname });
      await waitFor(`location.pathname === ${JSON.stringify(pathname)} && document.readyState === 'complete'`, `navigation to ${pathname}`);
    }
    async function key(keyValue, code, virtualCode) {
      const text = keyValue === 'Enter' ? '\r' : keyValue === ' ' ? ' ' : undefined;
      const down = {
        type: 'keyDown', key: keyValue, code, windowsVirtualKeyCode: virtualCode, nativeVirtualKeyCode: virtualCode,
      };
      if (text) Object.assign(down, { text, unmodifiedText: text });
      await send('Input.dispatchKeyEvent', down);
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: keyValue, code, windowsVirtualKeyCode: virtualCode, nativeVirtualKeyCode: virtualCode,
      });
    }

    await viewport(390);
    await navigate('/');
    await waitFor("document.querySelectorAll('.catalog .beat').length === 1 && document.querySelector('.mobile-nav')", 'mobile catalog and navigation');
    await evaluate("document.querySelector('#catalog').scrollIntoView(); true");
    await waitFor("document.querySelector('.beat-art img')?.complete && document.querySelector('.beat-art img')?.naturalWidth > 0", 'mobile cover');

    const mobile = await evaluate(`(() => {
      const rect = (el) => { const r = el.getBoundingClientRect(); return { width: r.width, height: r.height, top: r.top, bottom: r.bottom }; };
      const img = document.querySelector('.beat-art img');
      return {
        viewport: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        mobileNavDisplay: getComputedStyle(document.querySelector('.mobile-nav')).display,
        desktopNavDisplay: getComputedStyle(document.querySelector('.nav')).display,
        heroText: document.querySelector('.session-copy').textContent,
        heroKickers: document.querySelectorAll('.session-kicker').length,
        heroTitleLines: document.querySelectorAll('.session-title .title-line').length,
        heroArt: document.querySelectorAll('.session-art').length,
        heroRecords: document.querySelectorAll('.session-record').length,
        toggle: rect(document.querySelector('.nav-toggle')),
        cart: rect(document.querySelector('#cartOpen')),
        card: rect(document.querySelector('.catalog .beat')),
        art: rect(document.querySelector('.beat-art')),
        actions: [...document.querySelectorAll('.beat-actions .btn')].map(rect),
        tagsDisplay: getComputedStyle(document.querySelector('.beat-tags')).display,
        sizes: document.querySelector('.beat-art source')?.sizes || '',
        coverSrc: img.currentSrc,
        metaColor: getComputedStyle(document.querySelector('.beat-meta')).color,
        cardBackground: getComputedStyle(document.querySelector('.catalog .beat')).backgroundColor,
        priceColor: getComputedStyle(document.querySelector('.beat-price b')).color,
      };
    })()`);

    check('390px header exposes a mobile menu and hides desktop navigation', () => {
      assert.equal(mobile.viewport, 390);
      assert.ok(mobile.scrollWidth <= 390);
      assert.equal(mobile.mobileNavDisplay, 'block');
      assert.equal(mobile.desktopNavDisplay, 'none');
    });
    check('Homepage hero omits the retired location kicker and borrowed-loops title', () => {
      assert.ok(!mobile.heroText.includes('No borrowed loops.'));
      assert.ok(!mobile.heroText.includes('Calgary, Alberta · Underground hip-hop instrumentals'));
      assert.equal(mobile.heroKickers, 0);
      assert.equal(mobile.heroTitleLines, 2);
    });
    check('Homepage hero removes the rotating record and decorative art block', () => {
      assert.equal(mobile.heroArt, 0);
      assert.equal(mobile.heroRecords, 0);
    });
    check('390px catalog uses compact rows and right-sized responsive covers', () => {
      assert.ok(mobile.card.height < 220, `card height was ${mobile.card.height}`);
      assert.equal(mobile.art.width, 104);
      assert.equal(mobile.art.height, 104);
      assert.equal(mobile.tagsDisplay, 'none');
      assert.ok(mobile.sizes.includes('104px'));
      const width = Number(new URL(mobile.coverSrc).searchParams.get('width'));
      assert.ok([128, 256, 480].includes(width), `cover width was ${width}`);
    });
    check('Mobile menu, cart, and catalog actions meet 44px touch targets', () => {
      assert.ok(mobile.toggle.width >= 44 && mobile.toggle.height >= 44);
      assert.ok(mobile.cart.height >= 44);
      assert.equal(mobile.actions.length, 2);
      mobile.actions.forEach((rect) => assert.ok(rect.width >= 44 && rect.height >= 44));
    });
    check('Compact catalog text maintains dark-theme contrast', () => {
      assert.ok(contrast(mobile.metaColor, mobile.cardBackground) >= 4.5);
      assert.ok(contrast(mobile.priceColor, mobile.cardBackground) >= 4.5);
    });

    await evaluate("document.querySelector('.nav-toggle').focus(); true");
    await key('Enter', 'Enter', 13);
    await waitFor("document.querySelector('.mobile-nav')?.open === true && document.querySelector('.nav-toggle')?.getAttribute('aria-expanded') === 'true'", 'keyboard-opened menu');
    const opened = await evaluate(`(() => ({
      expanded: document.querySelector('.nav-toggle').getAttribute('aria-expanded'),
      label: document.querySelector('.nav-toggle').getAttribute('aria-label'),
      mobileLinks: [...document.querySelectorAll('.mobile-nav-panel a')].map((a) => ({ text: a.textContent, href: a.getAttribute('href'), current: a.getAttribute('aria-current') })),
      desktopLinks: [...document.querySelectorAll('.nav a')].map((a) => ({ text: a.textContent, href: a.getAttribute('href'), current: a.getAttribute('aria-current') })),
      linkColor: getComputedStyle(document.querySelector('.mobile-nav-panel a')).color,
      panelBackground: getComputedStyle(document.querySelector('.mobile-nav-panel')).backgroundColor,
      toggleColor: getComputedStyle(document.querySelector('.nav-toggle')).color,
      toggleBackground: getComputedStyle(document.querySelector('.nav-toggle')).backgroundColor,
    }))()`);
    check('Enter opens the menu with synchronized ARIA and equivalent links', () => {
      assert.equal(opened.expanded, 'true');
      assert.equal(opened.label, 'Close menu');
      assert.deepEqual(opened.mobileLinks, opened.desktopLinks);
      assert.ok(opened.mobileLinks.length >= 2);
    });
    check('Mobile menu text and open icon state meet contrast requirements', () => {
      assert.ok(contrast(opened.linkColor, opened.panelBackground) >= 4.5);
      assert.ok(contrast(opened.toggleColor, opened.toggleBackground) >= 3);
    });

    await key('Escape', 'Escape', 27);
    await waitFor("document.querySelector('.mobile-nav')?.open === false && document.querySelector('.nav-toggle')?.getAttribute('aria-expanded') === 'false'", 'Escape-closed menu');
    const escaped = await evaluate(`({ expanded: document.querySelector('.nav-toggle').getAttribute('aria-expanded'), focused: document.activeElement === document.querySelector('.nav-toggle') })`);
    await evaluate("document.querySelector('.mobile-nav').open = true; true");
    await waitFor("document.querySelector('.mobile-nav')?.open === true", 'menu reopened');
    await evaluate("document.querySelector('main').dispatchEvent(new MouseEvent('click', { bubbles: true })); true");
    await waitFor("document.querySelector('.mobile-nav')?.open === false", 'outside-click-closed menu');
    check('Escape restores focus and outside click dismisses the menu', () => {
      assert.equal(escaped.expanded, 'false');
      assert.equal(escaped.focused, true);
    });

    for (const width of [320, 375, 560]) {
      await viewport(width);
      const narrow = await evaluate(`(() => {
        const card = document.querySelector('.catalog .beat').getBoundingClientRect();
        return {
          viewport: innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          cardHeight: card.height,
          actions: [...document.querySelectorAll('.beat-actions .btn')].map((el) => el.getBoundingClientRect().height),
        };
      })()`);
      check(`${width}px compact catalog remains overflow-free with touch actions`, () => {
        assert.equal(narrow.viewport, width);
        assert.ok(narrow.scrollWidth <= width);
        assert.ok(narrow.cardHeight < 220, `card height was ${narrow.cardHeight}`);
        narrow.actions.forEach((height) => assert.ok(height >= 44));
      });
    }

    await viewport(768);
    const tablet = await evaluate(`(() => ({
      viewport: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      mobileNav: getComputedStyle(document.querySelector('.mobile-nav')).display,
      desktopNav: getComputedStyle(document.querySelector('.nav')).display,
      artWidth: document.querySelector('.beat-art').getBoundingClientRect().width,
      cardHeight: document.querySelector('.catalog .beat').getBoundingClientRect().height,
    }))()`);
    check('768px keeps the mobile menu but restores full catalog cards', () => {
      assert.ok(tablet.scrollWidth <= 768);
      assert.equal(tablet.mobileNav, 'block');
      assert.equal(tablet.desktopNav, 'none');
      assert.ok(tablet.artWidth > 200);
      assert.ok(tablet.cardHeight > 300);
    });

    await viewport(667, true, 375);
    const landscape = await evaluate(`(() => ({
      viewport: innerWidth,
      height: innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      toggleHeight: document.querySelector('.nav-toggle').getBoundingClientRect().height,
      actionHeights: [...document.querySelectorAll('.beat-actions .btn')].map((el) => el.getBoundingClientRect().height),
      filterHeight: document.querySelector('.filter-chip').getBoundingClientRect().height,
      searchSize: getComputedStyle(document.querySelector('#search')).fontSize,
    }))()`);
    check('667x375 phone landscape remains operable and overflow-free', () => {
      assert.equal(landscape.viewport, 667);
      assert.equal(landscape.height, 375);
      assert.ok(landscape.scrollWidth <= 667);
      assert.ok(landscape.toggleHeight >= 44);
      landscape.actionHeights.forEach((height) => assert.ok(height >= 44));
      assert.ok(landscape.filterHeight >= 44);
      assert.equal(landscape.searchSize, '16px');
    });

    await viewport(390);
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await navigate('/');
    await waitFor("document.querySelectorAll('.catalog .beat').length === 1 && document.querySelector('.mobile-nav')", 'reduced-motion catalog');
    const reduced = await evaluate(`(() => ({
      film: getComputedStyle(document.querySelector('.session-film')).display,
      cardHeight: document.querySelector('.catalog .beat').getBoundingClientRect().height,
      scrollWidth: document.documentElement.scrollWidth,
      mobileNav: getComputedStyle(document.querySelector('.mobile-nav')).display,
    }))()`);
    check('Reduced motion preserves the compact layout and disables the hero film', () => {
      assert.equal(reduced.film, 'none');
      assert.ok(reduced.cardHeight < 220);
      assert.ok(reduced.scrollWidth <= 390);
      assert.equal(reduced.mobileNav, 'block');
    });
    await send('Emulation.setEmulatedMedia', { features: [] });

    await viewport(1440, false);
    const desktop = await evaluate(`(() => ({
      viewport: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      mobileNav: getComputedStyle(document.querySelector('.mobile-nav')).display,
      desktopNav: getComputedStyle(document.querySelector('.nav')).display,
      artWidth: document.querySelector('.beat-art').getBoundingClientRect().width,
      cardHeight: document.querySelector('.catalog .beat').getBoundingClientRect().height,
    }))()`);
    check('1440px desktop navigation and catalog remain unchanged', () => {
      assert.ok(desktop.scrollWidth <= 1440);
      assert.equal(desktop.mobileNav, 'none');
      assert.equal(desktop.desktopNav, 'flex');
      assert.ok(desktop.artWidth > 300);
      assert.ok(desktop.cardHeight > 400);
    });

    await viewport(390);
    const mobileFallback = await evaluate(`(() => {
      const host = document.createElement('div');
      host.id = 'fallbackArt';
      host.className = 'beat-art';
      host.innerHTML = artHTML({ id: 'fallback-beat', title: 'Fallback Beat', cover: null }, { catalog: true });
      document.querySelector('.catalog .beat').appendChild(host);
      return {
        full: getComputedStyle(host.querySelector('.catalog-art-full')).display,
        compact: getComputedStyle(host.querySelector('.catalog-art-compact')).display,
        text: host.querySelector('.catalog-art-compact').textContent,
      };
    })()`);
    check('390px fallback artwork switches to compact initials', () => {
      assert.equal(mobileFallback.full, 'none');
      assert.equal(mobileFallback.compact, 'grid');
      assert.ok(mobileFallback.text.includes('F') && mobileFallback.text.includes('B'));
    });

    await viewport(1440, false);
    const desktopFallback = await evaluate(`(() => ({
      full: getComputedStyle(document.querySelector('#fallbackArt .catalog-art-full')).display,
      compact: getComputedStyle(document.querySelector('#fallbackArt .catalog-art-compact')).display,
    }))()`);
    check('1440px fallback artwork retains the full-title treatment', () => {
      assert.equal(desktopFallback.full, 'grid');
      assert.equal(desktopFallback.compact, 'none');
    });

    await viewport(320);
    await navigate('/');
    await waitFor("document.querySelectorAll('.catalog .beat').length === 1", 'catalog for open-control checks');
    await evaluate("document.querySelector('#cartOpen').click(); true");
    await waitFor("document.querySelector('#cartDrawer').classList.contains('open')", 'open cart');
    const openCart = await evaluate(`(() => {
      const close = document.querySelector('#cartClose').getBoundingClientRect();
      return {
        closeWidth: close.width,
        closeHeight: close.height,
        scrollWidth: document.documentElement.scrollWidth,
        viewport: innerWidth,
      };
    })()`);
    check('320px open cart has a 44px close control and no horizontal overflow', () => {
      assert.ok(openCart.closeWidth >= 44 && openCart.closeHeight >= 44);
      assert.ok(openCart.scrollWidth <= openCart.viewport);
    });
    await evaluate("document.querySelector('#cartClose').click(); true");
    await waitFor("!document.querySelector('#cartDrawer').classList.contains('open')", 'closed cart');

    await evaluate(`document.querySelector('[data-license="mobile-beat"]').click(); true`);
    await waitFor("document.querySelector('#licenseModal').classList.contains('open')", 'open license modal');
    const openModal = await evaluate(`(() => {
      const close = document.querySelector('#modalClose').getBoundingClientRect();
      return {
        closeWidth: close.width,
        closeHeight: close.height,
        scrollWidth: document.documentElement.scrollWidth,
        viewport: innerWidth,
      };
    })()`);
    check('320px open license modal has a 44px close control and no horizontal overflow', () => {
      assert.ok(openModal.closeWidth >= 44 && openModal.closeHeight >= 44);
      assert.ok(openModal.scrollWidth <= openModal.viewport);
    });
    await evaluate("document.querySelector('#modalClose').click(); true");
    await waitFor("!document.querySelector('#licenseModal').classList.contains('open')", 'closed license modal');

    await evaluate(`(() => {
      document.querySelector('#listenFrame')?.remove();
      document.querySelector('#audio').play = () => Promise.resolve();
      document.querySelector('.catalog .beat [data-play]').click();
      return true;
    })()`);
    await waitFor("document.querySelector('#player').classList.contains('open') && parseFloat(document.body.style.paddingBottom) > 0", 'fallback playBeat open player');
    await sleep(400);
    const openPlayer = await evaluate(`(() => {
      const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, height: r.height }; };
      return {
        viewport: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        playerHeight: rect(document.querySelector('#player')).height,
        bodyPadding: parseFloat(document.body.style.paddingBottom) || 0,
        controls: [...document.querySelectorAll('.player-controls .icon-btn')].map(rect),
        volume: rect(document.querySelector('#volSlider')),
        seek: rect(document.querySelector('#playerBar')),
        seekTrackHeight: parseFloat(getComputedStyle(document.querySelector('#playerBar'), '::before').height),
        seekFillHeight: document.querySelector('#playerFill').getBoundingClientRect().height,
      };
    })()`);
    check('320px open player keeps enlarged controls and a 44px seek target inside the viewport', () => {
      assert.ok(openPlayer.scrollWidth <= openPlayer.viewport);
      assert.ok(openPlayer.controls.length >= 4);
      openPlayer.controls.forEach((control) => {
        assert.ok(control.width >= 44 && control.height >= 44);
        assert.ok(control.left >= 0 && control.right <= openPlayer.viewport);
      });
      assert.ok(openPlayer.volume.width >= 44 && openPlayer.volume.height >= 44);
      assert.ok(openPlayer.volume.left >= 0 && openPlayer.volume.right <= openPlayer.viewport);
      assert.ok(openPlayer.seek.width > 0 && openPlayer.seek.height >= 44);
      assert.ok(openPlayer.seek.left >= 0 && openPlayer.seek.right <= openPlayer.viewport);
      assert.equal(openPlayer.seekTrackHeight, 3);
      assert.equal(openPlayer.seekFillHeight, 3);
    });

    const playerSpacing = [{
      width: 320,
      height: openPlayer.playerHeight,
      padding: openPlayer.bodyPadding,
      scrollWidth: openPlayer.scrollWidth,
      viewport: openPlayer.viewport,
    }];
    for (const width of [375, 560, 667, 768, 860]) {
      await viewport(width, true, width === 667 ? 375 : 844);
      const spacing = await evaluate(`(() => ({
        width: innerWidth,
        height: document.querySelector('#player').getBoundingClientRect().height,
        padding: parseFloat(document.body.style.paddingBottom) || 0,
        scrollWidth: document.documentElement.scrollWidth,
        viewport: innerWidth,
      }))()`);
      playerSpacing.push(spacing);
    }
    await viewport(1440, false);
    const desktopPlayerPadding = await evaluate("parseFloat(document.body.style.paddingBottom) || 0");
    check('Fallback player reserves measured mobile clearance and preserves desktop spacing', () => {
      playerSpacing.forEach((spacing) => {
        assert.ok(
          spacing.padding >= Math.ceil(spacing.height) + 16,
          `${spacing.width}px player ${spacing.height}px vs body padding ${spacing.padding}px`,
        );
        assert.ok(spacing.scrollWidth <= spacing.viewport, `${spacing.width}px horizontal overflow`);
      });
      assert.equal(desktopPlayerPadding, 84);
    });
    await viewport(320);
    await evaluate("document.querySelector('#player').classList.remove('open'); true");

    await viewport(390);
    await evaluate(`localStorage.setItem('sb_cart_v1', JSON.stringify([{ beatId: 'mobile-beat', title: 'Client lie', tier: 'basic', amount: 0.01 }])); true`);
    quoteBehavior = 'hold';
    await navigate('/checkout');
    await waitFor("document.querySelector('#payBtn')?.textContent === 'Loading checkout…'", 'deferred mobile checkout quote');
    const quoteHoldStart = Date.now();
    while (!heldQuoteRequest && Date.now() - quoteHoldStart < 12000) await sleep(100);
    assert.ok(heldQuoteRequest, 'The quote request was not held by the disposable browser harness');
    const pendingQuote = await evaluate(`(() => ({
      hidden: document.querySelector('#mobileTotalWrap').hidden,
      display: getComputedStyle(document.querySelector('#mobileTotalWrap')).display,
      total: document.querySelector('#mobileTotal').textContent,
      payDisabled: document.querySelector('#payBtn').disabled,
    }))()`);
    check('Deferred server quote never displays a false zero mobile total', () => {
      assert.equal(pendingQuote.hidden, true);
      assert.equal(pendingQuote.display, 'none');
      assert.equal(pendingQuote.total, '');
      assert.equal(pendingQuote.payDisabled, true);
    });
    const releasedQuote = heldQuoteRequest;
    heldQuoteRequest = null;
    quoteBehavior = 'continue';
    await send('Fetch.continueRequest', { requestId: releasedQuote });
    await waitFor("document.querySelector('#payBtn')?.textContent.includes('$9.95')", 'released mobile checkout quote');

    quoteBehavior = 'fail';
    await navigate('/checkout');
    await waitFor("document.querySelector('#checkoutError')?.textContent.length > 0", 'failed mobile checkout quote');
    const failedQuote = await evaluate(`(() => ({
      hidden: document.querySelector('#mobileTotalWrap').hidden,
      display: getComputedStyle(document.querySelector('#mobileTotalWrap')).display,
      total: document.querySelector('#mobileTotal').textContent,
      payDisabled: document.querySelector('#payBtn').disabled,
      payLabel: document.querySelector('#payBtn').textContent,
    }))()`);
    check('Failed server quote clears and hides the mobile total and disables Pay', () => {
      assert.equal(failedQuote.hidden, true);
      assert.equal(failedQuote.display, 'none');
      assert.equal(failedQuote.total, '');
      assert.equal(failedQuote.payDisabled, true);
      assert.equal(failedQuote.payLabel, 'Checkout unavailable');
    });

    quoteBehavior = 'continue';
    await navigate('/checkout');
    await waitFor("document.querySelector('#payBtn')?.textContent.includes('$9.95')", 'mobile checkout quote');
    const mobileCheckout = await evaluate(`(() => {
      const rect = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; };
      return {
        viewport: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        mobileDisplay: getComputedStyle(document.querySelector('.checkout-mobile-total')).display,
        mobileAriaHidden: document.querySelector('.checkout-mobile-total').getAttribute('aria-hidden'),
        mobileTotal: document.querySelector('#mobileTotal').textContent,
        mobileRect: rect(document.querySelector('.checkout-mobile-total')),
        payRect: rect(document.querySelector('#payBtn')),
        payLabel: document.querySelector('#payBtn').textContent,
        inputSizes: [...document.querySelectorAll('.checkout-grid input.input')].map((el) => getComputedStyle(el).fontSize),
        totalColor: getComputedStyle(document.querySelector('#mobileTotal')).color,
        totalBackground: getComputedStyle(document.querySelector('.checkout-mobile-total')).backgroundColor,
      };
    })()`);
    check('390px checkout puts the server total above Pay and prevents input zoom', () => {
      assert.ok(mobileCheckout.scrollWidth <= 390);
      assert.equal(mobileCheckout.mobileDisplay, 'flex');
      assert.equal(mobileCheckout.mobileAriaHidden, null);
      assert.equal(mobileCheckout.mobileTotal, '$9.95');
      assert.equal(mobileCheckout.payLabel, 'Pay $9.95');
      assert.ok(mobileCheckout.mobileRect.bottom <= mobileCheckout.payRect.top);
      assert.ok(mobileCheckout.payRect.height >= 52);
      assert.deepEqual(mobileCheckout.inputSizes, ['16px', '16px', '16px']);
    });
    check('Mobile checkout total maintains dark-theme contrast', () => {
      assert.ok(contrast(mobileCheckout.totalColor, mobileCheckout.totalBackground) >= 4.5);
    });

    await viewport(1440, false);
    await navigate('/checkout');
    await waitFor("document.querySelector('#payBtn')?.textContent.includes('$9.95')", 'desktop checkout quote');
    const desktopCheckout = await evaluate(`(() => ({
      mobileDisplay: getComputedStyle(document.querySelector('.checkout-mobile-total')).display,
      desktopTotalDisplay: getComputedStyle(document.querySelector('#total')).display,
      inputSizes: [...document.querySelectorAll('.checkout-grid input.input')].map((el) => getComputedStyle(el).fontSize),
      scrollWidth: document.documentElement.scrollWidth,
    }))()`);
    check('1440px checkout keeps the original summary and input sizing', () => {
      assert.equal(desktopCheckout.mobileDisplay, 'none');
      assert.notEqual(desktopCheckout.desktopTotalDisplay, 'none');
      assert.deepEqual(desktopCheckout.inputSizes, ['14px', '14px', '14px']);
      assert.ok(desktopCheckout.scrollWidth <= 1440);
    });

    await viewport(390);
    for (const pathname of ['/kits', '/plugins']) {
      await navigate(pathname);
      await waitFor("document.querySelectorAll('.shop-catalog .beat').length === 1 && document.querySelector('.mobile-nav')", `populated shop on ${pathname}`);
      if (pathname === '/kits') {
        await evaluate("document.querySelector('.beat-art').scrollIntoView(); true");
        await waitFor("document.querySelector('.beat-art img')?.complete && document.querySelector('.beat-art img')?.naturalWidth > 0", 'populated kit cover');
      }
      const shop = await evaluate(`(() => {
        const img = document.querySelector('.beat-art img');
        return {
          path: location.pathname,
          scrollWidth: document.documentElement.scrollWidth,
          viewport: innerWidth,
          artWidth: document.querySelector('.beat-art').getBoundingClientRect().width,
          cardHeight: document.querySelector('.shop-catalog .beat').getBoundingClientRect().height,
          compactArts: document.querySelectorAll('.catalog-art-compact').length,
          sizes: document.querySelector('.beat-art source')?.sizes || '',
          coverWidth: img?.currentSrc ? Number(new URL(img.currentSrc).searchParams.get('width')) : null,
          fallbackText: document.querySelector('.beat-art .art-type')?.textContent || '',
          actionHeights: [...document.querySelectorAll('.beat-actions .btn')].map((el) => el.getBoundingClientRect().height),
          mobileNav: getComputedStyle(document.querySelector('.mobile-nav')).display,
          toggleHeight: document.querySelector('.nav-toggle').getBoundingClientRect().height,
          mobileLinks: document.querySelectorAll('.mobile-nav-panel a').length,
          desktopLinks: document.querySelectorAll('.nav a').length,
        };
      })()`);
      check(`${pathname} keeps full shop cards while retaining mobile navigation and touch actions`, () => {
        assert.equal(shop.path, pathname);
        assert.ok(shop.scrollWidth <= shop.viewport);
        assert.ok(shop.artWidth > 200);
        assert.ok(shop.cardHeight > 300);
        assert.equal(shop.compactArts, 0);
        assert.equal(shop.mobileNav, 'block');
        assert.ok(shop.toggleHeight >= 44);
        assert.equal(shop.mobileLinks, shop.desktopLinks);
        assert.ok(shop.mobileLinks > 0);
        shop.actionHeights.forEach((height) => assert.ok(height >= 44));
        if (pathname === '/kits') {
          assert.ok(!shop.sizes.includes('104px'));
          assert.ok(shop.coverWidth >= 480, `kit cover width was ${shop.coverWidth}`);
        } else {
          assert.ok(shop.fallbackText.includes('Mobile Test Plugin'));
        }
      });
    }

    for (const pathname of ['/about', '/licensing']) {
      await navigate(pathname);
      await waitFor("document.querySelector('.mobile-nav') && document.querySelector('.nav-toggle')", `shared menu on ${pathname}`);
      const shared = await evaluate(`(() => ({
        path: location.pathname,
        scrollWidth: document.documentElement.scrollWidth,
        viewport: innerWidth,
        toggleHeight: document.querySelector('.nav-toggle').getBoundingClientRect().height,
        mobileLinks: document.querySelectorAll('.mobile-nav-panel a').length,
        desktopLinks: document.querySelectorAll('.nav a').length,
      }))()`);
      check(`${pathname} has the shared overflow-free mobile menu`, () => {
        assert.equal(shared.path, pathname);
        assert.ok(shared.scrollWidth <= 390);
        assert.ok(shared.toggleHeight >= 44);
        assert.equal(shared.mobileLinks, shared.desktopLinks);
        assert.ok(shared.mobileLinks > 0);
      });
    }

    await viewport(320);
    await navigate('/order/mobile-order-12345');
    await waitFor("document.querySelector('#orderRef')?.textContent.startsWith('#') && !document.querySelector('#orderGrid').hidden", 'populated paid order');
    const paidOrder = await evaluate(`(() => {
      const ref = document.querySelector('#orderRef');
      const refRect = ref.getBoundingClientRect();
      return {
        ref: ref.textContent,
        refDisplay: getComputedStyle(ref).display,
        refWidth: refRect.width,
        refHeight: refRect.height,
        scrollWidth: document.documentElement.scrollWidth,
        viewport: innerWidth,
        actions: [...document.querySelectorAll('#main .btn.small')].map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.textContent.trim(), width: r.width, height: r.height };
        }),
      };
    })()`);
    check('320px paid order preserves its reference and 44px license, download, and support actions', () => {
      assert.equal(paidOrder.ref, '#MOBILE-O');
      assert.notEqual(paidOrder.refDisplay, 'none');
      assert.ok(paidOrder.refWidth > 0 && paidOrder.refHeight > 0);
      assert.ok(paidOrder.scrollWidth <= paidOrder.viewport);
      assert.ok(paidOrder.actions.length >= 3);
      paidOrder.actions.forEach((action) => assert.ok(action.width >= 44 && action.height >= 44, `${action.text} was ${action.width}x${action.height}`));
    });

    check('Testing creates no additional orders, plays, provider calls, or external requests', () => {
      const postPaths = requests.filter((entry) => entry.method === 'POST').map((entry) => new URL(entry.url).pathname);
      assert.ok(postPaths.filter((pathname) => pathname === '/api/checkout/quote').length >= 2);
      assert.equal(postPaths.filter((pathname) => pathname === '/api/checkout').length, 0);
      assert.equal(postPaths.filter((pathname) => /\/api\/beats\/[^/]+\/play$/.test(pathname)).length, 0);
      assert.deepEqual(blocked, []);
      assert.deepEqual(errors, []);
      const persisted = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      assert.equal(persisted.orders.length, 1);
      assert.equal(persisted.orders[0].id, 'mobile-order-12345');
      assert.equal(persisted.beats.find((item) => item.id === 'mobile-beat').plays, 0);
    });

    succeeded = true;
    console.log(`\n${passed} mobile polish checks passed.`);
  } catch (error) {
    console.error(error.stack || error);
    console.error(`Disposable runtime retained at ${runtime}`);
    process.exitCode = 1;
  } finally {
    if (ws) ws.close();
    await stop(chrome);
    await stop(server);
    if (succeeded) fs.rmSync(runtime, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
