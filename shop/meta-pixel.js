/**
 * Shared Meta Pixel loader for Domo Cafe merch shop pages.
 * Pixel ID: 29927113976873719
 *
 * Patterned after /ga4.js. Loads fbevents.js and sends PageView only when
 * location.hostname === 'shop.domokuncafe.com', so staging, Railway preview,
 * and local hosts never load Meta or send hits. Pages must not include an
 * ungated fallback pixel image.
 */
(function () {
  if (location.hostname !== 'shop.domokuncafe.com') return;

  !function (f, b, e, v, n, t, s) {
    if (f.fbq) return;
    n = f.fbq = function () {
      n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
    };
    if (!f._fbq) f._fbq = n;
    n.push = n;
    n.loaded = !0;
    n.version = '2.0';
    n.queue = [];
    t = b.createElement(e);
    t.async = !0;
    t.src = v;
    s = b.getElementsByTagName(e)[0];
    s.parentNode.insertBefore(t, s);
  }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
  fbq('init', '29927113976873719');
  fbq('track', 'PageView');
})();
