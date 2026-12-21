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

test('admin GETs do not call Stripe, write files, send email, or change status', async (t) => {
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
  // Close the server even if an assertion below fails, so node --test exits without --test-force-exit.
  t.after(() => {
    server.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
  {
    const paths = [
      '/api/admin/orders',
      '/api/admin/orders/' + id,
      '/api/admin/orders/' + id + '/mailing-label',
      '/api/admin/orders/' + id + '/shipping',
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
      '/api/admin/orders/' + id + '/shipping',
      '/api/admin/export/orders',
      '/api/admin/inventory',
    ];
    for (const urlPath of legacyPaths) {
      const response = await call(server, 'GET', urlPath, null, TOKEN);
      if (urlPath.endsWith('/mailing-label')) assert.equal(response.status, 409, urlPath);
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
  }
});

async function seed(inventory, { location, cs, snapshot }) {
  const held = await inventory.reserve({ items: [{ variantId: 'pink-classic', qty: 1 }], location, cartToken: 'partial-' + cs });
  await inventory.attachSession(held.id, cs, 'https://checkout.stripe.com/x');
  await inventory.fulfill(held.id, cs, 'evt_' + cs);
  if (snapshot) await inventory.setOrder(held.id, snapshot);
  return held.id;
}

function watchWrites(dir) {
  const writes = [];
  const originals = {};
  for (const name of ['writeFileSync', 'renameSync', 'appendFileSync', 'mkdirSync', 'unlinkSync']) {
    originals[name] = fs[name];
    fs[name] = function (target, ...rest) {
      if (String(target).startsWith(dir)) writes.push(name + ' ' + path.basename(String(target)));
      return originals[name].call(fs, target, ...rest);
    };
  }
  return { writes, restore() { Object.assign(fs, originals); } };
}

// Synthetic data only. A stored sessionId is not proof the ship-to address is complete.
test('partial customer or ship-to snapshots are missing details, cannot print, and only the deliberate POST reads Stripe', async (t) => {
  const s = stores();
  const stripe = countingStripe();
  let emails = 0;
  const { app } = createApp({
    inventory: s.inventory,
    notify: s.notify,
    stripe,
    adminToken: TOKEN,
    serveStatic: false,
    sendOrderMail: async () => { emails += 1; },
  });
  const financials = { stripeFee: 82, net: 1714 };
  const address = (patch) => Object.assign({ name: 'Pat Partial', line1: '1 Test Way', line2: '', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US' }, patch);
  const ids = {};
  const partial = {
    sessionOnly: { customerName: 'Sam Session' },
    noAddress: { customerName: 'No Address', shippingAddress: null },
    missingName: { customerName: '', shippingAddress: address({ name: '' }) },
    missingLine1: { customerName: 'No Line', shippingAddress: address({ line1: '' }) },
    missingCity: { customerName: 'No City', shippingAddress: address({ city: '  ' }) },
    missingState: { customerName: 'No State', shippingAddress: address({ state: '' }) },
    missingPostal: { customerName: 'No Postal', shippingAddress: address({ postalCode: '' }) },
  };
  for (const key of Object.keys(partial)) {
    const cs = 'cs_partial_' + key;
    ids[key] = await seed(s.inventory, { location: 'home', cs, snapshot: Object.assign({ sessionId: cs, paymentIntentId: 'pi_' + cs, financials }, partial[key]) });
  }
  ids.complete = await seed(s.inventory, {
    location: 'home',
    cs: 'cs_partial_complete',
    snapshot: { sessionId: 'cs_partial_complete', customerName: 'Pat Complete', shippingAddress: address({ name: 'Pat Complete' }), financials },
  });
  ids.pickup = await seed(s.inventory, {
    location: 'cafe',
    cs: 'cs_partial_pickup',
    snapshot: { sessionId: 'cs_partial_pickup', customerName: 'Pickup Person', financials },
  });
  const statusOf = () => Object.fromEntries(s.inventory.listOrders().map((r) => [r.id, (r.fulfillment && r.fulfillment.status) || 'paid']));
  const statusBefore = statusOf();
  const server = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  const writes = watchWrites(path.dirname(s.inventory.filePath));
  t.after(() => {
    writes.restore();
    server.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
  const before = fileBytes(s.inventory);

  const list = await call(server, 'GET', '/api/admin/orders', null, TOKEN);
  assert.equal(list.status, 200);
  const byId = Object.fromEntries(list.json.orders.map((order) => [order.id, order]));
  for (const key of Object.keys(partial)) {
    assert.deepEqual(byId[ids[key]].missingDetails, ['customer'], key);
    assert.equal(byId[ids[key]].detailsLoaded, false, key);
    assert.match(byId[ids[key]].missingMessage, /Refresh from Stripe/, key);
    const one = await call(server, 'GET', '/api/admin/orders/' + ids[key] + '?refresh=1', null, TOKEN);
    assert.equal(one.status, 200, key);
    assert.equal(one.json.detailsLoaded, false, key);
    const label = await call(server, 'GET', '/api/admin/orders/' + ids[key] + '/mailing-label', null, TOKEN);
    assert.equal(label.status, 409, key + ' label status');
    assert.match(label.json.error, /no labels were printed/);
    assert.match(label.json.error, /Refresh from Stripe/);
    assert.equal(label.json.to, undefined, key + ' returned a label');
  }
  assert.deepEqual(byId[ids.complete].missingDetails, []);
  assert.equal(byId[ids.complete].detailsLoaded, true);
  const completeLabel = await call(server, 'GET', '/api/admin/orders/' + ids.complete + '/mailing-label', null, TOKEN);
  assert.equal(completeLabel.status, 200);
  assert.deepEqual(completeLabel.json.to.lines, ['Pat Complete', '1 Test Way', 'Testville, CA 90000']);
  assert.deepEqual(byId[ids.pickup].missingDetails, [], 'cafe pickup is not missing a ship-to');
  assert.equal(byId[ids.pickup].detailsLoaded, true);
  const pickupLabel = await call(server, 'GET', '/api/admin/orders/' + ids.pickup + '/mailing-label', null, TOKEN);
  assert.equal(pickupLabel.status, 400);
  const exported = await call(server, 'GET', '/api/admin/export/orders', null, TOKEN);
  assert.equal(exported.status, 200);
  const inventoryRead = await call(server, 'GET', '/api/admin/inventory', null, TOKEN);
  assert.equal(inventoryRead.status, 200);

  assert.equal(stripe.calls.sessions, 0);
  assert.equal(stripe.calls.payments, 0);
  assert.deepEqual(writes.writes, []);
  assert.deepEqual(fileBytes(s.inventory), before);
  assert.deepEqual(statusOf(), statusBefore);
  assert.equal(emails, 0);
  writes.restore();

  // Deliberate per-order retrieval: POST /orders/:id/refresh re-reads the Checkout session for this one order.
  const refreshed = await call(server, 'POST', '/api/admin/orders/' + ids.missingCity + '/refresh', {}, TOKEN);
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.json.detailsLoaded, true);
  assert.deepEqual(refreshed.json.missingDetails, []);
  assert.equal(refreshed.json.shippingAddress.city, 'Irvine');
  assert.equal(stripe.calls.sessions, 1);
  assert.equal(emails, 0);
  assert.deepEqual(statusOf(), statusBefore);
  const fixedLabel = await call(server, 'GET', '/api/admin/orders/' + ids.missingCity + '/mailing-label', null, TOKEN);
  assert.equal(fixedLabel.status, 200);
  const stillPartial = await call(server, 'GET', '/api/admin/orders/' + ids.missingLine1 + '/mailing-label', null, TOKEN);
  assert.equal(stillPartial.status, 409, 'refresh touched only the chosen order');
  assert.equal(stripe.calls.sessions, 1, 'label GETs after refresh did not read Stripe');
});

async function clearReservationSession(inventory, id) {
  const data = JSON.parse(fs.readFileSync(inventory.filePath, 'utf8'));
  data.reservations[id].sessionId = null;
  fs.writeFileSync(inventory.filePath, JSON.stringify(data));
}

test('a complete ship-to prints without order.sessionId, and no session ID gets a manual fallback', async (t) => {
  const s = stores();
  const complete = { name: 'Pat Complete', line1: '1 Test Way', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US' };
  const financials = { stripeFee: 82, net: 1714 };
  const completeNoOrderSession = await seed(s.inventory, {
    location: 'home', cs: 'cs_complete_no_order_session',
    snapshot: { customerName: 'Pat Complete', shippingAddress: complete, financials },
  });
  const completeNoSessionAnywhere = await seed(s.inventory, {
    location: 'home', cs: 'cs_complete_none',
    snapshot: { customerName: 'Pat Complete', shippingAddress: complete, financials },
  });
  await clearReservationSession(s.inventory, completeNoSessionAnywhere);
  const incompleteNoSessionAnywhere = await seed(s.inventory, {
    location: 'home', cs: 'cs_incomplete_none',
    snapshot: { customerName: 'No Line', shippingAddress: { name: 'No Line', line1: '', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US' }, financials },
  });
  await clearReservationSession(s.inventory, incompleteNoSessionAnywhere);

  const partialWithSession = await seed(s.inventory, {
    location: 'home', cs: 'cs_partial_refresh',
    snapshot: {
      sessionId: 'cs_partial_refresh',
      paymentIntentId: 'pi_partial_refresh',
      customerName: 'Partial Person',
      shippingAddress: { name: 'Partial Person', line1: '', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US' },
      financials,
    },
  });

  const calls = [];
  const stripe = {
    checkout: { sessions: { async retrieve(id) {
      calls.push('session');
      return {
        id,
        payment_intent: 'pi_partial_refresh',
        customer_details: { email: 'partial@example.com', name: 'Partial Person', phone: '+15555550100' },
        collected_information: { shipping_details: { name: 'Partial Person', address: { line1: '9 Repair Rd', city: 'Testville', state: 'CA', postal_code: '90000', country: 'US' } } },
      };
    } } },
    paymentIntents: { async retrieve(id) {
      calls.push('intent');
      return { id, metadata: {}, latest_charge: { id: 'ch', amount_refunded: 0, balance_transaction: { id: 'txn', fee: 82, net: 1714 } } };
    } },
  };
  let emails = 0;
  const { app } = createApp({
    inventory: s.inventory, notify: s.notify, stripe, adminToken: TOKEN, automaticTax: false,
    publicSiteUrl: 'http://127.0.0.1', resendApiKey: '',
    sendOrderMail: async () => { emails += 1; },
  });
  const server = await new Promise((resolve) => { const started = app.listen(0, '127.0.0.1', () => resolve(started)); });
  t.after(() => {
    server.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });

  for (const id of [completeNoOrderSession, completeNoSessionAnywhere]) {
    const detail = await call(server, 'GET', '/api/admin/orders/' + id, null, TOKEN);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.missingDetails.includes('customer'), false, id);
    assert.equal(detail.json.detailsLoaded, true, id);
    const label = await call(server, 'GET', '/api/admin/orders/' + id + '/mailing-label', null, TOKEN);
    assert.equal(label.status, 200, id);
    assert.deepEqual(label.json.to.lines, ['Pat Complete', '1 Test Way', 'Testville, CA 90000']);
  }

  const blocked = await call(server, 'GET', '/api/admin/orders/' + incompleteNoSessionAnywhere, null, TOKEN);
  assert.equal(blocked.json.missingDetails.includes('customer'), true);
  assert.equal(blocked.json.stripeRefresh.available, false);
  assert.match(blocked.json.missingMessage, /Stripe refresh is unavailable/);
  assert.match(blocked.json.missingMessage, /handwriting it on an Avery 5163 label/);
  assert.doesNotMatch(blocked.json.missingMessage, /Use Refresh from Stripe/);
  const blockedLabel = await call(server, 'GET', '/api/admin/orders/' + incompleteNoSessionAnywhere + '/mailing-label', null, TOKEN);
  assert.equal(blockedLabel.status, 409);
  assert.match(blockedLabel.json.error, /no labels were printed/);
  assert.match(blockedLabel.json.error, /Stripe refresh is unavailable/);
  assert.match(blockedLabel.json.error, /handwriting it on an Avery 5163 label/);
  assert.equal(blockedLabel.json.to, undefined);

  const beforePartial = await call(server, 'GET', '/api/admin/orders/' + partialWithSession + '/mailing-label', null, TOKEN);
  assert.equal(beforePartial.status, 409);
  const statusBefore = (s.inventory.get(partialWithSession).fulfillment || {}).status || 'paid';
  const refreshed = await call(server, 'POST', '/api/admin/orders/' + partialWithSession + '/refresh', {}, TOKEN);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  assert.deepEqual(calls, ['session', 'intent']);
  assert.equal(s.inventory.get(partialWithSession).order.shippingAddress.line1, '9 Repair Rd');
  assert.deepEqual(refreshed.json.missingDetails, []);
  assert.equal((s.inventory.get(partialWithSession).fulfillment || {}).status || 'paid', statusBefore);
  const afterPartial = await call(server, 'GET', '/api/admin/orders/' + partialWithSession + '/mailing-label', null, TOKEN);
  assert.equal(afterPartial.status, 200);
  assert.equal(afterPartial.json.to.lines[1], '9 Repair Rd');
  assert.equal(emails, 0);
  assert.deepEqual(calls, ['session', 'intent']);
});


test('refresh repairs a partial ship-to when only order.sessionId is stored', async (t) => {
  const s = stores();
  const id = await seed(s.inventory, {
    location: 'home', cs: 'cs_order_only',
    snapshot: {
      sessionId: 'cs_order_only',
      paymentIntentId: 'pi_order_only',
      customerName: 'Order Only',
      shippingAddress: { name: 'Order Only', line1: '', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US' },
      financials: { stripeFee: 82, net: 1714 },
    },
  });
  await clearReservationSession(s.inventory, id);
  const calls = [];
  const stripe = {
    checkout: { sessions: { async retrieve(sessionId) {
      calls.push('session:' + sessionId);
      return {
        id: sessionId,
        payment_intent: 'pi_order_only',
        customer_details: { email: 'orderonly@example.com', name: 'Order Only', phone: '+15555550100' },
        collected_information: { shipping_details: { name: 'Order Only', address: { line1: '4 Order Session Rd', city: 'Testville', state: 'CA', postal_code: '90000', country: 'US' } } },
      };
    } } },
    paymentIntents: { async retrieve(intentId) {
      calls.push('intent:' + intentId);
      return { id: intentId, metadata: {}, latest_charge: { id: 'ch', amount_refunded: 0, balance_transaction: { id: 'txn', fee: 82, net: 1714 } } };
    } },
  };
  let emails = 0;
  const { app } = createApp({
    inventory: s.inventory, notify: s.notify, stripe, adminToken: TOKEN, automaticTax: false,
    publicSiteUrl: 'http://127.0.0.1', resendApiKey: '',
    sendOrderMail: async () => { emails += 1; },
  });
  const server = await new Promise((resolve) => { const started = app.listen(0, '127.0.0.1', () => resolve(started)); });
  t.after(() => {
    server.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });

  assert.equal(s.inventory.get(id).sessionId || null, null);
  assert.equal(s.inventory.get(id).order.sessionId, 'cs_order_only');
  const detail = await call(server, 'GET', '/api/admin/orders/' + id, null, TOKEN);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.missingDetails.includes('customer'), true);
  assert.equal(detail.json.stripeRefresh.available, true);
  const beforeLabel = await call(server, 'GET', '/api/admin/orders/' + id + '/mailing-label', null, TOKEN);
  assert.equal(beforeLabel.status, 409);
  const statusBefore = (s.inventory.get(id).fulfillment || {}).status || 'paid';
  const refreshed = await call(server, 'POST', '/api/admin/orders/' + id + '/refresh', {}, TOKEN);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  assert.ok(calls.includes('session:cs_order_only'), calls.join(','));
  assert.equal(s.inventory.get(id).order.shippingAddress.line1, '4 Order Session Rd');
  assert.equal(refreshed.json.missingDetails.includes('customer'), false);
  assert.equal((s.inventory.get(id).fulfillment || {}).status || 'paid', statusBefore);
  const afterLabel = await call(server, 'GET', '/api/admin/orders/' + id + '/mailing-label', null, TOKEN);
  assert.equal(afterLabel.status, 200);
  assert.equal(afterLabel.json.to.lines[1], '4 Order Session Rd');
  assert.equal(emails, 0);
});

test('refresh keeps a stored ship-to when Stripe returns null or partial shipping', async (t) => {
  const complete = { name: 'Stored Complete', line1: '10 Stored St', line2: 'Apt 2', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US' };
  const partial = { name: 'Stored Partial', line1: '20 Partial St', line2: '', city: 'Testville', state: 'CA', postalCode: '', country: 'US' };

  async function run(storedKind, stripeKind) {
    const s = stores();
    const cs = 'cs_safe_' + storedKind + '_' + stripeKind;
    const id = await seed(s.inventory, {
      location: 'home', cs,
      snapshot: {
        sessionId: cs,
        paymentIntentId: 'pi_' + cs,
        customerName: storedKind === 'complete' ? complete.name : partial.name,
        shippingAddress: storedKind === 'complete' ? complete : partial,
        financials: { stripeFee: 82, net: 1714 },
      },
    });
    const stripe = {
      checkout: { sessions: { async retrieve(sessionId) {
        const base = { id: sessionId, payment_intent: 'pi_' + cs, customer_details: { email: 'buyer@example.com', name: 'Stripe Name', phone: '+15555550100' } };
        if (stripeKind === 'null') return base;
        if (stripeKind === 'partial') {
          base.collected_information = { shipping_details: { name: 'Stripe Partial', address: { line1: '', city: 'Otherville', state: 'NY', postal_code: '10001', country: 'US' } } };
          return base;
        }
        base.collected_information = { shipping_details: { name: 'Stripe Complete', address: { line1: '30 Stripe Ave', city: 'Stripeville', state: 'NV', postal_code: '89000', country: 'US' } } };
        return base;
      } } },
      paymentIntents: { async retrieve(intentId) {
        return { id: intentId, metadata: {}, latest_charge: { id: 'ch', amount_refunded: 0, balance_transaction: { id: 'txn', fee: 82, net: 1714 } } };
      } },
    };
    let emails = 0;
    const { app } = createApp({
      inventory: s.inventory, notify: s.notify, stripe, adminToken: TOKEN, automaticTax: false,
      publicSiteUrl: 'http://127.0.0.1', resendApiKey: '',
      sendOrderMail: async () => { emails += 1; },
    });
    const server = await new Promise((resolve) => { const started = app.listen(0, '127.0.0.1', () => resolve(started)); });
    t.after(() => {
      server.close();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    const refreshed = await call(server, 'POST', '/api/admin/orders/' + id + '/refresh', {}, TOKEN);
    const label = await call(server, 'GET', '/api/admin/orders/' + id + '/mailing-label', null, TOKEN);
    return { refreshed, label, stored: s.inventory.get(id), emails, status: (s.inventory.get(id).fulfillment || {}).status || 'paid' };
  }

  for (const stripeKind of ['null', 'partial']) {
    const completeCase = await run('complete', stripeKind);
    assert.equal(completeCase.refreshed.status, 409, stripeKind);
    assert.match(completeCase.refreshed.json.error, /stored address was kept/);
    assert.deepEqual(completeCase.stored.order.shippingAddress, complete);
    assert.equal(completeCase.label.status, 200);
    assert.equal(completeCase.emails, 0);
    assert.equal(completeCase.status, 'paid');

    const partialCase = await run('partial', stripeKind);
    assert.equal(partialCase.refreshed.status, 409, stripeKind);
    assert.match(partialCase.refreshed.json.error, /obtain and verify the full address before handwriting/i);
    assert.deepEqual(partialCase.stored.order.shippingAddress, partial);
    assert.equal(partialCase.label.status, 409);
    assert.equal(partialCase.emails, 0);
  }

  const repaired = await run('partial', 'complete');
  assert.equal(repaired.refreshed.status, 200);
  assert.equal(repaired.stored.order.shippingAddress.line1, '30 Stripe Ave');
  assert.equal(repaired.label.status, 200);
});

test('fallback wording does not block a complete ship-to or suggest a pickup label', async (t) => {
  const s = stores();
  const complete = { name: 'Pat Complete', line1: '1 Test Way', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US' };
  const feesOnly = await seed(s.inventory, {
    location: 'home', cs: 'cs_fees_only',
    snapshot: { customerName: 'Pat Complete', shippingAddress: complete },
  });
  await clearReservationSession(s.inventory, feesOnly);
  const incomplete = await seed(s.inventory, {
    location: 'home', cs: 'cs_incomplete_word',
    snapshot: { customerName: 'No Line', shippingAddress: { name: 'No Line', line1: '', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US' }, financials: { stripeFee: 1, net: 1 } },
  });
  await clearReservationSession(s.inventory, incomplete);
  const pickup = await seed(s.inventory, {
    location: 'cafe', cs: 'cs_pickup_none',
    snapshot: { customerName: 'Pickup Person' },
  });
  await clearReservationSession(s.inventory, pickup);

  const { app } = createApp({
    inventory: s.inventory, notify: s.notify, stripe: null, adminToken: TOKEN, automaticTax: false,
    publicSiteUrl: 'http://127.0.0.1', resendApiKey: '',
    sendOrderMail: async () => {},
  });
  const server = await new Promise((resolve) => { const started = app.listen(0, '127.0.0.1', () => resolve(started)); });
  t.after(() => {
    server.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });

  const fees = await call(server, 'GET', '/api/admin/orders/' + feesOnly, null, TOKEN);
  assert.deepEqual(fees.json.missingDetails, ['fees']);
  assert.match(fees.json.missingMessage, /mailing label can still be printed/);
  assert.doesNotMatch(fees.json.missingMessage, /unprinted/);
  assert.doesNotMatch(fees.json.missingMessage, /handwrite/);
  const feesLabel = await call(server, 'GET', '/api/admin/orders/' + feesOnly + '/mailing-label', null, TOKEN);
  assert.equal(feesLabel.status, 200);

  const bad = await call(server, 'GET', '/api/admin/orders/' + incomplete, null, TOKEN);
  assert.match(bad.json.missingMessage, /obtain and verify the full address before handwriting/i);
  const badLabel = await call(server, 'GET', '/api/admin/orders/' + incomplete + '/mailing-label', null, TOKEN);
  assert.equal(badLabel.status, 409);
  assert.match(badLabel.json.error, /obtain and verify the full address before handwriting/i);

  const pick = await call(server, 'GET', '/api/admin/orders/' + pickup, null, TOKEN);
  assert.match(pick.json.missingMessage, /do not get a mailing label/);
  assert.doesNotMatch(pick.json.missingMessage, /handwrite/);
  assert.doesNotMatch(pick.json.missingMessage, /Avery/);
  const pickLabel = await call(server, 'GET', '/api/admin/orders/' + pickup + '/mailing-label', null, TOKEN);
  assert.equal(pickLabel.status, 400);
  assert.match(pickLabel.json.error, /do not get a mailing label/);
});

test('rejected refresh does not add a Stripe name to a nameless stored ship-to', async (t) => {
  const s = stores();
  const id = await seed(s.inventory, {
    location: 'home', cs: 'cs_name_gap',
    snapshot: {
      sessionId: 'cs_name_gap',
      paymentIntentId: 'pi_name_gap',
      shippingAddress: { name: '', line1: '10 Stored St', line2: 'Apt 2', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US' },
      financials: { stripeFee: 82, net: 1714 },
    },
  });
  const data = JSON.parse(fs.readFileSync(s.inventory.filePath, 'utf8'));
  delete data.reservations[id].order.customerName;
  fs.writeFileSync(s.inventory.filePath, JSON.stringify(data));

  const stripe = {
    checkout: { sessions: { async retrieve(sessionId) {
      return {
        id: sessionId,
        payment_intent: 'pi_name_gap',
        customer_details: { email: 'buyer@example.com', name: 'Stripe Partial Name', phone: '+15555550100' },
        collected_information: { shipping_details: { name: '', address: { line1: '', city: 'Otherville', state: 'NY', postal_code: '10001', country: 'US' } } },
      };
    } } },
    paymentIntents: { async retrieve(intentId) {
      return { id: intentId, metadata: {}, latest_charge: { id: 'ch', amount_refunded: 0, balance_transaction: { id: 'txn', fee: 82, net: 1714 } } };
    } },
  };
  let emails = 0;
  const { app } = createApp({
    inventory: s.inventory, notify: s.notify, stripe, adminToken: TOKEN, automaticTax: false,
    publicSiteUrl: 'http://127.0.0.1', resendApiKey: '',
    sendOrderMail: async () => { emails += 1; },
  });
  const server = await new Promise((resolve) => { const started = app.listen(0, '127.0.0.1', () => resolve(started)); });
  t.after(() => {
    server.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });

  const beforeLabel = await call(server, 'GET', '/api/admin/orders/' + id + '/mailing-label', null, TOKEN);
  assert.equal(beforeLabel.status, 409);
  const refreshed = await call(server, 'POST', '/api/admin/orders/' + id + '/refresh', {}, TOKEN);
  assert.equal(refreshed.status, 409);
  const after = s.inventory.get(id);
  assert.equal(Object.prototype.hasOwnProperty.call(after.order, 'customerName'), false);
  assert.equal(after.order.shippingAddress.name, '');
  assert.equal(after.order.shippingAddress.line1, '10 Stored St');
  assert.equal((after.fulfillment || {}).status || 'paid', 'paid');
  const afterLabel = await call(server, 'GET', '/api/admin/orders/' + id + '/mailing-label', null, TOKEN);
  assert.equal(afterLabel.status, 409);
  assert.equal(afterLabel.json.to, undefined);
  assert.equal(emails, 0);
});

test('incomplete ship-to with a session ID and no Stripe client gets the manual fallback', async (t) => {
  const s = stores();
  const id = await seed(s.inventory, {
    location: 'home', cs: 'cs_no_stripe',
    snapshot: {
      sessionId: 'cs_no_stripe',
      customerName: 'Partial Person',
      shippingAddress: { name: 'Partial Person', line1: '', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US' },
      financials: { stripeFee: 82, net: 1714 },
    },
  });
  const { app } = createApp({
    inventory: s.inventory, notify: s.notify, stripe: null, adminToken: TOKEN, automaticTax: false,
    publicSiteUrl: 'http://127.0.0.1', resendApiKey: '',
    sendOrderMail: async () => {},
  });
  const server = await new Promise((resolve) => { const started = app.listen(0, '127.0.0.1', () => resolve(started)); });
  t.after(() => {
    server.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
  const detail = await call(server, 'GET', '/api/admin/orders/' + id, null, TOKEN);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.stripeRefresh.available, false);
  assert.match(detail.json.missingMessage, /Stripe is not configured/);
  assert.doesNotMatch(detail.json.missingMessage, /Use Refresh from Stripe/);
  assert.match(detail.json.missingMessage, /Obtain and verify the full address before handwriting/);
  const label = await call(server, 'GET', '/api/admin/orders/' + id + '/mailing-label', null, TOKEN);
  assert.equal(label.status, 409);
  assert.match(label.json.error, /Stripe is not configured/);
  assert.match(label.json.error, /Obtain and verify the full address before handwriting/);
  assert.doesNotMatch(label.json.error, /Use Refresh from Stripe/);
  const refreshed = await call(server, 'POST', '/api/admin/orders/' + id + '/refresh', {}, TOKEN);
  assert.equal(refreshed.status, 503);
  assert.equal(s.inventory.get(id).order.shippingAddress.line1, '');
});
