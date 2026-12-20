const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { Users } = require('../users');
const { createApp } = require('../server');
const { canonicalState, permissionMatrix } = require('../fulfillment');
const { scaleToParcelMass } = require('../scale');
const { parseParcel } = require('../shipping/parcel');
const { packingSlipForOrder, packingSlipHasInternalData } = require('../packing-slip');
const { loadShippingConfig } = require('../shipping/config');

const TOKEN = 'test-admin-token-0123456789abcdef';
const SHIPPO_TOKEN = 'shippo_test_fixture_token_do_not_leak';
const EMAIL = 'owner@domokuncafe.com';
const PASSWORD = 'correct-horse-battery';
const PIN = '2468';

function stores() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-fulfill-'));
  return {
    dir,
    inventory: new Inventory(path.join(dir, 'inventory.json')),
    notify: new NotifyList(path.join(dir, 'notify.json')),
    users: new Users(path.join(dir, 'users.json')),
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
        const raw = Buffer.concat(chunks);
        const text = raw.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (error) { json = null; }
        resolve({ status: res.statusCode, json, raw, text, headers: res.headers });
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
          id: 'pi_ful',
          metadata: {},
          latest_charge: {
            id: 'ch_ful',
            amount_refunded: 0,
            balance_transaction: { id: 'txn_ful', fee: 109, net: 1786, available_on: 1790000000 },
          },
        };
      },
    },
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get() { return 'application/json'; } },
    async text() { return JSON.stringify(body); },
    async arrayBuffer() { return Buffer.from(JSON.stringify(body)); },
  };
}

