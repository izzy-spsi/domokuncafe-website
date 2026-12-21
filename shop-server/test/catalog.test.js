const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');
const { Catalog, detectImageType, safeImageFilename, parcelWeightOz } = require('../catalog-store');

const TOKEN = 'test-admin-token-0123456789abcdef';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const JPEG_MIN = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000ffd9',
  'hex',
);
const WEBP_MIN = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from('WEBPVP8 '),
  Buffer.alloc(14, 0),
]);

function stores() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-catalog-'));
  return {
    dir,
    inventoryPath: path.join(dir, 'inventory.json'),
    inventory: new Inventory(path.join(dir, 'inventory.json')),
    notify: new NotifyList(path.join(dir, 'notify.json')),
  };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function call(server, method, urlPath, body, token, extraHeaders) {
  const isBuffer = Buffer.isBuffer(body);
  const payload = body == null ? null : (isBuffer ? body : Buffer.from(JSON.stringify(body)));
  return new Promise((resolve, reject) => {
    const headers = Object.assign({
      'Content-Type': isBuffer ? 'application/octet-stream' : 'application/json',
      'Content-Length': payload ? payload.length : 0,
    }, extraHeaders || {});
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: urlPath,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(raw.toString('utf8')); } catch (error) { json = null; }
        resolve({ status: res.statusCode, json, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function fakeStripe(created) {
  return {
    checkout: {
      sessions: {
        async create(params) {
          created.push(params);
          return { id: 'cs_test_' + created.length, url: 'https://checkout.stripe.com/c/pay/cs_test_' + created.length };
        },
        async retrieve(id) {
          return { id, status: 'open', url: 'https://checkout.stripe.com/c/pay/' + id, payment_status: 'unpaid', metadata: {} };
        },
        async expire() { return { status: 'expired' }; },
      },
    },
    paymentIntents: { async retrieve() { return { id: 'pi_catalog', metadata: {} }; } },
  };
}

async function boot(s, created) {
  const made = createApp({
    inventory: s.inventory,
    notify: s.notify,
    stripe: fakeStripe(created || []),
    adminToken: TOKEN,
    automaticTax: false,
    publicSiteUrl: 'https://shop.example.test',
    serveStatic: false,
    catalogPath: path.join(s.dir, 'catalog.json'),
    catalogImagesDir: path.join(s.dir, 'catalog-images'),
    presetsPath: path.join(s.dir, 'package-presets.json'),
  });
  const server = await listen(made.app);
  return { server, close: () => server.close(), handleStripeEvent: made.handleStripeEvent, catalog: made.catalog };
}

async function seedInventory(s) {
  await s.inventory.setStock('pink-classic', 'home', 12, 'catalog fixture');
  await s.inventory.setStock('pink-classic', 'cafe', 11, 'catalog fixture');
  await s.inventory.setStock('white-chef', 'home', 10, 'catalog fixture');
  await s.inventory.setStock('white-chef', 'cafe', 9, 'catalog fixture');
}

test('first catalog read seeds only the two live keycap SKUs and does not mutate inventory.json', async () => {
  const s = stores();
  await seedInventory(s);
  const before = fs.readFileSync(s.inventoryPath);
  const catalog = new Catalog(path.join(s.dir, 'catalog.json'));
  const items = catalog.list();
  assert.deepEqual(items.map((item) => item.id).sort(), ['pink-classic', 'white-chef']);
  for (const item of items) {
    assert.equal(item.productId, 'keycap-keychains');
    assert.equal(item.productName, 'Domo Cafe Keycap Keychains');
    assert.equal(item.visible, true);
    assert.equal(item.archived, false);
    assert.equal(item.priceCents, 1200);
    assert.equal(item.weightOz, 1.5);
    assert.equal(item.royaltyRate, 0.08);
  }
  assert.equal(fs.existsSync(path.join(s.dir, 'catalog.json')), false);
  assert.deepEqual(fs.readFileSync(s.inventoryPath), before);

  const created = [];
  const app = await boot(s, created);
  try {
    const live = await call(app.server, 'GET', '/api/catalog');
    assert.equal(live.status, 200);
    assert.deepEqual(live.json.items.map((item) => item.id).sort(), ['pink-classic', 'white-chef']);
    assert.equal(live.json.items.every((item) => item.priceCents === 1200), true);
    assert.deepEqual(fs.readFileSync(s.inventoryPath), before);
  } finally {
    app.close();
  }
});

test('new catalog items default to internal, initialize stock, and stay off the public catalog and checkout', async () => {
  const s = stores();
  await seedInventory(s);
  const before = JSON.parse(fs.readFileSync(s.inventoryPath, 'utf8'));
  const created = [];
  const app = await boot(s, created);
  try {
    const made = await call(app.server, 'POST', '/api/admin/catalog', {
      id: 'air-freshener-domo',
      productId: 'air-fresheners',
      productName: 'Air fresheners',
      name: 'Standard',
      priceCents: 800,
      weightOz: 2,
      summary: 'Domo air freshener',
      description: 'A small everyday freshener.',
      homeStock: 4,
      cafeStock: 3,
    }, TOKEN);
    assert.equal(made.status, 201);
    assert.equal(made.json.created[0].visible, false);
    assert.equal(made.json.created[0].archived, false);

    const inventory = JSON.parse(fs.readFileSync(s.inventoryPath, 'utf8'));
    assert.equal(inventory.variants['pink-classic'].home, before.variants['pink-classic'].home);
    assert.equal(inventory.variants['white-chef'].cafe, before.variants['white-chef'].cafe);
    assert.equal(inventory.variants['air-freshener-domo'].home, 4);
    assert.equal(inventory.variants['air-freshener-domo'].cafe, 3);

    const pub = await call(app.server, 'GET', '/api/catalog');
    assert.equal(pub.json.items.some((item) => item.id === 'air-freshener-domo'), false);

    const hiddenCheckout = await call(app.server, 'POST', '/api/checkout', {
      fulfillment: 'pickup',
      cartToken: 'cart-hidden-item',
      items: [{ variantId: 'air-freshener-domo', qty: 1 }],
    });
    assert.equal(hiddenCheckout.status, 400);
    assert.equal(hiddenCheckout.json.error, 'Item is not currently available.');

    const admin = await call(app.server, 'GET', '/api/admin/catalog', null, TOKEN);
    const row = admin.json.items.find((item) => item.id === 'air-freshener-domo');
    assert.equal(row.visible, false);
    assert.equal(row.homeStock, 4);
    assert.equal(row.cafeStock, 3);

    const stockSet = await call(app.server, 'POST', '/api/admin/inventory', {
      variantId: 'air-freshener-domo',
      location: 'home',
      count: 7,
      reason: 'catalog recount',
    }, TOKEN);
    assert.equal(stockSet.status, 200);
    assert.equal(stockSet.json.after, 7);
  } finally {
    app.close();
  }
});

test('publishing an item uses per-SKU Stripe prices and mixed-cart shipping quotes', async () => {
  const s = stores();
  await seedInventory(s);
  const created = [];
  const app = await boot(s, created);
  try {
    await call(app.server, 'POST', '/api/admin/catalog', {
      id: 'tote-domo',
      productId: 'totes',
      productName: 'Domo Tote',
      name: 'Standard',
      priceCents: 2400,
      weightOz: 10,
      homeStock: 5,
      cafeStock: 5,
      limitedRun: true,
    }, TOKEN);
    const published = await call(app.server, 'PATCH', '/api/admin/catalog/tote-domo', { visible: true }, TOKEN);
    assert.equal(published.status, 200);
    assert.equal(published.json.item.visible, true);
    assert.equal(published.json.item.badgeText, 'Limited Run');

    const live = await call(app.server, 'GET', '/api/catalog');
    const tote = live.json.items.find((item) => item.id === 'tote-domo');
    assert.equal(tote.priceCents, 2400);
    assert.equal(tote.limitedRun, true);

    const oneKeycap = await call(app.server, 'POST', '/api/checkout', {
      fulfillment: 'ship',
      cartToken: 'cart-one-keycap',
      items: [{ variantId: 'pink-classic', qty: 1 }],
    });
    assert.equal(oneKeycap.status, 200);
    assert.equal(created[0].line_items[0].price_data.unit_amount, 1200);
    assert.equal(created[0].shipping_options[0].shipping_rate_data.fixed_amount.amount, 495);

    const twoKeycaps = await call(app.server, 'POST', '/api/checkout', {
      fulfillment: 'ship',
      cartToken: 'cart-two-keycaps',
      items: [{ variantId: 'pink-classic', qty: 1 }, { variantId: 'white-chef', qty: 1 }],
    });
    assert.equal(twoKeycaps.status, 200);
    assert.equal(created[1].shipping_options[0].shipping_rate_data.fixed_amount.amount, 0);

    const toteOnly = await call(app.server, 'POST', '/api/checkout', {
      fulfillment: 'ship',
      cartToken: 'cart-tote-only',
      items: [{ variantId: 'tote-domo', qty: 1 }],
    });
    assert.equal(toteOnly.status, 200);
    assert.equal(created[2].line_items[0].price_data.unit_amount, 2400);
    assert.equal(created[2].line_items[0].price_data.product_data.name, 'Domo Tote — Standard');
    assert.equal(created[2].shipping_options[0].shipping_rate_data.fixed_amount.amount, 0);

    const mixed = await call(app.server, 'POST', '/api/checkout', {
      fulfillment: 'ship',
      cartToken: 'cart-mixed-tote',
      items: [{ variantId: 'tote-domo', qty: 1 }, { variantId: 'pink-classic', qty: 1 }],
    });
    assert.equal(mixed.status, 200);
    const mixedLines = created[3].line_items;
    assert.equal(mixedLines.find((line) => line.price_data.unit_amount === 2400).quantity, 1);
    assert.equal(mixedLines.find((line) => line.price_data.unit_amount === 1200).quantity, 1);
    assert.equal(created[3].shipping_options[0].shipping_rate_data.fixed_amount.amount, 0);

    const pickup = await call(app.server, 'POST', '/api/checkout', {
      fulfillment: 'pickup',
      cartToken: 'cart-pickup-tote',
      items: [{ variantId: 'tote-domo', qty: 1 }],
    });
    assert.equal(pickup.status, 200);
    assert.equal(created[4].shipping_options[0].shipping_rate_data.fixed_amount.amount, 0);

    await call(app.server, 'PATCH', '/api/admin/catalog/tote-domo', { archived: true, visible: true }, TOKEN);
    const archivedLive = await call(app.server, 'GET', '/api/catalog');
    assert.equal(archivedLive.json.items.some((item) => item.id === 'tote-domo'), false);
    const archivedCheckout = await call(app.server, 'POST', '/api/checkout', {
      fulfillment: 'pickup',
      cartToken: 'cart-archived-tote',
      items: [{ variantId: 'tote-domo', qty: 1 }],
    });
    assert.equal(archivedCheckout.status, 400);
    assert.equal(archivedCheckout.json.error, 'Item is not currently available.');
  } finally {
    app.close();
  }
});

test('batch size variants stay internal until published', async () => {
  const s = stores();
  await seedInventory(s);
  const app = await boot(s, []);
  try {
    const made = await call(app.server, 'POST', '/api/admin/catalog', {
      productId: 'domo-tee',
      productName: 'Domo Cafe Tee',
      priceCents: 2800,
      weightOz: 8,
      variants: [
        { id: 'shirt-cafe-s', name: 'S', homeStock: 2, cafeStock: 1 },
        { id: 'shirt-cafe-m', name: 'M', homeStock: 2, cafeStock: 1 },
      ],
    }, TOKEN);
    assert.equal(made.status, 201);
    assert.equal(made.json.created.length, 2);
    assert.equal(made.json.created.every((item) => item.visible === false), true);
    const live = await call(app.server, 'GET', '/api/catalog');
    assert.equal(live.json.items.some((item) => item.productId === 'domo-tee'), false);
  } finally {
    app.close();
  }
});

test('default parcel weight sums per-SKU ounces, including mixed tote and keychain orders', async () => {
  const s = stores();
  await seedInventory(s);
  const app = await boot(s, []);
  try {
    await call(app.server, 'POST', '/api/admin/catalog', {
      id: 'tote-domo',
      productId: 'totes',
      productName: 'Domo Tote',
      name: 'Standard',
      priceCents: 2400,
      weightOz: 10,
      homeStock: 5,
      cafeStock: 5,
    }, TOKEN);
    await call(app.server, 'PATCH', '/api/admin/catalog/tote-domo', { visible: true }, TOKEN);

    const catalog = new Catalog(path.join(s.dir, 'catalog.json'));
    assert.equal(parcelWeightOz([
      { variantId: 'tote-domo', qty: 1 },
      { variantId: 'pink-classic', qty: 1 },
    ], catalog), 11.5);

    const held = await s.inventory.reserve({
      items: [{ variantId: 'tote-domo', qty: 1 }, { variantId: 'pink-classic', qty: 1 }],
      location: 'home',
      cartToken: 'parcel-mixed-cart',
    });
    await s.inventory.attachSession(held.id, 'cs_mixed_weight', 'https://checkout.stripe.com/x');
    await app.handleStripeEvent({
      id: 'evt_mixed_weight',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_mixed_weight',
          payment_intent: 'pi_catalog',
          payment_status: 'paid',
          metadata: { reservation_id: held.id },
          amount_subtotal: 3600,
          amount_total: 3600,
          total_details: { amount_shipping: 0, amount_tax: 0, amount_discount: 0 },
          customer_details: { email: 'ada@example.com', name: 'Ada Buyer', phone: '+15555550123' },
          collected_information: {
            shipping_details: {
              name: 'Ada Buyer',
              address: { line1: '215 Clayton St', city: 'San Francisco', state: 'CA', postal_code: '94117', country: 'US' },
            },
          },
        },
      },
    });
    const shipping = await call(app.server, 'GET', '/api/admin/orders/' + held.id + '/shipping', null, TOKEN);
    assert.equal(shipping.status, 200);
    assert.equal(shipping.json.defaultParcel.weight, '11.5');

    const keycap = await s.inventory.reserve({
      items: [{ variantId: 'white-chef', qty: 2 }],
      location: 'home',
      cartToken: 'parcel-keycap-cart',
    });
    await s.inventory.attachSession(keycap.id, 'cs_keycap_weight', 'https://checkout.stripe.com/x');
    await app.handleStripeEvent({
      id: 'evt_keycap_weight',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_keycap_weight',
          payment_intent: 'pi_catalog',
          payment_status: 'paid',
          metadata: { reservation_id: keycap.id },
          amount_subtotal: 2400,
          amount_total: 2400,
          total_details: { amount_shipping: 0, amount_tax: 0, amount_discount: 0 },
          customer_details: { email: 'ada@example.com', name: 'Ada Buyer' },
        },
      },
    });
    const keycapShip = await call(app.server, 'GET', '/api/admin/orders/' + keycap.id + '/shipping', null, TOKEN);
    assert.equal(keycapShip.json.defaultParcel.weight, '3');
  } finally {
    app.close();
  }
});

