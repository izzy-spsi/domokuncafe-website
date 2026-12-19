const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { createApp } = require('../server');
const { buildFulfillmentMessages } = require('../order-email');

const TOKEN = 'test-admin-token-0123456789abcdef';
const FROM = 'Domo Cafe <orders@domokuncafe.com>';
const ALERT_TO = 'orders@domokuncafe.com';
const TRACKING = '9400111899223334445566';
const TRACKING_2 = '9400111899223334445577';

let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

function sample(overrides) {
  return Object.assign({
    id: 'res_testorder1',
    status: 'fulfilled',
    location: 'home',
    items: [{ variantId: 'pink-classic', qty: 2 }, { variantId: 'white-chef', qty: 1 }],
    order: {
      email: 'hailey@example.com',
      customerName: 'Hailey <Guest>',
      shippingAddress: {
        name: 'Hailey <Guest>',
        line1: '100 Main St',
        line2: 'Apt 2',
        city: 'Buena Park',
        state: 'CA',
        postalCode: '90620',
        country: 'US',
      },
    },
  }, overrides || {});
}

function blob(message) {
  return [message.subject, message.text, message.html].join('\n');
}

function assertCafeCopy(message) {
  const prose = message.subject + '\n' + message.text;
  const all = prose + '\n' + message.html;
  assert.match(all, /Domo Cafe/);
  assert.doesNotMatch(all, /DOMO/);
  assert.doesNotMatch(prose, /wait|crowd/i);
  assert.doesNotMatch(prose, /["“”]/);
  assert.doesNotMatch(all, /Ste R/);
}

function shippedReservation(tracking, history) {
  const fulfillment = {
    status: 'shipped',
    history: history || [{ status: 'shipped', at: Date.parse('2026-12-18T15:04:05.000Z'), by: 'user_1 (staff)' }],
  };
  if (tracking !== undefined) fulfillment.tracking = tracking;
  return sample({ fulfillment });
}

test('shipped email includes the order, items, destination, and tracking when stored', () => serial(() => {
  const messages = buildFulfillmentMessages(shippedReservation({
    carrier: 'USPS',
    number: TRACKING,
  }), { alertTo: ALERT_TO });
  assert.equal(messages.customer.to, 'hailey@example.com');
  assert.equal(messages.customer.subject, 'Your Domo Cafe order res_testorder1 has shipped');
  assert.match(messages.customer.text, /Your Domo Cafe order has shipped/);
  assert.match(messages.customer.text, /Order res_testorder1/);
  assert.match(messages.customer.text, /Pink Classic keycap keychain set × 2/);
  assert.match(messages.customer.text, /White Chef keycap keychain set × 1/);
  assert.match(messages.customer.text, /Carrier: USPS/);
  assert.match(messages.customer.text, /Tracking number: 9400111899223334445566/);
  assert.match(messages.customer.text, /Ship to/);
  assert.match(messages.customer.text, /100 Main St/);
  assert.match(messages.customer.text, /Apt 2/);
  assert.match(messages.customer.text, /Buena Park, CA 90620/);
  assert.match(messages.customer.text, /8340 La Palma Ave, Unit R, Buena Park, CA 90620/);
  assert.match(messages.customer.html, /Hailey &lt;Guest&gt;/);
  assert.doesNotMatch(messages.customer.html, /Hailey <Guest>/);
  assert.doesNotMatch(blob(messages.customer), /picked up/i);
  assertCafeCopy(messages.customer);

  assert.equal(messages.alert.to, ALERT_TO);
  assert.equal(messages.alert.subject, 'Domo Cafe order res_testorder1 is Shipped');
  assert.match(messages.alert.text, /Status: Shipped/);
  assert.match(messages.alert.text, /Customer: Hailey <Guest>/);
  assert.match(messages.alert.text, /Email: hailey@example.com/);
  assert.match(messages.alert.text, /Pink Classic keycap keychain set × 2/);
  assert.match(messages.alert.text, /Carrier: USPS/);
  assert.match(messages.alert.text, /Tracking number: 9400111899223334445566/);
  assert.match(messages.alert.text, /Marked by: user_1 \(staff\)/);
  assert.match(messages.alert.text, /Marked at: 2026-12-18T15:04:05.000Z/);
  assert.match(messages.alert.html, /Hailey &lt;Guest&gt;/);
  assert.doesNotMatch(messages.alert.html, /Hailey <Guest>/);
  assert.doesNotMatch(messages.alert.text, /Marked by: old/);
  assertCafeCopy(messages.alert);
}));

test('shipped email uses the latest transition and omits tracking fields that are missing', () => serial(() => {
  const latest = buildFulfillmentMessages(shippedReservation({ number: TRACKING }, [
    { status: 'shipped', at: Date.parse('2026-12-01T00:00:00.000Z'), by: 'old (staff)' },
    { status: 'packed', at: Date.parse('2026-12-02T00:00:00.000Z'), by: 'old (staff)' },
    { status: 'shipped', at: Date.parse('2026-12-18T15:04:05.000Z'), by: 'new (staff)' },
  ]), { alertTo: ALERT_TO });
  assert.match(latest.alert.text, /Marked by: new \(staff\)/);
  assert.match(latest.alert.text, /Marked at: 2026-12-18T15:04:05.000Z/);
  assert.doesNotMatch(latest.alert.text, /old \(staff\)/);
  assert.match(latest.customer.text, /Tracking number: 9400111899223334445566/);
  assert.doesNotMatch(latest.customer.text, /Carrier:/);
  assertCafeCopy(latest.customer);
  assertCafeCopy(latest.alert);

  const carrierOnly = buildFulfillmentMessages(shippedReservation({ carrier: 'USPS' }, []), { alertTo: ALERT_TO });
  assert.match(carrierOnly.customer.text, /Your Domo Cafe order has shipped/);
  assert.match(carrierOnly.customer.text, /Carrier: USPS/);
  assert.match(carrierOnly.customer.text, /100 Main St/);
  assert.doesNotMatch(carrierOnly.customer.text, /Tracking number:/);
  assert.doesNotMatch(carrierOnly.alert.text, /Tracking number:/);
  assert.doesNotMatch(blob(carrierOnly.customer) + blob(carrierOnly.alert), /Marked by|Marked at/);

  const neither = buildFulfillmentMessages(shippedReservation(undefined, []), { alertTo: ALERT_TO });
  assert.match(neither.customer.text, /Your Domo Cafe order has shipped/);
  assert.match(neither.customer.text, /Pink Classic keycap keychain set × 2/);
  assert.match(neither.customer.text, /Ship to/);
  assert.match(neither.customer.text, /Apt 2/);
  assert.doesNotMatch(blob(neither.customer) + blob(neither.alert), /Carrier:|Tracking number:/);
  assertCafeCopy(neither.customer);
  assertCafeCopy(neither.alert);
}));

test('picked up email names Domo Cafe and the cafe address, with no tracking', () => serial(() => {
  const messages = buildFulfillmentMessages(sample({
    location: 'cafe',
    items: [{ variantId: 'white-chef', qty: 1 }],
    order: { email: 'hailey@example.com', customerName: 'Hailey Guest', shippingAddress: null },
    fulfillment: {
      status: 'picked_up',
      tracking: { carrier: 'USPS', number: TRACKING },
      history: [{ status: 'picked_up', at: Date.parse('2026-12-18T18:00:00.000Z'), by: 'jordan (staff)' }],
    },
  }), { alertTo: ALERT_TO });
  assert.equal(messages.customer.subject, 'Your Domo Cafe order res_testorder1 has been picked up');
  assert.match(messages.customer.text, /Your Domo Cafe order has been picked up at Domo Cafe, 8340 La Palma Ave, Unit R, Buena Park, CA 90620/);
  assert.match(messages.customer.text, /Order res_testorder1/);
  assert.match(messages.customer.text, /White Chef keycap keychain set × 1/);
  assert.doesNotMatch(blob(messages.customer), /has shipped|Carrier:|Tracking number:|Ship to/);
  assertCafeCopy(messages.customer);

  assert.equal(messages.alert.subject, 'Domo Cafe order res_testorder1 is Picked up');
  assert.match(messages.alert.text, /Status: Picked up/);
  assert.match(messages.alert.text, /Customer: Hailey Guest/);
  assert.match(messages.alert.text, /Email: hailey@example.com/);
  assert.match(messages.alert.text, /White Chef keycap keychain set × 1/);
  assert.match(messages.alert.text, /Marked by: jordan \(staff\)/);
  assert.match(messages.alert.text, /Marked at: 2026-12-18T18:00:00.000Z/);
  assert.doesNotMatch(blob(messages.alert), /Carrier:|Tracking number:/);
  assertCafeCopy(messages.alert);

  const unnamed = buildFulfillmentMessages(sample({
    order: { email: '', customerName: '', shippingAddress: null },
    fulfillment: { status: 'picked_up', history: [{ status: 'picked_up' }] },
  }), { status: 'picked_up', alertTo: ALERT_TO });
  assert.equal(unnamed.customer, null);
  assert.match(unnamed.alert.text, /Customer: not collected/);
  assert.match(unnamed.alert.text, /Email: not collected/);
  assert.doesNotMatch(unnamed.alert.text, /Marked by|Marked at/);
  assert.equal(buildFulfillmentMessages(sample(), { status: 'packed' }).customer, null);
  assert.equal(buildFulfillmentMessages(sample(), { status: 'packed' }).alert, null);
}));

test('fulfillment email claim is once per transition', () => serial(async () => {
  const inventory = new Inventory(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'domo-claim-')), 'inventory.json'));
  const held = await inventory.reserve({
    items: [{ variantId: 'pink-classic', qty: 1 }],
    location: 'home',
    cartToken: 'claim-cart',
  });
  await inventory.fulfill(held.id, 'cs_claim');
  assert.equal((await inventory.claimFulfillmentEmail(held.id, 'paid')).skipped, true);
  assert.equal((await inventory.claimFulfillmentEmail('res_missing', 'shipped')).missing, true);
  await inventory.setFulfillmentStatus(held.id, { status: 'packed', by: 'ada' });
  assert.equal((await inventory.claimFulfillmentEmail(held.id, 'shipped')).skipped, true);

  await inventory.setFulfillmentStatus(held.id, {
    status: 'shipped', trackingNumber: TRACKING, carrier: 'USPS', by: 'ada',
  });
  const first = await inventory.claimFulfillmentEmail(held.id, 'shipped');
  assert.equal(first.claimed, true);
  assert.equal(first.by, 'ada');
  const again = await inventory.claimFulfillmentEmail(held.id, 'shipped');
  assert.equal(again.already, true);
  assert.equal(again.key, first.key);

  await inventory.setFulfillmentStatus(held.id, { status: 'packed', by: 'ada' });
  assert.equal((await inventory.claimFulfillmentEmail(held.id, 'shipped')).skipped, true);
  await inventory.setFulfillmentStatus(held.id, {
    status: 'shipped', trackingNumber: TRACKING_2, by: 'bea',
  });
  const next = await inventory.claimFulfillmentEmail(held.id, 'shipped');
  assert.equal(next.claimed, true);
  assert.equal(next.by, 'bea');
  assert.notEqual(next.key, first.key);
  assert.equal(Object.keys(inventory.get(held.id).fulfillmentEmails).length, 2);
}));

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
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