function validAddress(overrides) {
  return Object.assign({
    object_id: 'addr_' + Math.random().toString(16).slice(2, 10),
    name: 'Ada Buyer',
    street1: '215 Clayton St',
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
    labelExpires: options.labelExpires || Math.floor(Date.now() / 1000) + 3600,
  };
  function labelUrl(expires) {
    return 'https://shippo-delivery.example/label.pdf?Signature=abc&Expires=' + expires;
  }
  async function fetchImpl(url, init) {
    const parsed = new URL(url);
    if (parsed.hostname === 'shippo-delivery.example') {
      state.calls.push({ method: 'GET', path: parsed.pathname, labelDownload: true });
      return {
        ok: true,
        status: 200,
        headers: { get() { return 'application/pdf'; } },
        async arrayBuffer() { return Buffer.from('%PDF-4x6-fake'); },
        async text() { return '%PDF-4x6-fake'; },
      };
    }
    const method = (init && init.method) || 'GET';
    const body = init && init.body ? JSON.parse(init.body) : null;
    state.calls.push({ method, path: parsed.pathname + parsed.search, body });
    if (method === 'POST' && parsed.pathname === '/addresses/') {
      return jsonResponse(201, validAddress(body || {}));
    }
    if (method === 'POST' && parsed.pathname === '/shipments/') {
      return jsonResponse(201, {
        object_id: 'shp_1',
        rates: [{
          object_id: 'rate_usps_ga',
          provider: 'USPS',
          amount: '6.12',
          currency: 'USD',
          estimated_days: 3,
          shipment: 'shp_1',
          servicelevel: { name: 'Ground Advantage', token: 'usps_ground_advantage' },
        }],
      });
    }
    if (method === 'POST' && parsed.pathname === '/transactions/') {
      const tx = {
        object_id: 'txn_' + (state.transactions.length + 1),
        status: 'SUCCESS',
        rate: { object_id: body.rate, amount: '6.12', currency: 'USD', provider: 'USPS', servicelevel_name: 'Ground Advantage' },
        metadata: body.metadata,
        tracking_number: '9400111899223334445566',
        label_url: labelUrl(state.labelExpires),
        label_file_type: body.label_file_type,
        object_created: new Date().toISOString(),
      };
      state.transactions.push(tx);
      return jsonResponse(201, tx);
    }
    const txMatch = parsed.pathname.match(/^\/transactions\/([^/]+)$/);
    if (method === 'GET' && txMatch) {
      const tx = state.transactions.find((item) => item.object_id === txMatch[1]);
      if (!tx) return jsonResponse(404, { detail: 'not found' });
      return jsonResponse(200, Object.assign({}, tx, { label_url: labelUrl(Math.floor(Date.now() / 1000) + 7200) }));
    }
    if (method === 'GET' && parsed.pathname === '/transactions/') {
      return jsonResponse(200, { results: state.transactions });
    }
    if (method === 'POST' && parsed.pathname === '/refunds/') {
      return jsonResponse(201, { object_id: 'rfnd_1', status: 'SUCCESS', transaction: body.transaction });
    }
    return jsonResponse(404, { detail: 'unhandled' });
  }
  return { state, fetch: fetchImpl };
}

async function paidOrder(inventory, handleStripeEvent, location, session) {
  const held = await inventory.reserve({
    items: [{ variantId: 'pink-classic', qty: 1 }],
    location: location || 'home',
    cartToken: 'ful-' + session.id,
  });
  await inventory.attachSession(held.id, session.id, 'https://checkout.stripe.com/x');
  await handleStripeEvent({
    id: 'evt_' + session.id,
    type: 'checkout.session.completed',
    data: {
      object: Object.assign({
        payment_status: 'paid',
        metadata: { reservation_id: held.id },
        amount_subtotal: 1200,
        amount_total: location === 'cafe' ? 1299 : 1794,
        total_details: { amount_shipping: location === 'cafe' ? 0 : 495, amount_tax: 99, amount_discount: 0 },
        customer_details: { email: 'ada@example.com', name: 'Ada Buyer', phone: '+15555550123' },
        collected_information: {
          shipping_details: {
            name: 'Ada Buyer',
            address: { line1: '215 Clayton St', city: 'San Francisco', state: 'CA', postal_code: '94117', country: 'US' },
          },
        },
      }, session),
    },
  });
  return held.id;
}

async function boot(s, fake) {
  const made = createApp({
    inventory: s.inventory,
    notify: s.notify,
    users: s.users,
    stripe: fakeStripe(),
    adminToken: TOKEN,
    serveStatic: false,
    shippoToken: SHIPPO_TOKEN,
    shippingFetch: fake ? fake.fetch : undefined,
    shipping: fake ? { token: SHIPPO_TOKEN } : { token: '' },
    presetsPath: path.join(s.dir, 'package-presets.json'),
  });
  const server = await new Promise((resolve) => {
    const x = made.app.listen(0, '127.0.0.1', () => resolve(x));
  });
  return { server, close: () => server.close(), handleStripeEvent: made.handleStripeEvent };
}

async function staffAndAdmin(server) {
  await call(server, 'POST', '/api/admin/users/bootstrap', { email: EMAIL, password: PASSWORD, name: 'Owner' }, TOKEN);
  const admin = await call(server, 'POST', '/api/admin/login', { role: 'admin', email: EMAIL, password: PASSWORD });
  await call(server, 'POST', '/api/admin/users', { role: 'staff', name: 'Jordan Smith', username: 'jsmith', pin: PIN }, admin.json.token);
  const staff = await call(server, 'POST', '/api/admin/login', { role: 'staff', username: 'jsmith', pin: PIN });
  return { admin: admin.json.token, staff: staff.json.token };
}

async function verify(server, id, token) {
  return call(server, 'POST', '/api/admin/orders/' + id + '/fulfillment/verify', {
    lines: [{ variantId: 'pink-classic', verifiedQty: 1 }],
  }, token);
}

test('legacy statuses normalize without rewriting stored paid orders', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake);
  try {
    const id = await paidOrder(s.inventory, app.handleStripeEvent, 'home', { id: 'cs_legacy' });
    const listed = await call(app.server, 'GET', '/api/admin/orders', null, TOKEN);
    assert.equal(listed.json.orders[0].fulfillmentStatus, 'paid');
    assert.equal(listed.json.orders[0].fulfillmentState, 'unfulfilled');
    assert.equal(s.inventory.get(id).fulfillment.status, 'paid');
    assert.equal(canonicalState(s.inventory.get(id)), 'unfulfilled');

    await call(app.server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'packed' }, TOKEN);
    await call(app.server, 'POST', '/api/admin/orders/' + id + '/status', {
      status: 'shipped', trackingNumber: '9400111899223334445566',
    }, TOKEN);
    const shipped = await call(app.server, 'GET', '/api/admin/orders/' + id, null, TOKEN);
    assert.equal(shipped.json.fulfillmentStatus, 'shipped');
    assert.equal(shipped.json.fulfillmentState, 'in_transit');

    const pickup = await paidOrder(s.inventory, app.handleStripeEvent, 'cafe', { id: 'cs_pick_legacy' });
    await call(app.server, 'POST', '/api/admin/orders/' + pickup + '/status', { status: 'packed' }, TOKEN);
    const picked = await call(app.server, 'POST', '/api/admin/orders/' + pickup + '/status', { status: 'picked_up' }, TOKEN);
    assert.equal(picked.json.fulfillmentStatus, 'picked_up');
    assert.equal(picked.json.fulfillmentState, 'delivered');
  } finally {
    app.close();
  }
});

