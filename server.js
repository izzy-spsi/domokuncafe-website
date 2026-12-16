const express = require('express');
const fs = require('fs');
const path = require('path');
const app = express();
const PORT = process.env.PORT || 3700;
const root = __dirname;

// Dedicated shop host (for example shop.domokuncafe.com). Off unless
// SHOP_ONLY_HOST=true, so existing services that deploy this branch behave
// exactly as before. When on, this server only serves the shop pages and the
// few shared assets they use, sends / to /shop/, and sends every other path
// to the marketing site (MARKETING_SITE_URL, default https://domokuncafe.com).
const SHOP_ONLY_HOST = process.env.SHOP_ONLY_HOST === 'true';
const MARKETING_SITE_URL = String(process.env.MARKETING_SITE_URL || 'https://domokuncafe.com').replace(/\/$/, '');
const SHOP_SHARED_FILES = new Set([
  '/domo-cafe-logo-transparent.png',
  '/ga4.js',
  '/favicon.ico',
]);
const SHOP_ROBOTS = [
  'User-agent: *',
  'Allow: /shop/',
  'Disallow: /shop/admin/',
  'Disallow: /shop/cart/',
  'Disallow: /shop/success/',
  'Disallow: /shop/cancel/',
  '',
].join('\n');

if (SHOP_ONLY_HOST) {
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).end();
    const p = req.path;
    const qs = req.originalUrl.slice(req.path.length);
    // Refuse encoded traversal (for example /shop/..%2fpackage.json) and repo docs.
    let decoded;
    try { decoded = decodeURIComponent(p); } catch (error) { return res.status(400).end(); }
    if (decoded.includes('..') || decoded.includes('\\') || /%2f|%5c/i.test(p) || /\.md$/i.test(decoded)) {
      return res.status(404).type('text/plain').send('Not found');
    }
    if (p === '/') return res.redirect(302, '/shop/' + qs);
    if (p === '/robots.txt') return res.type('text/plain').send(SHOP_ROBOTS);
    if (p === '/shop') return res.redirect(301, '/shop/' + qs);
    if (p.startsWith('/shop/') || p.startsWith('/assets/') || SHOP_SHARED_FILES.has(p)) return next();
    return res.redirect(301, MARKETING_SITE_URL + req.originalUrl);
  });
  // Serve only the shop and asset folders and the named shared files, each
  // from its own root, so nothing outside them can be resolved.
  app.use('/shop', express.static(path.join(root, 'shop')));
  app.use('/assets', express.static(path.join(root, 'assets')));
  for (const file of SHOP_SHARED_FILES) {
    app.get(file, (req, res, next) => {
      const full = path.join(root, file);
      if (!fs.existsSync(full)) return next();
      res.sendFile(full);
    });
  }
  app.use((req, res) => {
    const notFound = path.join(root, 'shop', '404.html');
    if (fs.existsSync(notFound)) return res.status(404).sendFile(notFound);
    res.status(404).type('text/plain').send('Not found');
  });
} else {
  app.use(express.static(root));
}

function sendHtml(name) {
  return (req, res) => res.sendFile(path.join(root, name));
}

app.get(['/community', '/community/'], sendHtml('community.html'));
app.get(['/dashboard', '/dashboard/'], sendHtml('dashboard.html'));
app.get(['/staff', '/staff/'], sendHtml('staff.html'));

app.get('*', (req, res) => {
  res.sendFile(path.join(root, 'index.html'));
});

app.listen(PORT, () => {
  console.log((SHOP_ONLY_HOST ? 'Domo Cafe shop host' : 'Domo Cafe landing') + ' running on port ' + PORT);
});
