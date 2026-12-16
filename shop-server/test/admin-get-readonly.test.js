const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');

const TOKEN = 'test-admin-token-0123456789abcdef';

function stores() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-admin-readonly-'));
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

const SESSION = {
  id: 'cs_readonly',
  payment_intent: 'pi_readonly',
  amount_subtotal: 1299,
  amount_total: 1895,
  total_details: { amount_shipping: 495, amount_tax: 101, amount_discount: 0 },
  customer_details: { email: 'ada@example.com', name: 'Ada Buyer', phone: '+15555550123' },
  collected_information: {
    shipping_details: {
      name: 'Ada Buyer',
      address: { line1: '10 Oak St', city: 'Irvine', state: 'CA', postal_code: '92618', country: 'US' },
    },
  },
};

function countingStripe() {
  const calls = { sessions: 0, payments: 0 };
  return {
    calls,
    checkout: {
      sessions: {
        async retrieve() {
          calls.sessions += 1;
          return SESSION;
        },
      },
    },
    paymentIntents: {
      async retrieve() {
        calls.payments += 1;
        return {
          id: 'pi_readonly',
          metadata: {},
          latest_charge: {
            id: 'ch_readonly',
            amount_refunded: 0,
            balance_transaction: { id: 'txn_readonly', fee: 109, net: 1786, available_on: 1790000000 },
          },
        };
      },
    },
  };
}

async function paidOrder(inventory, handleStripeEvent) {
  const held = await inventory.reserve({ items: [{ variantId: 'pink-classic', qty: 1 }], location: 'home', cartToken: 'readonly-cart' });
  await inventory.attachSession(held.id, SESSION.id, 'https://checkout.stripe.com/x');
  await handleStripeEvent({
    id: 'evt_readonly',
    type: 'checkout.session.completed',
    data: { object: Object.assign({ payment_status: 'paid', metadata: { reservation_id: held.id } }, SESSION) },
  });
  return held.id;
}

function fileBytes(inventory) {
  return fs.readFileSync(inventory.filePath);
}

test('admin GETs do not call Stripe, write files, send email, or change status', async () => {
  const s = stores();
  const stripe = countingStripe();
  let emails = 0;
  const { app, handleStripeEvent } = createApp({
    inventory: s.inventory,
    notify: s.notify,
    stripe,
    adminToken: TOKEN,
    serveStatic: false,
    sendOrderMail: async () => { emails += 1; },
  });
  const id = await paidOrder(s.inventory, handleStripeEvent);
  const emailsAfterWebhook = emails;
  stripe.calls.sessions = 0;
  stripe.calls.payments = 0;
  const before = fileBytes(s.inventory);
  const server = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    const paths = [
      '/api/admin/orders',
      '/api/admin/orders/' + id,
      '/api/admin/orders/' + id + '/mailing-label',
      '/api/admin/export/orders',
      '/api/admin/inventory',
    ];
    for (const urlPath of paths) {
      const response = await call(server, 'GET', urlPath, null, TOKEN);
      assert.equal(response.status, 200, urlPath);
    }
    assert.equal(stripe.calls.sessions, 0);
    assert.equal(stripe.calls.payments, 0);
    assert.equal(emails, emailsAfterWebhook);
    assert.deepEqual(fileBytes(s.inventory), before);
    const listed = await call(server, 'GET', '/api/admin/orders', null, TOKEN);
    assert.equal(listed.json.orders[0].fulfillmentStatus, 'paid');

    const raw = JSON.parse(fileBytes(s.inventory).toString('utf8'));
    const statusBefore = raw.reservations[id].fulfillment.status;
    delete raw.reservations[id].order;
    fs.writeFileSync(s.inventory.filePath, JSON.stringify(raw));
    const legacy = fileBytes(s.inventory);
    const legacyPaths = [
      '/api/admin/orders',
      '/api/admin/orders/' + id,
      '/api/admin/orders/' + id + '?refresh=1',
      '/api/admin/orders/' + id + '/mailing-label',
      '/api/admin/export/orders',
      '/api/admin/inventory',
    ];
    for (const urlPath of legacyPaths) {
      const response = await call(server, 'GET', urlPath, null, TOKEN);
      if (urlPath.endsWith('/mailing-label')) assert.equal(response.status, 400, urlPath);
      else assert.equal(response.status, 200, urlPath);
      assert.equal(stripe.calls.sessions, 0, urlPath);
      assert.equal(stripe.calls.payments, 0, urlPath);
      assert.equal(emails, emailsAfterWebhook, urlPath);
      assert.deepEqual(fileBytes(s.inventory), legacy, urlPath);
    }
    const legacyOrder = await call(server, 'GET', '/api/admin/orders/' + id + '?refresh=1', null, TOKEN);
    assert.equal(legacyOrder.json.detailsLoaded, false);
    assert.equal(legacyOrder.json.fulfillmentStatus, statusBefore);
    assert.match(legacyOrder.json.stripeRefresh.explanation, /does not send email/i);
    assert.match(legacyOrder.json.stripeRefresh.explanation, /does not change fulfillment status/i);
    const legacyExport = await call(server, 'GET', '/api/admin/export/orders', null, TOKEN);
    assert.equal(legacyExport.json.orders[0].stripeFee, null);
    assert.equal(legacyExport.json.orders[0].fulfillmentStatus, statusBefore);

    const refreshed = await call(server, 'POST', '/api/admin/orders/' + id + '/refresh', {}, TOKEN);
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.detailsLoaded, true);
    assert.equal(refreshed.json.customerName, 'Ada Buyer');
    assert.equal(refreshed.json.shippingAddress.line1, '10 Oak St');
    assert.equal(refreshed.json.fulfillmentStatus, statusBefore);
    assert.deepEqual(refreshed.json.history.map((entry) => entry.status), ['paid']);
    assert.ok(stripe.calls.sessions >= 1);
    assert.equal(emails, emailsAfterWebhook);
  } finally {
    server.close();
  }
});
