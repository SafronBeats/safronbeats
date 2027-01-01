'use strict';

require('dotenv').config();

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const db = require('./lib/db');
const licenses = require('./lib/licenses');
const paypal = require('./lib/paypal');
const stripe = require('./lib/stripe');
const { QUOTE_TTL_MS, MAX_QUOTE_ITEMS, createQuoteStore, publicQuote } = require('./lib/checkout-quotes');
const { MediaOptimizer, COVER_WIDTHS } = require('./lib/media-optimizer');
const {
  ONE_SHOT_GROUPS,
  ONE_SHOT_SLOTS,
  getOneShotSlot,
  oneShotFileField,
  oneShotNameField,
  oneShotRemoveField,
} = require('./lib/one-shots');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const UPLOAD_DIR = db.UPLOAD_DIR;
const TMP_DIR = path.join(UPLOAD_DIR, 'tmp');

for (const d of [UPLOAD_DIR, TMP_DIR]) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

const mediaOptimizer = new MediaOptimizer(UPLOAD_DIR);

const STORE = {
  name: process.env.STORE_NAME || 'SAFRON BEATS',
  tagline: process.env.STORE_TAGLINE || 'Beats that carry a record.',
  currency: (process.env.STORE_CURRENCY || 'USD').toUpperCase(),
  email: process.env.CONTACT_EMAIL || 'safronbeats@gmail.com',
  instagram: process.env.INSTAGRAM_URL || '',
  youtube: process.env.YOUTUBE_URL || '',
  adminPassword: process.env.ADMIN_PASSWORD || 'safron',
  producer: process.env.PRODUCER_NAME || 'SAFRON BEATS',
};

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
});

app.use(express.static(PUBLIC_DIR, { extensions: ['html'], maxAge: 0 }));

app.get('/health', (req, res) => {
  const dbx = db.load();
  res.json({ ok: true, beats: dbx.beats.length, orders: dbx.orders.length, uptime: Math.round(process.uptime()) });
});

/* Absolute base URL for payment return links. Set STORE_URL in production so
   provider redirects never pick up an internal hostname from a proxy. */
function storeOrigin(req) {
  const fixed = process.env.STORE_URL;
  if (fixed) return String(fixed).replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const AUDIO_EXT = new Set(['.mp3', '.wav']);
const ARCHIVE_EXT = new Set(['.zip', '.rar']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

function extOf(name) {
  return path.extname(String(name || '')).toLowerCase();
}

function safeBase(name) {
  return path
    .basename(String(name || 'file'))
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .slice(-80);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function adminSecret() {
  return db.load().meta.secret || 'fallback-secret';
}

function signAdmin(expiresAt) {
  const payload = String(expiresAt);
  const sig = crypto.createHmac('sha256', adminSecret()).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifyAdmin(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', adminSecret()).update(payload).digest('hex');
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  return Number(payload) > Date.now();
}

function isAdmin(req) {
  const cookies = parseCookies(req.headers.cookie || '');
  return verifyAdmin(cookies.sb_admin);
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req)) {
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Not signed in' });
    return res.redirect('/admin');
  }
  next();
}

let loginAttempts = { count: 0, windowStart: Date.now() };

function money(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function storedOneShot(shot) {
  const definition = getOneShotSlot(shot?.id);
  if (!definition || typeof shot.file !== 'string' || !shot.file.trim()) return null;
  return {
    id: definition.id,
    name: String(shot.name || definition.defaultName).trim().slice(0, 80) || definition.defaultName,
    file: shot.file.trim(),
  };
}

function publicOneShots(b) {
  const shots = Array.isArray(b.oneShots) ? b.oneShots : [];
  return shots.map(storedOneShot).filter(Boolean).slice(0, ONE_SHOT_SLOTS.length).map((shot) => {
    const definition = getOneShotSlot(shot.id);
    return {
      id: shot.id,
      group: definition.group,
      slot: definition.slot,
      name: shot.name,
      url: `/media/one-shot/${encodeURIComponent(b.id)}/${encodeURIComponent(shot.id)}?v=${encodeURIComponent(mediaOptimizer.version(shot.file))}`,
    };
  });
}

function hasOneShotUploads(files) {
  return ONE_SHOT_SLOTS.some((slot) => files?.[oneShotFileField(slot.id)]?.length);
}

function removeOneShotFile(relativePath) {
  try {
    const absolute = mediaOptimizer.resolve(relativePath);
    if (fs.existsSync(absolute)) fs.unlinkSync(absolute);
  } catch (_) {}
}

function publicBeat(b, { includeUnpublished = false } = {}) {
  if (!b.published && !includeUnpublished) return null;
  const prices = {};
  for (const t of licenses.TIERS) prices[t.key] = licenses.priceFor(b, t.key);
  const kind = b.kind === 'kit' || b.kind === 'plugin' ? b.kind : 'beat';
  const single = Number(b.prices?.single) || 0;
  return {
    id: b.id,
    kind,
    slug: b.slug,
    title: b.title,
    genre: b.genre || '',
    tags: b.tags || [],
    bpm: b.bpm || null,
    key: b.key || '',
    mood: b.mood || '',
    description: b.description || '',
    duration: b.duration || null,
    format: b.format || '',
    cover: b.cover ? `/media/cover/${b.id}?v=${encodeURIComponent(mediaOptimizer.version(b.cover))}` : null,
    coverOptimize: b.cover ? extOf(b.cover) !== '.gif' : false,
    preview: b.mp3 ? `/media/preview/${b.id}?v=${encodeURIComponent(mediaOptimizer.version(b.mp3))}` : null,
    oneShots: kind === 'kit' ? publicOneShots(b) : [],
    has: { mp3: !!b.mp3, wav: !!b.wav, stems: !!b.stems, archive: !!b.stems },
    prices,
    price: kind === 'beat' ? null : single,
    exclusiveSold: !!b.exclusiveSold,
    published: !!b.published,
    demo: !!b.demo,
    createdAt: b.createdAt,
    plays: b.plays || 0,
    sales: b.sales || 0,
  };
}

function demoCheckoutEnabled() {
  return process.env.ALLOW_DEMO_CHECKOUT === 'true' && !paypal.configured() && !stripe.configured();
}

function storeConfig() {
  return {
    name: STORE.name,
    tagline: STORE.tagline,
    currency: STORE.currency,
    email: STORE.email,
    instagram: STORE.instagram,
    youtube: STORE.youtube,
    producer: STORE.producer,
    providers: {
      paypal: paypal.configured(),
      stripe: stripe.configured(),
      demo: demoCheckoutEnabled(),
    },
    paypalMode: paypal.envName(),
    tiers: licenses.PUBLIC_TIERS,
    oneShotGroups: ONE_SHOT_GROUPS,
  };
}

/* ------------------------------------------------------------------ */
/* uploads                                                             */
/* ------------------------------------------------------------------ */

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, TMP_DIR),
    filename: (req, file, cb) =>
      cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safeBase(file.originalname)}`),
  }),
  limits: { fileSize: 1024 * 1024 * 1024, files: 40 },
  fileFilter: (req, file, cb) => {
    const ext = extOf(file.originalname);
    const field = file.fieldname;
    const allowed = field === 'cover' ? IMAGE_EXT : field === 'stems' ? ARCHIVE_EXT : AUDIO_EXT;
    if (!allowed.has(ext)) {
      return cb(new Error(`Unsupported file type for ${field}: ${ext || 'unknown'}`));
    }
    cb(null, true);
  },
});

const beatUpload = upload.fields([
  { name: 'mp3', maxCount: 1 },
  { name: 'wav', maxCount: 1 },
  { name: 'stems', maxCount: 1 },
  { name: 'cover', maxCount: 1 },
  ...ONE_SHOT_SLOTS.map((slot) => ({ name: oneShotFileField(slot.id), maxCount: 1 })),
]);

function moveInto(beatId, tmpFile, kind) {
  if (!tmpFile) return null;
  const dir = path.join(UPLOAD_DIR, beatId);
  const ext = extOf(tmpFile.originalname) || '.bin';
  const dest = path.join(dir, `${kind}${ext}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(tmpFile.path, dest);
  if (kind === 'cover' || kind === 'preview') mediaOptimizer.cleanupBeat(beatId);
  return path.relative(UPLOAD_DIR, dest).split(path.sep).join('/');
}