test('verified ship orders can pack from unfulfilled without start picking', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake);
  try {
    const id = await paidOrder(s.inventory, app.handleStripeEvent, 'home', { id: 'cs_pack_direct' });
    const blocked = await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'packed' }, TOKEN);
    assert.equal(blocked.status, 409);
    assert.equal((await verify(app.server, id, TOKEN)).status, 200);
    const packed = await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'packed' }, TOKEN);
    assert.equal(packed.status, 200);
    assert.equal(packed.json.fulfillmentState, 'packed');
    assert.equal(packed.json.fulfillment.auditLog.some((row) => row.action === 'transition' && row.from === 'unfulfilled' && row.to === 'packed'), true);
    assert.equal(packed.json.fulfillment.auditLog.some((row) => row.to === 'picking'), false);

    const pickup = await paidOrder(s.inventory, app.handleStripeEvent, 'cafe', { id: 'cs_pick_direct' });
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + pickup + '/fulfillment/verify', {
      lines: [{ variantId: 'pink-classic', verifiedQty: 1 }],
    }, TOKEN)).status, 200);
    const pickupPacked = await call(app.server, 'POST', '/api/admin/orders/' + pickup + '/fulfillment/transition', { status: 'packed' }, TOKEN);
    assert.equal(pickupPacked.json.fulfillmentState, 'packed');
    const picked = await call(app.server, 'POST', '/api/admin/orders/' + pickup + '/fulfillment/transition', { status: 'picked_up' }, TOKEN);
    assert.equal(picked.json.fulfillmentState, 'delivered');
  } finally {
    app.close();
  }
});

