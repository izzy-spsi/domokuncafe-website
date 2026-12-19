/**
 * Festive Layer season toggle for the Domo Cafe homepage.
 * Default for this review: christmas. Override with ?season=christmas|winter|off.
 */
(function () {
  var allowed = { christmas: true, winter: true, off: true };
  var season = 'christmas';
  try {
    var requested = (new URLSearchParams(location.search).get('season') || '').toLowerCase();
    if (allowed[requested]) season = requested;
  } catch (e) {}
  document.documentElement.setAttribute('data-season', season);
})();