function cleanupTmp(files) {
  if (!files) return;
  for (const list of Object.values(files)) {
    for (const f of list) {
      try {
        if (fs.existsSync(f.path)) fs.unlinkSync(f.path);
      } catch (_) {}
    }
  }
}

function removeBeatFiles(beat) {
  mediaOptimizer.cleanupBeat(beat.id);
  const dir = path.join(UPLOAD_DIR, beat.id);
  try {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    console.warn('[files] could not remove', dir, err.message);
  }
}

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

app.get('/api/config', (req, res) => {
  res.json(storeConfig());
});

app.get('/api/beats', (req, res) => {
  const dbx = db.load();
  const includeUnpublished = isAdmin(req) && req.query.all !== '0';
  const kindFilter = ['beat', 'kit', 'plugin'].includes(String(req.query.kind || '')) ? String(req.query.kind) : 'beat';
  const beats = dbx.beats
    .filter((b) => (b.kind || 'beat') === kindFilter)
    .map((b) => publicBeat(b, { includeUnpublished }))
    .filter(Boolean)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ beats });
});

app.get('/api/beats/:slug', (req, res) => {
  const dbx = db.load();
  const beat = dbx.beats.find((b) => b.slug === req.params.slug || b.id === req.params.slug);
  const pub = beat && publicBeat(beat, { includeUnpublished: isAdmin(req) });
  if (!pub) return res.status(404).json({ error: 'Beat not found' });
  res.json({ beat: pub });
});

app.post('/api/beats/:id/play', (req, res) => {
  const dbx = db.load();
  const beat = dbx.beats.find((b) => b.id === req.params.id && b.published);
  if (!beat) return res.status(404).json({ error: 'Beat not found' });
  beat.plays = (beat.plays || 0) + 1;
  db.save();
  res.json({ plays: beat.plays });
});

app.get('/media/preview/:id', async (req, res) => {
  const dbx = db.load();
  const beat = dbx.beats.find((b) => b.id === req.params.id);
  if (!beat || !beat.mp3) return res.status(404).end();
  const original = path.join(UPLOAD_DIR, beat.mp3);
  const version = mediaOptimizer.version(beat.mp3);
  try {
    const optimized = await mediaOptimizer.preview(beat.id, beat.mp3);
    res.setHeader('X-Media-Optimized', optimized.optimized ? 'mp3-128k' : 'original');
    mediaOptimizer.cacheControl(res, req.query.v, version);
    return res.sendFile(optimized.filePath);
  } catch (err) {
    console.warn(`[media] preview optimization failed for ${beat.id}; using original: ${err.message}`);
    res.setHeader('X-Media-Optimized', 'original');
    mediaOptimizer.cacheControl(res, req.query.v, version);
    return res.sendFile(original);
  }
});

app.get('/media/one-shot/:id/:shotId', (req, res) => {
  const dbx = db.load();
  const admin = isAdmin(req);
  const beat = dbx.beats.find((b) => b.id === req.params.id && b.kind === 'kit' && (b.published || admin));
  const shot = beat && (Array.isArray(beat.oneShots) ? beat.oneShots : [])
    .map(storedOneShot)
    .filter(Boolean)
    .find((item) => item.id === req.params.shotId);
  if (!shot) return res.status(404).end();

  let original;
  try {
    original = mediaOptimizer.resolve(shot.file);
  } catch {
    return res.status(404).end();
  }
  if (!fs.existsSync(original)) return res.status(404).end();
  const version = mediaOptimizer.version(shot.file);
  res.setHeader('X-Media-Optimized', 'original');
  if (beat.published) {
    mediaOptimizer.cacheControl(res, req.query.v, version);
  } else {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('Vary', 'Cookie');
  }
  return res.sendFile(original);
});