function stripeFor(session) {
  return {
    checkout: { sessions: { async retrieve() { return session; } } },
    paymentIntents: { async retrieve() { return { metadata: {}, latest_charge: null }; } },
  };
}

function checkoutSession(id) {
  return {
    id,
    customer_details: { email: 'hailey@example.com', name: 'Hailey <Guest>', phone: '415-555-0100' },
    collected_information: {
      shipping_details: {
        name: 'Hailey <Guest>',
        address: { line1: '100 Main St', line2: 'Apt 2', city: 'Buena Park', state: 'CA', postal_code: '90620', country: 'US' },
      },
    },
    amount_subtotal: 2598,
    amount_total: 2812,
    total_details: { amount_shipping: 0, amount_tax: 214, amount_discount: 0 },
    currency: 'usd',
  };
}

async function readyOrder(inventory, { location, items, order, sessionId }) {
  const held = await inventory.reserve({ items, location, cartToken: 'cart-' + sessionId });
  await inventory.attachSession(held.id, sessionId, 'https://checkout.stripe.com/c/' + sessionId);
  await inventory.fulfill(held.id, sessionId);
  if (order) await inventory.setOrder(held.id, order);
  return held.id;
}

function appWith(inventory, { resendApiKey, fetchImpl, sendOrderMail, stripe }) {
  return createApp({
    inventory,
    stripe: stripe === undefined ? null : stripe,
    adminToken: TOKEN,
    serveStatic: false,
    resendApiKey: resendApiKey == null ? '' : resendApiKey,
    orderEmailFrom: FROM,
    orderAlertTo: ALERT_TO,
    fetchImpl,
    sendOrderMail,
  });
}

