'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { once } = require('events');
const {
  ONE_SHOT_GROUPS,
  ONE_SHOT_SLOTS,
  oneShotFileField,
  oneShotNameField,
  oneShotRemoveField,
} = require('../lib/one-shots');

const ROOT = path.resolve(__dirname, '..');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;

function check(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS  ${name}`);
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const { port } = socket.address();
      socket.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  await Promise.race([once(child, 'exit'), sleep(2000)]);
}

function wav(frequency, seconds = 2, sampleRate = 8000) {
  const samples = Math.floor(seconds * sampleRate);
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    const envelope = Math.min(1, i / 80, (samples - i - 1) / 80);
    const sample = Math.round(Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 9000 * envelope);
    buffer.writeInt16LE(sample, 44 + i * 2);
  }
  return buffer;
}

async function run() {
  check('Manifest has seven groups and 29 unique fixed slots', () => {
    assert.deepEqual(ONE_SHOT_GROUPS.map((group) => group.count), [4, 4, 4, 4, 4, 4, 5]);
    assert.equal(ONE_SHOT_SLOTS.length, 29);
    assert.equal(new Set(ONE_SHOT_SLOTS.map((slot) => slot.id)).size, 29);
    assert.equal(ONE_SHOT_SLOTS.at(-1).id, 'samples-5');
  });

  const port = await freePort();
  const debugPort = await freePort();
  const BASE = `http://127.0.0.1:${port}`;
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-kit-one-shots-'));
  const dataDir = path.join(runtime, 'data');
  const uploadDir = path.join(runtime, 'uploads');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });
  const dbPath = path.join(dataDir, 'db.json');
  fs.writeFileSync(dbPath, JSON.stringify({ beats: [], orders: [], meta: { secret: 'one-shot-test' } }));

  let server;
  let chrome;
  let ws;
  let succeeded = false;
  try {
    server = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        DATA_DIR: dataDir,
        UPLOAD_DIR: uploadDir,
        MEDIA_PREWARM: '0',
        ADMIN_PASSWORD: 'local-test-only',
        PAYPAL_CLIENT_ID: '',
        PAYPAL_SECRET: '',
        STRIPE_SECRET_KEY: '',
        ALLOW_DEMO_CHECKOUT: 'false',
        STORE_URL: BASE,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let serverLog = '';
    server.stdout.on('data', (chunk) => { serverLog += chunk.toString(); });
    server.stderr.on('data', (chunk) => { serverLog += chunk.toString(); });

    let ready = false;
    for (let i = 0; i < 100; i += 1) {
      try { if ((await fetch(`${BASE}/health`)).ok) { ready = true; break; } } catch {}
      await sleep(100);
    }
    if (!ready) throw new Error(`Fixture server did not start: ${serverLog}`);

    const unauthorized = await fetch(`${BASE}/api/admin/beats`, { method: 'POST' });
    check('Admin upload requires authentication', () => assert.equal(unauthorized.status, 401));

    const login = await fetch(`${BASE}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'local-test-only' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const archive = Buffer.from('Disposable paid kit archive — not public preview audio');
    const originals = new Map();
    const form = new FormData();
    form.append('title', 'Disposable One Shot Kit');
    form.append('kind', 'kit');
    form.append('price_single', '39.95');
    form.append('format', '29 one-shot previews');
    form.append('published', 'true');
    form.append('stems', new Blob([archive], { type: 'application/zip' }), 'kit.zip');
    ONE_SHOT_SLOTS.forEach((slot, index) => {
      const bytes = wav(180 + index * 17);
      originals.set(slot.id, bytes);
      form.append(oneShotNameField(slot.id), slot.id === 'kicks-1' ? 'Kick alpha' : slot.defaultName);
      form.append(oneShotFileField(slot.id), new Blob([bytes], { type: 'audio/wav' }), `${slot.id}.wav`);
    });

    const createdResponse = await fetch(`${BASE}/api/admin/beats`, {
      method: 'POST',
      headers: { Cookie: cookie },
      body: form,
    });
    const createdBody = await createdResponse.json();
    assert.equal(createdResponse.status, 201, JSON.stringify(createdBody));
    const created = createdBody.beat;

    check('Create stores all 29 named previews and public grouped metadata', () => {
      assert.equal(created.oneShots.length, 29);
      assert.equal(created.oneShots[0].name, 'Kick alpha');
      assert.equal(created.oneShots.at(-1).id, 'samples-5');
      assert.equal(created.oneShots.at(-1).group, 'samples');
      assert.equal(created.oneShots.at(-1).slot, 5);
      created.oneShots.forEach((shot) => {
        assert.ok(shot.url.startsWith(`/media/one-shot/${created.id}/${shot.id}?v=`));
        assert.ok(!shot.url.includes(uploadDir));
        assert.equal(shot.file, undefined);
      });
    });

    const config = await (await fetch(`${BASE}/api/config`)).json();
    check('Config exposes the same seven groups to admin and storefront', () => {
      assert.deepEqual(config.oneShotGroups.map((group) => group.key), ONE_SHOT_GROUPS.map((group) => group.key));
    });
    const publicList = await (await fetch(`${BASE}/api/beats?kind=kit`)).json();
    check('Public kit list includes all 29 playable previews', () => {
      assert.equal(publicList.beats.length, 1);
      assert.equal(publicList.beats[0].oneShots.length, 29);
    });

    check('Uploaded originals and paid archive remain byte-identical on disk', () => {
      ONE_SHOT_SLOTS.forEach((slot) => {
        const file = path.join(uploadDir, created.id, 'one-shots', `${slot.id}.wav`);
        assert.ok(fs.existsSync(file), file);
        assert.ok(fs.readFileSync(file).equals(originals.get(slot.id)));
      });
      assert.ok(fs.readFileSync(path.join(uploadDir, created.id, 'stems.zip')).equals(archive));
    });

    for (const shot of created.oneShots) {
      const response = await fetch(BASE + shot.url);
      assert.equal(response.status, 200, shot.id);
      assert.ok(response.headers.get('cache-control').includes('immutable'), shot.id);
      const actual = Buffer.from(await response.arrayBuffer());
      assert.ok(actual.equals(originals.get(shot.id)), shot.id);
    }
    check('All 29 public routes stream the exact original upload with versioned caching', () => {
      assert.equal(created.oneShots.length, 29);
    });

    const firstUrl = new URL(BASE + created.oneShots[0].url);
    const range = await fetch(firstUrl, { headers: { Range: 'bytes=0-99' } });
    const rangeBytes = Buffer.from(await range.arrayBuffer());
    check('One-shot audio supports byte-range playback', () => {
      assert.equal(range.status, 206);
      assert.equal(rangeBytes.length, 100);
      assert.ok(rangeBytes.equals(originals.get('kicks-1').subarray(0, 100)));
      assert.ok(range.headers.get('content-range').startsWith('bytes 0-99/'));
    });
    const missing = await fetch(`${BASE}/media/one-shot/${created.id}/not-a-slot`);
    check('Unknown one-shot IDs are not served', () => assert.equal(missing.status, 404));

    const invalid = new FormData();
    invalid.append('title', 'Invalid plugin preview');
    invalid.append('kind', 'plugin');
    invalid.append('stems', new Blob([archive]), 'plugin.zip');
    invalid.append(oneShotFileField('kicks-1'), new Blob([originals.get('kicks-1')]), 'kick.wav');
    const invalidResponse = await fetch(`${BASE}/api/admin/beats`, { method: 'POST', headers: { Cookie: cookie }, body: invalid });
    check('One-shot uploads are rejected for non-kit products', () => assert.equal(invalidResponse.status, 400));

    chrome = spawn(CHROME, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-background-networking',
      '--disable-component-update', '--no-first-run', '--autoplay-policy=no-user-gesture-required',
      `--remote-debugging-port=${debugPort}`, `--user-data-dir=${path.join(runtime, 'chrome')}`, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let chromeLog = '';
    chrome.stderr.on('data', (chunk) => { chromeLog += chunk.toString(); });
    let targets;
    for (let i = 0; i < 100; i += 1) {
      try {
        targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        if (targets.some((target) => target.type === 'page')) break;
      } catch {}
      await sleep(100);
    }
    const page = targets?.find((target) => target.type === 'page');
    assert.ok(page, `No headless Chrome page target: ${chromeLog}`);
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    const requests = [];
    const blocked = [];
    const errors = [];
    function send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    }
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
        const localPlay = url.origin === BASE && request.method === 'POST' && /^\/api\/beats\/[^/]+\/play$/.test(url.pathname);
        const localLogin = url.origin === BASE && request.method === 'POST' && url.pathname === '/api/admin/login';
        const localAdminSave = url.origin === BASE && request.method === 'PATCH' && url.pathname === `/api/admin/beats/${created.id}`;
        const harmless = ['data:', 'blob:', 'about:'].includes(url.protocol);
        if (harmless || (url.origin === BASE && (request.method === 'GET' || localPlay || localLogin || localAdminSave))) {
          send('Fetch.continueRequest', { requestId }).catch(() => {});
        } else {
          blocked.push({ method: request.method, url: request.url });
          send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        }
      }
    });
    await send('Page.enable');
    await send('DOM.enable');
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
        try { if (await evaluate(expression)) return; } catch {}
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

    await viewport(320);
    await navigate('/kits');
    await waitFor("document.querySelectorAll('[data-one-shot]').length === 29 && document.querySelector('.one-shot-toggle')", '29 one-shot controls');
    const collapsed = await evaluate(`(() => ({
      groups: document.querySelectorAll('.one-shot-group').length,
      buttons: document.querySelectorAll('.one-shot-play').length,
      hidden: document.querySelector('.one-shot-panel').hidden,
      expanded: document.querySelector('.one-shot-toggle').getAttribute('aria-expanded'),
      toggleText: document.querySelector('.one-shot-toggle').textContent,
      firstName: document.querySelector('[data-one-shot="kicks-1"]').dataset.name,
      lastName: document.querySelector('[data-one-shot="samples-5"]').dataset.name,
      scrollWidth: document.documentElement.scrollWidth,
      viewport: innerWidth,
      audio: !!document.querySelector('#oneShotAudio'),
    }))()`);
    check('Kit card starts collapsed with seven groups and 29 named controls', () => {
      assert.equal(collapsed.groups, 7);
      assert.equal(collapsed.buttons, 29);
      assert.equal(collapsed.hidden, true);
      assert.equal(collapsed.expanded, 'false');
      assert.ok(collapsed.toggleText.includes('29'));
      assert.equal(collapsed.firstName, 'Kick alpha');
      assert.equal(collapsed.lastName, 'Sample 5');
      assert.equal(collapsed.audio, true);
      assert.ok(collapsed.scrollWidth <= collapsed.viewport);
    });

    await evaluate("document.querySelector('.one-shot-toggle').click(); true");
    await waitFor("!document.querySelector('.one-shot-panel').hidden && document.querySelector('.one-shot-toggle').getAttribute('aria-expanded') === 'true'", 'expanded one-shot panel');
    const expanded = await evaluate(`(() => ({
      counts: [...document.querySelectorAll('.one-shot-group')].map((group) => ({
        key: group.dataset.oneShotGroup,
        count: group.querySelectorAll('.one-shot-play').length,
      })),
      buttons: [...document.querySelectorAll('.one-shot-play')].map((button) => {
        const rect = button.getBoundingClientRect();
        return { width: rect.width, height: rect.height };
      }),
      toggleHeight: document.querySelector('.one-shot-toggle').getBoundingClientRect().height,
      scrollWidth: document.documentElement.scrollWidth,
      viewport: innerWidth,
    }))()`);
    check('320px expanded card shows 4/4/4/4/4/4/5 layouts with 44px circle buttons', () => {
      assert.deepEqual(expanded.counts.map((group) => group.count), [4, 4, 4, 4, 4, 4, 5]);
      assert.deepEqual(expanded.counts.map((group) => group.key), ONE_SHOT_GROUPS.map((group) => group.key));
      expanded.buttons.forEach((button) => assert.ok(button.width >= 44 && button.height >= 44));
      assert.ok(expanded.toggleHeight >= 44);
      assert.ok(expanded.scrollWidth <= expanded.viewport);
    });

    await evaluate("document.querySelector('[data-one-shot=\"kicks-1\"]').click(); true");
    await waitFor("!document.querySelector('#oneShotAudio').paused && document.querySelector('#oneShotAudio').currentTime > 0 && document.querySelector('[data-one-shot=\"kicks-1\"]').getAttribute('aria-pressed') === 'true'", 'first one-shot playback');
    const playing = await evaluate(`(() => ({
      paused: document.querySelector('#oneShotAudio').paused,
      time: document.querySelector('#oneShotAudio').currentTime,
      pressed: document.querySelector('[data-one-shot="kicks-1"]').getAttribute('aria-pressed'),
    }))()`);
    check('Circle button plays real uploaded audio and exposes pressed state', () => {
      assert.equal(playing.paused, false);
      assert.ok(playing.time > 0);
      assert.equal(playing.pressed, 'true');
    });
    await evaluate("document.querySelector('[data-one-shot=\"kicks-1\"]').click(); true");
    await waitFor("document.querySelector('#oneShotAudio').paused && document.querySelector('[data-one-shot=\"kicks-1\"]').getAttribute('aria-pressed') === 'false'", 'paused one-shot');
    const paused = await evaluate("document.querySelector('[data-one-shot=\"kicks-1\"]').getAttribute('aria-label')");
    check('Same circle pauses and offers resume with an updated accessible label', () => {
      assert.ok(paused.startsWith('Resume Kick alpha'));
    });

    await evaluate("document.querySelector('[data-one-shot=\"kicks-1\"]').click(); true");
    await waitFor("!document.querySelector('#oneShotAudio').paused && document.querySelector('[data-one-shot=\"kicks-1\"]').getAttribute('aria-pressed') === 'true'", 'resumed one-shot');
    await evaluate("document.querySelector('[data-one-shot=\"kicks-2\"]').click(); true");
    await waitFor("document.querySelector('[data-one-shot=\"kicks-2\"]').getAttribute('aria-pressed') === 'true' && document.querySelector('#oneShotAudio').currentSrc.includes('kicks-2')", 'second one-shot playback');
    const switched = await evaluate(`(() => ({
      pressed: [...document.querySelectorAll('.one-shot-play')].filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.dataset.oneShot),
      firstLabel: document.querySelector('[data-one-shot="kicks-1"]').getAttribute('aria-label'),
      src: document.querySelector('#oneShotAudio').currentSrc,
    }))()`);
    check('Starting another one-shot stops the first and keeps exactly one active', () => {
      assert.deepEqual(switched.pressed, ['kicks-2']);
      assert.ok(switched.firstLabel.startsWith('Play Kick alpha'));
      assert.ok(switched.src.includes('kicks-2'));
    });

    await evaluate("document.querySelector('.one-shot-toggle').click(); true");
    await waitFor("document.querySelector('.one-shot-panel').hidden && document.querySelector('#oneShotAudio').paused", 'collapsed panel stops playback');
    const cleared = await evaluate("[...document.querySelectorAll('.one-shot-play')].every((button) => button.getAttribute('aria-pressed') === 'false')");
    check('Collapsing the card stops audio and clears every pressed state', () => assert.equal(cleared, true));

    await viewport(667, true, 375);
    await evaluate("document.querySelector('.one-shot-toggle').click(); true");
    await waitFor("!document.querySelector('.one-shot-panel').hidden", '667px expanded one-shot panel');
    const landscape = await evaluate(`(() => ({
      width: innerWidth,
      height: innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      buttons: [...document.querySelectorAll('.one-shot-play')].map((button) => {
        const rect = button.getBoundingClientRect();
        return { width: rect.width, height: rect.height };
      }),
    }))()`);
    check('667x375 one-shot controls remain 44px and overflow-free', () => {
      assert.equal(landscape.width, 667);
      assert.equal(landscape.height, 375);
      assert.ok(landscape.scrollWidth <= 667);
      landscape.buttons.forEach((button) => assert.ok(button.width >= 44 && button.height >= 44));
    });
    await evaluate("document.querySelector('.one-shot-toggle').click(); true");
    await waitFor("document.querySelector('.one-shot-panel').hidden", 'landscape panel collapsed');

    await viewport(320);
    await evaluate("document.querySelector('.one-shot-toggle').click(); true");
    await waitFor("!document.querySelector('.one-shot-panel').hidden", 'panel reopened for delayed-play race');
    await evaluate(`(() => {
      const audio = document.querySelector('#oneShotAudio');
      window.__originalOneShotPlay = audio.play.bind(audio);
      window.__rejectDelayedPlay = null;
      audio.play = function () {
        if (this.src.includes('snares-1')) {
          return new Promise((resolve, reject) => { window.__rejectDelayedPlay = reject; });
        }
        return window.__originalOneShotPlay();
      };
      return true;
    })()`);
    await evaluate("document.querySelector('[data-one-shot=\"snares-1\"]').click(); true");
    await waitFor("typeof window.__rejectDelayedPlay === 'function'", 'delayed first play promise');
    await evaluate("document.querySelector('[data-one-shot=\"snares-2\"]').click(); true");
    await waitFor("!document.querySelector('#oneShotAudio').paused && document.querySelector('[data-one-shot=\"snares-2\"]').getAttribute('aria-pressed') === 'true'", 'second shot plays while first is delayed');
    await evaluate("window.__rejectDelayedPlay(new DOMException('Delayed failure', 'AbortError')); true");
    await sleep(300);
    const afterStaleFailure = await evaluate(`(() => ({
      paused: document.querySelector('#oneShotAudio').paused,
      src: document.querySelector('#oneShotAudio').currentSrc,
      pressed: document.querySelector('[data-one-shot="snares-2"]').getAttribute('aria-pressed'),
      label: document.querySelector('[data-one-shot="snares-2"]').getAttribute('aria-label'),
    }))()`);
    check('A stale delayed-play failure cannot clear the newly selected shot', () => {
      assert.equal(afterStaleFailure.paused, false);
      assert.ok(afterStaleFailure.src.includes('snares-2'));
      assert.equal(afterStaleFailure.pressed, 'true');
      assert.ok(afterStaleFailure.label.startsWith('Pause Snare 2'));
    });
    await evaluate("document.querySelector('#oneShotAudio').play = window.__originalOneShotPlay; true");
    await evaluate("document.querySelector('.one-shot-toggle').click(); true");
    await waitFor("document.querySelector('.one-shot-panel').hidden && document.querySelector('#oneShotAudio').paused", 'race-test panel collapsed');

    await viewport(1440, false);
    await navigate('/admin');
    await waitFor("!document.querySelector('#loginView').hidden", 'admin login');
    await evaluate("document.querySelector('#pw').value = 'local-test-only'; document.querySelector('#loginForm').requestSubmit(); true");
    await waitFor("!document.querySelector('#appView').hidden && document.querySelectorAll('[data-one-shot-slot]').length === 29 && document.querySelector('[data-edit]')", 'populated admin app');
    const admin = await evaluate(`(() => ({
      groups: document.querySelectorAll('.one-shot-admin-group').length,
      slots: document.querySelectorAll('[data-one-shot-slot]').length,
      files: document.querySelectorAll('[data-one-shot-file]').length,
      names: document.querySelectorAll('[data-one-shot-name]').length,
      emptyRemoveDisplay: getComputedStyle(document.querySelector('[data-one-shot-remove-wrap="kicks-1"]')).display,
    }))()`);
    check('Admin renders 29 inputs and truly hides empty-slot remove controls', () => {
      assert.equal(admin.groups, 7);
      assert.equal(admin.slots, 29);
      assert.equal(admin.files, 29);
      assert.equal(admin.names, 29);
      assert.equal(admin.emptyRemoveDisplay, 'none');
    });

    await evaluate(`document.querySelector('[data-edit="${created.id}"]').click(); true`);
    await waitFor(`document.querySelector('#beatId').value === ${JSON.stringify(created.id)} && !document.querySelector('#oneShotFields').hidden`, 'kit edit form');
    const editing = await evaluate(`(() => ({
      existing: [...document.querySelectorAll('[data-one-shot-slot]')].filter((slot) => slot.dataset.existing === '1').length,
      removeVisible: [...document.querySelectorAll('[data-one-shot-remove-wrap]')].filter((label) => !label.hidden).length,
      removeDisplays: [...document.querySelectorAll('[data-one-shot-remove-wrap]')].map((label) => getComputedStyle(label).display),
      firstName: document.querySelector('[data-one-shot-name="kicks-1"]').value,
      summaries: [...document.querySelectorAll('[data-one-shot-summary]')].map((summary) => summary.textContent),
    }))()`);
    check('Admin edit loads every existing preview, name, and visible remove control', () => {
      assert.equal(editing.existing, 29);
      assert.equal(editing.removeVisible, 29);
      editing.removeDisplays.forEach((display) => assert.notEqual(display, 'none'));
      assert.equal(editing.firstName, 'Kick alpha');
      assert.ok(editing.summaries[0].includes('4/4'));
      assert.ok(editing.summaries.at(-1).includes('5/5'));
    });
    const removeCount = await evaluate(`(() => {
      const checkbox = document.querySelector('[data-one-shot-remove="kicks-1"]');
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      return document.querySelector('[data-one-shot-summary="kicks"]').textContent;
    })()`);
    check('Admin removal updates the group count before save', () => assert.ok(removeCount.includes('3/4')));
    await evaluate(`(() => {
      const checkbox = document.querySelector('[data-one-shot-remove="kicks-1"]');
      checkbox.checked = false;
      checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);

    const replacement = wav(940);
    const replacementPath = path.join(runtime, 'replacement.wav');
    fs.writeFileSync(replacementPath, replacement);
    await evaluate(`(() => {
      const checkbox = document.querySelector('[data-one-shot-remove="kicks-2"]');
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    const domDocument = await send('DOM.getDocument', { depth: 1 });
    const fileNode = await send('DOM.querySelector', {
      nodeId: domDocument.root.nodeId,
      selector: '#oneShotFile_kicks-2',
    });
    assert.ok(fileNode.nodeId, 'Replacement file input was not found');
    await send('DOM.setFileInputFiles', { nodeId: fileNode.nodeId, files: [replacementPath] });
    await evaluate("document.querySelector('#oneShotFile_kicks-2').dispatchEvent(new Event('change', { bubbles: true })); true");
    await waitFor("document.querySelector('#oneShotFile_kicks-2').files.length === 1 && document.querySelector('[data-one-shot-remove=\"kicks-2\"]').disabled", 'replacement file selection');
    const replacementConflict = await evaluate(`(() => ({
      checked: document.querySelector('[data-one-shot-remove="kicks-2"]').checked,
      disabled: document.querySelector('[data-one-shot-remove="kicks-2"]').disabled,
      count: document.querySelector('[data-one-shot-summary="kicks"]').textContent,
    }))()`);
    check('Choosing a replacement clears and disables Remove with a consistent count', () => {
      assert.equal(replacementConflict.checked, false);
      assert.equal(replacementConflict.disabled, true);
      assert.ok(replacementConflict.count.includes('4/4'));
    });

    await evaluate(`(() => {
      document.querySelector('[data-one-shot-name="kicks-1"]').value = 'Renamed kick';
      document.querySelector('[data-one-shot-name="kicks-2"]').value = 'Replacement kick';
      const remove = document.querySelector('[data-one-shot-remove="kicks-3"]');
      remove.checked = true;
      remove.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('#beatForm').requestSubmit();
      return true;
    })()`);
    await waitFor(`(() => {
      const beat = BEATS.find((entry) => entry.id === ${JSON.stringify(created.id)});
      return beat && beat.oneShots.length === 28 &&
        beat.oneShots.find((shot) => shot.id === 'kicks-1')?.name === 'Renamed kick' &&
        beat.oneShots.find((shot) => shot.id === 'kicks-2')?.name === 'Replacement kick' &&
        !beat.oneShots.some((shot) => shot.id === 'kicks-3');
    })()`, 'real admin form save');
    check('Real admin form submission saves rename, replacement, and removal', () => {
      const save = requests.find((entry) => entry.method === 'PATCH');
      assert.ok(save, 'No browser PATCH was observed');
      assert.equal(new URL(save.url).pathname, `/api/admin/beats/${created.id}`);
    });

    check('Browser makes no external, order, or provider requests and reports no runtime errors', () => {
      assert.deepEqual(blocked, []);
      assert.deepEqual(errors, []);
      const postPaths = requests.filter((entry) => entry.method === 'POST').map((entry) => new URL(entry.url).pathname);
      postPaths.forEach((pathname) => assert.ok(pathname === '/api/admin/login' || /^\/api\/beats\/[^/]+\/play$/.test(pathname), pathname));
      assert.equal(postPaths.filter((pathname) => pathname === '/api/admin/login').length, 1);
      assert.ok(postPaths.filter((pathname) => /^\/api\/beats\/[^/]+\/play$/.test(pathname)).length <= 1);
      assert.equal(requests.filter((entry) => entry.method === 'PATCH').length, 1);
    });

    let persisted;
    for (let i = 0; i < 100; i += 1) {
      persisted = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      if (persisted.beats[0]?.plays === 1) break;
      await sleep(100);
    }
    check('Disposable playback records one kit play and creates no orders', () => {
      assert.equal(persisted.beats.length, 1);
      assert.equal(persisted.beats[0].plays, 1);
      assert.equal(persisted.orders.length, 0);
    });

    const adminListResponse = await fetch(`${BASE}/api/admin/beats`, { headers: { Cookie: cookie } });
    const adminList = await adminListResponse.json();
    const patched = adminList.beats.find((beat) => beat.id === created.id);
    check('Browser-form mutations persist through the admin API', () => {
      assert.equal(adminListResponse.status, 200);
      assert.equal(patched.oneShots.length, 28);
      assert.equal(patched.oneShots.find((shot) => shot.id === 'kicks-1').name, 'Renamed kick');
      assert.equal(patched.oneShots.find((shot) => shot.id === 'kicks-2').name, 'Replacement kick');
      assert.equal(patched.oneShots.some((shot) => shot.id === 'kicks-3'), false);
    });

    const replacedResponse = await fetch(BASE + patched.oneShots.find((shot) => shot.id === 'kicks-2').url);
    const replacedBytes = Buffer.from(await replacedResponse.arrayBuffer());
    const renamedResponse = await fetch(BASE + patched.oneShots.find((shot) => shot.id === 'kicks-1').url);
    const renamedBytes = Buffer.from(await renamedResponse.arrayBuffer());
    const removedResponse = await fetch(`${BASE}/media/one-shot/${created.id}/kicks-3`);
    check('Replacement streams new bytes while rename preserves the original', () => {
      assert.equal(replacedResponse.status, 200);
      assert.ok(replacedBytes.equals(replacement));
      assert.equal(renamedResponse.status, 200);
      assert.ok(renamedBytes.equals(originals.get('kicks-1')));
      assert.equal(removedResponse.status, 404);
      assert.equal(fs.existsSync(path.join(uploadDir, created.id, 'one-shots', 'kicks-3.wav')), false);
      assert.ok(fs.readFileSync(path.join(uploadDir, created.id, 'one-shots', 'kicks-2.wav')).equals(replacement));
    });
    check('Browser save leaves the paid archive and every untouched preview byte-identical', () => {
      assert.ok(fs.readFileSync(path.join(uploadDir, created.id, 'stems.zip')).equals(archive));
      ONE_SHOT_SLOTS.forEach((slot) => {
        if (slot.id === 'kicks-2' || slot.id === 'kicks-3') return;
        const file = path.join(uploadDir, created.id, 'one-shots', `${slot.id}.wav`);
        assert.ok(fs.readFileSync(file).equals(originals.get(slot.id)), slot.id);
      });
    });

    const beforeConflict = JSON.parse(fs.readFileSync(dbPath, 'utf8')).beats.find((beat) => beat.id === created.id);
    const archiveBeforeConflict = fs.readFileSync(path.join(uploadDir, created.id, 'stems.zip'));
    const conflict = new FormData();
    conflict.append('title', 'Rejected mixed title');
    conflict.append('format', 'Rejected mixed format');
    conflict.append('price_basic', '999');
    conflict.append('stems', new Blob([Buffer.from('rejected archive replacement')], { type: 'application/zip' }), 'stems.zip');
    conflict.append(oneShotFileField('snares-1'), new Blob([wav(510)], { type: 'audio/wav' }), 'snares-1.wav');
    conflict.append(oneShotRemoveField('snares-1'), 'true');
    const conflictResponse = await fetch(`${BASE}/api/admin/beats/${created.id}`, {
      method: 'PATCH', headers: { Cookie: cookie }, body: conflict,
    });
    const afterConflict = await (await fetch(`${BASE}/api/admin/beats`, { headers: { Cookie: cookie } })).json();
    const afterConflictBeat = afterConflict.beats.find((beat) => beat.id === created.id);
    const conflictShot = afterConflictBeat.oneShots.find((shot) => shot.id === 'snares-1');
    const conflictStream = await fetch(BASE + conflictShot.url);
    const conflictBytes = Buffer.from(await conflictStream.arrayBuffer());
    const noopAfterConflict = await fetch(`${BASE}/api/admin/beats/${created.id}`, {
      method: 'PATCH', headers: { Cookie: cookie }, body: new FormData(),
    });
    assert.equal(noopAfterConflict.status, 200);
    const persistedAfterConflict = JSON.parse(fs.readFileSync(dbPath, 'utf8')).beats.find((beat) => beat.id === created.id);
    check('Rejected mixed PATCH leaves the whole product, paid archive, and later saves unchanged', () => {
      assert.equal(conflictResponse.status, 400);
      assert.deepEqual(afterConflictBeat, patched);
      assert.deepEqual(persistedAfterConflict, beforeConflict);
      assert.ok(fs.readFileSync(path.join(uploadDir, created.id, 'stems.zip')).equals(archiveBeforeConflict));
      assert.ok(conflictShot);
      assert.ok(conflictBytes.equals(originals.get('snares-1')));
    });

    const beforeKindChange = JSON.parse(fs.readFileSync(dbPath, 'utf8')).beats.find((beat) => beat.id === created.id);
    const kindChange = new FormData();
    kindChange.append('kind', 'beat');
    kindChange.append('title', 'Rejected kind change');
    kindChange.append(oneShotFileField('kicks-1'), new Blob([wav(520)], { type: 'audio/wav' }), 'kicks-1.wav');
    const kindResponse = await fetch(`${BASE}/api/admin/beats/${created.id}`, {
      method: 'PATCH', headers: { Cookie: cookie }, body: kindChange,
    });
    const afterKindChange = await (await fetch(`${BASE}/api/admin/beats`, { headers: { Cookie: cookie } })).json();
    const afterKindBeat = afterKindChange.beats.find((beat) => beat.id === created.id);
    const noopAfterKindChange = await fetch(`${BASE}/api/admin/beats/${created.id}`, {
      method: 'PATCH', headers: { Cookie: cookie }, body: new FormData(),
    });
    assert.equal(noopAfterKindChange.status, 200);
    const persistedAfterKindChange = JSON.parse(fs.readFileSync(dbPath, 'utf8')).beats.find((beat) => beat.id === created.id);
    check('Rejected kind change cannot leak into the catalog or a later save', () => {
      assert.equal(kindResponse.status, 400);
      assert.deepEqual(afterKindBeat, patched);
      assert.deepEqual(persistedAfterKindChange, beforeKindChange);
      assert.equal(afterKindBeat.kind, 'kit');
    });

    const draftShot = patched.oneShots[0];
    const unpublish = await fetch(`${BASE}/api/admin/beats/${created.id}/unpublish`, { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(unpublish.status, 200);
    const publicDraft = await fetch(BASE + draftShot.url);
    const adminDraft = await fetch(BASE + draftShot.url, { headers: { Cookie: cookie } });
    await adminDraft.arrayBuffer();
    check('Unpublished previews are private, non-storable, and unavailable publicly', () => {
      assert.equal(publicDraft.status, 404);
      assert.equal(adminDraft.status, 200);
      assert.ok(adminDraft.headers.get('cache-control').includes('no-store'));
      assert.ok(!adminDraft.headers.get('cache-control').includes('immutable'));
      assert.ok(adminDraft.headers.get('vary').includes('Cookie'));
    });
    const republish = await fetch(`${BASE}/api/admin/beats/${created.id}/publish`, { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(republish.status, 200);

    succeeded = true;
    console.log(`\n${passed} kit one-shot checks passed.`);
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
