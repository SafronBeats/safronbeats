/* Accessible mobile navigation enhancement for the shared storefront header. */
(() => {
  function initMobileNav() {
    const header = document.querySelector('.topbar');
    const desktopNav = header?.querySelector('.nav');
    const actions = header?.querySelector('.topbar-right');
    if (!header || !desktopNav || !actions || header.querySelector('.mobile-nav')) return;

    const details = document.createElement('details');
    details.className = 'mobile-nav';

    const toggle = document.createElement('summary');
    toggle.className = 'nav-toggle';
    toggle.setAttribute('aria-label', 'Open menu');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', 'mobileNavPanel');
    toggle.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';

    const panel = document.createElement('nav');
    panel.id = 'mobileNavPanel';
    panel.className = 'mobile-nav-panel';
    panel.setAttribute('aria-label', 'Mobile');
    Array.from(desktopNav.children).forEach((link) => panel.appendChild(link.cloneNode(true)));

    details.append(toggle, panel);
    actions.appendChild(details);
    document.documentElement.classList.add('mobile-nav-ready');

    const syncState = () => {
      toggle.setAttribute('aria-expanded', String(details.open));
      toggle.setAttribute('aria-label', details.open ? 'Close menu' : 'Open menu');
    };
    details.addEventListener('toggle', syncState);
    panel.addEventListener('click', (event) => {
      if (event.target.closest('a')) details.open = false;
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && details.open) {
        details.open = false;
        toggle.focus();
      }
    });
    document.addEventListener('click', (event) => {
      if (details.open && !details.contains(event.target)) details.open = false;
    });
    window.addEventListener('resize', () => {
      if (window.innerWidth > 860 && details.open) details.open = false;
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initMobileNav, { once: true });
  } else {
    initMobileNav();
  }
})();