test('marking shipped emails the buyer and the shop once per transition', () => serial(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-ship-mail-'));
  const inventory = new Inventory(path.join(dir, 'inventory.json'));
  const session = checkoutSession('cs_ship_mail');
  const id = await readyOrder(inventory, {
    location: 'home',
    items: [{ variantId: 'pink-classic', qty: 2 }, { variantId: 'white-chef', qty: 1 }],
    order: {
      email: 'hailey@example.com',
      customerName: 'Hailey <Guest>',
      shippingAddress: {
        name: 'Hailey <Guest>',
        line1: '100 Main St',
        line2: 'Apt 2',
        city: 'Buena Park',
        state: 'CA',
        postalCode: '90620',
        country: 'US',
      },
    },
    sessionId: session.id,
  });
  const calls = [];
  const { app, notifyFulfillment } = appWith(inventory, {
    resendApiKey: 're_test_shop_key',
    stripe: stripeFor(session),
    fetchImpl: async (url, opts) => {
      calls.push({
        url,
        body: JSON.parse(opts.body),
        key: opts.headers['Idempotency-Key'],
        auth: opts.headers.Authorization,
      });
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });
  const server = await listen(app);
  try {
    const statusPath = '/api/admin/orders/' + id + '/status';
    assert.equal((await call(server, 'POST', statusPath, { status: 'packed' }, TOKEN)).status, 200);
    assert.equal(calls.length, 0);
    assert.equal((await call(server, 'POST', statusPath, { status: 'picked_up' }, TOKEN)).status, 400);
    assert.equal((await call(server, 'POST', statusPath, { status: 'shipped' }, TOKEN)).status, 400);
    assert.equal(calls.length, 0);

    const shipped = await call(server, 'POST', statusPath, { status: 'shipped', trackingNumber: '9400 1118 9922 3334 4455 66' }, TOKEN);
    assert.equal(shipped.status, 200);
    assert.equal(shipped.json.fulfillmentStatus, 'shipped');
    assert.equal(shipped.json.trackingNumber, TRACKING);
    const entry = shipped.json.history[shipped.json.history.length - 1];
    const index = shipped.json.history.length - 1;
    assert.equal(entry.by, 'break-glass (admin)');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://api.resend.com/emails');
    assert.equal(calls[0].auth, 'Bearer re_test_shop_key');
    assert.equal(calls[0].body.from, FROM);
    assert.deepEqual(calls[0].body.to, ['hailey@example.com']);
    assert.equal(calls[0].body.subject, 'Your Domo Cafe order ' + id + ' has shipped');
    assert.match(calls[0].body.text, /Your Domo Cafe order has shipped/);
    assert.match(calls[0].body.text, /Pink Classic keycap keychain set × 2/);
    assert.match(calls[0].body.text, /White Chef keycap keychain set × 1/);
    assert.match(calls[0].body.text, /Carrier: USPS/);
    assert.match(calls[0].body.text, /Tracking number: 9400111899223334445566/);
    assert.match(calls[0].body.text, /100 Main St/);
    assert.match(calls[0].body.text, /Apt 2/);
    assert.match(calls[0].body.html, /Hailey &lt;Guest&gt;/);
    assert.doesNotMatch(calls[0].body.html, /Hailey <Guest>/);
    assert.equal(calls[0].key, 'domo-order-' + id + '-shipped-' + index + '-' + entry.at + '-hailey@example.com');
    assert.equal(calls[1].body.from, FROM);
    assert.deepEqual(calls[1].body.to, [ALERT_TO]);
    assert.equal(calls[1].body.subject, 'Domo Cafe order ' + id + ' is Shipped');
    assert.match(calls[1].body.text, /Status: Shipped/);
    assert.match(calls[1].body.text, /Customer: Hailey <Guest>/);
    assert.match(calls[1].body.text, /Email: hailey@example.com/);
    assert.match(calls[1].body.text, /Pink Classic keycap keychain set × 2/);
    assert.match(calls[1].body.text, /White Chef keycap keychain set × 1/);
    assert.match(calls[1].body.text, /Carrier: USPS/);
    assert.match(calls[1].body.text, /Tracking number: 9400111899223334445566/);
    assert.match(calls[1].body.text, /Marked by: break-glass \(admin\)/);
    assert.match(calls[1].body.text, new RegExp('Marked at: ' + new Date(entry.at).toISOString()));
    assert.equal(calls[1].key, 'domo-order-' + id + '-shipped-' + index + '-' + entry.at + '-' + ALERT_TO);
    assertCafeCopy({ subject: calls[0].body.subject, text: calls[0].body.text, html: calls[0].body.html });
    assertCafeCopy({ subject: calls[1].body.subject, text: calls[1].body.text, html: calls[1].body.html });

    assert.equal((await call(server, 'POST', statusPath, { status: 'shipped', trackingNumber: TRACKING }, TOKEN)).status, 400);
    assert.equal((await call(server, 'POST', '/api/admin/orders/' + id + '/edit', { email: 'other@example.com' }, TOKEN)).status, 400);
    const refreshed = await call(server, 'POST', '/api/admin/orders/' + id + '/refresh', {}, TOKEN);
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.fulfillmentStatus, 'shipped');
    await notifyFulfillment(id);
    assert.equal(calls.length, 2, 'the same shipped transition is not emailed again');

    assert.equal((await call(server, 'POST', statusPath, { status: 'packed' }, TOKEN)).json.fulfillmentStatus, 'packed');
    assert.equal(calls.length, 2);
    const again = await call(server, 'POST', statusPath, { status: 'shipped', trackingNumber: TRACKING_2, carrier: 'UPS' }, TOKEN);
    assert.equal(again.status, 200);
    assert.equal(calls.length, 4);
    assert.match(calls[2].body.text, /Tracking number: 9400111899223334445577/);
    assert.match(calls[2].body.text, /Carrier: UPS/);
    assert.doesNotMatch(calls[2].body.text, new RegExp(TRACKING));
    const againEntry = again.json.history[again.json.history.length - 1];
    assert.equal(again.json.history.length, shipped.json.history.length + 2);
    assert.match(calls[3].body.text, new RegExp('Marked at: ' + new Date(againEntry.at).toISOString()));
    assert.notEqual(calls[2].key, calls[0].key);
    assert.equal(Object.keys(inventory.get(id).fulfillmentEmails).length, 2);
  } finally {
    server.close();
  }
}));