test('catalog image upload accepts jpeg png webp and rejects invalid type, size, and path traversal', async () => {
  assert.equal(detectImageType(PNG_1X1).mime, 'image/png');
  assert.equal(detectImageType(JPEG_MIN).mime, 'image/jpeg');
  assert.equal(detectImageType(WEBP_MIN).mime, 'image/webp');
  assert.equal(safeImageFilename('../inventory.json'), null);
  assert.equal(safeImageFilename('ok.png'), 'ok.png');

  const s = stores();
  await seedInventory(s);
  const app = await boot(s, []);
  try {
    await call(app.server, 'POST', '/api/admin/catalog', {
      id: 'pin-dreamin',
      productId: 'california-dreamin-pins',
      productName: "California Dreamin' Pin",
      name: 'Standard',
      priceCents: 900,
      weightOz: 1,
      homeStock: 8,
      cafeStock: 2,
    }, TOKEN);

    const png = await call(app.server, 'POST', '/api/admin/catalog/pin-dreamin/image', PNG_1X1, TOKEN, {
      'Content-Type': 'image/png',
    });
    assert.equal(png.status, 200);
    assert.match(png.json.url, /^\/api\/catalog\/images\/pin-dreamin-/);
    const served = await call(app.server, 'GET', png.json.url);
    assert.equal(served.status, 200);
    assert.equal(served.headers['content-type'], 'image/png');
    assert.match(String(served.headers['cache-control'] || ''), /max-age=86400/);

    const jpeg = await call(app.server, 'POST', '/api/admin/catalog/pin-dreamin/image', JPEG_MIN, TOKEN, {
      'Content-Type': 'image/jpeg',
    });
    assert.equal(jpeg.status, 200);
    const webp = await call(app.server, 'POST', '/api/admin/catalog/pin-dreamin/image', WEBP_MIN, TOKEN, {
      'Content-Type': 'image/webp',
    });
    assert.equal(webp.status, 200);

    const bad = await call(app.server, 'POST', '/api/admin/catalog/pin-dreamin/image', Buffer.from('not-an-image'), TOKEN, {
      'Content-Type': 'image/png',
    });
    assert.equal(bad.status, 400);

    const huge = Buffer.concat([PNG_1X1, Buffer.alloc(5 * 1024 * 1024)]);
    const oversized = await call(app.server, 'POST', '/api/admin/catalog/pin-dreamin/image', huge, TOKEN, {
      'Content-Type': 'image/png',
    });
    assert.equal(oversized.status, 400);

    const traversal = await call(app.server, 'GET', '/api/catalog/images/../inventory.json');
    assert.equal(traversal.status, 404);
    const sneaky = await call(app.server, 'GET', '/api/catalog/images/..%2Finventory.json');
    assert.equal(sneaky.status === 404 || sneaky.status === 400, true);
  } finally {
    app.close();
  }
});

test('admin catalog UI has internal-first copy, filters, and cache-busting assets', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../shop/admin/index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '../../shop/admin/admin.js'), 'utf8');
  const shop = fs.readFileSync(path.join(__dirname, '../../shop/shop.js'), 'utf8');
  assert.match(html, /data-tab="catalog"/);
  assert.match(html, /Internal \(Hidden\)/);
  assert.match(html, /Live on shop/);
  assert.match(html, /Internal only \(hidden from shop\)/);
  assert.match(html, /admin\.css\?v=catalog-admin/);
  assert.match(html, /admin\.js\?v=catalog-admin/);
  assert.match(js, /Publish to shop/);
  assert.match(js, /Hide \(Internal\)/);
  assert.match(shop, /\/api\/catalog/);
  assert.match(shop, /DOMO_CATALOG/);
});
