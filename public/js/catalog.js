/* SAFRON BEATS — kits & plugins shop */

(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const CART_KEY = 'sb_cart_v1';
  const KIND = document.body.dataset.shop === 'plugin' ? 'plugin' : 'kit';
  const NOUN = KIND === 'plugin' ? 'Plugin' : 'Sample kit';
  const ART_PALETTE = [
    ['#d9c8a4', '#2a2118'],
    ['#c2b8a3', '#221d17'],
    ['#b9a78c', '#241c14'],
    ['#a8b09a', '#1e241c'],
    ['#c9a37e', '#2a1d13'],
    ['#9fa6ad', '#1b2026'],
    ['#cbbd9a', '#262017'],
    ['#b8a1a0', '#261b1c'],
  ];

  const PLAY_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4l13 8-13 8z"/></svg>';
  const PAUSE_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4h4v16H7zM13 4h4v16h-4z"/></svg>';

  let CONFIG = null;
  let ITEMS = [];
  const audio = new Audio();
  const oneShotAudio = new Audio();
  let playingId = null;
  let playingOneShot = null;
  let oneShotGeneration = 0;
  audio.preload = 'none';
  oneShotAudio.preload = 'none';
  oneShotAudio.id = 'oneShotAudio';
  oneShotAudio.hidden = true;
  oneShotAudio.setAttribute('aria-hidden', 'true');
  document.body.appendChild(oneShotAudio);
  audio.addEventListener('playing', () => { if (playingId) SBMedia.recordPlay(playingId); });
  oneShotAudio.addEventListener('playing', () => {
    if (playingOneShot) SBMedia.recordPlay(playingOneShot.kitId);
    syncOneShots();
  });
  oneShotAudio.addEventListener('pause', syncOneShots);
  oneShotAudio.addEventListener('ended', () => {
    if (!oneShotAudio.ended) return;
    oneShotGeneration += 1;
    playingOneShot = null;
    syncOneShots();
  });

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function money(n) {
    const cur = CONFIG?.currency || 'USD';
    try {
      return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur }).format(Number(n || 0));
    } catch {
      return '$' + Number(n || 0).toFixed(2);
    }
  }
  function hash(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
    return h;
  }
  function artHTML(item) {
    if (item.cover) return SBMedia.coverPicture(item, `${item.title} cover art`);
    const [bg, ink] = ART_PALETTE[hash(item.id || item.title) % ART_PALETTE.length];
    return `<div class="art-type" style="--art-bg:${bg};color:${ink}">${esc(item.title)}<small>SAFRON BEATS</small></div>`;
  }
  function toast(msg, bad) {
    const el = document.createElement('div');
    el.className = 'toast' + (bad ? ' bad' : '');
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }

  /* ---------- cart ---------- */

  function readCart() {
    try {
      const c = JSON.parse(localStorage.getItem(CART_KEY) || '[]');
      return Array.isArray(c) ? c : [];
    } catch {
      return [];
    }
  }
  function writeCart(items) {
    localStorage.setItem(CART_KEY, JSON.stringify(items));
    renderCount();
  }
  function renderCount() {
    const n = readCart().length;
    const el = $('#cartCount');
    if (!el) return;
    el.textContent = n;
    el.dataset.empty = n === 0 ? 'true' : 'false';
  }
  function addToCart(item) {
    const cart = readCart();
    if (cart.some((i) => i.beatId === item.id)) {
      toast('Already in your cart');
      openCart();
      return;
    }
    cart.push({
      beatId: item.id,
      slug: item.slug,
      title: item.title,
      kind: KIND,
      tier: 'single',
      tierName: NOUN,
      amount: item.price,
      cover: item.cover || null,
      coverOptimize: item.coverOptimize !== false,
    });
    writeCart(cart);
    toast('Added — ' + item.title);
    openCart();
  }
  function renderCart() {
    const cart = readCart();
    const body = $('#cartBody');
    if (!body) return;
    if (!cart.length) {
      body.innerHTML = `<div style="padding:56px 8px;text-align:center">
        <p style="color:var(--muted);font-size:13px;margin:0 0 16px">Nothing here yet.</p>
        <a class="btn small" href="/" >Browse beats</a></div>`;
    } else {
      body.innerHTML = cart
        .map(
          (i, idx) => `<div class="cart-line">
          <div class="cart-line-art">${
            i.cover
              ? SBMedia.coverPicture(i, '', { widths: [128, 256], sizes: '54px', width: 108 })
              : `<div class="art-type compact" style="--art-bg:#d9c8a4;color:#2a2118"><span class="art-mono">${esc(
                  i.title.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join(' ')
                )}</span></div>`
          }</div>
          <div>
            <div class="cart-line-title">${esc(i.title)}</div>
            <div class="cart-line-sub">${esc(i.tierName)}</div>
            <button class="link-x" data-remove="${idx}" style="margin-top:5px">Remove</button>
          </div>
          <div class="cart-line-price">${money(i.amount)}</div>
        </div>`
        )
        .join('');
      $$('[data-remove]', body).forEach((btn) =>
        btn.addEventListener('click', () => {
          const c = readCart();
          c.splice(Number(btn.dataset.remove), 1);
          writeCart(c);
          renderCart();
        })
      );
    }
    const total = cart.reduce((s, i) => s + Number(i.amount || 0), 0);
    const t = $('#cartTotal');
    if (t) t.textContent = money(total);
  }
  function openCart() {
    renderCart();
    $('#cartDrawer')?.classList.add('open');
    $('#cartDrawer')?.setAttribute('aria-hidden', 'false');
    $('#scrim')?.classList.add('open');
  }
  function closeCart() {
    $('#cartDrawer')?.classList.remove('open');
    $('#cartDrawer')?.setAttribute('aria-hidden', 'true');
    $('#scrim')?.classList.remove('open');
  }

  /* ---------- render ---------- */

  function oneShotPanel(item, shots) {
    const groups = (CONFIG?.oneShotGroups || []).map((group) => {
      const groupShots = shots.filter((shot) => shot.group === group.key).sort((a, b) => a.slot - b.slot);
      if (!groupShots.length) return '';
      return `<section class="one-shot-group" data-one-shot-group="${esc(group.key)}">
        <h4>${esc(group.label)} <span>${groupShots.length}/${group.count}</span></h4>
        <div class="one-shot-grid">${groupShots.map((shot) => `<div class="one-shot-item">
          <button type="button" class="one-shot-play" data-one-shot="${esc(shot.id)}" data-kit-id="${esc(item.id)}" data-name="${esc(shot.name)}" aria-label="Play ${esc(shot.name)}" aria-pressed="false">${PLAY_ICON}</button>
          <span class="one-shot-name">${esc(shot.name)}</span>
        </div>`).join('')}</div>
      </section>`;
    }).join('');
    return groups ? `<div class="one-shot-panel" id="one-shots-${esc(item.id)}" hidden>${groups}</div>` : '';
  }

  function card(item) {
    const meta = [item.format, item.kind === 'plugin' ? 'Instant download' : 'ZIP / RAR'].filter(Boolean);
    const shots = KIND === 'kit' && Array.isArray(item.oneShots) ? item.oneShots : [];
    return `<article class="beat" data-id="${esc(item.id)}">
      <div class="beat-art" ${item.preview ? `data-play="${esc(item.id)}" role="button" tabindex="0" aria-label="Preview ${esc(item.title)}"` : ''}>
        ${artHTML(item)}
        ${item.preview ? `<button class="play-fab" tabindex="-1" aria-label="Preview ${esc(item.title)}">${PLAY_ICON}</button>` : ''}
      </div>
      <div class="beat-info">
        <div class="beat-title-row">
          <h3 class="beat-title">${esc(item.title)}</h3>
          <div class="beat-price"><b>${money(item.price)}</b></div>
        </div>
        <div class="beat-meta">${meta.map((m) => `<span>${esc(m)}</span>`).join('')}</div>
        <div class="beat-actions">
          <button class="btn small solid" data-add="${esc(item.id)}">Add to cart</button>
          ${item.preview ? `<button class="btn small ghost" data-play="${esc(item.id)}">Preview</button>` : ''}
        </div>
      </div>
      ${shots.length ? `<button type="button" class="btn small ghost one-shot-toggle" data-expand="${esc(item.id)}" data-count="${shots.length}" aria-expanded="false" aria-controls="one-shots-${esc(item.id)}">Hear one-shots (${shots.length})</button>${oneShotPanel(item, shots)}` : ''}
    </article>`;
  }

  function render() {
    const grid = $('#shopGrid');
    grid.innerHTML = ITEMS.map(card).join('');
    $('#shopCount').textContent = `${ITEMS.length} ${ITEMS.length === 1 ? (KIND === 'plugin' ? 'plugin' : 'kit') : KIND === 'plugin' ? 'plugins' : 'kits'}`;
    $('#shopEmpty').hidden = ITEMS.length > 0;

    $$('[data-add]', grid).forEach((btn) =>
      btn.addEventListener('click', () => {
        const item = ITEMS.find((i) => i.id === btn.dataset.add);
        if (item) addToCart(item);
      })
    );
    $$('[data-play]', grid).forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        preview(el.dataset.play);
      });
    });
    $$('[data-expand]', grid).forEach((btn) => {
      btn.addEventListener('click', () => {
        const panel = document.getElementById(btn.getAttribute('aria-controls'));
        if (!panel) return;
        const expanded = btn.getAttribute('aria-expanded') === 'true';
        btn.setAttribute('aria-expanded', String(!expanded));
        btn.textContent = expanded ? `Hear one-shots (${btn.dataset.count})` : 'Hide one-shots';
        panel.hidden = expanded;
        if (expanded) stopOneShot(btn.dataset.expand);
      });
    });
    $$('[data-one-shot]', grid).forEach((btn) => {
      btn.addEventListener('click', () => playOneShot(btn.dataset.kitId, btn.dataset.oneShot));
    });
  }

  function stopOneShot(kitId) {
    if (kitId && playingOneShot?.kitId !== kitId) return;
    oneShotGeneration += 1;
    oneShotAudio.pause();
    playingOneShot = null;
    syncOneShots();
  }

  function preview(id) {
    const item = ITEMS.find((i) => i.id === id);
    if (!item || !item.preview) return;
    stopOneShot();
    if (playingId === id && !audio.paused) {
      audio.pause();
      playingId = null;
      syncPlaying();
      return;
    }
    playingId = id;
    audio.src = item.preview;
    audio.play().then(syncPlaying).catch(() => toast('Tap to play'));
    audio.onended = () => {
      playingId = null;
      syncPlaying();
    };
    syncPlaying();
  }

  function settleOneShotPlayback(selection, generation) {
    oneShotAudio.play().then(() => {
      if (generation === oneShotGeneration) syncOneShots();
    }).catch(() => {
      if (generation !== oneShotGeneration || playingOneShot !== selection) return;
      playingOneShot = null;
      syncOneShots();
      toast('Could not play this preview', true);
    });
  }

  function playOneShot(kitId, shotId) {
    const item = ITEMS.find((entry) => entry.id === kitId);
    const shot = item?.oneShots?.find((entry) => entry.id === shotId);
    if (!shot) return;
    const current = playingOneShot?.kitId === kitId && playingOneShot?.shotId === shotId;
    if (current) {
      if (!oneShotAudio.paused) {
        oneShotAudio.pause();
        syncOneShots();
        return;
      }
      const selection = playingOneShot;
      const generation = ++oneShotGeneration;
      settleOneShotPlayback(selection, generation);
      return;
    }

    audio.pause();
    playingId = null;
    syncPlaying();
    const selection = { kitId, shotId };
    const generation = ++oneShotGeneration;
    playingOneShot = selection;
    oneShotAudio.src = shot.url;
    settleOneShotPlayback(selection, generation);
    syncOneShots();
  }

  function syncOneShots() {
    $$('[data-one-shot]').forEach((btn) => {
      const current = playingOneShot?.kitId === btn.dataset.kitId && playingOneShot?.shotId === btn.dataset.oneShot;
      const on = current && !oneShotAudio.paused;
      const name = btn.dataset.name || 'preview';
      btn.classList.toggle('is-playing', on);
      btn.setAttribute('aria-pressed', String(on));
      btn.setAttribute('aria-label', `${on ? 'Pause' : current ? 'Resume' : 'Play'} ${name}`);
      btn.innerHTML = on ? PAUSE_ICON : PLAY_ICON;
    });
  }

  function syncPlaying() {
    $$('.beat').forEach((el) => {
      const on = el.dataset.id === playingId && !audio.paused;
      el.classList.toggle('is-playing', on);
      const fab = $('.play-fab', el);
      if (fab) fab.innerHTML = on ? PAUSE_ICON : PLAY_ICON;
    });
  }

  /* ---------- boot ---------- */

  $('#cartOpen')?.addEventListener('click', openCart);
  $('#cartClose')?.addEventListener('click', closeCart);
  $('#scrim')?.addEventListener('click', closeCart);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeCart();
  });

  async function boot() {
    $('#year').textContent = new Date().getFullYear();
    renderCount();
    try {
      const [cfgRes, listRes] = await Promise.all([fetch('/api/config'), fetch(`/api/beats?kind=${KIND}`)]);
      CONFIG = await cfgRes.json();
      const data = await listRes.json();
      ITEMS = data.beats || [];
      render();
      renderCart();
    } catch (err) {
      console.error(err);
      toast('Could not load the shop', true);
    }
  }

  boot();
})();