test('marking picked up emails the buyer and the shop once', () => serial(async () => {
  const inventory = new Inventory(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'domo-pick-mail-')), 'inventory.json'));
  const id = await readyOrder(inventory, {
    location: 'cafe',
    items: [{ variantId: 'pink-classic', qty: 1 }, { variantId: 'white-chef', qty: 1 }],
    order: { email: 'bo@example.com', customerName: 'Bo Pickup', shippingAddress: null },
    sessionId: 'cs_pick_mail',
  });
  const calls = [];
  const { app, notifyFulfillment } = appWith(inventory, {
    resendApiKey: 're_test_shop_key',
    fetchImpl: async (url, opts) => {
      calls.push(JSON.parse(opts.body));
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });
  const server = await listen(app);
  try {
    const statusPath = '/api/admin/orders/' + id + '/status';
    await call(server, 'POST', statusPath, { status: 'packed' }, TOKEN);
    assert.equal((await call(server, 'POST', statusPath, { status: 'shipped', trackingNumber: TRACKING }, TOKEN)).status, 400);
    const picked = await call(server, 'POST', statusPath, { status: 'picked_up' }, TOKEN);
    assert.equal(picked.status, 200);
    assert.equal(picked.json.fulfillmentStatus, 'picked_up');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].from, FROM);
    assert.deepEqual(calls[0].to, ['bo@example.com']);
    assert.match(calls[0].text, /Your Domo Cafe order has been picked up at Domo Cafe, 8340 La Palma Ave, Unit R, Buena Park, CA 90620/);
    assert.match(calls[0].text, /Order /);
    assert.match(calls[0].text, new RegExp(id));
    assert.match(calls[0].text, /Pink Classic keycap keychain set × 1/);
    assert.match(calls[0].text, /White Chef keycap keychain set × 1/);
    assert.doesNotMatch(calls[0].text + calls[0].html, /Carrier:|Tracking number:|has shipped/);
    assert.equal(calls[1].subject, 'Domo Cafe order ' + id + ' is Picked up');
    assert.deepEqual(calls[1].to, [ALERT_TO]);
    assert.match(calls[1].text, /Status: Picked up/);
    assert.match(calls[1].text, /Customer: Bo Pickup/);
    assert.match(calls[1].text, /Email: bo@example.com/);
    assert.match(calls[1].text, /Pink Classic keycap keychain set × 1/);
    assert.match(calls[1].text, /White Chef keycap keychain set × 1/);
    const entry = picked.json.history[picked.json.history.length - 1];
    assert.match(calls[1].text, /Marked by: break-glass \(admin\)/);
    assert.match(calls[1].text, new RegExp('Marked at: ' + new Date(entry.at).toISOString()));
    assertCafeCopy({ subject: calls[0].subject, text: calls[0].text, html: calls[0].html });
    assertCafeCopy({ subject: calls[1].subject, text: calls[1].text, html: calls[1].html });

    assert.equal((await call(server, 'POST', statusPath, { status: 'picked_up' }, TOKEN)).status, 400);
    await notifyFulfillment(id);
    assert.equal(calls.length, 2);
    assert.equal((await call(server, 'POST', statusPath, { status: 'packed' }, TOKEN)).json.fulfillmentStatus, 'packed');
    assert.equal(calls.length, 2);
  } finally {
    server.close();
  }
}));

