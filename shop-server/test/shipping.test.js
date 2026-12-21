const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');
const { amountToCents } = require('../shipping/money');
const { labelUrlExpiresAt, labelUrlExpired } = require('../shipping/label-url');
const { tokenMode } = require('../shipping/config');
const { publicRate } = require('../shipping/view');
const { ratePurchasePolicy, UPS_DISABLED_REASON } = require('../shipping/rates');

const TOKEN = 'test-admin-token-0123456789abcdef';
const SHIPPO_TOKEN = 'shippo_test_fixture_token_do_not_leak';

function stores() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-shipping-'));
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
        resolve({ status: res.statusCode, json, raw });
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
      async retrieve() {
        return {
          id: 'pi_ship',
          metadata: {},
          latest_charge: {
            id: 'ch_ship',
            amount_refunded: 0,
            balance_transaction: { id: 'txn_ship', fee: 109, net: 1786, available_on: 1790000000 },
          },
        };
      },
    },
  };
}

const SESSION = {
  id: 'cs_ship_label',
  payment_intent: 'pi_ship',
  amount_subtotal: 1200,
  amount_total: 1794,
  total_details: { amount_shipping: 495, amount_tax: 99, amount_discount: 0 },
  customer_details: { email: 'ada@example.com', name: 'Ada Buyer', phone: '+15555550123' },
  collected_information: {
    shipping_details: {
      name: 'Ada Buyer',
      address: { line1: '215 Clayton St', city: 'San Francisco', state: 'CA', postal_code: '94117', country: 'US' },
    },
  },
};

async function paidShipOrder(inventory, handleStripeEvent, session) {
  const held = await inventory.reserve({
    items: [{ variantId: 'pink-classic', qty: 1 }],
    location: 'home',
    cartToken: 'ship-cart-' + (session && session.id || 'x'),
  });
  await inventory.attachSession(held.id, (session && session.id) || SESSION.id, 'https://checkout.stripe.com/x');
  await handleStripeEvent({
    id: 'evt_' + ((session && session.id) || SESSION.id),
    type: 'checkout.session.completed',
    data: { object: Object.assign({ payment_status: 'paid', metadata: { reservation_id: held.id } }, session || SESSION) },
  });
  return held.id;
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return JSON.stringify(body); },
  };
}

function validAddress(overrides) {
  return Object.assign({
    object_id: 'addr_' + Math.random().toString(16).slice(2, 10),
    name: 'Ada Buyer',
    street1: '215 Clayton St',
    street2: '',
    city: 'San Francisco',
    state: 'CA',
    zip: '94117',
    country: 'US',
    is_complete: true,
    validation_results: { is_valid: true, messages: [] },
  }, overrides || {});
}

