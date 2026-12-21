const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');
const { parseParcel } = require('../shipping/parcel');
const {
  PARCEL_PRESETS,
  SET_WEIGHT_OZ,
  weightForSetCount,
  presetForQty,
} = require('../shipping/config');
const { PackagePresets, DEFAULT_PRESETS, isLegacyDefaultCatalog } = require('../package-presets');

const TOKEN = 'test-admin-token-0123456789abcdef';
const SHIPPO_TOKEN = 'shippo_test_fixture_token_do_not_leak';

const EXPECTED = {
  1: { weight: '1.5', id: 'mailer-1', length: '6', width: '4', height: '1' },
  2: { weight: '3', id: 'mailer-2', length: '8', width: '6', height: '1' },
  3: { weight: '4.5', id: 'mailer-3', length: '8', width: '6', height: '1' },
  4: { weight: '6', id: 'mailer-4', length: '9', width: '6', height: '2' },
  5: { weight: '7.5', id: 'mailer-5', length: '9', width: '6', height: '2' },
};

function stores() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-parcel-defaults-'));
  return {
    dir,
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
    paymentIntents: { async retrieve() { return { id: 'pi_parcel', metadata: {} }; } },
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return JSON.stringify(body); },
  };
}

function createFakeShippo() {
  const state = { calls: [] };
  async function fetchImpl(url, init) {
    const parsed = new URL(url);
    const method = (init && init.method) || 'GET';
    const body = init && init.body ? JSON.parse(init.body) : null;
    state.calls.push({ method, path: parsed.pathname, body });
    if (method === 'POST' && parsed.pathname === '/addresses/') {
      return jsonResponse(201, {
        object_id: 'addr_' + Math.random().toString(16).slice(2, 10),
        name: body.name,
        street1: body.street1,
        city: body.city,
        state: body.state,
        zip: body.zip,
        country: body.country,
        is_complete: true,
        validation_results: { is_valid: true, messages: [] },
      });
    }
    if (method === 'POST' && parsed.pathname === '/shipments/') {
      return jsonResponse(201, {
        object_id: 'shp_parcel',
        rates: [{
          object_id: 'rate_usps_ga',
          provider: 'USPS',
          amount: '6.12',
          currency: 'USD',
          estimated_days: 3,
          servicelevel: { name: 'Ground Advantage', token: 'usps_ground_advantage' },
        }],
      });
    }
    return jsonResponse(404, { detail: 'unhandled ' + method + ' ' + parsed.pathname });
  }
  return { state, fetch: fetchImpl };
}

