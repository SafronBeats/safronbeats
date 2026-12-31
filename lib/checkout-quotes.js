'use strict';

const crypto = require('crypto');

const QUOTE_TTL_MS = 15 * 60 * 1000;
const MAX_QUOTES = 256;
const MAX_QUOTE_ITEMS = 50;

function createQuoteStore({
  ttlMs = QUOTE_TTL_MS,
  maxQuotes = MAX_QUOTES,
  maxItems = MAX_QUOTE_ITEMS,
  now = () => Date.now(),
  id = () => crypto.randomBytes(12).toString('hex'),
} = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('Quote TTL must be positive.');
  if (!Number.isInteger(maxQuotes) || maxQuotes <= 0) throw new Error('Quote capacity must be positive.');
  if (!Number.isInteger(maxItems) || maxItems <= 0) throw new Error('Quote item limit must be positive.');

  const quotes = new Map();
  const expiryHeap = [];
  let sequence = 0;

  function compare(a, b) {
    return a.expiresAtMs - b.expiresAtMs || a.sequence - b.sequence;
  }

  function push(entry) {
    expiryHeap.push(entry);
    let index = expiryHeap.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (compare(expiryHeap[parent], expiryHeap[index]) <= 0) break;
      [expiryHeap[parent], expiryHeap[index]] = [expiryHeap[index], expiryHeap[parent]];
      index = parent;
    }
  }

  function pop() {
    if (!expiryHeap.length) return null;
    const root = expiryHeap[0];
    const last = expiryHeap.pop();
    if (expiryHeap.length) {
      expiryHeap[0] = last;
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < expiryHeap.length && compare(expiryHeap[left], expiryHeap[smallest]) < 0) smallest = left;
        if (right < expiryHeap.length && compare(expiryHeap[right], expiryHeap[smallest]) < 0) smallest = right;
        if (smallest === index) break;
        [expiryHeap[index], expiryHeap[smallest]] = [expiryHeap[smallest], expiryHeap[index]];
        index = smallest;
      }
    }
    return root;
  }

  function prune(timestamp) {
    while (expiryHeap.length && expiryHeap[0].expiresAtMs <= timestamp) {
      const entry = pop();
      const quote = quotes.get(entry.quoteId);
      if (quote && quote._sequence === entry.sequence) quotes.delete(entry.quoteId);
    }
  }

  function create({ items, subtotal, total, currency }) {
    if (!Array.isArray(items) || items.length > maxItems) {
      const err = new Error(`A quote can contain at most ${maxItems} items.`);
      err.status = 400;
      throw err;
    }

    const timestamp = now();
    prune(timestamp);
    while (quotes.size >= maxQuotes && expiryHeap.length) {
      const oldest = pop();
      const quote = quotes.get(oldest.quoteId);
      if (quote && quote._sequence === oldest.sequence) quotes.delete(oldest.quoteId);
    }

    let quoteId;
    do {
      quoteId = `q_${id()}`;
    } while (quotes.has(quoteId));

    const quote = {
      id: quoteId,
      items: items.map((item) => ({ ...item })),
      subtotal,
      total,
      currency,
      status: 'open',
      createdAt: new Date(timestamp).toISOString(),
      expiresAt: new Date(timestamp + ttlMs).toISOString(),
      _expiresAtMs: timestamp + ttlMs,
      _sequence: sequence++,
    };
    quotes.set(quoteId, quote);
    push({ quoteId, expiresAtMs: quote._expiresAtMs, sequence: quote._sequence });
    return quote;
  }

  function get(quoteId) {
    prune(now());
    const quote = quotes.get(quoteId);
    return quote && quote.status === 'open' ? quote : null;
  }

  function consume(quoteId) {
    prune(now());
    const quote = quotes.get(quoteId);
    if (!quote || quote.status !== 'open') return null;
    quote.status = 'consumed';
    return quote;
  }

  return { create, get, consume };
}

function publicQuote(quote) {
  return {
    quoteId: quote.id,
    currency: quote.currency,
    items: quote.items.map((item) => ({
      beatId: item.beatId,
      title: item.title,
      tier: item.tier,
      tierName: item.tierName,
      amount: item.amount,
    })),
    subtotal: quote.subtotal,
    total: quote.total,
    expiresAt: quote.expiresAt,
  };
}

module.exports = { QUOTE_TTL_MS, MAX_QUOTES, MAX_QUOTE_ITEMS, createQuoteStore, publicQuote };