function createFakeShippo(options = {}) {
  const state = {
    calls: [],
    transactions: [],
    refunds: {},
    purchaseDelayMs: options.purchaseDelayMs || 0,
    purchaseImpl: options.purchaseImpl || null,
    nextPurchase: options.nextPurchase || null,
    refundStatus: options.refundStatus || 'QUEUED',
    addressValid: options.addressValid !== false,
    labelExpires: options.labelExpires || Math.floor(Date.now() / 1000) + 3600,
  };

  function labelUrl(expires) {
    return 'https://shippo-delivery.example/label.pdf?Signature=abc&Expires=' + expires + '&AWSAccessKeyId=TEST';
  }

  async function fetchImpl(url, init) {
    const parsed = new URL(url);
    const method = (init && init.method) || 'GET';
    const body = init && init.body ? JSON.parse(init.body) : null;
    const auth = init && init.headers && init.headers.Authorization;
    state.calls.push({ method, path: parsed.pathname + parsed.search, body, auth, version: init.headers['Shippo-API-Version'] });
    if (auth !== 'ShippoToken ' + SHIPPO_TOKEN) {
      return jsonResponse(401, { detail: 'bad token' });
    }

    if (method === 'POST' && parsed.pathname === '/addresses/') {
      if (!state.addressValid || (body && /invalid/i.test(body.street1 || ''))) {
        return jsonResponse(201, validAddress({
          street1: body.street1,
          city: body.city,
          validation_results: {
            is_valid: false,
            messages: [{ source: 'Shippo Address Validator', code: 'Unknown Street', type: 'address_error', text: 'Street address is not a match.' }],
          },
        }));
      }
      return jsonResponse(201, validAddress({
        name: body.name,
        street1: body.street1 === '215 Clayton St' ? '215 Clayton St.' : body.street1,
        city: body.city,
        state: body.state,
        zip: body.zip,
        country: body.country,
      }));
    }

    if (method === 'POST' && parsed.pathname === '/shipments/') {
      return jsonResponse(201, {
        object_id: 'shp_1',
        address_from: { object_id: 'addr_from' },
        address_to: { object_id: 'addr_to' },
        rates: [
          {
            object_id: 'rate_usps_ga',
            provider: 'USPS',
            amount: '6.12',
            currency: 'USD',
            estimated_days: 3,
            duration_terms: 'Delivery in 2 to 5 business days',
            shipment: 'shp_1',
            servicelevel: { name: 'Ground Advantage', token: 'usps_ground_advantage' },
          },
          {
            object_id: 'rate_ups_ground',
            provider: 'UPS',
            amount: '11.40',
            currency: 'USD',
            estimated_days: 2,
            duration_terms: 'Delivery in 1 to 3 business days',
            shipment: 'shp_1',
            servicelevel: { name: 'Ground', token: 'ups_ground' },
          },
        ],
      });
    }

    if (method === 'POST' && parsed.pathname === '/transactions/') {
      if (state.purchaseDelayMs) await new Promise((resolve) => setTimeout(resolve, state.purchaseDelayMs));
      if (typeof state.purchaseImpl === 'function') return state.purchaseImpl(body, state, init);
      if (state.nextPurchase === 'timeout') {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }
      if (state.nextPurchase === 'network') {
        throw new Error('socket hang up');
      }
      if (state.nextPurchase === 'funding') {
        const tx = {
          object_id: 'txn_fail',
          status: 'ERROR',
          rate: body.rate,
          metadata: body.metadata,
          messages: [{ source: 'Shippo', code: 'failed', text: 'Insufficient funds on the Shippo billing account.' }],
        };
        state.transactions.push(tx);
        return jsonResponse(201, tx);
      }
      if (state.nextPurchase === 'expired') {
        return jsonResponse(400, { detail: 'Rate has expired. Please get new rates.' });
      }
      const tx = {
        object_id: 'txn_' + (state.transactions.length + 1),
        status: 'SUCCESS',
        rate: {
          object_id: body.rate,
          amount: body.rate === 'rate_ups_ground' ? '11.40' : '6.12',
          currency: 'USD',
          provider: body.rate === 'rate_ups_ground' ? 'UPS' : 'USPS',
          servicelevel_name: body.rate === 'rate_ups_ground' ? 'Ground' : 'Ground Advantage',
          servicelevel_token: body.rate === 'rate_ups_ground' ? 'ups_ground' : 'usps_ground_advantage',
        },
        metadata: body.metadata,
        tracking_number: '9400111899223334445566',
        tracking_url_provider: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=9400111899223334445566',
        label_url: labelUrl(state.labelExpires),
        object_created: new Date().toISOString(),
        test: true,
      };
      state.transactions.push(tx);
      return jsonResponse(201, tx);
    }

    if (method === 'GET' && parsed.pathname === '/transactions/') {
      const rate = parsed.searchParams.get('rate');
      return jsonResponse(200, { results: state.transactions.filter((tx) => {
        const txRate = typeof tx.rate === 'string' ? tx.rate : (tx.rate && tx.rate.object_id);
        return !rate || txRate === rate;
      }) });
    }

    const txMatch = parsed.pathname.match(/^\/transactions\/([^/]+)$/);
    if (method === 'GET' && txMatch) {
      const tx = state.transactions.find((item) => item.object_id === txMatch[1]);
      if (!tx) return jsonResponse(404, { detail: 'not found' });
      const fresh = Object.assign({}, tx, { label_url: labelUrl(Math.floor(Date.now() / 1000) + 7200) });
      return jsonResponse(200, fresh);
    }

    if (method === 'POST' && parsed.pathname === '/refunds/') {
      const refund = {
        object_id: 'rfnd_1',
        status: state.refundStatus,
        transaction: body.transaction,
        test: true,
      };
      state.refunds[refund.object_id] = refund;
      return jsonResponse(201, refund);
    }

    const refundMatch = parsed.pathname.match(/^\/refunds\/([^/]+)$/);
    if (method === 'GET' && refundMatch) {
      const refund = state.refunds[refundMatch[1]];
      if (!refund) return jsonResponse(404, { detail: 'not found' });
      return jsonResponse(200, refund);
    }

    return jsonResponse(404, { detail: 'unhandled ' + method + ' ' + parsed.pathname });
  }

  return { state, fetch: fetchImpl, labelUrl };
}