app.get('/media/cover/:id', async (req, res) => {
  const dbx = db.load();
  const beat = dbx.beats.find((b) => b.id === req.params.id);
  if (!beat || !beat.cover) return res.redirect(`/assets/cover-fallback.svg`);
  const original = path.join(UPLOAD_DIR, beat.cover);
  const version = mediaOptimizer.version(beat.cover);
  const width = Number(req.query.width || 0);
  const format = String(req.query.format || '');
  if ((width && !COVER_WIDTHS.has(width)) || (format && format !== 'webp') || (width && !format) || (format && !width)) {
    return res.status(400).json({ error: 'Unsupported cover transformation.' });
  }
  if (width && format === 'webp' && extOf(beat.cover) !== '.gif') {
    try {
      const optimized = await mediaOptimizer.cover(beat.id, beat.cover, width);
      res.setHeader('X-Media-Optimized', optimized.optimized ? `webp-${width}` : 'original');
      mediaOptimizer.cacheControl(res, req.query.v, version);
      return res.sendFile(optimized.filePath);
    } catch (err) {
      console.warn(`[media] cover optimization failed for ${beat.id}; using original: ${err.message}`);
      res.setHeader('X-Media-Optimized', 'original');
    }
  }
  if (!res.hasHeader('X-Media-Optimized')) res.setHeader('X-Media-Optimized', 'original');
  mediaOptimizer.cacheControl(res, req.query.v, version);
  return res.sendFile(original);
});

/* ------------------------------------------------------------------ */
/* checkout                                                           */
/* ------------------------------------------------------------------ */

const checkoutQuotes = createQuoteStore();
const EXCLUSIVE_CHECKOUT_HOLD_MS = QUOTE_TTL_MS;

function hasActiveExclusiveCheckout(dbx, beatId) {
  const now = Date.now();
  return dbx.orders.some((order) => {
    if (order.status !== 'pending' || !(order.items || []).some((item) => item.beatId === beatId && item.tier === 'exclusive')) return false;
    const createdAt = Date.parse(order.createdAt || '');
    // Abandoned checkouts get only the quote window as a hold. Fulfillment
    // still rechecks exclusivity after payment, so an old remote return cannot
    // create a second paid exclusive order.
    return !Number.isFinite(createdAt) || now - createdAt < EXCLUSIVE_CHECKOUT_HOLD_MS;
  });
}

function priceCartItems(items, dbx) {
  const lines = [];
  const seenBeatIds = new Set();
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') throw httpError(400, 'Invalid cart item.');
    const beat = dbx.beats.find((b) => b.id === raw.beatId || b.slug === raw.beatId);
    if (!beat) throw httpError(400, 'A product in your cart is no longer available.');
    if (seenBeatIds.has(beat.id)) throw httpError(400, 'Each product can appear only once in your cart.');
    seenBeatIds.add(beat.id);
    if (!beat.published) throw httpError(400, `"${beat.title}" is not on sale yet.`);
    const kind = beat.kind === 'kit' || beat.kind === 'plugin' ? beat.kind : 'beat';

    if (kind !== 'beat') {
      if (!beat.stems) throw httpError(400, `"${beat.title}" has no download file uploaded yet.`);
      const amount = money(Number(beat.prices?.single) || 0);
      lines.push({
        beatId: beat.id,
        slug: beat.slug,
        title: beat.title,
        kind,
        tier: 'single',
        tierName: kind === 'kit' ? 'Sample kit' : 'Plugin',
        amount,
        files: ['archive'],
        licenseNo: null,
      });
      continue;
    }

    const tier = licenses.TIER_MAP[raw.tier];
    if (!tier) throw httpError(400, 'Unknown license tier.');
    if (beat.exclusiveSold) throw httpError(400, `"${beat.title}" has already been sold exclusively.`);
    if (hasActiveExclusiveCheckout(dbx, beat.id)) throw httpError(409, `"${beat.title}" is already in another exclusive checkout.`);
    if (tier.files.includes('wav') && !beat.wav) {
      throw httpError(400, `"${beat.title}" has no WAV file uploaded yet — choose the Basic lease or ask for the WAV tier to be enabled.`);
    }
    if (tier.files.includes('stems') && !beat.stems) {
      throw httpError(400, `"${beat.title}" has no stems uploaded yet — pick a lower tier or upload stems.`);
    }
    const amount = licenses.priceFor(beat, tier.key);
    lines.push({
      beatId: beat.id,
      slug: beat.slug,
      title: beat.title,
      kind: 'beat',
      tier: tier.key,
      tierName: tier.name,
      amount,
      files: tier.files,
      licenseNo: licenses.licenseNumber(db.id(4)),
    });
  }
  if (!lines.length) throw httpError(400, 'Your cart is empty.');
  const subtotal = money(lines.reduce((s, l) => s + l.amount, 0));
  // Automatic discounts are disabled; historical orders retain their stored bundleDiscount.
  const total = subtotal;
  return { lines, subtotal, total };
}

