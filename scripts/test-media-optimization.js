'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { spawn } = require('child_process');
const sharp = require('sharp');
const ffmpegPath = require('ffmpeg-static');

const ROOT = path.join(__dirname, '..');
const PORT = 3600;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;

function check(label, fn) {
  fn();
  passed += 1;
  console.log(`PASS  ${label}`);
}

function testBrowserHelper() {
  const requests = [];
  const context = {
    window: {}, location: new URL(BASE), URL, console,
    fetch: async (url, options) => { requests.push({ url, options }); return { ok: true }; },
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public/js/media.js'), 'utf8'), context);
  const media = context.window.SBMedia;
  check('Browser helper emits responsive WebP picture markup', () => {
    const html = media.coverPicture({ cover: '/media/cover/beat-1?v=abc', coverOptimize: true }, 'Cover', { widths: [128, 256], sizes: '54px', width: 108 });
    assert.ok(html.includes('<picture'));
    assert.ok(html.includes('width=128&amp;format=webp 128w'));
    assert.ok(html.includes('width=256&amp;format=webp 256w'));
    assert.ok(html.includes('sizes="54px"'));
  });
  check('GIF and legacy cart covers retain original-image fallback', () => {
    const gif = media.coverPicture({ cover: '/media/cover/gif-1?v=abc', coverOptimize: false }, '');
    const legacy = media.coverPicture({ cover: '/media/cover/legacy-1?v=abc' }, '');
    assert.ok(!gif.includes('<picture>') && !legacy.includes('<picture>'));
    assert.ok(gif.includes('<img') && legacy.includes('<img'));
  });
  check('Browser play helper suppresses duplicate IDs', () => {
    media.recordPlay('beat-1');
    media.recordPlay('beat-1');
    media.recordPlay('beat-2');
    assert.equal(requests.length, 2);
    assert.ok(requests.every((entry) => entry.options.method === 'POST'));
  });
}

function hash(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function request(url, options = {}) {
  const response = await fetch(url, options);
  return { status: response.status, headers: response.headers, buffer: Buffer.from(await response.arrayBuffer()) };
}

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch (_) {}
    await sleep(100);
  }
  throw new Error('Disposable media server did not start');
}