test('eight canonical states, invalid transitions, and pickup cafe path', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake);
  try {
    const id = await paidOrder(s.inventory, app.handleStripeEvent, 'home', { id: 'cs_states' });
    const unverifiedSkip = await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'packed' }, TOKEN);
    assert.equal(unverifiedSkip.status, 409);

    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'picking' }, TOKEN)).json.fulfillmentState, 'picking');
    const unverified = await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'packed' }, TOKEN);
    assert.equal(unverified.status, 409);
    assert.equal((await verify(app.server, id, TOKEN)).status, 200);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'packed' }, TOKEN)).json.fulfillmentState, 'packed');

    const noLabel = await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'label_created' }, TOKEN);
    assert.equal(noLabel.status, 409);

    await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/rates', {
      parcel: { weight: '4', mass_unit: 'oz', length: '6', width: '4', height: '1', distance_unit: 'in' },
    }, TOKEN);
    const bought = await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(bought.status, 200);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'label_created' }, TOKEN)).json.fulfillmentState, 'label_created');
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/handoff', {
      method: 'USPS counter', acceptanceNote: 'SCAN sheet 12/19',
    }, TOKEN)).json.fulfillmentState, 'handed_off');
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'in_transit' }, TOKEN)).json.fulfillmentState, 'in_transit');
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'delivered' }, TOKEN)).json.fulfillmentState, 'delivered');

    const other = await paidOrder(s.inventory, app.handleStripeEvent, 'home', { id: 'cs_ex' });
    const flagged = await call(app.server, 'POST', '/api/admin/orders/' + other + '/fulfillment/transition', {
      status: 'exception', note: 'Damaged mailer',
    }, TOKEN);
    assert.equal(flagged.json.fulfillmentState, 'exception');
    const log = flagged.json.fulfillment.auditLog;
    assert.ok(log.length >= 1);
    assert.equal(log[log.length - 1].action, 'transition');
  } finally {
    app.close();
  }
});

test('staff vs admin permission boundaries return 403', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake);
  try {
    const id = await paidOrder(s.inventory, app.handleStripeEvent, 'home', { id: 'cs_perm' });
    const tokens = await staffAndAdmin(app.server);
    assert.equal((await call(app.server, 'GET', '/api/admin/queues', null, tokens.staff)).status, 200);
    assert.equal((await verify(app.server, id, tokens.staff)).status, 200);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'picking' }, tokens.staff)).status, 200);
    assert.equal((await call(app.server, 'GET', '/api/admin/orders/' + id + '/packing-slip', null, tokens.staff)).status, 200);

    assert.equal((await call(app.server, 'GET', '/api/admin/users', null, tokens.staff)).status, 403);
    assert.equal((await call(app.server, 'GET', '/api/admin/inventory', null, tokens.staff)).status, 403);
    assert.equal((await call(app.server, 'GET', '/api/admin/export/orders', null, tokens.staff)).status, 403);
    assert.equal((await call(app.server, 'GET', '/api/admin/export/audit', null, tokens.staff)).status, 403);
    assert.equal((await call(app.server, 'POST', '/api/admin/package-presets', { presets: [] }, tokens.staff)).status, 403);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/override-verify', { reason: 'staff try' }, tokens.staff)).status, 403);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', {
      status: 'delivered', override: true,
    }, tokens.staff)).status, 403);

    await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/rates', {
      parcel: { weight: '4', mass_unit: 'oz', length: '6', width: '4', height: '1', distance_unit: 'in' },
    }, tokens.staff);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, tokens.staff)).status, 200);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/refund', {}, tokens.staff)).status, 403);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/refund', {}, tokens.admin)).status, 200);

    const matrix = permissionMatrix();
    assert.ok(matrix.staff.includes('reprint_label'));
    assert.ok(matrix.adminOnly.includes('void_label'));
    const perms = await call(app.server, 'GET', '/api/admin/permissions', null, tokens.staff);
    assert.equal(perms.json.can.voidLabel, false);
  } finally {
    app.close();
  }
});

test('SKU quantity verification rejects a wrong count', async () => {
  const s = stores();
  const app = await boot(s, createFakeShippo());
  try {
    const id = await paidOrder(s.inventory, app.handleStripeEvent, 'home', { id: 'cs_verify' });
    const bad = await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/verify', {
      lines: [{ variantId: 'pink-classic', verifiedQty: 2 }],
    }, TOKEN);
    assert.equal(bad.status, 409);
    const purchase = await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(purchase.status, 409);
    assert.match(purchase.json.error, /Verify every SKU/);
  } finally {
    app.close();
  }
});