test('a shipped order with no buyer email still alerts the shop', () => serial(async () => {
  const inventory = new Inventory(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'domo-no-buyer-')), 'inventory.json'));
  const id = await readyOrder(inventory, {
    location: 'home',
    items: [{ variantId: 'white-chef', qty: 1 }],
    order: { email: '', customerName: 'Walk In', shippingAddress: { name: 'Walk In', line1: '9 Oak St', city: 'Irvine', state: 'CA', postalCode: '92618', country: 'US' } },
    sessionId: 'cs_no_buyer',
  });
  const calls = [];
  const { app } = appWith(inventory, {
    resendApiKey: 're_test_shop_key',
    fetchImpl: async (url, opts) => {
      calls.push(JSON.parse(opts.body));
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });
  const server = await listen(app);
  try {
    await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'packed' }, TOKEN);
    const shipped = await call(server, 'POST', '/api/admin/orders/' + id + '/status', {
      status: 'shipped', trackingNumber: TRACKING,
    }, TOKEN);
    assert.equal(shipped.status, 200);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].to, [ALERT_TO]);
    assert.match(calls[0].text, /Email: not collected/);
    assert.match(calls[0].text, /Customer: Walk In/);
    assert.match(calls[0].text, /White Chef keycap keychain set × 1/);
    assert.match(calls[0].text, /Tracking number: 9400111899223334445566/);
    assert.doesNotMatch(calls[0].text, /hailey@example.com/);
  } finally {
    server.close();
  }
}));

