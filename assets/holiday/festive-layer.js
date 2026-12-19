/**
 * Festive Layer season toggle for the Domo Cafe homepage.
 * Default: christmas, except December 22, 2026 Pacific when birthday turns on,
 * then christmas again on December 23–25. Override with ?season=birthday|christmas|winter|off.
 */
(function () {
  var TIME_ZONE = 'America/Los_Angeles';
  var allowed = { birthday: true, christmas: true, winter: true, off: true };

  function laParts(date) {
    var parts = {};
    try {
      new Intl.DateTimeFormat('en-US', {
        timeZone: TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).formatToParts(date || new Date()).forEach(function (p) { parts[p.type] = p.value; });
    } catch (e) {
      var d = new Date((date || new Date()).getTime() - 8 * 3600e3);
      parts = {
        year: String(d.getUTCFullYear()),
        month: ('0' + (d.getUTCMonth() + 1)).slice(-2),
        day: ('0' + d.getUTCDate()).slice(-2),
        hour: ('0' + d.getUTCHours()).slice(-2),
        minute: ('0' + d.getUTCMinutes()).slice(-2)
      };
    }
    if (parts.hour === '24') parts.hour = '00';
    return parts;
  }

  function scheduledSeason() {
    var parts = laParts();
    var today = parts.year + '-' + parts.month + '-' + parts.day;
    if (today === '2026-12-22') return 'birthday';
    return 'christmas';
  }

  var season = scheduledSeason();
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
    var speech = globe.querySelector('.hero-snowglobe__speech');
    var hero = document.querySelector('.hero');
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

  function candleMarkup(index) {
    var colors = ['#CC2222', '#F5EDD8', '#E6B84C', '#4EA8DE'];
    var rows = [
      { count: 10, y: 24.2, x0: 33.5, x1: 66.5 },
      { count: 10, y: 42.4, x0: 27.5, x1: 72.5 },
      { count: 8, y: 62.1, x0: 23.5, x1: 76.5 }
    ];
    var cursor = 0;
    var row = rows[0];
    var slot = 0;
    for (var r = 0; r < rows.length; r++) {
      if (index < cursor + rows[r].count) {
        row = rows[r];
        slot = index - cursor;
        break;
      }
      cursor += rows[r].count;
    }
    var x = row.count === 1 ? 50 : row.x0 + ((row.x1 - row.x0) * slot) / (row.count - 1);
    if (row.count === 8) x += 1.6;
    return '<span class="bday-candle" style="left:' + x.toFixed(2) + '%;top:' + row.y.toFixed(2) + '%;--candle:' + colors[index % 4] + ';--delay:' + ((index % 7) * 0.11) + 's">' +
      '<span class="bday-candle__smoke"></span>' +
      '<span class="bday-candle__flame"></span>' +
      '<span class="bday-candle__wick"></span>' +
      '<span class="bday-candle__stick"></span>' +
      '</span>';
  }

  function fillCandles() {
    var ring = document.querySelector('[data-bday-candles]');
    if (!ring || ring.childNodes.length) return;
    var html = '';
    for (var i = 0; i < 28; i++) html += candleMarkup(i);
    ring.innerHTML = html;
  }

  function burstConfetti(host) {
    if (!host || reducedMotion()) return;
    host.innerHTML = '';
    var colors = ['#CC2222', '#F5EDD8', '#E6B84C', '#4EA8DE', '#FFD98B'];
    for (var i = 0; i < 36; i++) {
      var bit = document.createElement('span');
      bit.style.setProperty('--x', (8 + Math.random() * 84).toFixed(1) + '%');
      bit.style.setProperty('--dx', ((Math.random() * 80) - 40).toFixed(1) + 'px');
      bit.style.setProperty('--rot', ((Math.random() * 240) - 120).toFixed(0) + 'deg');
      bit.style.setProperty('--delay', (Math.random() * 0.25).toFixed(2) + 's');
      bit.style.background = colors[i % colors.length];
      host.appendChild(bit);
    }
    window.setTimeout(function () { host.innerHTML = ''; }, 1800);
  }

  function riseBalloons(host) {
    if (!host) return;
    host.classList.add('is-rising');
    window.setTimeout(function () { host.classList.remove('is-rising'); }, 2200);
  }

  function breakfastIsOver() {
    var parts = laParts();
    var today = parts.year + '-' + parts.month + '-' + parts.day;
    if (today > '2026-12-22') return true;
    if (today < '2026-12-22') return false;
    var hour = Number(parts.hour);
    var minute = Number(parts.minute);
    return hour > 11 || (hour === 11 && minute >= 30);
  }

  function bindBirthdayCake() {
    if (document.documentElement.getAttribute('data-season') !== 'birthday') return;
    fillCandles();

    var cake = document.querySelector('[data-bday-cake]');
    var button = document.querySelector('[data-bday-blow]');
    var speech = document.querySelector('[data-bday-speech]');
    var confetti = document.querySelector('[data-bday-confetti]');
    var balloons = document.querySelector('[data-bday-balloons]');
    if (!cake) return;

    var blown = false;
    var speechTimer = null;

    function setBlown(next) {
      blown = next;
      cake.classList.toggle('is-blown', blown);
      cake.setAttribute('aria-pressed', blown ? 'true' : 'false');
      if (button) button.textContent = blown ? 'Relight Candles' : 'Blow Out 28 Candles';
      if (blown) {
        burstConfetti(confetti);
        riseBalloons(balloons);
        if (speech) {
          speech.hidden = false;
          speech.classList.add('is-visible');
          if (speechTimer) window.clearTimeout(speechTimer);
          speechTimer = window.setTimeout(function () {
            speech.classList.remove('is-visible');
            speech.hidden = true;
          }, 3200);
        }
      } else if (speech) {
        speech.classList.remove('is-visible');
        speech.hidden = true;
      }
    }

    function toggle() { setBlown(!blown); }
    cake.addEventListener('click', toggle);
    if (button) button.addEventListener('click', toggle);
  }

  function bindBreakfastCopy() {
    if (document.documentElement.getAttribute('data-season') !== 'birthday') return;
    var card = document.querySelector('[data-bday-breakfast-card]');
    if (!card) return;
    var when = card.querySelector('[data-bday-breakfast-when]');
    var copy = card.querySelector('[data-bday-breakfast-copy]');
    if (!breakfastIsOver()) return;
    if (when) when.textContent = 'Happy 28th Birthday, Domo!';
    if (copy) copy.textContent = 'Happy 28th Birthday, Domo! Celebrate with us all day at Domo Cafe in Buena Park.';
  }

  function onReady() {
    bindSnowGlobe();
    bindBirthdayCake();
    bindBreakfastCopy();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onReady);
  } else {
    onReady();
  }
})();
