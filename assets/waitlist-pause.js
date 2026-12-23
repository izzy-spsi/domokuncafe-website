/**
 * Temporary online waitlist pause for Tuesday, Dec 22, 2026 (America/Los_Angeles).
 *
 * Default HTML is a no-JS fallback: "Check waitlist availability" links to Toast.
 * That does not promise the waitlist is open tonight, and it still works after
 * midnight if JavaScript is disabled or waitlist-pause.js fails to load.
 *
 * When this script runs during the Dec 22 PT window, it switches to the
 * non-clickable "Waitlist unavailable tonight" state. At
 * 2026-12-23T00:00:00-08:00 it restores the normal Join Waitlist UI.
 *
 * Load blocking in <head> so the correct JS state is set before paint.
 */
(function () {
  var START_MS = Date.parse('2026-12-22T00:00:00-08:00');
  var END_MS = Date.parse('2026-12-23T00:00:00-08:00');
  var PAUSED = 'waitlist-paused';
  var OPEN = 'waitlist-open';
  var root = document.documentElement;
  var restoreTimer = null;

  function isPaused(now) {
    return now >= START_MS && now < END_MS;
  }

  function applyDockLabels(paused) {
    var docks = document.querySelectorAll('.rsv-dock');
    var i;
    for (i = 0; i < docks.length; i += 1) {
      docks[i].setAttribute(
        'aria-label',
        paused ? 'Reserve a table' : 'Reserve or join the waitlist'
      );
    }
  }

  function applyWaitlistMeta(paused) {
    if (!/\/waitlist\/?$/.test(location.pathname)) return;
    var description = document.querySelector('meta[name="description"]');
    var og = document.querySelector('meta[property="og:description"]');
    var twitter = document.querySelector('meta[name="twitter:description"]');
    if (paused) {
      if (description) description.setAttribute('content', 'Waitlist unavailable tonight at Domo Cafe in Buena Park.');
      if (og) og.setAttribute('content', 'Waitlist unavailable tonight at Domo Cafe.');
      if (twitter) twitter.setAttribute('content', 'Waitlist unavailable tonight at Domo Cafe.');
    } else {
      if (description) description.setAttribute('content', "Join the Domo Cafe waitlist for today's line in Buena Park. A waitlist spot does not reserve a table for a future time.");
      if (og) og.setAttribute('content', "Join today's line at Domo Cafe. The waitlist does not reserve a table for a future time.");
      if (twitter) twitter.setAttribute('content', "Join today's line at Domo Cafe. The waitlist does not hold a future table.");
    }
  }

  function apply() {
    var paused = isPaused(Date.now());
    root.classList.remove(PAUSED);
    root.classList.remove(OPEN);
    root.classList.add(paused ? PAUSED : OPEN);
    if (document.body) {
      applyDockLabels(paused);
      applyWaitlistMeta(paused);
    }
    return paused;
  }

  function schedule() {
    var now = Date.now();
    var next = null;
    if (now < START_MS) next = START_MS;
    else if (now < END_MS) next = END_MS;
    if (restoreTimer) {
      window.clearTimeout(restoreTimer);
      restoreTimer = null;
    }
    if (next == null) return;
    restoreTimer = window.setTimeout(function () {
      apply();
      schedule();
    }, Math.max(0, next - Date.now()) + 25);
  }

  apply();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      apply();
      schedule();
    });
  } else {
    schedule();
  }
})();