function encodeAudio(input, frequency = 440, duration = 5) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${duration}:sample_rate=44100`,
      '-c:a', 'libmp3lame', '-b:a', '192k', input,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  });
}

function encodeGif(input) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.4:r=10', '-loop', '0', input,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  });
}

(async () => {
  testBrowserHelper();
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-media-test-'));
  const dataDir = path.join(runtime, 'data');
  const uploadDir = path.join(runtime, 'uploads');
  const beatDir = path.join(uploadDir, 'media-test');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(beatDir, { recursive: true });
  const coverPath = path.join(beatDir, 'cover.png');
  const audioPath = path.join(beatDir, 'preview.mp3');
  const noise = crypto.randomBytes(600 * 600 * 3);
  await sharp(noise, { raw: { width: 600, height: 600, channels: 3 } }).png().toFile(coverPath);
  await encodeAudio(audioPath);
  const originalCover = fs.readFileSync(coverPath);
  const originalAudio = fs.readFileSync(audioPath);
  const replacementCover = await sharp({ create: { width: 600, height: 600, channels: 3, background: '#336699' } }).png().toBuffer();
  const replacementAudioPath = path.join(runtime, 'replacement.mp3');
  await encodeAudio(replacementAudioPath, 660, 1);
  const replacementAudio = fs.readFileSync(replacementAudioPath);
  const gifDir = path.join(uploadDir, 'gif-test');
  const brokenDir = path.join(uploadDir, 'broken-test');
  fs.mkdirSync(gifDir, { recursive: true });
  fs.mkdirSync(brokenDir, { recursive: true });
  const gifPath = path.join(gifDir, 'cover.gif');
  const brokenPath = path.join(brokenDir, 'preview.mp3');
  await encodeGif(gifPath);
  fs.writeFileSync(brokenPath, 'not a valid mp3');
  const originalGif = fs.readFileSync(gifPath);
  const originalBroken = fs.readFileSync(brokenPath);
  const beat = {
    id: 'media-test', slug: 'media-test', title: 'Media Test', kind: 'beat',
    published: true, exclusiveSold: false, mp3: 'media-test/preview.mp3',
    wav: null, stems: null, cover: 'media-test/cover.png', prices: { basic: 9.95 },
    sales: 0, plays: 0, createdAt: new Date().toISOString(),
  };
  const gifBeat = {
    id: 'gif-test', slug: 'gif-test', title: 'Animated GIF', kind: 'beat', published: true,
    mp3: null, wav: null, stems: null, cover: 'gif-test/cover.gif', prices: { basic: 9.95 },
    sales: 0, plays: 0, createdAt: new Date().toISOString(),
  };
  const brokenBeat = {
    id: 'broken-test', slug: 'broken-test', title: 'Broken Preview', kind: 'beat', published: true,
    mp3: 'broken-test/preview.mp3', wav: null, stems: null, cover: null, prices: { basic: 9.95 },
    sales: 0, plays: 0, createdAt: new Date().toISOString(),
  };
  const order = {
    id: 'order-test', status: 'paid',
    items: [{ beatId: 'media-test', tier: 'basic', files: ['mp3'], licenseNo: 'TEST' }],
  };
  const dbPath = path.join(dataDir, 'db.json');
  fs.writeFileSync(dbPath, JSON.stringify({ beats: [beat, gifBeat, brokenBeat], orders: [order], meta: { secret: 'media-test' } }, null, 2));

  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT), DATA_DIR: dataDir, UPLOAD_DIR: uploadDir,
      MEDIA_PREWARM: '0', ADMIN_PASSWORD: 'local-test-only',
      PAYPAL_CLIENT_ID: '', PAYPAL_SECRET: '', STRIPE_SECRET_KEY: '',
      ALLOW_DEMO_CHECKOUT: 'false', STORE_URL: BASE,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (chunk) => { serverLog += chunk.toString(); });
  server.stderr.on('data', (chunk) => { serverLog += chunk.toString(); });

  try {
    await waitForServer();
    const api = await request(`${BASE}/api/beats`);
    const payload = JSON.parse(api.buffer.toString());
    const publicBeat = payload.beats.find((item) => item.id === beat.id);
    const coverUrl = new URL(publicBeat.cover, BASE);
    const previewUrl = new URL(publicBeat.preview, BASE);

    check('API signs cover and preview URLs with media versions', () => {
      assert.ok(coverUrl.searchParams.get('v'));
      assert.ok(previewUrl.searchParams.get('v'));
      assert.equal(publicBeat.coverOptimize, true);
    });

    const originalCoverResponse = await request(coverUrl);
    check('Original cover remains available with immutable versioned caching', () => {
      assert.equal(originalCoverResponse.status, 200);
      assert.equal(originalCoverResponse.headers.get('content-type'), 'image/png');
      assert.equal(originalCoverResponse.headers.get('x-media-optimized'), 'original');
      assert.equal(originalCoverResponse.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(hash(originalCoverResponse.buffer), hash(originalCover));
    });

    coverUrl.searchParams.set('width', '480');
    coverUrl.searchParams.set('format', 'webp');
    const webpResponse = await request(coverUrl);
    const webpMetadata = await sharp(webpResponse.buffer).metadata();
    check('Cover route returns a real 480px WebP derivative', () => {
      assert.equal(webpResponse.status, 200);
      assert.equal(webpResponse.headers.get('content-type'), 'image/webp');
      assert.equal(webpResponse.headers.get('x-media-optimized'), 'webp-480');
      assert.equal(webpMetadata.width, 480);
      assert.equal(webpMetadata.format, 'webp');
      assert.ok(webpResponse.buffer.length < originalCover.length * 0.75);
    });
    check('Optimized cover uses immutable versioned caching', () => {
      assert.equal(webpResponse.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    });
    const cachedWebpResponse = await request(coverUrl);
    check('Repeated cover request reuses the same cached derivative', () => {
      assert.equal(cachedWebpResponse.headers.get('etag'), webpResponse.headers.get('etag'));
      assert.equal(hash(cachedWebpResponse.buffer), hash(webpResponse.buffer));
    });
    coverUrl.searchParams.set('width', '768');
    const concurrentCovers = await Promise.all(Array.from({ length: 6 }, () => request(coverUrl)));
    check('Concurrent cover requests share one complete derivative', () => {
      assert.ok(concurrentCovers.every((response) => response.status === 200 && response.headers.get('x-media-optimized') === 'webp-768'));
      assert.ok(concurrentCovers.every((response) => response.headers.get('etag') === concurrentCovers[0].headers.get('etag')));
      assert.ok(concurrentCovers.every((response) => hash(response.buffer) === hash(concurrentCovers[0].buffer)));
      const files = fs.readdirSync(path.join(uploadDir, '_optimized', beat.id)).filter((name) => name.endsWith('.webp'));
      assert.equal(files.length, 2);
    });
    coverUrl.searchParams.set('width', '999');
    const invalidCover = await request(coverUrl);
    check('Arbitrary cover widths are rejected', () => assert.equal(invalidCover.status, 400));

    const previewResponse = await request(previewUrl);
    check('Preview route returns a smaller 128 kbps MP3 derivative', () => {
      assert.equal(previewResponse.status, 200);
      assert.equal(previewResponse.headers.get('content-type'), 'audio/mpeg');
      assert.equal(previewResponse.headers.get('x-media-optimized'), 'mp3-128k');
      assert.ok(previewResponse.buffer.length < originalAudio.length * 0.8);
      assert.notEqual(hash(previewResponse.buffer), hash(originalAudio));
    });
    check('Optimized preview uses immutable caching and byte ranges', () => {
      assert.equal(previewResponse.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(previewResponse.headers.get('accept-ranges'), 'bytes');
    });

    const rangeResponse = await request(previewUrl, { headers: { Range: 'bytes=0-1023' } });
    check('Preview range request returns only the requested bytes', () => {
      assert.equal(rangeResponse.status, 206);
      assert.equal(rangeResponse.buffer.length, 1024);
      assert.match(rangeResponse.headers.get('content-range'), /^bytes 0-1023\//);
    });
    const headResponse = await request(previewUrl, { method: 'HEAD' });
    check('HEAD preview request succeeds without optimization side effects', () => assert.equal(headResponse.status, 200));
    const unversionedCover = await request(new URL(`/media/cover/${beat.id}`, BASE));
    check('Unversioned media remains revalidated rather than immutable', () => {
      assert.equal(unversionedCover.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
    });
    check('Cover, preview, range, and HEAD requests do not increment plays', () => {
      const current = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      assert.equal(current.beats[0].plays, 0);
    });

    const gifPublic = payload.beats.find((item) => item.id === gifBeat.id);
    const gifUrl = new URL(gifPublic.cover, BASE);
    gifUrl.searchParams.set('width', '480');
    gifUrl.searchParams.set('format', 'webp');
    const gifResponse = await request(gifUrl);
    check('Animated GIF transformation falls back to the byte-identical original', () => {
      assert.equal(gifPublic.coverOptimize, false);
      assert.equal(gifResponse.status, 200);
      assert.equal(gifResponse.headers.get('content-type'), 'image/gif');
      assert.equal(gifResponse.headers.get('x-media-optimized'), 'original');
      assert.equal(hash(gifResponse.buffer), hash(originalGif));
    });
    const brokenPublic = payload.beats.find((item) => item.id === brokenBeat.id);
    const brokenResponse = await request(new URL(brokenPublic.preview, BASE));
    check('Preview encoder failure falls back to the byte-identical original', () => {
      assert.equal(brokenResponse.status, 200);
      assert.equal(brokenResponse.headers.get('x-media-optimized'), 'original');
      assert.equal(hash(brokenResponse.buffer), hash(originalBroken));
    });

    const playResponse = await request(`${BASE}/api/beats/${beat.id}/play`, { method: 'POST' });
    check('Dedicated actual-play endpoint increments plays once', () => {
      assert.equal(playResponse.status, 200);
      assert.equal(JSON.parse(playResponse.buffer.toString()).plays, 1);
    });
    await request(previewUrl, { headers: { Range: 'bytes=1024-2047' } });
    check('Further media range requests leave the play count unchanged', () => {
      const current = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      assert.equal(current.beats[0].plays, 1);
    });

    const downloadResponse = await request(`${BASE}/download/order-test/${beat.id}/mp3`);
    check('Paid MP3 download remains the byte-identical original master', () => {
      assert.equal(downloadResponse.status, 200);
      assert.equal(hash(downloadResponse.buffer), hash(originalAudio));
      assert.equal(downloadResponse.headers.get('x-media-optimized'), null);
    });
    check('Optimization never modifies original cover or audio files', () => {
      assert.equal(hash(fs.readFileSync(coverPath)), hash(originalCover));
      assert.equal(hash(fs.readFileSync(audioPath)), hash(originalAudio));
    });

    const loginResponse = await request(`${BASE}/api/admin/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'local-test-only' }),
    });
    const adminCookie = (loginResponse.headers.get('set-cookie') || '').split(';')[0];
    check('Disposable admin session authenticates for upload lifecycle tests', () => {
      assert.equal(loginResponse.status, 200);
      assert.ok(adminCookie.startsWith('sb_admin='));
    });

    const createForm = new FormData();
    createForm.append('title', 'Future Upload');
    createForm.append('kind', 'beat');
    createForm.append('published', 'true');
    createForm.append('price_basic', '9.95');
    createForm.append('cover', new Blob([originalCover], { type: 'image/png' }), 'cover.png');
    createForm.append('mp3', new Blob([originalAudio], { type: 'audio/mpeg' }), 'preview.mp3');
    const createResponse = await request(`${BASE}/api/admin/beats`, { method: 'POST', headers: { cookie: adminCookie }, body: createForm });
    const created = JSON.parse(createResponse.buffer.toString()).beat;
    check('New admin uploads immediately receive versioned media URLs', () => {
      assert.equal(createResponse.status, 201);
      assert.ok(created.cover.includes('/media/cover/'));
      assert.ok(created.preview.includes('/media/preview/'));
      const raw = JSON.parse(fs.readFileSync(dbPath, 'utf8')).beats.find((item) => item.id === created.id);
      assert.equal(hash(fs.readFileSync(path.join(uploadDir, raw.cover))), hash(originalCover));
      assert.equal(hash(fs.readFileSync(path.join(uploadDir, raw.mp3))), hash(originalAudio));
    });

    const createdCoverUrl = new URL(created.cover, BASE);
    createdCoverUrl.searchParams.set('width', '256');
    createdCoverUrl.searchParams.set('format', 'webp');
    const createdPreviewUrl = new URL(created.preview, BASE);
    const createdCoverResponse = await request(createdCoverUrl);
    const createdPreviewResponse = await request(createdPreviewUrl);
    const createdCacheDir = path.join(uploadDir, '_optimized', created.id);
    check('Existing and future uploads use the same derivative pipeline', () => {
      assert.equal(createdCoverResponse.headers.get('x-media-optimized'), 'webp-256');
      assert.equal(createdPreviewResponse.headers.get('x-media-optimized'), 'mp3-128k');
      assert.equal(fs.readdirSync(createdCacheDir).length, 2);
    });

    const replaceForm = new FormData();
    replaceForm.append('cover', new Blob([replacementCover], { type: 'image/png' }), 'replacement.png');
    replaceForm.append('mp3', new Blob([replacementAudio], { type: 'audio/mpeg' }), 'replacement.mp3');
    const replaceResponse = await request(`${BASE}/api/admin/beats/${created.id}`, { method: 'PATCH', headers: { cookie: adminCookie }, body: replaceForm });
    const replaced = JSON.parse(replaceResponse.buffer.toString()).beat;
    check('Media replacement changes versions and removes stale derivatives', () => {
      assert.equal(replaceResponse.status, 200);
      assert.notEqual(replaced.cover, created.cover);
      assert.notEqual(replaced.preview, created.preview);
      assert.ok(!fs.existsSync(createdCacheDir) || fs.readdirSync(createdCacheDir).length === 0);
      const raw = JSON.parse(fs.readFileSync(dbPath, 'utf8')).beats.find((item) => item.id === created.id);
      assert.equal(hash(fs.readFileSync(path.join(uploadDir, raw.cover))), hash(replacementCover));
      assert.equal(hash(fs.readFileSync(path.join(uploadDir, raw.mp3))), hash(replacementAudio));
    });

    const replacedCoverUrl = new URL(replaced.cover, BASE);
    replacedCoverUrl.searchParams.set('width', '256');
    replacedCoverUrl.searchParams.set('format', 'webp');
    const replacedCoverResponse = await request(replacedCoverUrl);
    const staleCoverResponse = await request(createdCoverUrl);
    const replacedPreviewResponse = await request(new URL(replaced.preview, BASE));
    check('Stale media URLs revalidate and serve only the replacement derivative', () => {
      assert.equal(replacedCoverResponse.headers.get('x-media-optimized'), 'webp-256');
      assert.equal(staleCoverResponse.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
      assert.equal(hash(staleCoverResponse.buffer), hash(replacedCoverResponse.buffer));
      assert.notEqual(hash(staleCoverResponse.buffer), hash(createdCoverResponse.buffer));
      assert.equal(replacedPreviewResponse.headers.get('x-media-optimized'), 'mp3-128k');
    });

    const deleteResponse = await request(`${BASE}/api/admin/beats/${created.id}`, { method: 'DELETE', headers: { cookie: adminCookie } });
    check('Deleting an upload removes both originals and derived cache', () => {
      assert.equal(deleteResponse.status, 200);
      assert.equal(fs.existsSync(path.join(uploadDir, created.id)), false);
      assert.equal(fs.existsSync(createdCacheDir), false);
    });

    console.log(`\n${passed} media optimization checks passed.`);
  } catch (error) {
    console.error(serverLog);
    throw error;
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    fs.rmSync(runtime, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
