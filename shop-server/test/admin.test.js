const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');
const { royaltyRate } = require('../catalog');

const TOKEN = 'test-admin-token-0123456789abcdef';

function stores() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-admin-'));
  return {
    inventory: new Inventory(path.join(dir, 'inventory.json')),
    notify: new NotifyList(path.join(dir, 'notify.json')),
  };
}

function call(server, method, urlPath, body, token) {
  const payload = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json', 'Content-Length': payload ? Buffer.byteLength(payload) : 0 };
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (error) { json = null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function fakeStripe() {
  return {
    checkout: { sessions: { async retrieve(id) { return { id, metadata: {} }; } } },
    paymentIntents: {
      async retrieve(id) {
        return {
          id,
          metadata: {},
          latest_charge: {
            id: 'ch_1',
            amount_refunded: 0,
            balance_transaction: { id: 'txn_1', fee: 109, net: 2896, available_on: 1790000000 },
          },
        };
      },
    },
  };
}

async function paidOrder(inventory, handleStripeEvent, location, items, session) {
  const held = await inventory.reserve({ items, location, cartToken: 'cart-' + location });
  await inventory.attachSession(held.id, session.id, 'https://checkout.stripe.com/x');
  await handleStripeEvent({
    id: 'evt_' + session.id,
    type: 'checkout.session.completed',
    data: { object: Object.assign({ payment_status: 'paid', metadata: { reservation_id: held.id } }, session) },
  });
  return held.id;
}

test('admin routes fail closed without a token and reject a wrong one', async () => {
  const s = stores();
  const off = createApp({ inventory: s.inventory, notify: s.notify, stripe: null, adminToken: '', serveStatic: false });
  const server = await new Promise((resolve) => { const x = off.app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    assert.equal((await call(server, 'GET', '/api/admin/orders', null, 'anything')).status, 503);
  } finally {
    server.close();
  }
  const on = createApp({ inventory: s.inventory, notify: s.notify, stripe: null, adminToken: TOKEN, serveStatic: false });
  const server2 = await new Promise((resolve) => { const x = on.app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    assert.equal((await call(server2, 'GET', '/api/admin/orders')).status, 401);
    assert.equal((await call(server2, 'GET', '/api/admin/orders', null, TOKEN + 'x')).status, 401);
    assert.equal((await call(server2, 'GET', '/api/admin/orders', null, TOKEN)).status, 200);
    assert.equal((await call(server2, 'GET', '/api/health')).json.admin, true);
  } finally {
    server2.close();
  }
});

test('ship order moves paid -> packed -> shipped and needs a tracking number', async () => {
  const s = stores();
  const { app, handleStripeEvent } = createApp({ inventory: s.inventory, notify: s.notify, stripe: fakeStripe(), adminToken: TOKEN, serveStatic: false });
  const id = await paidOrder(s.inventory, handleStripeEvent, 'home', [{ variantId: 'pink-classic', qty: 1 }], {
    id: 'cs_test_ship',
    payment_intent: 'pi_ship',
    amount_subtotal: 1299,
    amount_total: 1895,
    total_details: { amount_shipping: 495, amount_tax: 101, amount_discount: 0 },
    customer_details: { email: 'a@example.com', name: 'Ann Buyer', phone: '+15555550100' },
    collected_information: { shipping_details: { name: 'Ann Buyer', address: { line1: '1 Main St', city: 'Irvine', state: 'CA', postal_code: '92618', country: 'US' } } },
  });
  const server = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    const list = await call(server, 'GET', '/api/admin/orders', null, TOKEN);
    assert.equal(list.json.orders.length, 1);
    const order = list.json.orders[0];
    assert.equal(order.fulfillmentStatus, 'paid');
    assert.equal(order.items, undefined);
    assert.equal(order.lines.length, 1);
    assert.equal(order.lines[0].variantId, 'pink-classic');
    assert.equal(order.lines[0].qty, 1);
    assert.equal(order.shippingAddress.line1, '1 Main St');
    assert.equal(order.customerName, 'Ann Buyer');

    assert.equal((await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'shipped', trackingNumber: '9400111899223334445566' }, TOKEN)).status, 400);
    assert.equal((await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'picked_up' }, TOKEN)).status, 400);
    assert.equal((await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'packed' }, TOKEN)).json.fulfillmentStatus, 'packed');
    assert.equal((await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'shipped' }, TOKEN)).status, 400);
    const shipped = await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'shipped', trackingNumber: '9400 1118 9922 3334 4455 66' }, TOKEN);
    assert.equal(shipped.json.fulfillmentStatus, 'shipped');
    assert.equal(shipped.json.trackingNumber, '9400111899223334445566');
    assert.deepEqual(shipped.json.history.map((h) => h.status), ['paid', 'packed', 'shipped']);
  } finally {
    server.close();
  }
});

