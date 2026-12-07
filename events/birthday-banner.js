/* Keeps the homepage Get tickets button on DOMO_BIRTHDAY_TICKET_URL and opens it in a new tab. */
(function () {
  var url = window.DOMO_BIRTHDAY_TICKET_URL || '';
  var link = document.querySelector('[data-bday-tickets]');
  if (!link || !/^https?:\/\//.test(url)) return;
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener';
  link.hidden = false;
})();
