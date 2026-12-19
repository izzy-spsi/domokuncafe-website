/**
 * Shop festive season toggle.
 * Default for this review: christmas. Override with ?season=christmas|winter|off.
 * After the holidays, set DEFAULT_SEASON to "off" (or "winter") in one line.
 */
(function () {
  var DEFAULT_SEASON = 'christmas';
  var allowed = { christmas: true, winter: true, off: true };
  var season = DEFAULT_SEASON;
  try {
    var requested = (new URLSearchParams(location.search).get('season') || '').toLowerCase();
    if (allowed[requested]) season = requested;
  } catch (e) {}
  document.documentElement.setAttribute('data-season', season);

  function reducedMotion() {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
  }

  function bindSnowGlobe() {
    if (document.documentElement.getAttribute('data-season') !== 'christmas') return;
    var globe = document.querySelector('[data-snowglobe]');
    if (!globe) return;
    var speech = globe.querySelector('.shop-snowglobe__speech');
    var hero = document.querySelector('.shop-festive-hero');
    var timer = null;

    globe.addEventListener('click', function () {
      if (timer) window.clearTimeout(timer);
      globe.classList.remove('is-shaking');
      if (hero) hero.classList.remove('is-snowburst');
      void globe.offsetWidth;
      if (!reducedMotion()) {
        globe.classList.add('is-shaking');
        if (hero) hero.classList.add('is-snowburst');
      }
      if (speech) {
        speech.hidden = false;
        speech.classList.add('is-visible');
      }
      timer = window.setTimeout(function () {
        globe.classList.remove('is-shaking');
        if (hero) hero.classList.remove('is-snowburst');
        if (speech) {
          speech.classList.remove('is-visible');
          speech.hidden = true;
        }
      }, 3000);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindSnowGlobe);
  } else {
    bindSnowGlobe();
  }
})();
