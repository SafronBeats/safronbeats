(() => {
  const hero = document.querySelector('.session-hero');
  const video = document.querySelector('[data-ambient-video]');
  if (!hero || !video) return;

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = window.matchMedia('(pointer: fine)');
  let visible = true;
  let requested = false;
  let failed = false;

  function syncPlayback() {
    const saveData = Boolean(navigator.connection && navigator.connection.saveData);
    const shouldPlay = requested && visible && !document.hidden && !reduced.matches && finePointer.matches && !saveData && !failed;
    if (shouldPlay) {
      video.preload = 'auto';
      const playback = video.play();
      if (playback && typeof playback.catch === 'function') {
        playback.catch(() => {
          failed = true;
          video.classList.remove('is-playing');
        });
      }
    } else {
      video.pause();
      video.classList.remove('is-playing');
    }
  }

  video.addEventListener('playing', () => video.classList.add('is-playing'));
  video.addEventListener('pause', () => video.classList.remove('is-playing'));
  video.addEventListener('error', () => {
    failed = true;
    video.classList.remove('is-playing');
  });

  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries) => {
      visible = entries[0].isIntersecting;
      syncPlayback();
    }, { threshold: 0.05 });
    observer.observe(hero);
  }

  const requestPlayback = () => {
    requested = true;
    syncPlayback();
  };
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(requestPlayback, { timeout: 2500 });
  } else {
    window.setTimeout(requestPlayback, 1800);
  }

  if (typeof reduced.addEventListener === 'function') reduced.addEventListener('change', syncPlayback);
  if (typeof finePointer.addEventListener === 'function') finePointer.addEventListener('change', syncPlayback);
  document.addEventListener('visibilitychange', syncPlayback);
})();
