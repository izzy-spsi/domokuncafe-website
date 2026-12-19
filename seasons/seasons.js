/**
 * Domo Cafe seasonal themes.
 *
 * Load synchronously at the end of <head> (after the page's own <style>):
 *   <script src="seasons/seasons.js"></script>
 * and add an empty slot where seasonal sections render:
 *   <div id="season-slot"></div>
 *
 * Picks at most one theme from THEMES using today's date in
 * America/Los_Angeles, sets <html data-theme="...">, and loads that theme's
 * CSS/JS. Outside every window the page is untouched (data-theme="normal").
 *
 * Preview overrides (sticky for the browser tab via sessionStorage):
 *   ?theme=domoween   force Domoween on
 *   ?theme=normal     force the regular site
 *   ?theme=auto       clear the override and follow the calendar again
 *   ?themeDate=2026-11-01   pretend "today" is this LA date (not sticky; QA only)
 *   &clean=1          guest look while previewing: no preview bar, no PLACEHOLDER
 *                     stickers (sticky; ?clean=0 or ?theme=auto turns it off)
 * See seasons/README.md.
 */
(function () {
  var TIME_ZONE = 'America/Los_Angeles';
  var BASE = '/seasons/';

  // Start/end are inclusive calendar days in America/Los_Angeles.
  // To add a season, append an entry and create seasons/<id>/ with the same files.
  var THEMES = [
    {
      id: 'domoween',
      label: 'Domoween',
      start: '2026-10-01',
      end: '2026-11-01',            // Halloween weekend: celebrated through Sunday Nov 1; normal site from Mon Nov 2
      halloween: '2026-10-31',      // countdown target
      themeColor: '#1B1030',
      fonts: 'https://fonts.googleapis.com/css2?family=Chewy&display=swap',
      css: ['domoween/domoween.css'],
      js: ['/events/events-data.js', '/events/events.js', 'domoween/data.js', 'domoween/domoween.js'],
      critical:
        'html[data-theme="domoween"] body{background:#1B1030;color:#F6EEFF}' +
        'html[data-theme="domoween"] .hero{display:none}' +
        'html[data-theme="domoween"] #season-slot{min-height:640px}'
    }
    // Example for later (not built yet):
    // { id: 'harvest', label: 'Fall / Thanksgiving', start: '2026-11-01', end: '2026-11-30',
    //   themeColor: '#5A2E12', css: ['harvest/harvest.css'], js: ['harvest/data.js', 'harvest/harvest.js'] }
  ];

  var STORAGE_KEY = 'domo-theme-override';
  var CLEAN_KEY = 'domo-theme-clean';
  var root = document.documentElement;
  var params;
  try { params = new URLSearchParams(location.search); } catch (e) { params = { get: function () { return null; } }; }

  function laToday() {
    try {
      var parts = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
      var map = {};
      parts.forEach(function (p) { map[p.type] = p.value; });
      return map.year + '-' + map.month + '-' + map.day;
    } catch (e) {
      // Very old browsers: approximate LA as UTC-8 year-round.
      return new Date(Date.now() - 8 * 3600e3).toISOString().slice(0, 10);
    }
  }

  function isDateString(value) { return /^\d{4}-\d{2}-\d{2}$/.test(value || ''); }

  function findTheme(id) {
    for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return THEMES[i];
    return null;
  }

  function storage(action, value, key) {
    key = key || STORAGE_KEY;
    try {
      if (action === 'get') return sessionStorage.getItem(key);
      if (action === 'set') sessionStorage.setItem(key, value);
      if (action === 'clear') sessionStorage.removeItem(key);
    } catch (e) {}
    return null;
  }

  var requested = (params.get('theme') || '').toLowerCase();
  var cleanParam = params.get('clean');
  if (requested === 'auto' || cleanParam === '0') storage('clear', null, CLEAN_KEY);
  else if (cleanParam === '1') storage('set', '1', CLEAN_KEY);
  var clean = cleanParam === '1' || (cleanParam !== '0' && requested !== 'auto' && storage('get', null, CLEAN_KEY) === '1');

  if (requested === 'auto') storage('clear');
  else if (requested === 'normal' || findTheme(requested)) storage('set', requested);

  var override = storage('get');
  if (!override && (requested === 'normal' || findTheme(requested))) override = requested;

  var simulatedDate = params.get('themeDate');
  var today = isDateString(simulatedDate) ? simulatedDate : laToday();

  var scheduled = null;
  for (var i = 0; i < THEMES.length; i++) {
    if (today >= THEMES[i].start && today <= THEMES[i].end) { scheduled = THEMES[i]; break; }
  }

  var active = override === 'normal' ? null : (findTheme(override) || scheduled);
  var id = active ? active.id : 'normal';
  root.setAttribute('data-theme', id);

  window.DomoSeasons = {
    themes: THEMES,
    active: active,
    scheduled: scheduled,
    today: today,
    timeZone: TIME_ZONE,
    preview: (!!override || isDateString(simulatedDate)) && !clean,
    clean: clean,
    base: BASE,
    /** UTC milliseconds for 00:00 on an America/Los_Angeles calendar day. */
    laMidnight: function (dateString) {
      var p = dateString.split('-').map(Number);
      var fmt;
      try { fmt = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' }); } catch (e) { fmt = null; }
      for (var offset = 7; offset <= 8; offset++) {
        var t = Date.UTC(p[0], p[1] - 1, p[2], offset);
        if (!fmt) return Date.UTC(p[0], p[1] - 1, p[2], 8);
        var s = fmt.format(new Date(t));
        if (s.indexOf(dateString.slice(5, 7) + '/' + dateString.slice(8, 10)) === 0 && /\b(00|24)$/.test(s)) return t;
      }
      return Date.UTC(p[0], p[1] - 1, p[2], 8);
    }
  };

  if (active) {
    var head = document.head;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta && active.themeColor) meta.setAttribute('content', active.themeColor);
    if (active.critical) {
      var style = document.createElement('style');
      style.textContent = active.critical;
      head.appendChild(style);
    }
    if (active.fonts) {
      var font = document.createElement('link');
      font.rel = 'stylesheet';
      font.href = active.fonts;
      head.appendChild(font);
    }
    (active.css || []).forEach(function (href) {
      var link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href.charAt(0) === '/' ? href : BASE + href;
      link.setAttribute('blocking', 'render');
      head.appendChild(link);
    });
    (active.js || []).forEach(function (src) {
      var script = document.createElement('script');
      script.src = src.charAt(0) === '/' ? src : BASE + src;
      script.async = false;
      head.appendChild(script);
    });
  }

  if (window.DomoSeasons.preview) {
    document.addEventListener('DOMContentLoaded', function () {
      var bar = document.createElement('div');
      bar.setAttribute('role', 'region');
      bar.setAttribute('aria-label', 'Theme preview controls');
      bar.setAttribute('data-nosnippet', '');
      // In normal flow above the header so it never covers page content or artwork.
      bar.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;padding:7px 12px;background:#111;color:#fff;font:600 12px/1.3 system-ui,sans-serif';
      var label = document.createElement('span');
      label.textContent = 'Preview: ' + (active ? active.label : 'Normal') + (isDateString(simulatedDate) ? ' (as of ' + simulatedDate + ')' : '');
      bar.appendChild(label);
      [['auto', 'Auto (calendar)'], ['normal', 'Normal']].concat(THEMES.map(function (t) { return [t.id, t.label]; })).forEach(function (opt) {
        var a = document.createElement('a');
        a.href = '?theme=' + opt[0];
        a.textContent = opt[1];
        a.style.cssText = 'color:#111;background:' + ((override || 'auto') === opt[0] ? '#FFB347' : '#eee') + ';padding:3px 8px;border-radius:999px;text-decoration:none';
        bar.appendChild(a);
      });
      document.body.insertBefore(bar, document.body.firstChild);
    });
  }
})();

