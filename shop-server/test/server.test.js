const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const Stripe = require('stripe');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp, rewriteShopHtml } = require('../server');

function tempPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-http-'));
  return {
    inventory: new Inventory(path.join(dir, 'inventory.json')),
    notify: new NotifyList(path.join(dir, 'notify.json')),
  };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(server, method, urlPath, body, headers) {
  const payload = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: urlPath,
      method,
      headers: Object.assign({
        'Content-Type': payload ? 'application/json' : 'text/plain',
        'Content-Length': payload ? Buffer.byteLength(payload) : 0,
      }, headers || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (error) { json = null; }
        resolve({ status: res.statusCode, json, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('shipping is 4.95 for one set, free for two, free for pickup, and US-only', async () => {
  const stores = tempPaths();
  const created = [];
  const customers = [];
  const stripe = {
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
    customers: {
      async create(params) {
        customers.push(params);
        return { id: 'cus_test_' + customers.length };
      },
    },
  };
  const { app } = createApp({
    inventory: stores.inventory,
    notify: stores.notify,
    stripe,
    automaticTax: true,
    publicSiteUrl: 'http://127.0.0.1:3710',
    serveStatic: false,
  });
  const server = await listen(app);
  try {
    const one = await request(server, 'POST', '/api/checkout', {
      fulfillment: 'ship',
      cartToken: 'cart-token-1',
      items: [{ variantId: 'pink-classic', qty: 1 }],
    });
    assert.equal(one.status, 200);
    assert.equal(created[0].shipping_options[0].shipping_rate_data.fixed_amount.amount, 495);
    assert.equal(created[0].shipping_options[0].shipping_rate_data.display_name, 'USPS Ground Advantage');
    assert.deepEqual(created[0].shipping_address_collection.allowed_countries, ['US']);
    assert.equal(created[0].phone_number_collection.enabled, true);
    assert.equal(created[0].automatic_tax.enabled, true);
    assert.equal(created[0].line_items[0].price_data.unit_amount, 1299);
    assert.equal(stores.inventory.publicStock().variants['pink-classic'].home, 49);
    assert.equal(stores.inventory.publicStock().variants['pink-classic'].cafe, 50);

    const two = await request(server, 'POST', '/api/checkout', {
      fulfillment: 'ship',
      cartToken: 'cart-token-2',
      items: [{ variantId: 'pink-classic', qty: 1 }, { variantId: 'white-chef', qty: 1 }],
    });
    assert.equal(two.status, 200);
    assert.equal(created[1].shipping_options[0].shipping_rate_data.fixed_amount.amount, 0);
    assert.match(created[1].shipping_options[0].shipping_rate_data.display_name, /free on 2 or more/);

    const pickup = await request(server, 'POST', '/api/checkout', {
      fulfillment: 'pickup',
      cartToken: 'cart-token-3',
      items: [{ variantId: 'white-chef', qty: 1 }],
    });
    assert.equal(pickup.status, 200);
    assert.equal(created[2].shipping_options[0].shipping_rate_data.fixed_amount.amount, 0);
    assert.match(created[2].shipping_options[0].shipping_rate_data.display_name, /8340 La Palma Ave, Unit R/);
    assert.equal(created[2].metadata.location, 'cafe');
    // Pickup is taxed at the cafe: a Customer shipped to the cafe, no address form.
    assert.equal(customers.length, 1);
    assert.equal(customers[0].shipping.address.line1, '8340 La Palma Ave');
    assert.equal(customers[0].shipping.address.postal_code, '90620');
    assert.equal(created[2].customer, 'cus_test_1');
    assert.equal(created[2].shipping_address_collection, undefined);
    assert.equal(created[2].billing_address_collection, 'required');
    assert.equal(created[2].automatic_tax.enabled, true);
    assert.equal(created[0].shipping_options[0].shipping_rate_data.tax_code, 'txcd_92010001');
    assert.equal(created[0].line_items[0].price_data.product_data.tax_code, 'txcd_99999999');
    assert.equal(created[0].line_items[0].price_data.tax_behavior, 'exclusive');
    assert.equal(stores.inventory.publicStock().variants['white-chef'].cafe, 49);
    assert.equal(stores.inventory.publicStock().variants['white-chef'].home, 49);
  } finally {
    server.close();
  }
});

test('checkout refuses to oversell and restores stock when Stripe fails', async () => {
  const stores = tempPaths();
  await stores.inventory.reserve({
    items: [{ variantId: 'pink-classic', qty: 50 }],
    location: 'home',
    cartToken: 'drain',
  });
  const stripe = {
    checkout: {
      sessions: {
        async create() { throw new Error('Stripe Tax origin address is not set'); },
        async retrieve() { throw new Error('missing'); },
        async expire() { return {}; },
      },
    },
    customers: { async create() { return { id: 'cus_test_x' }; } },
  };
  const { app } = createApp({
    inventory: stores.inventory,
    notify: stores.notify,
    stripe,
    automaticTax: true,
    serveStatic: false,
  });
  const server = await listen(app);
  try {
    const blocked = await request(server, 'POST', '/api/checkout', {
      fulfillment: 'ship',
      cartToken: 'cart-token-blocked',
      items: [{ variantId: 'pink-classic', qty: 1 }],
    });
    assert.equal(blocked.status, 409);
    assert.match(blocked.json.error, /Not enough Pink classic/);
    assert.equal(stores.inventory.publicStock().variants['pink-classic'].home, 0);

    const tax = await request(server, 'POST', '/api/checkout', {
      fulfillment: 'pickup',
      cartToken: 'cart-token-tax',
      items: [{ variantId: 'pink-classic', qty: 1 }],
    });
    assert.equal(tax.status, 502);
    assert.match(tax.json.error, /Stripe Tax/);
    assert.equal(stores.inventory.publicStock().variants['pink-classic'].cafe, 50);
  } finally {
    server.close();
  }
});

test('missing Stripe key does not decrement stock', async () => {
  const stores = tempPaths();
  const { app } = createApp({
    inventory: stores.inventory,
    notify: stores.notify,
    stripe: null,
    serveStatic: false,
  });
  const server = await listen(app);
  try {
    const health = await request(server, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.stripe, false);
    const checkout = await request(server, 'POST', '/api/checkout', {
      fulfillment: 'ship',
      cartToken: 'cart-token-x',
      items: [{ variantId: 'white-chef', qty: 1 }],
    });
    assert.equal(checkout.status, 503);
    assert.equal(stores.inventory.publicStock().variants['white-chef'].home, 50);
  } finally {
    server.close();
  }
});

test('webhook expiry restores stock and a bad signature is rejected', async () => {
  const stores = tempPaths();
  const held = await stores.inventory.reserve({
    items: [{ variantId: 'pink-classic', qty: 2 }],
    location: 'home',
    cartToken: 'webhook-cart',
  });
  await stores.inventory.attachSession(held.id, 'cs_test_expire', 'https://checkout.stripe.com/c/pay/cs_test_expire');
  const secret = 'whsec_test_secret';
  const stripe = new Stripe('sk_test_dummy', { telemetry: false });
  const { app } = createApp({
    inventory: stores.inventory,
    notify: stores.notify,
    stripe,
    webhookSecret: secret,
    serveStatic: false,
  });
  const server = await listen(app);
  try {
    const event = {
      id: 'evt_expire_1',
      object: 'event',
      type: 'checkout.session.expired',
      data: {
        object: {
          id: 'cs_test_expire',
          object: 'checkout.session',
          payment_status: 'unpaid',
          status: 'expired',
          metadata: { reservation_id: held.id },
        },
      },
    };
    const payload = JSON.stringify(event);
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
    const raw = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path: '/api/webhook',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Stripe-Signature': signature,
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, raw: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
    assert.equal(raw.status, 200);
    assert.equal(stores.inventory.publicStock().variants['pink-classic'].home, 50);

    const bad = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path: '/api/webhook',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Stripe-Signature': 't=1,v1=nope',
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
    assert.equal(bad, 400);
  } finally {
    server.close();
  }
});

test('paid webhook keeps stock down and refund puts it back', async () => {
  const stores = tempPaths();
  const held = await stores.inventory.reserve({
    items: [{ variantId: 'white-chef', qty: 1 }],
    location: 'cafe',
    cartToken: 'paid-cart',
  });
  const { handleStripeEvent } = createApp({
    inventory: stores.inventory,
    notify: stores.notify,
    stripe: {
      paymentIntents: {
        async retrieve() {
          return { metadata: { reservation_id: held.id } };
        },
      },
    },
    serveStatic: false,
  });
  await handleStripeEvent({
    id: 'evt_paid',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_paid',
        payment_status: 'paid',
        metadata: { reservation_id: held.id },
      },
    },
  });
  assert.equal(stores.inventory.publicStock().variants['white-chef'].cafe, 49);
  await handleStripeEvent({
    id: 'evt_refund',
    type: 'charge.refunded',
    data: {
      object: {
        id: 'ch_test',
        amount: 1299,
        amount_refunded: 1299,
        payment_intent: 'pi_test',
        metadata: {},
      },
    },
  });
  assert.equal(stores.inventory.publicStock().variants['white-chef'].cafe, 50);
});

test('notify-me accepts an email only when the variant is sold out', async () => {
  const stores = tempPaths();
  const { app } = createApp({
    inventory: stores.inventory,
    notify: stores.notify,
    stripe: null,
    serveStatic: false,
  });
  const server = await listen(app);
  try {
    const early = await request(server, 'POST', '/api/notify', {
      email: 'fan@example.com',
      variantId: 'pink-classic',
    });
    assert.equal(early.status, 400);
    await stores.inventory.reserve({
      items: [{ variantId: 'pink-classic', qty: 50 }],
      location: 'home',
      cartToken: 'drain-home',
    });
    await stores.inventory.reserve({
      items: [{ variantId: 'pink-classic', qty: 50 }],
      location: 'cafe',
      cartToken: 'drain-cafe',
    });
    const saved = await request(server, 'POST', '/api/notify', {
      email: 'fan@example.com',
      variantId: 'pink-classic',
    });
    assert.equal(saved.status, 200);
    const again = await request(server, 'POST', '/api/notify', {
      email: 'Fan@example.com',
      variantId: 'pink-classic',
    });
    assert.equal(again.status, 200);
    const list = stores.notify.read();
    assert.equal(list.length, 1);
  } finally {
    server.close();
  }
});

test('shop html rewrite points cafe links at the main site and leaves shop assets alone', () => {
  const html = [
    '<a class="brand" href="/">Home</a>',
    '<a href="/#menu">Menu</a>',
    '<a href="/events/">Events</a>',
    '<a href="/community">Community</a>',
    '<a href="/reservations">Reservations</a>',
    '<a href="/shop/">Shop</a>',
    '<a href="/shop/cart/">Cart</a>',
    '<link rel="stylesheet" href="/assets/site-shell.css">',
    '<link rel="icon" href="/domo-cafe-logo-transparent.png">',
    '<link rel="canonical" href="https://domokuncafe.com/shop/keycap-keychains/">',
    '<a href="https://www.toasttab.com/domo-cafe-8340-la-palma-avenue/">Order</a>',
    '<a href="//cdn.example/app">Skip</a>',
  ].join('');
  const out = rewriteShopHtml(html, {
    cafeSiteUrl: 'https://domokuncafe.com',
    publicSiteUrl: 'https://shop.domokuncafe.com',
  });
  assert.match(out, /href="https:\/\/domokuncafe\.com\/"/);
  assert.match(out, /href="https:\/\/domokuncafe\.com\/#menu"/);
  assert.match(out, /href="https:\/\/domokuncafe\.com\/events\/"/);
  assert.match(out, /href="https:\/\/domokuncafe\.com\/community"/);
  assert.match(out, /href="https:\/\/domokuncafe\.com\/reservations"/);
  assert.match(out, /href="\/shop\/"/);
  assert.match(out, /href="\/shop\/cart\/"/);
  assert.match(out, /href="\/assets\/site-shell\.css"/);
  assert.match(out, /href="\/domo-cafe-logo-transparent\.png"/);
  assert.match(out, /href="https:\/\/shop\.domokuncafe\.com\/shop\/keycap-keychains\/"/);
  assert.match(out, /href="https:\/\/www\.toasttab\.com\/domo-cafe-8340-la-palma-avenue\/"/);
  assert.match(out, /href="\/\/cdn\.example\/app"/);
  assert.doesNotMatch(out, /href="\/#menu"/);
  assert.doesNotMatch(out, /https:\/\/domokuncafe\.com\/shop/);
});

test('Host shop.domokuncafe.com serves the shop at / and other hosts stay as they are', async () => {
  const stores = tempPaths();
  const created = [];
  const stripe = {
    checkout: {
      sessions: {
        async create(params) {
          created.push(params);
          return { id: 'cs_test_shop_host', url: 'https://checkout.stripe.com/c/pay/cs_test_shop_host' };
        },
        async retrieve() { return { id: 'cs_test_shop_host', status: 'open', url: 'https://checkout.stripe.com/c/pay/cs_test_shop_host', payment_status: 'unpaid', metadata: {} }; },
        async expire() { return { status: 'expired' }; },
      },
    },
    customers: { async create() { return { id: 'cus_test_shop' }; } },
  };
  const { app } = createApp({
    inventory: stores.inventory,
    notify: stores.notify,
    stripe,
    webhookSecret: 'whsec_test_secret',
    publicSiteUrl: 'https://shop.domokuncafe.com',
    shopHost: 'shop.domokuncafe.com',
    cafeSiteUrl: 'https://domokuncafe.com',
    serveStatic: true,
    automaticTax: false,
  });
  const server = await listen(app);
  const shopHost = { Host: 'shop.domokuncafe.com' };
  try {
    const root = await request(server, 'GET', '/', null, shopHost);
    assert.equal(root.status, 302);
    assert.equal(root.headers.location, '/shop/');

    const page = await request(server, 'GET', '/shop/', null, shopHost);
    assert.equal(page.status, 200);
    assert.match(page.raw, /Shop the first run/);
    assert.match(page.raw, /href="https:\/\/domokuncafe\.com\/"/);
    assert.match(page.raw, /href="https:\/\/domokuncafe\.com\/#menu"/);
    assert.match(page.raw, /href="https:\/\/domokuncafe\.com\/events\/"/);
    assert.match(page.raw, /href="\/shop\/"/);
    assert.match(page.raw, /href="\/assets\/site-shell\.css"/);
    assert.match(page.raw, /href="https:\/\/shop\.domokuncafe\.com\/shop\/"/);
    assert.doesNotMatch(page.raw, /href="\/#menu"/);
    assert.equal(page.headers['set-cookie'], undefined);

    const success = await request(server, 'GET', '/shop/success/', null, shopHost);
    assert.equal(success.status, 200);
    assert.match(success.raw, /href="https:\/\/domokuncafe\.com\/">Cafe home/);

    const css = await request(server, 'GET', '/shop/shop.css', null, shopHost);
    assert.equal(css.status, 200);
    assert.match(css.raw, /shop-page/);

    const config = await request(server, 'GET', '/shop/config.js', null, shopHost);
    assert.equal(config.status, 200);
    assert.match(config.raw, /window\.DOMO_SHOP_API_BASE = ''/);

    const admin = await request(server, 'GET', '/shop/admin/', null, shopHost);
    assert.equal(admin.status, 200);
    assert.match(admin.raw, /Staff sign-in/);
    assert.equal(admin.headers['set-cookie'], undefined);
    const adminJs = await request(server, 'GET', '/shop/admin/admin.js', null, shopHost);
    assert.match(adminJs.raw, /sessionStorage/);
    assert.doesNotMatch(adminJs.raw, /document\.cookie/);

    const missing = await request(server, 'GET', '/this-page-does-not-exist', null, shopHost);
    assert.equal(missing.status, 404);
    assert.match(missing.raw, /not on the shop/);
    assert.doesNotMatch(missing.raw, /Come hungry, leave smiling/);
    assert.doesNotMatch(missing.raw, /Shop the first run/);

    const events = await request(server, 'GET', '/events/', null, shopHost);
    assert.equal(events.status, 404);
    assert.match(events.raw, /not on the shop/);

    const indexHtml = await request(server, 'GET', '/index.html', null, shopHost);
    assert.equal(indexHtml.status, 302);
    assert.equal(indexHtml.headers.location, '/shop/');

    const webhook = await request(server, 'POST', '/api/webhook', null, Object.assign({
      'Content-Type': 'application/json',
      'Stripe-Signature': 't=1,v1=nope',
    }, shopHost));
    assert.equal(webhook.status, 400);
    assert.match(webhook.raw, /Webhook signature verification failed/);

    const health = await request(server, 'GET', '/api/health', null, Object.assign({
      Origin: 'https://shop.domokuncafe.com',
    }, shopHost));
    assert.equal(health.status, 200);
    assert.equal(health.headers['access-control-allow-origin'], 'https://shop.domokuncafe.com');
    assert.equal(health.json.publicSiteUrl, 'https://shop.domokuncafe.com');

    const checkout = await request(server, 'POST', '/api/checkout', {
      fulfillment: 'ship',
      cartToken: 'cart-token-shop-host',
      items: [{ variantId: 'pink-classic', qty: 1 }],
    }, shopHost);
    assert.equal(checkout.status, 200);
    assert.equal(created[0].success_url, 'https://shop.domokuncafe.com/shop/success/?session_id={CHECKOUT_SESSION_ID}');
    assert.equal(created[0].cancel_url, 'https://shop.domokuncafe.com/shop/cancel/?session_id={CHECKOUT_SESSION_ID}');
    assert.equal(created[0].line_items[0].price_data.product_data.images[0], 'https://shop.domokuncafe.com/shop/img/keycap-keychains-side-by-side.jpg');

    const localShop = await request(server, 'GET', '/shop/', null, { Host: '127.0.0.1' });
    assert.equal(localShop.status, 200);
    assert.match(localShop.raw, /href="\/#menu"/);
    assert.match(localShop.raw, /href="https:\/\/domokuncafe\.com\/shop\/"/);
    assert.doesNotMatch(localShop.raw, /href="https:\/\/domokuncafe\.com\/#menu"/);

    const localHome = await request(server, 'GET', '/', null, { Host: '127.0.0.1' });
    assert.equal(localHome.status, 200);
    assert.match(localHome.raw, /Domo Cafe in Buena Park/);

    const stagingHome = await request(server, 'GET', '/', null, { Host: 'domokuncafe-staging-staging.up.railway.app' });
    assert.equal(stagingHome.status, 200);
    assert.match(stagingHome.raw, /Domo Cafe in Buena Park/);

    const stagingMissing = await request(server, 'GET', '/this-page-does-not-exist', null, { Host: 'domokuncafe-staging-staging.up.railway.app' });
    assert.equal(stagingMissing.status, 404);
    assert.match(stagingMissing.raw, /Cannot GET \/this-page-does-not-exist/);
    assert.doesNotMatch(stagingMissing.raw, /not on the shop/);
  } finally {
    server.close();
  }
});