test('pickup order ends picked_up and the export has money, fees, and royalties', async () => {
  const s = stores();
  const { app, handleStripeEvent } = createApp({ inventory: s.inventory, notify: s.notify, stripe: fakeStripe(), adminToken: TOKEN, serveStatic: false });
  const id = await paidOrder(s.inventory, handleStripeEvent, 'cafe', [{ variantId: 'pink-classic', qty: 1 }, { variantId: 'white-chef', qty: 1 }], {
    id: 'cs_test_pick',
    payment_intent: 'pi_pick',
    amount_subtotal: 2598,
    amount_total: 2799,
    total_details: { amount_shipping: 0, amount_tax: 201, amount_discount: 0 },
    customer_details: { email: 'b@example.com', name: 'Bo Pickup' },
  });
  assert.equal(s.inventory.publicStock().variants['pink-classic'].cafe, 49);
  assert.equal(s.inventory.publicStock().variants['pink-classic'].home, 50);
  const server = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'packed' }, TOKEN);
    assert.equal((await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'shipped', trackingNumber: '9400111899223334445566' }, TOKEN)).status, 400);
    assert.equal((await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'picked_up' }, TOKEN)).json.fulfillmentStatus, 'picked_up');

    const out = await call(server, 'GET', '/api/admin/export/orders', null, TOKEN);
    assert.equal(out.status, 200);
    assert.equal(out.json.amountsIn, 'cents');
    const row = out.json.orders[0];
    assert.equal(row.id, id);
    assert.equal(row.gross, 2799);
    assert.equal(row.productRevenue, 2598);
    assert.equal(row.shipping, 0);
    assert.equal(row.tax, 201);
    assert.equal(row.stripeFee, 109);
    assert.equal(row.net, 2896);
    assert.equal(row.fulfillmentType, 'pickup');
    assert.equal(row.fulfillmentStatus, 'picked_up');
    assert.equal(row.lines.length, 2);
    assert.equal(row.lines[0].royaltyRate, 0.08);
    assert.equal(row.lines[0].royalty, 96);
    assert.equal(row.royaltyTotal, 192);
    assert.equal((await call(server, 'GET', '/api/admin/export/orders?since=2999-01-01', null, TOKEN)).json.orders.length, 0);
  } finally {
    server.close();
  }
});

test('royalty rate is configurable per product', () => {
  assert.equal(royaltyRate('pink-classic', {}), 0.08);
  assert.equal(royaltyRate('pink-classic', { ROYALTY_RATES: '{"pink-classic":0}' }), 0);
  assert.equal(royaltyRate('white-chef', { ROYALTY_RATES: '{"pink-classic":0}', ROYALTY_DEFAULT_RATE: '0.13' }), 0.13);
  assert.equal(royaltyRate('white-chef', { ROYALTY_RATES: 'not json' }), 0.08);
});

test('admin stock counts are per location and logged', async () => {
  const s = stores();
  const { app } = createApp({ inventory: s.inventory, notify: s.notify, stripe: null, adminToken: TOKEN, serveStatic: false });
  const server = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    assert.equal((await call(server, 'POST', '/api/admin/inventory', { variantId: 'white-chef', location: 'cafe', count: 25 }, TOKEN)).status, 400);
    const set = await call(server, 'POST', '/api/admin/inventory', { variantId: 'white-chef', location: 'cafe', count: 25, reason: 'physical count' }, TOKEN);
    assert.deepEqual(set.json, { variantId: 'white-chef', location: 'cafe', before: 50, after: 25 });
    const inv = await call(server, 'GET', '/api/admin/inventory', null, TOKEN);
    const chef = inv.json.variants.find((v) => v.variantId === 'white-chef');
    assert.equal(chef.cafeAvailable, 25);
    assert.equal(chef.homeAvailable, 50);
    assert.equal(inv.json.adjustments[0].reason, 'physical count');
  } finally {
    server.close();
  }
});