async function boot(s, fake, extra) {
  const made = createApp(Object.assign({
    inventory: s.inventory,
    notify: s.notify,
    stripe: fakeStripe(),
    adminToken: TOKEN,
    serveStatic: false,
    shippoToken: SHIPPO_TOKEN,
    shippingFetch: fake.fetch,
    shipping: { token: SHIPPO_TOKEN, timeoutMs: extra && extra.timeoutMs ? extra.timeoutMs : 20000, rateTtlMinutes: extra && extra.rateTtlMinutes },
    shippingNow: extra && extra.now,
  }, extra && extra.app || {}));
  const id = extra && extra.skipOrder ? null : await paidShipOrder(s.inventory, made.handleStripeEvent, extra && extra.session);
  const server = await new Promise((resolve) => { const x = made.app.listen(0, '127.0.0.1', () => resolve(x)); });
  return { server, id, close: () => server.close(), inventory: s.inventory };
}

async function verifyOrder(server, id) {
  const order = await call(server, 'GET', '/api/admin/orders/' + id, null, TOKEN);
  const lines = ((order.json && order.json.lines) || []).map((line) => ({
    variantId: line.variantId,
    verifiedQty: line.qty,
  }));
  return call(server, 'POST', '/api/admin/orders/' + id + '/fulfillment/verify', { lines }, TOKEN);
}

async function quoteOrder(server, id) {
  await verifyOrder(server, id);
  const rates = await call(server, 'POST', '/api/admin/orders/' + id + '/shipping/rates', {
    parcel: { weight: '4', mass_unit: 'oz', length: '6', width: '4', height: '1', distance_unit: 'in' },
  }, TOKEN);
  return rates;
}

test('amount helpers, token mode, and label URL expiry parsing', () => {
  assert.equal(amountToCents('6.12'), 612);
  assert.equal(amountToCents('5.5'), 550);
  assert.equal(tokenMode('shippo_test_abc'), 'test');
  assert.equal(tokenMode('shippo_live_abc'), 'live');
  const url = 'https://example/label.pdf?Expires=1437093830';
  assert.equal(labelUrlExpiresAt(url), 1437093830 * 1000);
  assert.equal(labelUrlExpired(url, 1437093830 * 1000 + 1), true);
});

test('shipping fails closed without a token and never leaks credentials', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake, { app: { shippoToken: '', shipping: { token: '' }, shippingFetch: fake.fetch } });
  try {
    const health = await call(app.server, 'GET', '/api/health');
    assert.equal(health.json.shipping.configured, false);
    assert.equal(JSON.stringify(health.json).includes(SHIPPO_TOKEN), false);
    const unauth = await call(app.server, 'GET', '/api/admin/orders/' + app.id + '/shipping');
    assert.equal(unauth.status, 401);
    const missing = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/rates', {}, TOKEN);
    assert.equal(missing.status, 503);
    assert.match(missing.json.error, /SHIPPO_API_TOKEN/);
    assert.equal(JSON.stringify(missing.json).includes('shippo_'), false);
  } finally {
    app.close();
  }
});

test('address validation pass and invalid address rejection', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake);
  try {
    const ok = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/validate', {}, TOKEN);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.destination.valid, true);
    assert.equal(ok.json.origin.valid, true);
    assert.equal(ok.json.destination.normalized.street1, '215 Clayton St.');
    assert.equal(ok.json.customerShippingCents, 495);

    fake.state.addressValid = false;
    const bad = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/validate', {
      address: { name: 'Ada Buyer', line1: 'Invalid Road', city: 'San Francisco', state: 'CA', postalCode: '94117', country: 'US' },
    }, TOKEN);
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /validation failed/i);
    assert.equal(bad.json.destination.valid, false);
    assert.match(bad.json.destination.messages[0].text, /Street address is not a match/);

    const blocked = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/rates', {
      address: { name: 'Ada Buyer', line1: 'Invalid Road', city: 'San Francisco', state: 'CA', postalCode: '94117', country: 'US' },
    }, TOKEN);
    assert.equal(blocked.status, 400);
    assert.equal(fake.state.calls.filter((row) => row.path === '/transactions/' && row.method === 'POST').length, 0);
  } finally {
    app.close();
  }
});