test('a missing Resend key still saves shipped and does not claim or send', () => serial(async () => {
  const inventory = new Inventory(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'domo-no-key-')), 'inventory.json'));
  const id = await readyOrder(inventory, {
    location: 'home',
    items: [{ variantId: 'pink-classic', qty: 1 }],
    order: { email: 'hailey@example.com', customerName: 'Hailey Guest', shippingAddress: { name: 'Hailey Guest', line1: '100 Main St', city: 'Buena Park', state: 'CA', postalCode: '90620', country: 'US' } },
    sessionId: 'cs_no_key',
  });
  let fetched = false;
  const errors = [];
  const original = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  const { app } = appWith(inventory, {
    resendApiKey: '',
    fetchImpl: async () => { fetched = true; throw new Error('should not send'); },
  });
  const server = await listen(app);
  try {
    await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'packed' }, TOKEN);
    const shipped = await call(server, 'POST', '/api/admin/orders/' + id + '/status', {
      status: 'shipped', trackingNumber: TRACKING,
    }, TOKEN);
    assert.equal(shipped.status, 200);
    assert.equal(shipped.json.fulfillmentStatus, 'shipped');
    assert.equal(shipped.json.trackingNumber, TRACKING);
    assert.equal(fetched, false);
    assert.equal(inventory.get(id).fulfillmentEmails, undefined);
    assert.match(errors.join('\n'), new RegExp('Fulfillment email skipped: set RESEND_API_KEY on the shop server. ' + id));
  } finally {
    console.error = original;
    server.close();
  }
}));

