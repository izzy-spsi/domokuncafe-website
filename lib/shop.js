/*
 * /shop and /shop/* — the merch shop lives in its own Railway service.
 *
 *   SHOP_MODE=redirect (default)  302 to SHOP_ORIGIN + the same path and query.
 *   SHOP_MODE=proxy               stream the request through to SHOP_ORIGIN so the shop
 *                                 appears at domokuncafe.com/shop/ (its /shop/ assets come
 *                                 through the same proxy).
 *   SHOP_ORIGIN                   default https://domo-merch-shop-web-staging.up.railway.app
 *
 * Node built-ins only (http/https), no extra dependency.
 */
const http = require('http');
const https = require('https');

const DEFAULT_ORIGIN = 'https://domo-merch-shop-web-staging.up.railway.app';
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host'];

function shopConfig(env) {
  const mode = String(env.SHOP_MODE || 'redirect').trim().toLowerCase() === 'proxy' ? 'proxy' : 'redirect';
  let origin;
  try {
    origin = new URL(String(env.SHOP_ORIGIN || DEFAULT_ORIGIN).trim());
  } catch (e) {
    origin = new URL(DEFAULT_ORIGIN);
  }
  if (!/^https?:$/.test(origin.protocol)) origin = new URL(DEFAULT_ORIGIN);
  return { mode, origin: origin.origin, url: origin };
}

function shopHandler(env) {
  const cfg = shopConfig(env || process.env);
  console.log('Shop: ' + cfg.mode + ' -> ' + cfg.origin);

  function redirect(req, res) {
    res.redirect(302, cfg.origin + req.originalUrl);
  }

  function proxy(req, res) {
    const target = new URL(req.originalUrl, cfg.origin);
    const client = target.protocol === 'https:' ? https : http;
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.includes(key.toLowerCase())) headers[key] = value;
    }
    headers.host = target.host;
    headers['x-forwarded-host'] = req.headers.host || '';
    headers['x-forwarded-proto'] = req.protocol;
    const prior = req.headers['x-forwarded-for'];
    headers['x-forwarded-for'] = (prior ? prior + ', ' : '') + (req.socket.remoteAddress || '');

    const upstream = client.request(target, { method: req.method, headers, timeout: 20000 }, (up) => {
      const out = {};
      for (const [key, value] of Object.entries(up.headers)) {
        if (!HOP_BY_HOP.includes(key.toLowerCase())) out[key] = value;
      }
      // Keep redirects on this host: https://shop-origin/shop/x -> /shop/x
      if (out.location && String(out.location).startsWith(cfg.origin)) {
        out.location = String(out.location).slice(cfg.origin.length) || '/';
      }
      res.writeHead(up.statusCode || 502, out);
      up.pipe(res);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('Shop upstream timed out')));
    upstream.on('error', (err) => {
      console.error('Shop proxy error:', err.message);
      if (!res.headersSent) res.status(502).type('text/plain').send('The shop is unavailable right now. Please try again soon.');
      else res.end();
    });
    req.pipe(upstream);
  }

  const handler = cfg.mode === 'proxy' ? proxy : redirect;
  handler.config = cfg;
  return handler;
}

module.exports = { shopHandler, shopConfig };
