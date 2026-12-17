const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');
const { LOW_STOCK_THRESHOLD, guestStockState } = require('../catalog');

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(server, method, urlPath, body) {
  const payload = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: urlPath,
      method,
      headers: {
        'Content-Type': payload ? 'application/json' : 'text/plain',
        'Content-Length': payload ? Buffer.byteLength(payload) : 0,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (error) { json = null; }
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('21 has no low-stock badge, 20 and 1 are Almost Sold Out, 0 is Sold Out', () => {
  assert.equal(LOW_STOCK_THRESHOLD, 20);
  const above = guestStockState(21);
  assert.equal(above.badge, null);
  assert.equal(above.label, null);
  assert.equal(above.soldOut, false);
  assert.equal(above.controlsDisabled, false);

  for (const count of [20, 1]) {
    const low = guestStockState(count);
    assert.equal(low.badge, 'Almost Sold Out', 'count ' + count);
    assert.equal(low.label, 'Almost Sold Out');
    assert.equal(low.soldOut, false);
    assert.equal(low.controlsDisabled, false);
  }

  const out = guestStockState(0);
  assert.equal(out.badge, null);
  assert.equal(out.label, 'Sold Out');
  assert.equal(out.soldOut, true);
  assert.equal(out.controlsDisabled, true);

  const browser = fs.readFileSync(path.join(__dirname, '../../shop/catalog.js'), 'utf8');
  const pages = ['index.html', 'pink-classic/index.html', 'white-chef/index.html']
    .map((name) => fs.readFileSync(path.join(__dirname, '../../shop', name), 'utf8'))
    .join('\n');
  const shopJs = fs.readFileSync(path.join(__dirname, '../../shop/shop.js'), 'utf8');
  assert.match(browser, /lowStockThreshold: 20/);
  assert.match(shopJs, /Almost Sold Out/);
  assert.match(shopJs, /Sold Out/);
  assert.match(pages, /Limited Quantities/);
  assert.doesNotMatch(pages, /first run|100 of each/i);
});

test('GET /api/stock remaining counts drop with a hold and a sold-out variant cannot check out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-threshold-'));
  const inventory = new Inventory(path.join(dir, 'inventory.json'), { sharedStock: true });
  await inventory.setStock('pink-classic', 'shared', 21, 'threshold fixture');
  await inventory.setStock('white-chef', 'shared', 1, 'threshold fixture');
  const created = [];
  const stripe = {
    checkout: {
      sessions: {
        async create(params) {
          created.push(params);
          return { id: 'cs_test_stock_' + created.length, url: 'https://checkout.stripe.com/c/pay/cs_test_stock_' + created.length };
        },
        async retrieve(id) {
          return { id, status: 'open', url: 'https://checkout.stripe.com/c/pay/' + id, payment_status: 'unpaid', metadata: {} };
        },
        async expire() { return { status: 'expired' }; },
      },
    },
  };
  const { app } = createApp({
    inventory,
    notify: new NotifyList(path.join(dir, 'notify.json')),
    stripe,
    sharedStock: true,
    automaticTax: false,
    serveStatic: false,
  });
  const server = await listen(app);
  try {
    const open = await request(server, 'GET', '/api/stock');
    assert.equal(open.status, 200);
    assert.equal(open.json.stockMode, 'shared');
    assert.equal(open.json.variants['pink-classic'].total, 21);
    assert.equal(open.json.variants['white-chef'].total, 1);
    assert.equal(open.json.variants['pink-classic'].cafe, 21);
    assert.equal(open.json.variants['pink-classic'].home, 21);
    assert.equal(JSON.stringify(open.json).includes('email'), false);
    assert.equal(guestStockState(open.json.variants['pink-classic'].total).badge, null);
    assert.equal(guestStockState(open.json.variants['white-chef'].total).badge, 'Almost Sold Out');

    const held = await request(server, 'POST', '/api/checkout', {
      fulfillment: 'ship',
      cartToken: 'cart-threshold-hold',
      items: [{ variantId: 'pink-classic', qty: 1 }],
    });
    assert.equal(held.status, 200);
    const afterHold = await request(server, 'GET', '/api/stock');
    assert.equal(afterHold.json.variants['pink-classic'].total, 20);
    assert.equal(guestStockState(afterHold.json.variants['pink-classic'].total).badge, 'Almost Sold Out');
    assert.equal(afterHold.json.variants['white-chef'].total, 1);

    const lastOne = await request(server, 'POST', '/api/checkout', {
      fulfillment: 'pickup',
      cartToken: 'cart-threshold-last',
      items: [{ variantId: 'white-chef', qty: 1 }],
    });
    assert.equal(lastOne.status, 200);
    const sold = await request(server, 'GET', '/api/stock');
    assert.equal(sold.json.variants['white-chef'].total, 0);
    assert.equal(guestStockState(sold.json.variants['white-chef'].total).label, 'Sold Out');
    assert.equal(guestStockState(sold.json.variants['white-chef'].total).controlsDisabled, true);

    const rejected = await request(server, 'POST', '/api/checkout', {
      fulfillment: 'ship',
      cartToken: 'cart-threshold-reject',
      items: [{ variantId: 'white-chef', qty: 1 }],
    });
    assert.equal(rejected.status, 409);
    assert.match(rejected.json.error, /Not enough White Chef/);
    assert.equal((await request(server, 'GET', '/api/stock')).json.variants['white-chef'].total, 0);

    const reservation = Object.values(JSON.parse(fs.readFileSync(inventory.filePath, 'utf8')).reservations)
      .find((row) => row && row.cartToken === 'cart-threshold-hold');
    await inventory.release(reservation.id, 'expired');
    const restored = await request(server, 'GET', '/api/stock');
    assert.equal(restored.json.variants['pink-classic'].total, 21);
    assert.equal(guestStockState(restored.json.variants['pink-classic'].total).badge, null);
  } finally {
    server.close();
  }
});