test('scale units convert into the Shippo parcel payload', () => {
  assert.deepEqual(scaleToParcelMass({ unit: 'oz', weight: 4.5 }), { weight: '4.5', mass_unit: 'oz', source: { unit: 'oz', oz: 4.5 } });
  const lb = scaleToParcelMass({ unit: 'lb_oz', lb: 1, oz: 4 });
  assert.equal(lb.weight, '20');
  assert.equal(lb.mass_unit, 'oz');
  const grams = scaleToParcelMass({ unit: 'g', grams: 180 });
  assert.equal(grams.weight, '180');
  assert.equal(grams.mass_unit, 'g');
  const parcel = parseParcel({
    scale: { unit: 'lb_oz', lb: 0, oz: 8 },
    length: '8', width: '6', height: '1', distance_unit: 'in',
  });
  assert.equal(parcel.weight, '8');
  assert.equal(parcel.mass_unit, 'oz');
});

test('package presets can be edited by admin and applied with scale weight', async () => {
  const s = stores();
  const app = await boot(s, createFakeShippo());
  try {
    const listed = await call(app.server, 'GET', '/api/admin/package-presets', null, TOKEN);
    assert.ok(listed.json.presets.some((preset) => preset.id === 'mailer-1'));
    const saved = await call(app.server, 'POST', '/api/admin/package-presets', {
      presets: listed.json.presets.map((preset) => preset.id === 'mailer-1' ? Object.assign({}, preset, { weight: '5' }) : preset),
    }, TOKEN);
    assert.equal(saved.status, 200);
    assert.equal(saved.json.presets.find((preset) => preset.id === 'mailer-1').weight, '5');
    const id = await paidOrder(s.inventory, app.handleStripeEvent, 'home', { id: 'cs_preset' });
    const packed = await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/package', {
      presetId: 'mailer-1',
      scale: { unit: 'g', grams: 140 },
    }, TOKEN);
    assert.equal(packed.status, 200);
    assert.equal(packed.json.parcel.weight, '140');
    assert.equal(packed.json.parcel.mass_unit, 'g');
  } finally {
    app.close();
  }
});

test('reprint refreshes an expired URL and never purchases a second label', async () => {
  const s = stores();
  const fake = createFakeShippo({ labelExpires: Math.floor(Date.now() / 1000) - 20 });
  const app = await boot(s, fake);
  try {
    const id = await paidOrder(s.inventory, app.handleStripeEvent, 'home', { id: 'cs_reprint' });
    await verify(app.server, id, TOKEN);
    await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/rates', {
      parcel: { weight: '4', mass_unit: 'oz', length: '6', width: '4', height: '1', distance_unit: 'in' },
    }, TOKEN);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN)).status, 200);
    const postsBefore = fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/transactions/').length;
    const reprint = await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/reprint', {}, TOKEN);
    assert.equal(reprint.status, 200);
    assert.equal(reprint.json.purchasedAgain, false);
    assert.equal(reprint.json.print.pageSize, '4x6');
    assert.match(reprint.json.print.helper, /never silent|confirm/i);
    const reprintAgain = await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/reprint', {}, TOKEN);
    assert.equal(reprintAgain.status, 200);
    assert.equal(fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/transactions/').length, postsBefore);
    assert.ok(fake.state.calls.some((row) => row.method === 'GET' && /^\/transactions\/txn_/.test(row.path)));
    const file = await call(app.server, 'GET', '/api/admin/orders/' + id + '/shipping/label-file', null, TOKEN);
    assert.equal(file.status, 200);
    assert.match(String(file.headers['content-type']), /pdf/);
    assert.equal(fake.state.calls.filter((row) => row.method === 'POST' && row.path === '/transactions/').length, postsBefore);
  } finally {
    app.close();
  }
});

