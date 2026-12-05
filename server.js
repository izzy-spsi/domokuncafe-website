const express = require('express');
const path = require('path');
const { shopHandler } = require('./lib/shop');
const { createCommunity } = require('./lib/community');

const app = express();
const PORT = process.env.PORT || 3700;
const root = __dirname;

app.set('trust proxy', true);

// Merch shop (SHOP_MODE / SHOP_ORIGIN). Mounted before static files and body parsers
// so proxied requests stream through untouched.
const shop = shopHandler(process.env);
app.all(['/shop', '/shop/*'], shop);

// Server code and stored data are never served as static files.
app.use(['/lib', '/node_modules', '/.data'], (req, res) => res.status(404).type('text/plain').send('Not found'));

// Community Tuesday API, admin and flyers (before static so /community/* routes win).
const community = createCommunity({ root, env: process.env });
app.use(community.router);

app.use(express.static(root));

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
  console.log('Domo Cafe landing running on port ' + PORT);
});