test('a Resend error still saves the status and does not send that transition again', () => serial(async () => {
  const inventory = new Inventory(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'domo-resend-fail-')), 'inventory.json'));
  const id = await readyOrder(inventory, {
    location: 'cafe',
    items: [{ variantId: 'white-chef', qty: 1 }],
    order: { email: 'bo@example.com', customerName: 'Bo Pickup' },
    sessionId: 'cs_resend_fail',
  });
  const calls = [];
  const errors = [];
  const original = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  const apiKey = 're_test_failing_key';
  const { app, notifyFulfillment } = appWith(inventory, {
    resendApiKey: apiKey,
    fetchImpl: async (url, opts) => {
      calls.push(opts.headers.Authorization);
      return { ok: false, status: 502, text: async () => 'mailbox down' };
    },
  });
  const server = await listen(app);
  try {
    await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'packed' }, TOKEN);
    const picked = await call(server, 'POST', '/api/admin/orders/' + id + '/status', { status: 'picked_up' }, TOKEN);
    assert.equal(picked.status, 200);
    assert.equal(picked.json.fulfillmentStatus, 'picked_up');
    assert.deepEqual(calls, ['Bearer ' + apiKey]);
    assert.match(errors.join('\n'), /Fulfillment email failed/);
    assert.match(errors.join('\n'), /Resend 502/);
    assert.equal(errors.some((line) => line.includes(apiKey)), false);
    const claims = inventory.get(id).fulfillmentEmails;
    assert.equal(Object.keys(claims).length, 1);
    await notifyFulfillment(id);
    assert.equal(calls.length, 1);
    assert.equal((await call(server, 'GET', '/api/admin/orders/' + id, null, TOKEN)).json.fulfillmentStatus, 'picked_up');
  } finally {
    console.error = original;
    server.close();
  }
}));

test('handoff, in transit, and pickup delivered email once', () => serial(async () => {
  const inventory = new Inventory(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'domo-flow-mail-')), 'inventory.json'));
  const shipId = await readyOrder(inventory, {
    location: 'home',
    items: [{ variantId: 'pink-classic', qty: 1 }],
    order: {
      email: 'hailey@example.com',
      customerName: 'Hailey Guest',
      shippingAddress: { name: 'Hailey Guest', line1: '100 Main St', city: 'Buena Park', state: 'CA', postalCode: '90620', country: 'US' },
    },
    sessionId: 'cs_flow_ship',
  });
  const pickupId = await readyOrder(inventory, {
    location: 'cafe',
    items: [{ variantId: 'white-chef', qty: 1 }],
    order: { email: 'bo@example.com', customerName: 'Bo Pickup' },
    sessionId: 'cs_flow_pick',
  });
  const calls = [];
  const { app } = appWith(inventory, {
    resendApiKey: 're_test_shop_key',
    fetchImpl: async (url, opts) => {
      calls.push(JSON.parse(opts.body));
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });
  const server = await listen(app);
  try {
    const handed = await call(server, 'POST', '/api/admin/orders/' + shipId + '/fulfillment/transition', {
      status: 'in_transit', override: true, trackingNumber: TRACKING, carrier: 'USPS',
    }, TOKEN);
    assert.equal(handed.status, 200);
    assert.equal(handed.json.fulfillmentState, 'in_transit');
    assert.equal(calls.length, 2);
    assert.match(calls[0].text, /Your Domo Cafe order has shipped/);
    assert.match(calls[0].text, /Tracking number: 9400111899223334445566/);
    assert.match(calls[1].text, /Status: Shipped/);
    assert.match(calls[1].text, /Marked by: break-glass \(admin\)/);

    assert.equal((await call(server, 'POST', '/api/admin/orders/' + shipId + '/fulfillment/transition', {
      status: 'in_transit', override: true,
    }, TOKEN)).status, 200);
    assert.equal((await call(server, 'POST', '/api/admin/orders/' + shipId + '/fulfillment/transition', {
      status: 'delivered', override: true,
    }, TOKEN)).status, 200);
    assert.equal(calls.length, 2, 'later steps in the same shipped episode do not email again');

    const picked = await call(server, 'POST', '/api/admin/orders/' + pickupId + '/fulfillment/transition', {
      status: 'delivered', override: true,
    }, TOKEN);
    assert.equal(picked.status, 200);
    assert.equal(picked.json.fulfillmentState, 'delivered');
    assert.equal(calls.length, 4);
    assert.match(calls[2].text, /picked up at Domo Cafe, 8340 La Palma Ave, Unit R, Buena Park, CA 90620/);
    assert.match(calls[3].text, /Status: Picked up/);
    assert.equal((await call(server, 'POST', '/api/admin/orders/' + pickupId + '/fulfillment/transition', {
      status: 'delivered', override: true,
    }, TOKEN)).status, 200);
    assert.equal(calls.length, 4);
  } finally {
    server.close();
  }
}));
