/* Shared responsive-cover and actual-play helpers. */
(() => {
  const countedPlays = new Set();
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const urlOf = (item) => typeof item === 'string' ? item : item && item.cover;
  // New API/cart objects carry an explicit flag. Older carts without it keep the
  // original-image fallback rather than risking an animated-GIF/WebP mismatch.
  const canOptimize = (item) => typeof item === 'string'
    ? !/\.gif(?:$|\?)/i.test(item)
    : !!item && item.coverOptimize === true;

  function localUrl(url) {
    const parsed = new URL(url, location.href);
    return parsed.origin === location.origin ? parsed.pathname + parsed.search : parsed.href;
  }

  function coverUrl(item, width) {
    const url = urlOf(item);
    if (!url || !canOptimize(item)) return url || '';
    const parsed = new URL(url, location.href);
    parsed.searchParams.set('width', String(width));
    parsed.searchParams.set('format', 'webp');
    return localUrl(parsed.href);
  }

  function coverSrcset(item, widths) {
    if (!urlOf(item) || !canOptimize(item)) return '';
    return [...new Set(widths)].map((width) => `${coverUrl(item, width)} ${width}w`).join(', ');
  }

  function coverPicture(item, alt, options = {}) {
    const url = urlOf(item);
    if (!url) return '';
    const widths = options.widths || [480, 768, 1024, 1400];
    const sizes = options.sizes || '(max-width: 560px) calc(100vw - 60px), (max-width: 1100px) calc(50vw - 60px), 420px';
    const loading = options.loading || 'lazy';
    const width = options.width || 1200;
    const height = options.height || width;
    const fetchPriority = options.fetchPriority ? ` fetchpriority="${esc(options.fetchPriority)}"` : '';
    const className = options.className ? ` ${options.className}` : '';
    const image = `<img src="${esc(url)}" alt="${esc(alt)}" width="${Number(width)}" height="${Number(height)}" loading="${esc(loading)}" decoding="async"${fetchPriority}>`;
    if (!canOptimize(item)) return image;
    const srcset = coverSrcset(item, widths);
    return `<picture class="sb-cover${esc(className)}"><source type="image/webp" srcset="${esc(srcset)}" sizes="${esc(sizes)}">${image}</picture>`;
  }

  function recordPlay(beatId) {
    if (!beatId || countedPlays.has(String(beatId))) return;
    countedPlays.add(String(beatId));
    fetch(`/api/beats/${encodeURIComponent(beatId)}/play`, { method: 'POST', credentials: 'same-origin', keepalive: true }).catch(() => {
      countedPlays.delete(String(beatId));
    });
  }

  window.SBMedia = { coverUrl, coverSrcset, coverPicture, recordPlay };
})();
