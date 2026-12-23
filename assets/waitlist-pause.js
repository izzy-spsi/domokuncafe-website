/**
 * Temporary online waitlist pause for Tuesday, Dec 22, 2026 (America/Los_Angeles).
 *
 * Toast has the online waitlist blocked tonight. During this window the site
 * hides Join Waitlist invitations and shows "Waitlist unavailable tonight".
 * At 2026-12-23T00:00:00-08:00 the class is removed so the normal waitlist UI
 * returns with no follow-up deploy.
 *
 * Load this blocking script in <head> so the paused class is set before paint.
 */
(function () {
  var START_MS = Date.parse('2026-12-22T00:00:00-08:00');
  var END_MS = Date.parse('2026-12-23T00:00:00-08:00');
  var CLASS_NAME = 'waitlist-paused';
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
    if (paused) root.classList.add(CLASS_NAME);
    else root.classList.remove(CLASS_NAME);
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