/**
 * Festive Layer season toggle shared by guest pages.
 * Default: christmas, except December 22, 2026 Pacific when birthday turns on,
 * then christmas again on December 23–25. Override with ?season=birthday|christmas|winter|off.
 */
(function () {
  var TIME_ZONE = 'America/Los_Angeles';
  var allowed = { birthday: true, christmas: true, winter: true, off: true };

  function laToday() {
    try {
      var parts = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
      var map = {};
      parts.forEach(function (p) { map[p.type] = p.value; });
      return map.year + '-' + map.month + '-' + map.day;
    } catch (e) {
      return new Date(Date.now() - 8 * 3600e3).toISOString().slice(0, 10);
    }
  }

  function scheduledSeason() {
    return laToday() === '2026-12-22' ? 'birthday' : 'christmas';
  }

  var season = scheduledSeason();
  try {
    var requested = (new URLSearchParams(location.search).get('season') || '').toLowerCase();
    if (allowed[requested]) season = requested;
  } catch (e) {}
  document.documentElement.setAttribute('data-season', season);

  function lightsSvg() {
    return '<svg class="holiday-lights__svg" viewBox="0 0 1200 52" preserveAspectRatio="none" aria-hidden="true" focusable="false">' +
      '<path class="holiday-lights__wire" d="M 0.0 8.0 L 50.0 30.0 L 100.0 8.0 L 150.0 30.0 L 200.0 8.0 L 250.0 30.0 L 300.0 8.0 L 350.0 30.0 L 400.0 8.0 L 450.0 30.0 L 500.0 8.0 L 550.0 30.0 L 600.0 8.0 L 650.0 30.0 L 700.0 8.0 L 750.0 30.0 L 800.0 8.0 L 850.0 30.0 L 900.0 8.0 L 950.0 30.0 L 1000.0 8.0 L 1050.0 30.0 L 1100.0 8.0 L 1150.0 30.0 L 1200.0 8.0" fill="none" stroke="#1F4D3A" stroke-width="2.2" stroke-linecap="round"/>' +
      bulb(50, '#FFD166', 0) + bulb(150, '#E63946', 0.35) + bulb(250, '#2A9D8F', 0.7) + bulb(350, '#F4A261', 1.05) +
      bulb(450, '#FFF8E7', 1.4) + bulb(550, '#FFD166', 0) + bulb(650, '#E63946', 0.35) + bulb(750, '#2A9D8F', 0.7) +
      bulb(850, '#F4A261', 1.05) + bulb(950, '#FFF8E7', 1.4) + bulb(1050, '#FFD166', 0) + bulb(1150, '#E63946', 0.35) +
      '</svg>';
  }
  function bulb(x, color, delay) {
    return '<g class="holiday-lights__bulb" style="animation-delay:' + delay + 's"><circle cx="' + x + '" cy="37" r="9" fill="' + color + '" opacity=".28"/><ellipse cx="' + x + '" cy="37" rx="4.4" ry="6.2" fill="' + color + '"/></g>';
  }

  function buntingSvg() {
    var colors = ['#CC2222', '#F5EDD8', '#E6B84C', '#4EA8DE'];
    var flags = '';
    for (var i = 0; i < 16; i++) {
      var x = 20 + i * 74;
      flags += '<polygon points="' + x + ',10 ' + (x + 28) + ',10 ' + (x + 14) + ',42" fill="' + colors[i % 4] + '"/>';
    }
    return '<svg viewBox="0 0 1200 52" preserveAspectRatio="none" aria-hidden="true" focusable="false">' +
      '<path d="M0 10 Q 300 28 600 10 T 1200 10" fill="none" stroke="#8B4513" stroke-width="2.2"/>' +
      flags + '</svg>';
  }

  function balloonsHtml() {
    function balloon(cls, fill) {
      return '<span class="bday-balloon ' + cls + '"><svg viewBox="0 0 32 48" aria-hidden="true"><ellipse cx="16" cy="16" rx="12" ry="15" fill="' + fill + '"/><path d="M16 31 L16 46" stroke="#8B4513" stroke-width="1.4"/><polygon points="13,31 19,31 16,35" fill="' + fill + '"/></svg></span>';
    }
    return balloon('bday-balloon--1', '#CC2222') + balloon('bday-balloon--2', '#E6B84C') +
      balloon('bday-balloon--3', '#4EA8DE') + balloon('bday-balloon--4', '#F5EDD8');
  }

  function decorateBirthday() {
    if (document.documentElement.getAttribute('data-season') !== 'birthday') return;
    var hero = document.querySelector('.ev-hero, .vp-hero, .community-hero');
    if (hero && !hero.querySelector('.bday-bunting')) {
      var bunting = document.createElement('div');
      bunting.className = 'bday-bunting';
      bunting.setAttribute('aria-hidden', 'true');
      bunting.innerHTML = buntingSvg();
      hero.insertBefore(bunting, hero.firstChild);
    }
    if (hero && !hero.querySelector('.bday-balloons')) {
      var balloons = document.createElement('div');
      balloons.className = 'bday-balloons';
      balloons.setAttribute('aria-hidden', 'true');
      balloons.innerHTML = balloonsHtml();
      hero.appendChild(balloons);
    }
    var footer = document.querySelector('.site-footer, .community-foot');
    if (footer && !footer.querySelector('.bday-footer-band')) {
      var band = document.createElement('div');
      band.className = 'bday-footer-band';
      band.innerHTML = '<img src="/assets/birthday/domo-band.png" alt="Domo Band with Domo on guitar, Tashanna on sax, and Mr. Usaji on bass" width="855" height="560"><p>28 years of Domo (1998–2026). Celebrate with us at Domo Cafe.</p>';
      footer.insertBefore(band, footer.firstChild);
    }
  }

  function decorate() {
    decorateBirthday();
    if (document.documentElement.getAttribute('data-season') !== 'christmas' &&
        document.documentElement.getAttribute('data-season') !== 'winter') return;
    if (!document.querySelector('.ev-hero, .vp-hero, .community-hero')) return;

    var hero = document.querySelector('.ev-hero, .vp-hero, .community-hero');
    if (hero && !hero.querySelector('.holiday-lights')) {
      var lights = document.createElement('div');
      lights.className = 'holiday-lights';
      lights.setAttribute('aria-hidden', 'true');
      lights.innerHTML = lightsSvg();
      hero.insertBefore(lights, hero.firstChild);
    }

    var card = document.querySelector('.vp-card');
    if (card && document.documentElement.getAttribute('data-season') === 'christmas' && !card.querySelector('.holiday-lights')) {
      var cardLights = document.createElement('div');
      cardLights.className = 'holiday-lights holiday-lights--card';
      cardLights.setAttribute('aria-hidden', 'true');
      cardLights.innerHTML = lightsSvg();
      card.insertBefore(cardLights, card.firstChild);
    }

    var footer = document.querySelector('.site-footer, .community-foot');
    if (footer && document.documentElement.getAttribute('data-season') === 'christmas' && !footer.querySelector('.holiday-sleigh-track')) {
      var track = document.createElement('div');
      track.className = 'holiday-sleigh-track';
      track.setAttribute('aria-hidden', 'true');
      track.innerHTML = '<div class="holiday-sleigh-track__mover"><span class="holiday-sleigh-track__spark holiday-sleigh-track__spark--1"></span><span class="holiday-sleigh-track__spark holiday-sleigh-track__spark--2"></span><span class="holiday-sleigh-track__spark holiday-sleigh-track__spark--3"></span><img class="holiday-sleigh" src="/assets/christmas/domo-santa-sleigh.png" alt="" width="1050" height="521"></div>';
      footer.insertBefore(track, footer.firstChild);
    }

    var globe = document.querySelector('[data-snowglobe]');
    if (globe && document.documentElement.getAttribute('data-season') === 'christmas') {
      var speech = globe.querySelector('.hero-snowglobe__speech');
      var timer = null;
      globe.addEventListener('click', function () {
        var reduce = false;
        try { reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) {}
        if (timer) window.clearTimeout(timer);
        globe.classList.remove('is-shaking');
        void globe.offsetWidth;
        if (!reduce) globe.classList.add('is-shaking');
        if (speech) {
          speech.hidden = false;
          speech.classList.add('is-visible');
        }
        timer = window.setTimeout(function () {
          globe.classList.remove('is-shaking');
          if (speech) {
            speech.classList.remove('is-visible');
            speech.hidden = true;
          }
        }, 3000);
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', decorate);
  else decorate();
})();