function buildOrder(items, buyer, provider, quote = null) {
  const dbx = db.load();
  let lines;
  let subtotal;
  let total;
  let currency = STORE.currency;
  if (quote) {
    // Revalidate before consumption so rejected validation does not burn the quote.
    priceCartItems(quote.items, dbx);
    // This synchronous transition happens before the order is persisted, so
    // concurrent requests in this process cannot both consume the same quote.
    const consumed = checkoutQuotes.consume(quote.id);
    if (!consumed) {
      throw httpError(400, 'Checkout quote is invalid or has expired. Refresh checkout and try again.');
    }
    quote = consumed;
    lines = quote.items;
    subtotal = quote.subtotal;
    total = quote.total;
    currency = quote.currency;
  } else {
    const priced = priceCartItems(items, dbx);
    lines = priced.lines;
    subtotal = priced.subtotal;
    total = priced.total;
  }
  const order = {
    id: db.id(10),
    items: lines,
    subtotal,
    bundleDiscount: 0,
    total,
    currency,
    buyer: {
      name: String(buyer?.name || '').trim().slice(0, 120),
      email: String(buyer?.email || '').trim().slice(0, 160),
      country: String(buyer?.country || '').trim().slice(0, 80),
    },
    provider,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };
  dbx.orders.push(order);
  db.save();
  return order;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function paymentCents(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

const paymentLocks = new Map();

async function withPaymentLock(orderId, fn) {
  const previous = paymentLocks.get(orderId) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  paymentLocks.set(orderId, current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (paymentLocks.get(orderId) === current) paymentLocks.delete(orderId);
  }
}

function flagPaymentReview(order, provider, reason) {
  const dbx = db.load();
  const stored = dbx.orders.find((o) => o.id === order.id);
  if (!stored || stored.status !== 'pending') return false;
  const event = { provider, reason, flaggedAt: new Date().toISOString() };
  stored.paymentReview = event;
  const history = Array.isArray(stored.paymentReviewHistory) ? stored.paymentReviewHistory : [];
  history.push(event);
  stored.paymentReviewHistory = history;
  db.save();
  console.warn(`[${provider}] payment review for ${order.id}: ${reason}`);
  return true;
}

function rejectPayment(order, provider, reason, res) {
  flagPaymentReview(order, provider, reason);
  return res.redirect(`/order/${order.id}?error=verify`);
}

function pendingOrder(orderId) {
  const order = db.load().orders.find((o) => o.id === orderId);
  return order && order.status === 'pending' && !order.paymentReview ? order : null;
}

function stripeSessionMismatch(order, session, sessionId) {
  const storedSessionId = order.providerSessionId || order.providerRef;
  if (!storedSessionId || storedSessionId !== sessionId || session.id !== storedSessionId) return 'session_mismatch';
  if (session.client_reference_id !== order.id || session.metadata?.orderId !== order.id) return 'order_reference_mismatch';
  const expectedCents = paymentCents(order.total);
  if (expectedCents === null || session.amount_total !== expectedCents) return 'amount_mismatch';
  if (String(session.currency || '').toUpperCase() !== String(order.currency || '').toUpperCase()) return 'currency_mismatch';
  if (session.payment_status !== 'paid' || session.status !== 'complete') return 'payment_not_complete';
  return null;
}

function payPalCaptureMismatch(order, result) {
  const storedToken = order.providerOrderId || order.providerRef;
  if (!result.orderId || result.orderId !== storedToken) return 'order_identity_mismatch';
  if (result.status === 'PENDING' || result.captureStatus === 'PENDING') return 'capture_pending';
  if (result.status !== 'COMPLETED' || result.captureStatus !== 'COMPLETED' || !result.captureId) return 'capture_not_completed';
  const expectedCents = paymentCents(order.total);
  const capturedCents = paymentCents(result.amount);
  if (expectedCents === null || capturedCents === null || capturedCents !== expectedCents) return 'amount_mismatch';
  if (String(result.currency || '').toUpperCase() !== String(order.currency || '').toUpperCase()) return 'currency_mismatch';
  if (result.referenceId !== order.id) return 'order_reference_mismatch';
  return null;
}

function fulfill(order, extra = {}, { allowReview = false } = {}) {
  if (order.status === 'paid') return order;
  const dbx = db.load();
  const stored = dbx.orders.find((o) => o.id === order.id);
  if (!stored) return order;
  if (stored.status === 'paid') return stored;
  if (stored.status !== 'pending') return stored;
  if (stored.paymentReview && !allowReview) return stored;
  // Preserve provider confirmation evidence even when fulfillment needs review.
  Object.assign(stored, extra);
  const exclusiveConflict = stored.items.some((item) => {
    if (item.tier !== 'exclusive') return false;
    const beat = dbx.beats.find((b) => b.id === item.beatId);
    const otherPaidExclusive = dbx.orders.some((order) => order.id !== stored.id && order.status === 'paid' && (order.items || []).some((other) => other.beatId === item.beatId && other.tier === 'exclusive'));
    return !!((beat && beat.exclusiveSold) || otherPaidExclusive);
  });
  if (exclusiveConflict) {
    flagPaymentReview(stored, stored.provider || 'unknown', 'exclusive_already_sold');
    return stored;
  }
  stored.status = 'paid';
  stored.paidAt = new Date().toISOString();
  stored.paymentReview = null;
  for (const item of stored.items) {
    const beat = dbx.beats.find((b) => b.id === item.beatId);
    if (!beat) continue;
    beat.sales = (beat.sales || 0) + 1;
    if (item.tier === 'exclusive') beat.exclusiveSold = true;
  }
  db.save();
  return stored;
}

app.post('/api/checkout/quote', (req, res, next) => {
  try {
    const items = (req.body || {}).items;
    if (!Array.isArray(items) || !items.length) throw httpError(400, 'Your cart is empty.');
    if (items.length > MAX_QUOTE_ITEMS) throw httpError(400, `A quote can contain at most ${MAX_QUOTE_ITEMS} items.`);
    const dbx = db.loadReadOnly();
    if (!dbx) throw httpError(503, 'Catalog is temporarily unavailable.');
    const priced = priceCartItems(items, dbx);
    const quote = checkoutQuotes.create({
      items: priced.lines,
      subtotal: priced.subtotal,
      total: priced.total,
      currency: STORE.currency,
    });
    res.status(201).json(publicQuote(quote));
  } catch (err) {
    next(err);
  }
});

app.post('/api/checkout', async (req, res, next) => {
  try {
    const { items, buyer, provider, quoteId } = req.body || {};
    const hasQuote = quoteId !== undefined && quoteId !== null && String(quoteId).trim() !== '';
    if (!hasQuote && (!Array.isArray(items) || !items.length)) throw httpError(400, 'Your cart is empty.');
    if (!buyer?.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(buyer.email))) {
      throw httpError(400, 'A valid email address is required — that is where your license and download links go.');
    }
    const chosen = String(provider || '');
    if (!['paypal', 'stripe', 'demo'].includes(chosen)) throw httpError(400, 'Unknown payment provider.');
    if (chosen === 'demo' && !demoCheckoutEnabled()) throw httpError(400, 'Preview checkout is not enabled.');
    if (chosen === 'paypal' && !paypal.configured()) throw httpError(400, 'PayPal is not configured.');
    if (chosen === 'stripe' && !stripe.configured()) throw httpError(400, 'Card payments are not configured.');

    let order;
    if (hasQuote) {
      const quote = checkoutQuotes.get(String(quoteId).trim());
      if (!quote) throw httpError(400, 'Checkout quote is invalid or has expired. Refresh checkout and try again.');
      order = buildOrder(items, buyer, chosen, quote);
    } else {
      order = buildOrder(items, buyer, chosen);
    }
    const origin = storeOrigin(req);
    const summary = order.items.map((i) => `${i.title} (${i.tierName})`).join(', ');

    if (chosen === 'demo') {
      const fulfilled = fulfill(order, { providerRef: 'demo', note: 'Preview checkout — no live payment provider configured.' });
      if (fulfilled.status !== 'paid') throw httpError(409, 'Order requires payment review.');
      return res.json({ orderId: order.id, redirect: `/order/${order.id}?new=1` });
    }

    if (chosen === 'paypal') {
      const pp = await paypal.createOrder({
        amount: order.total,
        currency: order.currency,
        description: `${STORE.name}: ${summary}`,
        returnUrl: `${origin}/checkout/paypal/return?order=${order.id}`,
        cancelUrl: `${origin}/order/${order.id}?cancelled=1`,
        referenceId: order.id,
      });
      order.providerOrderId = pp.id;
      order.providerRef = pp.id;
      db.save();
      return res.json({ orderId: order.id, redirect: pp.approveUrl });
    }

    if (chosen === 'stripe') {
      const session = await stripe.createSession({
        items: order.items.map((i) => ({
          amount: i.amount,
          name: `${i.title} — ${i.tierName}`,
          description: `${STORE.name} license · ${i.licenseNo}`,
        })),
        currency: order.currency,
        successUrl: `${origin}/checkout/stripe/success?order=${order.id}&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${origin}/order/${order.id}?cancelled=1`,
        orderId: order.id,
        customerEmail: order.buyer.email,
      });
      order.providerSessionId = session.id;
      order.providerRef = session.id;
      db.save();
      return res.json({ orderId: order.id, redirect: session.url });
    }
  } catch (err) {
    next(err);
  }
});

app.get('/checkout/paypal/return', (req, res) => {
  const orderId = String(req.query.order || '');
  const token = String(req.query.token || '');
  return withPaymentLock(orderId, async () => {
    try {
      const order = db.load().orders.find((o) => o.id === orderId);
      if (!order) return res.redirect('/?error=order-not-found');
      if (order.status === 'paid') return res.redirect(`/order/${order.id}`);
      if (order.status !== 'pending' || order.paymentReview) return res.redirect(`/order/${order.id}?error=verify`);
      const storedToken = order.providerOrderId || order.providerRef;
      if (!storedToken || token !== storedToken) return res.redirect(`/order/${orderId}?error=verify`);

      const result = await paypal.captureOrder(token);
      const latest = pendingOrder(orderId);
      if (!latest) return res.redirect(`/order/${orderId}?error=verify`);
      if ((latest.providerOrderId || latest.providerRef) !== token) {
        return res.redirect(`/order/${orderId}?error=verify`);
      }
      const mismatch = payPalCaptureMismatch(latest, result);
      if (mismatch === 'capture_pending') return res.redirect(`/order/${orderId}?error=capture`);
      if (mismatch) return rejectPayment(latest, 'paypal', mismatch, res);
      const fulfilled = fulfill(latest, {
        providerOrderId: latest.providerOrderId || latest.providerRef || token,
        providerRef: result.captureId || token,
        providerPaymentId: result.captureId || null,
        payerEmail: result.payerEmail || null,
        payerName: result.payerName || null,
      });
      if (fulfilled.status !== 'paid') return res.redirect(`/order/${orderId}?error=verify`);
      return res.redirect(`/order/${orderId}?new=1`);
    } catch (err) {
      // Transport/lookup failures are retryable; only provider-confirmed mismatches latch.
      console.error('[paypal] capture verification failed:', err.message);
      return res.redirect(`/order/${orderId}?error=capture`);
    }
  });
});

app.get('/checkout/stripe/success', (req, res) => {
  const orderId = String(req.query.order || '');
  const sessionId = String(req.query.session_id || '');
  return withPaymentLock(orderId, async () => {
    try {
      const order = db.load().orders.find((o) => o.id === orderId);
      if (!order) return res.redirect('/?error=order-not-found');
      if (order.status === 'paid') return res.redirect(`/order/${order.id}`);
      if (order.status !== 'pending' || order.paymentReview) return res.redirect(`/order/${order.id}?error=verify`);
      const storedSessionId = order.providerSessionId || order.providerRef;
      if (!storedSessionId || sessionId !== storedSessionId) return res.redirect(`/order/${orderId}?error=verify`);

      const session = await stripe.retrieveSession(sessionId);
      const latest = pendingOrder(orderId);
      if (!latest) return res.redirect(`/order/${orderId}?error=verify`);
      if ((latest.providerSessionId || latest.providerRef) !== sessionId) {
        return res.redirect(`/order/${orderId}?error=verify`);
      }
      const mismatch = stripeSessionMismatch(latest, session, sessionId);
      if (mismatch === 'payment_not_complete') return res.redirect(`/order/${orderId}?error=unpaid`);
      if (mismatch) return rejectPayment(latest, 'stripe', mismatch, res);
      const fulfilled = fulfill(latest, {
        providerSessionId: latest.providerSessionId || latest.providerRef || session.id,
        providerRef: session.payment_intent || session.id,
        providerPaymentId: session.payment_intent || null,
        payerEmail: session.customer_email || null,
      });
      if (fulfilled.status !== 'paid') return res.redirect(`/order/${orderId}?error=verify`);
      return res.redirect(`/order/${orderId}?new=1`);
    } catch (err) {
      // Do not permanently latch an order because of a malformed ID or temporary provider failure.
      console.error('[stripe] session verification failed:', err.message);
      return res.redirect(`/order/${orderId}?error=verify`);
    }
  });
});

app.get('/api/orders/:id', (req, res) => {
  const dbx = db.load();
  const order = dbx.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json({
    order: {
      ...order,
      downloads: order.status === 'paid'
        ? order.items.map((item) => ({
            title: item.title,
            tier: item.tierName,
            kind: item.kind || 'beat',
            files: item.files
              .map((kind) => {
                const beat = dbx.beats.find((b) => b.id === item.beatId);
                if (!beat) return null;
                if (kind === 'archive') {
                  return beat.stems ? { kind, url: `/download/${order.id}/${item.beatId}/archive` } : null;
                }
                return beat[kind] ? { kind, url: `/download/${order.id}/${item.beatId}/${kind}` } : null;
              })
              .filter(Boolean),
            licenseUrl: item.tier === 'single' ? null : `/license/${order.id}/${item.beatId}`,
          }))
        : [],
    },
  });
});

app.get('/download/:orderId/:beatId/:kind', (req, res) => {
  const dbx = db.load();
  const order = dbx.orders.find((o) => o.id === req.params.orderId);
  if (!order || order.status !== 'paid') return res.status(403).send('Payment required.');
  const item = order.items.find((i) => i.beatId === req.params.beatId);
  if (!item) return res.status(404).send('Not part of this order.');
  const kind = req.params.kind;
  if (!item.files.includes(kind)) return res.status(403).send('This purchase does not include that file.');
  const beat = dbx.beats.find((b) => b.id === item.beatId);
  if (!beat) return res.status(404).send('Product removed.');
  const rel = kind === 'archive' ? beat.stems : beat[kind];
  if (!rel) return res.status(404).send('File missing.');
  const abs = path.join(UPLOAD_DIR, rel);
  if (!fs.existsSync(abs)) return res.status(404).send('File missing on disk.');
  const ext = path.extname(abs);
  const name = `${beat.slug}${item.tier === 'single' ? '' : '-' + item.tier}${kind === 'mp3' ? '' : '-' + kind}${ext}`;
  res.download(abs, name);
});

/* printable license */
app.get('/license/:orderId/:beatId', (req, res) => {
  const dbx = db.load();
  const order = dbx.orders.find((o) => o.id === req.params.orderId);
  if (!order || order.status !== 'paid') return res.status(403).send('Payment required.');
  const item = order.items.find((i) => i.beatId === req.params.beatId);
  if (!item) return res.status(404).send('Not found.');
  const beat = dbx.beats.find((b) => b.id === item.beatId);
  const tier = licenses.TIER_MAP[item.tier];
  if (!tier) return res.redirect(`/order/${order.id}`);
  const text = licenses.contractText({ order, item, beat: beat || { title: item.title }, tier, licenseNo: item.licenseNo });
  const rows = tier.terms.map((t) => `<li>${escapeHtml(t)}</li>`).join('');
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>${escapeHtml(item.licenseNo)} — ${escapeHtml(beat?.title || item.title)} license</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root{color-scheme:light}
  *{box-sizing:border-box}
  body{margin:0;background:#f4f1ea;color:#111;font:15px/1.6 -apple-system,Segoe UI,Roboto,sans-serif}
  .sheet{max-width:820px;margin:32px auto;background:#fff;padding:56px 60px;border:1px solid #d9d3c6}
  header{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:1px solid #111;padding-bottom:18px;margin-bottom:28px}
  .brand{font:600 20px/1 Georgia,serif;letter-spacing:.14em}
  .tag{font:11px/1.4 ui-monospace,Menlo,monospace;letter-spacing:.16em;text-transform:uppercase;color:#6b6459;text-align:right}
  h1{font:600 30px/1.15 Georgia,serif;margin:0 0 4px}
  h2{font:600 12px/1.4 ui-monospace,Menlo,monospace;letter-spacing:.18em;text-transform:uppercase;color:#6b6459;margin:28px 0 8px}
  table{width:100%;border-collapse:collapse;margin:6px 0 0}
  td{padding:7px 0;border-bottom:1px solid #ece7dc;vertical-align:top}
  td:first-child{width:190px;color:#6b6459;font-size:13px}
  ul{margin:6px 0 0;padding-left:18px}
  li{margin:4px 0}
  .note{margin-top:30px;padding-top:18px;border-top:1px solid #d9d3c6;font-size:12px;color:#6b6459}
  .sig{display:flex;gap:48px;margin-top:36px}
  .sig div{flex:1;border-top:1px solid #111;padding-top:8px;font-size:12px;color:#6b6459}
  @media print{body{background:#fff}.sheet{border:0;margin:0;padding:32px 40px}}
</style></head><body><div class="sheet">
<header><div class="brand">${escapeHtml(STORE.name)}</div>
<div class="tag">Non-exclusive beat license<br>${escapeHtml(item.licenseNo)}<br>${new Date(order.createdAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}</div></header>
<h1>${escapeHtml(beat?.title || item.title)}</h1>
<div style="color:#6b6459">${escapeHtml(tier.name)} · ${escapeHtml(STORE.producer)}</div>
<h2>Licensee</h2>
<table><tr><td>Name</td><td>${escapeHtml(order.buyer.name || '—')}</td></tr>
<tr><td>Email</td><td>${escapeHtml(order.buyer.email || '—')}</td></tr>
<tr><td>Order</td><td>${escapeHtml(order.id)}</td></tr>
<tr><td>Paid</td><td>${escapeHtml(order.currency)} ${Number(order.total).toFixed(2)}</td></tr></table>
<h2>Granted rights</h2><ul>${rows}</ul>
<h2>Terms</h2>
<p style="margin:4px 0">The instrumental is licensed, not sold. ${escapeHtml(STORE.producer)} retains authorship and ownership of the original composition and master recording, subject to the rights granted above. This license is non-exclusive, perpetual and worldwide. The Licensee must credit &ldquo;Prod. ${escapeHtml(STORE.producer)}&rdquo; wherever the finished song is published, and may not resell or sublicense the instrumental itself. Exceeding any usage limit requires an upgrade to a higher tier.</p>
<div class="sig"><div>${escapeHtml(STORE.producer)} — Licensor</div><div>${escapeHtml(order.buyer.name || 'Licensee')} — accepted at checkout</div></div>
<div class="note">Licensed files: ${escapeHtml(tier.files.map((f) => f.toUpperCase()).join(', '))}. Files were delivered immediately after payment. Keep this document with your release records. Print or save as PDF.</div>
</div>
<script>if(location.search.includes('print'))window.print()</script>
</body></html>`);
});

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ------------------------------------------------------------------ */
/* admin                                                              */
/* ------------------------------------------------------------------ */

app.post('/api/admin/login', (req, res) => {
  const now = Date.now();
  if (now - loginAttempts.windowStart > 10 * 60 * 1000) loginAttempts = { count: 0, windowStart: now };
  if (loginAttempts.count > 12) {
    return res.status(429).json({ error: 'Too many attempts — wait a minute and try again.' });
  }
  const password = String(req.body?.password || '');
  if (!password || password !== STORE.adminPassword) {
    loginAttempts.count += 1;
    return res.status(401).json({ error: 'Wrong password.' });
  }
  loginAttempts = { count: 0, windowStart: now };
  const expires = Date.now() + 1000 * 60 * 60 * 12;
  const secure = req.secure || String(process.env.STORE_URL || '').startsWith('https://') ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `sb_admin=${encodeURIComponent(signAdmin(expires))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 12}${secure}`
  );
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'sb_admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/admin/session', (req, res) => {
  res.json({ admin: isAdmin(req), name: STORE.name, defaultPassword: (process.env.ADMIN_PASSWORD || 'safron') === 'safron' });
});

app.get('/api/admin/summary', requireAdmin, (req, res) => {
  const dbx = db.load();
  const paid = dbx.orders.filter((o) => o.status === 'paid');
  res.json({
    beats: dbx.beats.length,
    published: dbx.beats.filter((b) => b.published).length,
    orders: paid.length,
    revenue: money(paid.reduce((s, o) => s + Number(o.total || 0), 0)),
    currency: STORE.currency,
  });
});

app.get('/api/admin/beats', requireAdmin, (req, res) => {
  const dbx = db.load();
  res.json({ beats: dbx.beats.map((b) => publicBeat(b, { includeUnpublished: true })).filter(Boolean) });
});

app.post('/api/admin/beats', requireAdmin, beatUpload, (req, res, next) => {
  try {
    const body = req.body || {};
    if (!String(body.title || '').trim()) throw httpError(400, 'A beat title is required.');
    const kind = ['beat', 'kit', 'plugin'].includes(String(body.kind)) ? String(body.kind) : 'beat';
    if (kind !== 'beat' && !req.files?.stems?.[0]) {
      throw httpError(400, kind === 'kit' ? 'Upload the kit as a ZIP or RAR — that file is the product.' : 'Upload the plugin as a ZIP or RAR — that file is the product.');
    }
    if (kind !== 'kit' && hasOneShotUploads(req.files)) {
      throw httpError(400, 'One-shot previews can only be uploaded for sample kits.');
    }
    const beatId = db.id(8);
    const files = req.files || {};
    const oneShots = [];
    if (kind === 'kit') {
      for (const definition of ONE_SHOT_SLOTS) {
        const file = files[oneShotFileField(definition.id)]?.[0];
        if (!file) continue;
        const requestedName = String(body[oneShotNameField(definition.id)] || '').trim();
        oneShots.push({
          id: definition.id,
          name: (requestedName || definition.defaultName).slice(0, 80),
          file: moveInto(beatId, file, `one-shots/${definition.id}`),
        });
      }
    }
    const beat = {
      id: beatId,
      kind,
      slug: db.uniqueSlug(body.title),
      title: String(body.title).trim().slice(0, 120),
      format: String(body.format || '').slice(0, 60),
      genre: String(body.genre || '').slice(0, 60),
      mood: String(body.mood || '').slice(0, 60),
      key: String(body.key || '').slice(0, 20),
      bpm: body.bpm ? Number(body.bpm) : null,
      duration: body.duration ? Number(body.duration) : null,
      tags: String(body.tags || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 10),
      description: String(body.description || '').slice(0, 1200),
      prices: parsePrices(body),
      mp3: moveInto(beatId, files.mp3?.[0], 'preview'),
      wav: moveInto(beatId, files.wav?.[0], 'wav'),
      stems: moveInto(beatId, files.stems?.[0], 'stems'),
      cover: moveInto(beatId, files.cover?.[0], 'cover'),
      oneShots,
      published: String(body.published || 'true') !== 'false',
      demo: String(body.demo || '') === 'true',
      exclusiveSold: false,
      plays: 0,
      sales: 0,
      createdAt: new Date().toISOString(),
    };
    const dbx = db.load();
    dbx.beats.push(beat);
    db.save();
    res.status(201).json({ beat: publicBeat(beat, { includeUnpublished: true }) });
  } catch (err) {
    cleanupTmp(req.files);
    next(err);
  }
});

app.patch('/api/admin/beats/:id', requireAdmin, beatUpload, (req, res, next) => {
  try {
    const dbx = db.load();
    const beat = dbx.beats.find((b) => b.id === req.params.id);
    if (!beat) throw httpError(404, 'Beat not found');
    const body = req.body || {};
    const files = req.files || {};
    const intendedKind = body.kind && ['beat', 'kit', 'plugin'].includes(String(body.kind))
      ? String(body.kind)
      : beat.kind;

    // Reject the whole payload before mutating the cached product or moving files.
    if (intendedKind !== 'kit' && hasOneShotUploads(files)) {
      throw httpError(400, 'One-shot previews can only be uploaded for sample kits.');
    }
    if (intendedKind === 'kit') {
      for (const definition of ONE_SHOT_SLOTS) {
        const replacement = files[oneShotFileField(definition.id)]?.[0];
        const remove = String(body[oneShotRemoveField(definition.id)] || '') === 'true';
        if (replacement && remove) {
          throw httpError(400, `Choose either a replacement or removal for ${definition.id}, not both.`);
        }
      }
    }
    const prices = body.prices !== undefined || body.price_basic !== undefined ? parsePrices(body) : null;
    const title = String(body.title || '').trim();
    const slug = title && body.title !== beat.title ? db.uniqueSlug(title.slice(0, 120), beat.id) : null;

    beat.kind = intendedKind;
    if (body.format !== undefined) beat.format = String(body.format).slice(0, 60);

    if (slug) {
      beat.title = title.slice(0, 120);
      beat.slug = slug;
    }
    for (const field of ['genre', 'mood', 'key', 'description']) {
      if (body[field] !== undefined) beat[field] = String(body[field]).slice(0, field === 'description' ? 1200 : 60);
    }
    if (body.bpm !== undefined) beat.bpm = body.bpm === '' ? null : Number(body.bpm);
    if (body.duration !== undefined && body.duration !== '') beat.duration = Number(body.duration);
    if (body.tags !== undefined) {
      beat.tags = String(body.tags).split(',').map((t) => t.trim()).filter(Boolean).slice(0, 10);
    }
    if (prices) beat.prices = prices;
    if (body.published !== undefined) beat.published = String(body.published) !== 'false';
    if (body.exclusiveSold !== undefined) beat.exclusiveSold = String(body.exclusiveSold) === 'true';

    for (const [field, kind] of [['mp3', 'preview'], ['wav', 'wav'], ['stems', 'stems'], ['cover', 'cover']]) {
      const f = files[field]?.[0];
      if (!f) continue;
      if (beat[field]) {
        try {
          const old = path.join(UPLOAD_DIR, beat[field]);
          if (fs.existsSync(old)) fs.unlinkSync(old);
        } catch (_) {}
      }
      beat[field] = moveInto(beat.id, f, kind);
    }

    if (beat.kind === 'kit') {
      const oneShots = (Array.isArray(beat.oneShots) ? beat.oneShots : []).map(storedOneShot).filter(Boolean);
      for (const definition of ONE_SHOT_SLOTS) {
        const file = files[oneShotFileField(definition.id)]?.[0];
        const index = oneShots.findIndex((shot) => shot.id === definition.id);
        const remove = String(body[oneShotRemoveField(definition.id)] || '') === 'true';
        const requestedName = body[oneShotNameField(definition.id)];
        if (file) {
          if (index >= 0) removeOneShotFile(oneShots[index].file);
          const replacement = {
            id: definition.id,
            name: String(requestedName || oneShots[index]?.name || definition.defaultName).trim().slice(0, 80) || definition.defaultName,
            file: moveInto(beat.id, file, `one-shots/${definition.id}`),
          };
          if (index >= 0) oneShots[index] = replacement;
          else oneShots.push(replacement);
        } else if (index >= 0 && remove) {
          removeOneShotFile(oneShots[index].file);
          oneShots.splice(index, 1);
        } else if (index >= 0 && requestedName !== undefined) {
          oneShots[index].name = String(requestedName).trim().slice(0, 80) || definition.defaultName;
        }
      }
      beat.oneShots = oneShots;
    }
    db.save();
    res.json({ beat: publicBeat(beat, { includeUnpublished: true }) });
  } catch (err) {
    cleanupTmp(req.files);
    next(err);
  }
});

app.post('/api/admin/beats/:id/unpublish', requireAdmin, (req, res) => {
  const dbx = db.load();
  const beat = dbx.beats.find((b) => b.id === req.params.id);
  if (!beat) return res.status(404).json({ error: 'Beat not found' });
  beat.published = false;
  db.save();
  res.json({ beat: publicBeat(beat, { includeUnpublished: true }) });
});

app.post('/api/admin/beats/:id/publish', requireAdmin, (req, res) => {
  const dbx = db.load();
  const beat = dbx.beats.find((b) => b.id === req.params.id);
  if (!beat) return res.status(404).json({ error: 'Beat not found' });
  beat.published = true;
  db.save();
  res.json({ beat: publicBeat(beat, { includeUnpublished: true }) });
});

app.delete('/api/admin/beats/:id', requireAdmin, (req, res) => {
  const dbx = db.load();
  const idx = dbx.beats.findIndex((b) => b.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: 'Beat not found' });
  const [beat] = dbx.beats.splice(idx, 1);
  removeBeatFiles(beat);
  db.save();
  res.json({ ok: true });
});

app.get('/api/admin/orders', requireAdmin, (req, res) => {
  const dbx = db.load();
  res.json({
    orders: [...dbx.orders].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),
  });
});

app.post('/api/admin/orders/:id/mark-paid', requireAdmin, (req, res) => {
  const dbx = db.load();
  const order = dbx.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  fulfill(order, { providerRef: order.providerRef || 'manual', note: 'Marked paid manually in the admin panel.' }, { allowReview: true });
  res.json({ order });
});

app.post('/api/admin/orders/:id/refund', requireAdmin, (req, res) => {
  const dbx = db.load();
  const order = dbx.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  order.status = 'refunded';
  order.refundedAt = new Date().toISOString();
  db.save();
  res.json({ order });
});

function parsePrices(body) {
  const out = {};
  const keys = [...licenses.TIERS.map((t) => t.key), 'single'];
  for (const key of keys) {
    const candidates = [body[`price_${key}`], body?.prices?.[key]];
    for (const c of candidates) {
      if (c === undefined || c === null || c === '') continue;
      const n = Number(c);
      if (Number.isFinite(n) && n >= 0) out[key] = Math.round(n * 100) / 100;
    }
  }
  return out;
}

app.post('/api/admin/demo/clear', requireAdmin, (req, res) => {
  const dbx = db.load();
  const removed = dbx.beats.filter((b) => b.demo);
  dbx.beats = dbx.beats.filter((b) => !b.demo);
  removed.forEach(removeBeatFiles);
  db.save();
  res.json({ removed: removed.length });
});

/* ------------------------------------------------------------------ */
/* pages                                                              */
/* ------------------------------------------------------------------ */

app.get('/admin', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin.html')));
app.get('/checkout', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'checkout.html')));
app.get('/order/:id', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'order.html')));
app.get('/licensing', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'licensing.html')));
app.get('/kits', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'kits.html')));
app.get('/plugins', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'plugins.html')));
app.get('/about', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'about.html')));
app.get('/player', (req, res) => {
  // The room lives embedded on the homepage now; standalone visits go back to the store.
  if (req.query.embed === '1') return res.sendFile(path.join(PUBLIC_DIR, 'player-embed.html'));
  return res.redirect(301, '/');
});

/* errors */
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large (1 GB max per file).' : err.message;
    return res.status(400).json({ error: msg });
  }
  const status = err.status || 500;
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({ error: err.message || 'Something went wrong.' });
});

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => {
  const cfg = storeConfig();
  console.log(`\n  ${cfg.name} store  →  http://localhost:${PORT}`);
  console.log(`  Admin panel     →  http://localhost:${PORT}/admin`);
  console.log(
    `  Payments        →  PayPal: ${cfg.providers.paypal ? 'on (' + cfg.paypalMode + ')' : 'off'} · Card/Stripe: ${
      cfg.providers.stripe ? 'on' : 'off'
    }${cfg.providers.demo ? ' · preview/demo checkout active' : ''}`
  );
  if (!process.env.ADMIN_PASSWORD) {
    console.log(`  Admin password  →  "${STORE.adminPassword}" (set ADMIN_PASSWORD in .env to change)`);
  }
  console.log('');
});

// Optional opt-in prewarm; on-demand encoding is the default so startup CPU
// never competes with storefront or checkout requests.
if (process.env.MEDIA_PREWARM === '1') {
  setTimeout(() => {
    const beats = db.load().beats.filter((beat) => beat.published && beat.mp3);
    (async () => {
      for (const beat of beats) {
        try {
          await mediaOptimizer.preview(beat.id, beat.mp3);
        } catch (err) {
          console.warn(`[media] preview prewarm failed for ${beat.id}: ${err.message}`);
        }
      }
    })();
  }, 1500);
}
