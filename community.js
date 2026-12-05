/*
 * /community — Domo Community Tuesday.
 * Reads /community-settings.json (program terms, booking rules) and the booked dates from
 * /api/community/dates (falls back to /community-dates.json when the API is unreachable,
 * e.g. on a static host). Applications POST to <apiBase>/api/community/applications.
 */
(function () {
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  var toggle = document.querySelector('.toggle');
  var nav = document.querySelector('.nav');
  if (toggle && nav) {
    toggle.addEventListener('click', function () {
      var open = nav.classList.toggle('open');
      toggle.setAttribute('aria-expanded', open);
      toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    });
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function laToday() {
    try {
      var p = {};
      new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).forEach(function (x) { p[x.type] = x.value; });
      return p.year + '-' + p.month + '-' + p.day;
    } catch (e) { return new Date(Date.now() - 8 * 3600e3).toISOString().slice(0, 10); }
  }
  function utc(date) { var p = date.split('-').map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2])); }
  function iso(d) { return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()); }
  function addDays(date, n) { var d = utc(date); d.setUTCDate(d.getUTCDate() + n); return iso(d); }
  function nextTuesdayOnOrAfter(date) { var d = utc(date); d.setUTCDate(d.getUTCDate() + ((2 - d.getUTCDay() + 7) % 7)); return iso(d); }
  function label(date, opts) { return utc(date).toLocaleDateString('en-US', Object.assign({ timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }, opts || {})); }

  function getJson(url) {
    return fetch(url, { cache: 'no-store' }).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); });
  }

  var settings = {};
  var booked = {};
  var today = laToday();

  /* ---------- program terms from settings ---------- */
  function renderSettings() {
    var prog = settings.program || {};
    var flags = settings.showPlaceholderFlags !== false;
    var anyTbd = false;
    var values = {
      donationPercent: prog.donationPercent,
      hours: prog.hours,
      cap: prog.cap,
      qualifyingSales: prog.qualifyingSales,
      payoutDays: prog.payoutDays,
      minLeadDays: (settings.booking || {}).minLeadDays
    };
    Array.prototype.forEach.call(document.querySelectorAll('[data-setting]'), function (el) {
      var item = values[el.getAttribute('data-setting')];
      if (item == null) return;
      if (typeof item === 'object') {
        el.innerHTML = esc(item.display || item.value || '') + (flags && item.placeholder ? ' <span class="tbd-flag" title="' + esc(item.note || 'Not decided yet') + '">TBD</span>' : '');
        if (item.placeholder) anyTbd = true;
      } else {
        el.textContent = String(item);
      }
    });
    var note = document.querySelector('[data-tbd-note]');
    if (note) note.hidden = !(flags && anyTbd);
    var taxReq = document.querySelector('[data-tax-required]');
    if (taxReq) taxReq.hidden = (settings.booking || {}).taxInfoRequired !== 'ein-or-w9';
  }

  /* ---------- booked-Tuesday calendar ---------- */
  function renderCalendar() {
    var el = document.querySelector('[data-ct-calendar]');
    if (!el) return;
    var months = 3;
    var start = today.slice(0, 7);
    var html = '';
    for (var m = 0; m < months; m++) {
      var first = utc(start + '-01'); first.setUTCMonth(first.getUTCMonth() + m);
      var y = first.getUTCFullYear(), mo = first.getUTCMonth();
      var days = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
      var cells = DOW.map(function (d) { return '<li class="ct-dow">' + d + '</li>'; }).join('');
      for (var i = 0; i < first.getUTCDay(); i++) cells += '<li class="ct-day ct-day--blank"></li>';
      for (var day = 1; day <= days; day++) {
        var date = y + '-' + pad(mo + 1) + '-' + pad(day);
        var tue = utc(date).getUTCDay() === 2;
        var hold = booked[date];
        var cls = 'ct-day' + (tue ? ' ct-day--tue' : '') + (hold ? ' ct-day--booked' : '') + (date < today ? ' ct-day--past' : '') + (date === today ? ' ct-day--today' : '');
        cells += '<li class="' + cls + '"' + (hold ? ' title="' + esc(hold.organization || 'Booked') + '"' : '') + '><span>' + day + '</span>' +
          (tue && date >= today ? '<small>' + (hold ? esc(hold.organization || 'Booked') : 'Open') + '</small>' : '') + '</li>';
      }
      html += '<div class="ct-month"><h3>' + MONTHS[mo] + ' ' + y + '</h3><ol class="ct-grid">' + cells + '</ol></div>';
    }
    var upcoming = Object.keys(booked).filter(function (d) { return d >= today; }).sort();
    html += '<div class="ct-booked-list"><h3>Booked</h3>' + (upcoming.length
      ? '<ul>' + upcoming.map(function (d) { return '<li><strong>' + esc(label(d, { year: 'numeric' })) + '</strong> · ' + esc(booked[d].organization || 'Booked') + '</li>'; }).join('') + '</ul>'
      : '<p>No Tuesdays booked yet. Yours could be first!</p>') + '</div>';
    el.innerHTML = html;
  }

  /* ---------- date picker (Tuesdays only, booked ones blocked) ---------- */
  var grid = document.getElementById('date-grid');
  var dateInput = document.getElementById('dateRequested');
  function renderDates() {
    if (!grid) return;
    var b = settings.booking || {};
    var first = nextTuesdayOnOrAfter(addDays(today, b.minLeadDays || 0));
    var last = addDays(today, (b.weeksAhead || 16) * 7);
    var html = '';
    for (var d = first; d <= last; d = addDays(d, 7)) {
      var hold = booked[d];
      var selected = dateInput.value === d;
      html += '<button type="button" role="radio" class="date-option' + (hold ? ' is-reserved' : '') + (selected ? ' is-selected' : '') + '" data-date="' + d + '" aria-checked="' + selected + '"' + (hold ? ' disabled' : '') + '>' +
        '<span class="tag">' + (hold ? 'Booked' : 'Open') + '</span><strong>' + esc(label(d)) + '</strong><small>' + (hold ? esc(hold.organization || 'Already booked') : 'Subject to approval') + '</small></button>';
    }
    grid.innerHTML = html;
    if (dateInput.value && booked[dateInput.value]) dateInput.value = '';
  }
  if (grid) {
    grid.addEventListener('click', function (e) {
      var btn = e.target.closest && e.target.closest('.date-option');
      if (!btn || btn.disabled) return;
      dateInput.value = btn.getAttribute('data-date');
      Array.prototype.forEach.call(grid.querySelectorAll('.date-option'), function (b) {
        var on = b === btn;
        b.classList.toggle('is-selected', on);
        b.setAttribute('aria-checked', on);
      });
      showError('dateRequested', '');
    });
  }

  /* ---------- form ---------- */
  var form = document.getElementById('ct-form');
  var status = document.getElementById('ct-status');
  var success = document.getElementById('ct-success');

  function showError(name, msg) {
    var el = form && form.querySelector('[data-error="' + name + '"]');
    if (!el) return;
    el.textContent = msg || '';
    el.hidden = !msg;
    var input = form.elements[name];
    if (input && input.setAttribute) input.setAttribute('aria-invalid', msg ? 'true' : 'false');
  }
  function clientCheck() {
    var errs = {};
    var f = form.elements;
    if (!dateInput.value) errs.dateRequested = 'Pick an open Tuesday.';
    if (f.groupName.value.trim().length < 2) errs.groupName = 'Enter your group name.';
    if (f.contactName.value.trim().length < 2) errs.contactName = 'Enter a contact name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(f.email.value.trim())) errs.email = 'Enter a valid email.';
    if (f.phone.value.replace(/\D/g, '').length < 10) errs.phone = 'Enter a phone number with area code.';
    if (!(Number(f.expectedGuests.value) >= 1)) errs.expectedGuests = 'Enter an expected number of guests.';
    var file = f.w9.files && f.w9.files[0];
    var max = (settings.upload || {}).maxBytes || 5242880;
    if (file && file.size > max) errs.w9 = 'The W-9 file is too large (5 MB max).';
    if (file && !/\.(pdf|jpe?g|png)$/i.test(file.name)) errs.w9 = 'Upload the W-9 as a PDF, JPG or PNG.';
    var ein = f.ein.value.replace(/\D/g, '');
    if (ein && ein.length !== 9) errs.ein = 'An EIN has 9 digits, like 12-3456789.';
    if ((settings.booking || {}).taxInfoRequired === 'ein-or-w9' && !ein && !file) errs.ein = 'Add your EIN or upload a W-9.';
    if (!f.agree.checked) errs.agree = 'Please agree to the program terms.';
    return errs;
  }
  function applyErrors(errs) {
    ['dateRequested', 'groupName', 'contactName', 'email', 'phone', 'expectedGuests', 'ein', 'w9', 'agree'].forEach(function (n) { showError(n, errs[n]); });
    var firstKey = Object.keys(errs)[0];
    if (firstKey) {
      var target = firstKey === 'dateRequested' ? grid : form.elements[firstKey];
      if (target && target.scrollIntoView) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (target && target.focus && firstKey !== 'dateRequested') target.focus({ preventScroll: true });
    }
  }

  if (form) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var errs = clientCheck();
      applyErrors(errs);
      if (Object.keys(errs).length) { status.textContent = 'Please fix the highlighted fields.'; return; }
      var btn = form.querySelector('button[type="submit"]');
      btn.disabled = true;
      status.textContent = 'Sending…';
      var base = String(settings.apiBase || '').replace(/\/$/, '');
      fetch(base + '/api/community/applications', { method: 'POST', body: new FormData(form) })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (body) { return { ok: r.ok, status: r.status, body: body }; }); })
        .then(function (res) {
          btn.disabled = false;
          if (!res.ok) {
            applyErrors(res.body.fields || {});
            status.textContent = res.body.error || 'Something went wrong. Please try again or email info@domokuncafe.com.';
            if (res.status === 409) loadDates();
            return;
          }
          var when = success.querySelector('[data-success-date]');
          if (when) when.textContent = label(dateInput.value, { weekday: 'long', month: 'long', year: 'numeric' });
          form.hidden = true;
          success.classList.add('is-visible');
          success.focus();
          if (window.fbq) try { window.fbq('track', 'Lead'); } catch (err) { /* ignore */ }
        })
        .catch(function () {
          btn.disabled = false;
          status.textContent = 'We could not send your application. Please try again, or email info@domokuncafe.com.';
        });
    });
  }

  function setBooked(list) {
    booked = {};
    (list || []).forEach(function (d) {
      if (d && d.date && !d.example && d.status !== 'example') booked[d.date] = d;
    });
    renderCalendar();
    renderDates();
  }
  function loadDates() {
    var base = String(settings.apiBase || '').replace(/\/$/, '');
    return getJson(base + '/api/community/dates')
      .then(function (data) { if (data.today) today = data.today; setBooked(data.dates); })
      .catch(function () {
        return getJson('/community-dates.json').then(function (data) { setBooked(data.dates); }).catch(function () { setBooked([]); });
      });
  }

  getJson('/community-settings.json')
    .catch(function () { return {}; })
    .then(function (s) { settings = s || {}; renderSettings(); return loadDates(); });
})();