async function paidOrder(inventory, handleStripeEvent, qty, sessionId) {
  const held = await inventory.reserve({
    items: [{ variantId: 'pink-classic', qty }],
    location: 'home',
    cartToken: 'parcel-cart-' + sessionId,
  });
  await inventory.attachSession(held.id, sessionId, 'https://checkout.stripe.com/x');
  await handleStripeEvent({
    id: 'evt_' + sessionId,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId,
        payment_intent: 'pi_parcel',
        payment_status: 'paid',
        metadata: { reservation_id: held.id },
        amount_subtotal: 1200 * qty,
        amount_total: 1200 * qty + (qty === 1 ? 495 : 0) + 99,
        total_details: { amount_shipping: qty === 1 ? 495 : 0, amount_tax: 99, amount_discount: 0 },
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
  return held.id;
}

async function boot(s, fake) {
  const made = createApp({
    inventory: s.inventory,
    notify: s.notify,
    stripe: fakeStripe(),
    adminToken: TOKEN,
    serveStatic: false,
    shippoToken: SHIPPO_TOKEN,
    shippingFetch: fake.fetch,
    shipping: { token: SHIPPO_TOKEN },
    presetsPath: path.join(s.dir, 'package-presets.json'),
  });
  const server = await new Promise((resolve) => {
    const x = made.app.listen(0, '127.0.0.1', () => resolve(x));
  });
  return { server, close: () => server.close(), handleStripeEvent: made.handleStripeEvent };
}

test('default parcel weights are 1.5 oz per set with no mailer tare', () => {
  assert.equal(SET_WEIGHT_OZ, 1.5);
  assert.equal(weightForSetCount(1), '1.5');
  assert.equal(weightForSetCount(2), '3');
  assert.equal(weightForSetCount(3), '4.5');
  assert.equal(weightForSetCount(4), '6');
  assert.equal(weightForSetCount(5), '7.5');
  for (const qty of [1, 2, 3, 4, 5]) {
    const parcel = presetForQty(qty);
    assert.equal(parcel.weight, EXPECTED[qty].weight);
    assert.equal(parcel.id, EXPECTED[qty].id);
    assert.equal(parcel.mass_unit, 'oz');
    assert.equal(parcel.length, EXPECTED[qty].length);
    assert.equal(parcel.width, EXPECTED[qty].width);
    assert.equal(parcel.height, EXPECTED[qty].height);
  }
});

test('parcel presets list 1.5 oz per set and keep matching mailer sizes', () => {
  assert.equal(PARCEL_PRESETS.length, 5);
  PARCEL_PRESETS.forEach((preset, index) => {
    const qty = index + 1;
    assert.equal(preset.minQty, qty);
    assert.equal(preset.maxQty, qty);
    assert.equal(preset.weight, EXPECTED[qty].weight);
    assert.equal(preset.id, EXPECTED[qty].id);
    assert.equal(preset.mass_unit, 'oz');
  });
  const custom = DEFAULT_PRESETS.find((preset) => preset.id === 'custom');
  assert.equal(custom.weight, '1.5');
});

test('parseParcel and Shippo-ready serialization keep decimal ounce weights', () => {
  for (const weight of ['1.5', '3', '4.5', '6', '7.5']) {
    const parcel = parseParcel({
      weight,
      mass_unit: 'oz',
      length: '8',
      width: '6',
      height: '1',
      distance_unit: 'in',
    });
    assert.equal(parcel.weight, weight);
    assert.equal(parcel.mass_unit, 'oz');
    const encoded = JSON.parse(JSON.stringify({ parcels: [parcel] }));
    assert.equal(encoded.parcels[0].weight, weight);
  }
  const fromFallback = parseParcel({}, presetForQty(3));
  assert.equal(fromFallback.weight, '4.5');
  assert.equal(fromFallback.length, '8');
});

test('legacy 4/8/12 oz saved catalogs upgrade to 1.5 oz per set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-legacy-presets-'));
  const file = path.join(dir, 'package-presets.json');
  const legacy = [
    { id: 'mailer-1', label: '1 set — small mailer', minQty: 1, maxQty: 1, weight: '4', mass_unit: 'oz', length: '6', width: '4', height: '1', distance_unit: 'in' },
    { id: 'mailer-2-3', label: '2–3 sets — medium mailer', minQty: 2, maxQty: 3, weight: '8', mass_unit: 'oz', length: '8', width: '6', height: '1', distance_unit: 'in' },
    { id: 'mailer-4-5', label: '4–5 sets — large mailer', minQty: 4, maxQty: 5, weight: '12', mass_unit: 'oz', length: '9', width: '6', height: '2', distance_unit: 'in' },
    { id: 'custom', label: 'Custom', minQty: 1, maxQty: 99, weight: '4', mass_unit: 'oz', length: '6', width: '4', height: '1', distance_unit: 'in' },
  ];
  assert.equal(isLegacyDefaultCatalog(legacy), true);
  fs.writeFileSync(file, JSON.stringify({ presets: legacy }));
  const presets = new PackagePresets(file);
  const listed = presets.list();
  assert.equal(listed.find((preset) => preset.id === 'mailer-1').weight, '1.5');
  assert.equal(listed.find((preset) => preset.id === 'mailer-2').weight, '3');
  assert.equal(listed.find((preset) => preset.id === 'mailer-5').weight, '7.5');
  assert.equal(presets.forQty(2).id, 'mailer-2');
  assert.equal(presets.forQty(2).weight, '3');

  const customFile = path.join(dir, 'custom-presets.json');
  fs.writeFileSync(customFile, JSON.stringify({
    presets: listed.map((preset) => preset.id === 'mailer-1' ? Object.assign({}, preset, { weight: '2.2' }) : preset),
  }));
  const custom = new PackagePresets(customFile);
  assert.equal(custom.list().find((preset) => preset.id === 'mailer-1').weight, '2.2');
});