test('packing slip stays separate from postage and internal cost', async () => {
  const s = stores();
  const app = await boot(s, createFakeShippo());
  try {
    const id = await paidOrder(s.inventory, app.handleStripeEvent, 'home', { id: 'cs_slip' });
    await verify(app.server, id, TOKEN);
    const slip = await call(app.server, 'GET', '/api/admin/orders/' + id + '/packing-slip', null, TOKEN);
    assert.equal(slip.status, 200);
    assert.equal(slip.json.kind, 'packing-slip');
    assert.equal(slip.json.postagePurchased, false);
    assert.equal(slip.json.customerName, 'Ada Buyer');
    assert.ok(slip.json.lines[0].sku);
    assert.equal(slip.json.lines[0].qty, 1);
    assert.equal(slip.json.thankYou.includes('Domo Cafe'), true);
    assert.equal(packingSlipHasInternalData(slip.json), false);
    assert.equal(JSON.stringify(slip.json).includes('6.12'), false);
    assert.equal(JSON.stringify(slip.json).includes(SHIPPO_TOKEN), false);
    const local = packingSlipForOrder(s.inventory.get(id));
    assert.equal(local.postagePurchased, false);
  } finally {
    app.close();
  }
});

test('daily queues, batch handoff, and acceptance notes', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake);
  try {
    const id = await paidOrder(s.inventory, app.handleStripeEvent, 'home', { id: 'cs_queue' });
    const queues = await call(app.server, 'GET', '/api/admin/queues', null, TOKEN);
    assert.equal(queues.status, 200);
    assert.ok(queues.json.counts.to_pick >= 1);
    await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'picking' }, TOKEN);
    await verify(app.server, id, TOKEN);
    await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'packed' }, TOKEN);
    await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/rates', {
      parcel: { weight: '4', mass_unit: 'oz', length: '6', width: '4', height: '1', distance_unit: 'in' },
    }, TOKEN);
    await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/transition', { status: 'label_created' }, TOKEN);
    const ready = await call(app.server, 'GET', '/api/admin/queues?queue=ready_handoff', null, TOKEN);
    assert.equal(ready.json.orders.length, 1);
    const batch = await call(app.server, 'POST', '/api/admin/handoff/batch', {
      method: 'USPS pickup',
      acceptanceNote: 'Carrier accepted 1 parcel',
    }, TOKEN);
    assert.equal(batch.json.handedOff, 1);
    const noted = await call(app.server, 'POST', '/api/admin/orders/' + id + '/fulfillment/note', {
      note: 'USPS counter receipt 8841',
    }, TOKEN);
    assert.equal(noted.json.fulfillment.handoff.acceptanceNote, 'USPS counter receipt 8841');
    assert.ok(noted.json.fulfillment.auditLog.some((row) => row.action === 'handoff.batch'));
    assert.ok(noted.json.fulfillment.auditLog.some((row) => row.action === 'acceptance.note'));
  } finally {
    app.close();
  }
});

test('customer shipping stays separate from actual label cost after fulfillment', async () => {
  const s = stores();
  const fake = createFakeShippo();
  const app = await boot(s, fake);
  try {
    const id = await paidOrder(s.inventory, app.handleStripeEvent, 'home', { id: 'cs_money' });
    await verify(app.server, id, TOKEN);
    await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/rates', {
      parcel: { weight: '4', mass_unit: 'oz', length: '6', width: '4', height: '1', distance_unit: 'in' },
    }, TOKEN);
    const bought = await call(app.server, 'POST', '/api/admin/orders/' + id + '/shipping/purchase', { rateId: 'rate_usps_ga' }, TOKEN);
    assert.equal(bought.json.customerShippingCents, 495);
    assert.equal(bought.json.actualLabelCostCents, 612);
    const stored = s.inventory.get(id);
    assert.equal(stored.order.amountShipping, 495);
    assert.equal(stored.shipping.current.actual_label_cost_cents, 612);
    const config = loadShippingConfig({ token: SHIPPO_TOKEN });
    assert.equal(config.labelFileType, 'PDF_4x6');
    const override = loadShippingConfig({ token: SHIPPO_TOKEN, labelFileType: 'PDF' });
    assert.equal(override.labelFileType, 'PDF');
  } finally {
    app.close();
  }
});
