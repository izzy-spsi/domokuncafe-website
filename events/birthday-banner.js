/* Wires the homepage birthday banner to DOMO_BIRTHDAY_TICKET_URL in events-data.js. */
(function () {
  var url = window.DOMO_BIRTHDAY_TICKET_URL || '';
  var link = document.querySelector('[data-bday-tickets]');
  var soon = document.querySelector('[data-bday-soon]');
  if (!link) return;
  if (/^https?:\/\//.test(url)) {
    link.href = url;
    link.hidden = false;
    if (soon) soon.hidden = true;
  }
})();