test('GET shipping defaults and rate quotes use 1.5 oz per set for 1–5 sets', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake);
  try {
    const listed = await call(app.server, 'GET', '/api/admin/package-presets', null, TOKEN);
    assert.equal(listed.status, 200);
    for (const qty of [1, 2, 3, 4, 5]) {
      const preset = listed.json.presets.find((item) => item.id === EXPECTED[qty].id);
      assert.equal(preset.weight, EXPECTED[qty].weight);
    }

    for (const qty of [1, 2, 3, 4, 5]) {
      const id = await paidOrder(s.inventory, app.handleStripeEvent, qty, 'cs_parcel_' + qty);
      const shipping = await call(app.server, 'GET', '/api/admin/orders/' + id + '/shipping', null, TOKEN);
      assert.equal(shipping.status, 200);
      assert.equal(shipping.json.defaultParcel.weight, EXPECTED[qty].weight);
      assert.equal(shipping.json.defaultParcel.id, EXPECTED[qty].id);
      assert.equal(shipping.json.defaultParcel.mass_unit, 'oz');
      assert.equal(shipping.json.config.presets.find((preset) => preset.id === EXPECTED[qty].id).weight, EXPECTED[qty].weight);

      const quoted = await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/rates', {}, TOKEN);
      assert.equal(quoted.status, 200);
      assert.equal(quoted.json.shipment.parcel.weight, EXPECTED[qty].weight);
      const shipmentCall = fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/shipments/').pop();
      assert.equal(shipmentCall.body.parcels[0].weight, EXPECTED[qty].weight);
      assert.equal(shipmentCall.body.parcels[0].mass_unit, 'oz');
    }

    const decimalQuoteId = await paidOrder(s.inventory, app.handleStripeEvent, 1, 'cs_parcel_decimal');
    const decimalQuoted = await call(app.server, 'POST', '/api/admin/orders/' + decimalQuoteId + '/shipping/rates', {
      parcel: { weight: '4.5', mass_unit: 'oz', length: '8', width: '6', height: '1', distance_unit: 'in' },
    }, TOKEN);
    assert.equal(decimalQuoted.status, 200);
    assert.equal(decimalQuoted.json.shipment.parcel.weight, '4.5');
    const decimalCall = fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/shipments/').pop();
    assert.equal(decimalCall.body.parcels[0].weight, '4.5');
  } finally {
    app.close();
  }
});

test('admin postage panel preselects the matching preset for the order set count', () => {
  const adminJs = fs.readFileSync(path.join(__dirname, '../../shop/admin/admin.js'), 'utf8');
  assert.match(adminJs, /function selectPresetOption/);
  assert.match(adminJs, /function presetIdForQty/);
  assert.match(adminJs, /function fillWorkScale/);
  assert.match(adminJs, /view\.savedParcel \|\| view\.defaultParcel/);
  assert.match(adminJs, /selectPresetOption\(\$\('\[data-ship-preset\]'\), presetId\)/);
  assert.match(adminJs, /\$\('\[data-work-preset\]'\)\.addEventListener\('change'/);
});

test('saved package scale weight carries into shipping defaults without rounding', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake);
  try {
    const one = await paidOrder(s.inventory, app.handleStripeEvent, 1, 'cs_saved_one');
    const savedOne = await call(app.server, 'POST', '/api/admin/orders/' + one + '/fulfillment/package', {
      presetId: 'mailer-1',
      scale: { unit: 'oz', weight: '1.5' },
    }, TOKEN);
    assert.equal(savedOne.status, 200);
    assert.equal(savedOne.json.parcel.weight, '1.5');
    assert.equal(savedOne.json.fulfillment.package.parcel.weight, '1.5');
    const shippingOne = await call(app.server, 'GET', '/api/admin/orders/' + one + '/shipping', null, TOKEN);
    assert.equal(shippingOne.json.savedParcel.weight, '1.5');
    assert.equal(shippingOne.json.savedPresetId, 'mailer-1');
    const quotedOne = await call(app.server, 'POST', '/api/admin/orders/' + one + '/shipping/rates', {}, TOKEN);
    assert.equal(quotedOne.status, 200);
    assert.equal(quotedOne.json.shipment.parcel.weight, '1.5');

    const two = await paidOrder(s.inventory, app.handleStripeEvent, 2, 'cs_saved_two');
    const savedTwo = await call(app.server, 'POST', '/api/admin/orders/' + two + '/fulfillment/package', {
      presetId: 'mailer-2',
      scale: { unit: 'oz', weight: '3' },
    }, TOKEN);
    assert.equal(savedTwo.json.parcel.weight, '3');
    const shippingTwo = await call(app.server, 'GET', '/api/admin/orders/' + two + '/shipping', null, TOKEN);
    assert.equal(shippingTwo.json.savedParcel.weight, '3');

    const custom = await paidOrder(s.inventory, app.handleStripeEvent, 1, 'cs_saved_decimal');
    const savedDecimal = await call(app.server, 'POST', '/api/admin/orders/' + custom + '/fulfillment/package', {
      presetId: 'mailer-1',
      scale: { unit: 'oz', weight: '1.5' },
    }, TOKEN);
    assert.equal(savedDecimal.json.parcel.weight, '1.5');
    const override = await call(app.server, 'POST', '/api/admin/orders/' + custom + '/fulfillment/package', {
      presetId: 'custom',
      scale: { unit: 'oz', weight: '4.5' },
    }, TOKEN);
    assert.equal(override.status, 200);
    assert.equal(override.json.parcel.weight, '4.5');
    const quotedDecimal = await call(app.server, 'POST', '/api/admin/orders/' + custom + '/shipping/rates', {}, TOKEN);
    assert.equal(quotedDecimal.json.shipment.parcel.weight, '4.5');
    const shipmentCall = fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/shipments/').pop();
    assert.equal(shipmentCall.body.parcels[0].weight, '4.5');
  } finally {
    app.close();
  }
});