test('live rates, explicit selection, stale rate rejection, and customer shipping stays separate', async () => {
  const s = stores();
  const fake = createFakeShippo();
  let now = Date.now();
  const app = await boot(s, fake, { now: () => now, rateTtlMinutes: 1, shipping: { token: SHIPPO_TOKEN, rateTtlMinutes: 1 } });
  try {
    const quoted = await quoteOrder(app.server, app.id);
    assert.equal(quoted.status, 200);
    assert.equal(quoted.json.shipment.status, 'quoted');
    assert.equal(quoted.json.shipment.rates.length, 2);
    assert.equal(quoted.json.shipment.rates[0].provider, 'USPS');
    assert.equal(quoted.json.shipment.rates[0].amount_cents, 612);
    assert.equal(quoted.json.shipment.rates[0].service, 'Ground Advantage');
    assert.equal(quoted.json.shipment.rates[0].purchasable, true);
    assert.equal(quoted.json.shipment.rates[0].disabledReason, null);
    assert.equal(quoted.json.shipment.rates[1].provider, 'UPS');
    assert.equal(quoted.json.shipment.rates[1].object_id, 'rate_ups_ground');
    assert.equal(quoted.json.shipment.rates[1].purchasable, false);
    assert.equal(quoted.json.shipment.rates[1].disabledReason, UPS_DISABLED_REASON);
    assert.equal(quoted.json.customerShippingCents, 495);
    assert.equal(quoted.json.actualLabelCostCents, null);
    assert.equal(quoted.json.shipment.mode, 'test');

    const noRate = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', {}, TOKEN);
    assert.equal(noRate.status, 400);

    const wrong = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_other' }, TOKEN);
    assert.equal(wrong.status, 400);

    now += 2 * 60 * 1000;
    const stale = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(stale.status, 409);
    assert.match(stale.json.error, /expired/i);
    assert.equal(fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/transactions/').length, 0);

    now -= 2 * 60 * 1000;
    const bought = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(bought.status, 200);
    assert.equal(bought.json.shipment.status, 'purchased');
    assert.equal(bought.json.shipment.actual_label_cost_cents, 612);
    assert.equal(bought.json.actualLabelCostCents, 612);
    assert.equal(bought.json.customerShippingCents, 495);
    assert.equal(bought.json.shipment.tracking_number, '9400111899223334445566');
    assert.equal(bought.json.shipment.mode, 'test');
    const stored = s.inventory.get(app.id);
    assert.equal(stored.order.amountShipping, 495);
    assert.equal(stored.shipping.current.actual_label_cost_cents, 612);
    assert.notEqual(stored.order.amountShipping, stored.shipping.current.actual_label_cost_cents);

    const purchaseCall = fake.state.calls.find((row) => row.method === 'POST' && row.path === '/transactions/');
    assert.equal(purchaseCall.body.async, false);
    assert.equal(purchaseCall.body.rate, 'rate_usps_ga');
    assert.equal(purchaseCall.body.label_file_type, 'PDF_4x6');
    assert.match(purchaseCall.body.metadata, /^domo:/);
    assert.equal(purchaseCall.version, '2018-02-08');
    assert.equal(JSON.stringify(bought.json).includes(SHIPPO_TOKEN), false);

    const listed = await call(app.server, 'GET', '/api/admin/orders/' + app.id, null, TOKEN);
    assert.equal(listed.json.shipping, 495);
    assert.equal(listed.json.postage.customerShippingCents, 495);
    assert.equal(listed.json.postage.actualLabelCostCents, 612);
    const exported = await call(app.server, 'GET', '/api/admin/export/orders', null, TOKEN);
    assert.equal(exported.json.orders[0].shipping, 495);
    assert.equal(exported.json.orders[0].actualLabelCostCents, 612);
  } finally {
    app.close();
  }
});

test('UPS rates stay listed with USPS and cannot be purchased', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake);
  try {
    const quoted = await quoteOrder(app.server, app.id);
    assert.equal(quoted.status, 200);
    const providers = quoted.json.shipment.rates.map((rate) => rate.provider).sort();
    assert.deepEqual(providers, ['UPS', 'USPS']);
    const ups = quoted.json.shipment.rates.find((rate) => rate.provider === 'UPS');
    const usps = quoted.json.shipment.rates.find((rate) => rate.provider === 'USPS');
    assert.equal(ups.purchasable, false);
    assert.equal(ups.disabledReason, UPS_DISABLED_REASON);
    assert.equal(usps.purchasable, true);

    const stored = await call(app.server, 'GET', '/api/admin/orders/' + app.id + '/shipping', null, TOKEN);
    assert.equal(stored.json.shipment.rates.find((rate) => rate.provider === 'UPS').purchasable, false);

    const blocked = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_ups_ground' }, TOKEN);
    assert.equal(blocked.status, 403);
    assert.match(blocked.json.error, /UPS disabled for now/);
    assert.equal(fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/transactions/').length, 0);
    assert.equal(s.inventory.get(app.id).shipping.current.status, 'quoted');
    assert.equal(s.inventory.get(app.id).shipping.current.transaction_id, undefined);

    const bought = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(bought.status, 200);
    assert.equal(bought.json.shipment.status, 'purchased');
    assert.equal(bought.json.shipment.carrier, 'USPS');
    assert.equal(fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/transactions/').length, 1);
    assert.equal(fake.state.calls.find((row) => row.method === 'POST' && row.path === '/transactions/').body.rate, 'rate_usps_ga');
  } finally {
    app.close();
  }
});

test('stored UPS quotes without purchase flags are still marked non-purchasable', () => {
  assert.deepEqual(ratePurchasePolicy({ provider: 'UPS' }), { purchasable: false, disabledReason: UPS_DISABLED_REASON });
  assert.deepEqual(ratePurchasePolicy({ provider: 'USPS' }), { purchasable: true, disabledReason: null });
  const viewed = publicRate({
    object_id: 'rate_ups_legacy',
    provider: 'UPS',
    service: 'Ground',
    amount_cents: 1140,
    currency: 'USD',
  });
  assert.equal(viewed.purchasable, false);
  assert.equal(viewed.disabledReason, UPS_DISABLED_REASON);
});

test('duplicate clicks issue exactly one Shippo transaction', async () => {
  const s = stores();
  const fake = createFakeShippo({ purchaseDelayMs: 80 });
  const app = await boot(s, fake);
  try {
    assert.equal((await quoteOrder(app.server, app.id)).status, 200);
    const [a, b] = await Promise.all([
      call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN),
      call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(a.json.shipment.transaction_id, b.json.shipment.transaction_id);
    assert.equal(fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/transactions/').length, 1);
    assert.equal(fake.state.transactions.length, 1);
  } finally {
    app.close();
  }
});

test('timeout marks uncertain and retry reconciles the existing paid label', async () => {
  const s = stores();
  const fake = createFakeShippo();
  fake.state.purchaseImpl = async (body, state) => {
    const tx = {
      object_id: 'txn_recovered',
      status: 'SUCCESS',
      rate: { object_id: body.rate, amount: '6.12', currency: 'USD', provider: 'USPS', servicelevel_name: 'Ground Advantage', servicelevel_token: 'usps_ground_advantage' },
      metadata: body.metadata,
      tracking_number: '9400111899223334445566',
      tracking_url_provider: 'https://tools.usps.com/go/TrackConfirmAction',
      label_url: fake.labelUrl(Math.floor(Date.now() / 1000) + 3600),
      object_created: new Date().toISOString(),
    };
    state.transactions.push(tx);
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  };
  const app = await boot(s, fake);
  try {
    assert.equal((await quoteOrder(app.server, app.id)).status, 200);
    const timed = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(timed.status, 504);
    const stored = s.inventory.get(app.id);
    assert.equal(stored.shipping.current.status, 'uncertain');
    assert.ok(stored.shipping.current.idempotency_key);
    const retry = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(retry.status, 200);
    assert.equal(retry.json.shipment.status, 'purchased');
    assert.equal(retry.json.shipment.transaction_id, 'txn_recovered');
    assert.equal(fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/transactions/').length, 1);
  } finally {
    app.close();
  }
});

test('uncertain purchase with no Shippo transaction allows a safe retry', async () => {
  const s = stores();
  const fake = createFakeShippo();
  fake.state.nextPurchase = 'timeout';
  const app = await boot(s, fake);
  try {
    assert.equal((await quoteOrder(app.server, app.id)).status, 200);
    const timed = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(timed.status, 504);
    assert.equal(s.inventory.get(app.id).shipping.current.status, 'uncertain');
    fake.state.nextPurchase = null;
    const retry = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(retry.status, 200);
    assert.equal(retry.json.shipment.status, 'purchased');
    assert.equal(fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/transactions/').length, 2);
  } finally {
    app.close();
  }
});

test('funding failure releases the lock and is safe to retry', async () => {
  const s = stores();
  const fake = createFakeShippo();
  fake.state.nextPurchase = 'funding';
  const app = await boot(s, fake);
  try {
    assert.equal((await quoteOrder(app.server, app.id)).status, 200);
    const failed = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(failed.status, 402);
    assert.match(failed.json.error, /fund|Insufficient/i);
    assert.equal(s.inventory.get(app.id).shipping.current.status, 'failed');
    fake.state.nextPurchase = null;
    const retry = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(retry.status, 200);
    assert.equal(retry.json.shipment.status, 'purchased');
  } finally {
    app.close();
  }
});

test('label void/refund lifecycle and duplicate refund guard', async () => {
  const s = stores();
  const fake = createFakeShippo({ refundStatus: 'QUEUED' });
  const app = await boot(s, fake);
  try {
    assert.equal((await quoteOrder(app.server, app.id)).status, 200);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN)).status, 200);
    const queued = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/refund', {}, TOKEN);
    assert.equal(queued.status, 200);
    assert.equal(queued.json.shipment.status, 'refund_queued');
    assert.equal(queued.json.shipment.refund_status, 'QUEUED');
    const dup = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/refund', {}, TOKEN);
    assert.equal(dup.status, 200);
    assert.equal(fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/refunds/').length, 1);

    fake.state.refunds.rfnd_1.status = 'SUCCESS';
    const done = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/refund/refresh', {}, TOKEN);
    assert.equal(done.json.shipment.status, 'refunded');
    const replacementQuote = await quoteOrder(app.server, app.id);
    assert.equal(replacementQuote.status, 200);

    const fakeError = createFakeShippo({ refundStatus: 'ERROR' });
    const s2 = stores();
    const app2 = await boot(s2, fakeError);
    try {
      assert.equal((await quoteOrder(app2.server, app2.id)).status, 200);
      assert.equal((await call(app2.server, 'POST', '/api/admin/orders/' + app2.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN)).status, 200);
      const errored = await call(app2.server, 'POST', '/api/admin/orders/' + app2.id + '/shipping/refund', {}, TOKEN);
      assert.equal(errored.json.shipment.status, 'purchased');
      assert.equal(errored.json.shipment.refund_status, 'ERROR');
    } finally {
      app2.close();
    }
  } finally {
    app.close();
  }
});

test('expired label_url is refreshed with GET /transactions/{id}', async () => {
  const s = stores();
  const fake = createFakeShippo({ labelExpires: Math.floor(Date.now() / 1000) - 30 });
  const app = await boot(s, fake);
  try {
    assert.equal((await quoteOrder(app.server, app.id)).status, 200);
    const bought = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(bought.json.shipment.label_url_expired, true);
    const getStored = await call(app.server, 'GET', '/api/admin/orders/' + app.id + '/shipping', null, TOKEN);
    assert.equal(getStored.json.shipment.label_url_expired, true);
    const beforeRefresh = fake.state.calls.filter((row) => row.method === 'GET' && /^\/transactions\/txn_/.test(row.path)).length;
    const refreshed = await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/label', {}, TOKEN);
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.shipment.label_url_expired, false);
    assert.equal(fake.state.calls.filter((row) => row.method === 'GET' && /^\/transactions\/txn_/.test(row.path)).length, beforeRefresh + 1);
  } finally {
    app.close();
  }
});

test('GET shipping is read-only and unauthenticated shipping writes are blocked', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake);
  try {
    const before = fs.readFileSync(s.inventory.filePath);
    const callsBefore = fake.state.calls.length;
    const got = await call(app.server, 'GET', '/api/admin/orders/' + app.id + '/shipping', null, TOKEN);
    assert.equal(got.status, 200);
    assert.equal(got.json.customerShippingCents, 495);
    assert.deepEqual(fs.readFileSync(s.inventory.filePath), before);
    assert.equal(fake.state.calls.length, callsBefore);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + app.id + '/shipping/purchase', { rateId: 'rate_usps_ga' })).status, 401);
    const health = await call(app.server, 'GET', '/api/health');
    assert.equal(health.json.shipping.configured, true);
    assert.equal(health.json.shipping.mode, 'test');
    assert.equal(JSON.stringify(health.json).includes(SHIPPO_TOKEN), false);
    assert.equal(fake.state.calls.every((row) => !JSON.stringify(row).includes('undefined')), true);
  } finally {
    app.close();
  }
});
