const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');
const { PICKUP_ADDRESS } = require('../catalog');
const { mailingLabelForOrder, AVERY_5163, layoutLabelPages } = require('../mailing-label');

const TOKEN = 'test-admin-token-0123456789abcdef';

function stores() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-label-'));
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
  const held = await inventory.reserve({ items, location, cartToken: 'cart-' + location + '-' + session.id });
  await inventory.attachSession(held.id, session.id, 'https://checkout.stripe.com/x');
  await handleStripeEvent({
    id: 'evt_' + session.id,
    type: 'checkout.session.completed',
    data: { object: Object.assign({ payment_status: 'paid', metadata: { reservation_id: held.id } }, session) },
  });
  return held.id;
}

function shipSession(id, address) {
  return {
    id,
    payment_intent: 'pi_' + id,
    amount_subtotal: 1299,
    amount_total: 1895,
    total_details: { amount_shipping: 495, amount_tax: 101, amount_discount: 0 },
    customer_details: { email: 'a@example.com', name: 'Ann Buyer', phone: '+15555550100' },
    collected_information: { shipping_details: { name: address.name || 'Ann Buyer', address } },
  };
}

test('mailing label uses the ship-to address and the Domo Cafe Unit R return address', () => {
  const label = mailingLabelForOrder({
    id: 'res_abc123def456789012',
    fulfillmentType: 'ship',
    customerName: 'Ann Buyer',
    shippingAddress: {
      name: 'Ann Buyer',
      line1: '1200 Beach Blvd',
      line2: 'Apt 4',
      city: 'Buena Park',
      state: 'CA',
      postalCode: '90621',
      country: 'US',
    },
  });
  assert.equal(label.kind, 'address-label');
  assert.equal(label.postagePurchased, false);
  assert.equal(label.trackingNumber, undefined);
  assert.equal(label.service, 'USPS Ground Advantage');
  assert.equal(label.from.name, 'Domo Cafe');
  assert.deepEqual(label.from.lines, [
    'Domo Cafe',
    '8340 La Palma Ave, Unit R',
    'Buena Park, CA 90620',
  ]);
  assert.equal(label.from.lines.slice(1).join(', '), PICKUP_ADDRESS);
  assert.deepEqual(label.to.lines, [
    'Ann Buyer',
    '1200 Beach Blvd',
    'Apt 4',
    'Buena Park, CA 90621',
  ]);
  assert.equal(label.reference, 'ABC123DE');
  assert.match(label.note, /Postage is not included/);
  const fromText = label.from.lines.join('\n');
  assert.match(fromText, /Domo Cafe/);
  assert.match(fromText, /Unit R/);
  assert.doesNotMatch(fromText, /Ste R/);
  assert.doesNotMatch(fromText, /DOMO CAFE/);
});

test('a customer line is left as written, and the cafe return address stays Unit R', () => {
  const label = mailingLabelForOrder({
    id: 'res_customerste',
    fulfillmentType: 'ship',
    shippingAddress: {
      name: 'Sam Rivera',
      line1: '9 Oak Ave',
      line2: 'Ste R',
      city: 'Irvine',
      state: 'CA',
      postalCode: '92618',
      country: 'US',
    },
  });
  assert.equal(label.to.lines[2], 'Ste R');
  assert.equal(label.from.lines[1], '8340 La Palma Ave, Unit R');
  assert.doesNotMatch(label.from.lines.join('\n'), /Ste R/);
});

test('cafe pickup and incomplete ship-to addresses are refused', () => {
  assert.throws(() => mailingLabelForOrder({
    id: 'res_pickup',
    fulfillmentType: 'pickup',
    customerName: 'Bo Pickup',
    shippingAddress: null,
  }), (error) => error.status === 400 && /pickup/i.test(error.message));

  assert.throws(() => mailingLabelForOrder({
    id: 'res_blank',
    fulfillmentType: 'ship',
    customerName: 'Ann Buyer',
    shippingAddress: { name: 'Ann Buyer', line1: '1 Main St', city: 'Irvine', state: 'CA', country: 'US' },
  }), (error) => error.status === 400 && /ship-to address/.test(error.message));
});

test('staff can fetch a mailing label for a ship order and not for pickup', async () => {
  const s = stores();
  const { app, handleStripeEvent } = createApp({
    inventory: s.inventory,
    notify: s.notify,
    stripe: fakeStripe(),
    adminToken: TOKEN,
    serveStatic: false,
  });
  const shipId = await paidOrder(s.inventory, handleStripeEvent, 'home', [{ variantId: 'pink-classic', qty: 1 }], shipSession('cs_test_label', {
    line1: '1200 Beach Blvd',
    line2: 'Apt 4',
    city: 'Buena Park',
    state: 'CA',
    postal_code: '90621',
    country: 'US',
  }));
  const pickupId = await paidOrder(s.inventory, handleStripeEvent, 'cafe', [{ variantId: 'white-chef', qty: 1 }], {
    id: 'cs_test_label_pickup',
    payment_intent: 'pi_label_pickup',
    amount_subtotal: 1299,
    amount_total: 1399,
    total_details: { amount_shipping: 0, amount_tax: 100, amount_discount: 0 },
    customer_details: { email: 'b@example.com', name: 'Bo Pickup' },
  });
  const server = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    assert.equal((await call(server, 'GET', '/api/admin/orders/' + shipId + '/mailing-label')).status, 401);
    const label = await call(server, 'GET', '/api/admin/orders/' + shipId + '/mailing-label', null, TOKEN);
    assert.equal(label.status, 200);
    assert.equal(label.json.postagePurchased, false);
    assert.equal(label.json.from.name, 'Domo Cafe');
    assert.deepEqual(label.json.from.lines, [
      'Domo Cafe',
      '8340 La Palma Ave, Unit R',
      'Buena Park, CA 90620',
    ]);
    assert.deepEqual(label.json.to.lines, [
      'Ann Buyer',
      '1200 Beach Blvd',
      'Apt 4',
      'Buena Park, CA 90621',
    ]);
    assert.doesNotMatch(label.json.from.lines.join('\n'), /Ste R/);
    assert.match(label.raw, /Postage is not included/);
    assert.doesNotMatch(label.raw, /postagePurchased": true/);

    const pickup = await call(server, 'GET', '/api/admin/orders/' + pickupId + '/mailing-label', null, TOKEN);
    assert.equal(pickup.status, 400);
    assert.match(pickup.json.error, /pickup/i);
    assert.equal(pickup.json.from, undefined);

    const missing = await call(server, 'GET', '/api/admin/orders/res_missing/mailing-label', null, TOKEN);
    assert.equal(missing.status, 404);
  } finally {
    server.close();
  }
});

test('a long ship-to address is kept in full', () => {
  const line1 = '12345 North Santa Fe Springs Commercial Boulevard';
  const label = mailingLabelForOrder({
    id: 'res_longaddress0001',
    fulfillmentType: 'ship',
    shippingAddress: {
      name: 'Christopher Jonathan Montgomery-Williams',
      line1,
      line2: 'Building C, Suite 440, Mail Stop 12',
      city: 'Rancho Santa Margarita',
      state: 'CA',
      postalCode: '92688-1234',
      country: 'US',
    },
  });
  assert.equal(label.to.lines[1], line1);
  assert.equal(label.to.lines[2], 'Building C, Suite 440, Mail Stop 12');
  assert.match(label.to.lines.join('\n'), /92688-1234/);
  assert.equal(label.from.lines[0], 'Domo Cafe');
  assert.doesNotMatch(label.from.lines.join('\n'), /Ste R/);
});

test('Avery 5163 places six labels on one sheet and overflows the rest', () => {
  const sheet = AVERY_5163;
  assert.equal(sheet.name, '5163');
  assert.equal(sheet.labelWidthIn, 4);
  assert.equal(sheet.labelHeightIn, 2);
  assert.equal(sheet.columns * sheet.rows, 10);
  const across = sheet.sideMarginIn + sheet.labelWidthIn + (sheet.horizontalPitchIn - sheet.labelWidthIn) + sheet.labelWidthIn + sheet.sideMarginIn;
  const down = sheet.topMarginIn + sheet.rows * sheet.verticalPitchIn + sheet.topMarginIn;
  assert.equal(across, sheet.pageWidthIn);
  assert.equal(down, sheet.pageHeightIn);

  const one = layoutLabelPages(1);
  assert.equal(one.length, 1);
  assert.equal(one[0].length, 1);
  assert.equal(one[0][0].leftIn, 0.15625);
  assert.equal(one[0][0].topIn, 0.5);

  const six = layoutLabelPages(6);
  assert.equal(six.length, 1);
  assert.equal(six[0].length, 6);
  assert.deepEqual(six[0].map((slot) => [slot.column, slot.row]), [[0, 0], [1, 0], [0, 1], [1, 1], [0, 2], [1, 2]]);
  assert.ok(six[0].every((slot) => slot.row < 3));
  assert.equal(six[0][1].leftIn, 4.34375);
  assert.equal(six[0][2].topIn, 2.5);

  const overflow = layoutLabelPages(11);
  assert.equal(overflow.length, 2);
  assert.equal(overflow[0].length, 10);
  assert.equal(overflow[1].length, 1);
  assert.equal(overflow[1][0].column, 0);
  assert.equal(overflow[1][0].row, 0);
  assert.equal(overflow[1][0].topIn, 0.5);
});

test('staff admin prints a mailing label from text, and hides it for cafe pickup', () => {
  const adminJs = fs.readFileSync(path.join(__dirname, '../../shop/admin/admin.js'), 'utf8');
  const adminHtml = fs.readFileSync(path.join(__dirname, '../../shop/admin/index.html'), 'utf8');
  const adminCss = fs.readFileSync(path.join(__dirname, '../../shop/admin/admin.css'), 'utf8');
  assert.match(adminJs, /mailing-label/);
  assert.match(adminJs, /fulfillmentType === 'ship'/);
  assert.match(adminJs, /text: line/);
  assert.doesNotMatch(adminJs, /\.innerHTML\s*=/);
  assert.match(adminJs, /side: 0\.15625/);
  assert.match(adminJs, /pitchX: 4\.1875/);
  assert.match(adminJs, /top: 0\.5/);
  assert.match(adminJs, /pitchY: 2/);
  assert.match(adminJs, /Cafe pickup orders do not get a mailing label/);
  assert.match(adminJs, /labelsThatOverflow/);
  assert.match(adminJs, /nothing was sent to the printer/);
  assert.match(adminJs, /This page cannot change a ship-to address/);
  assert.match(adminHtml, /data-label-warning/);
  const printer = adminJs.slice(adminJs.indexOf('function printMailingLabels'), adminJs.indexOf('function loadStock'));
  assert.doesNotMatch(printer, /setStatus/);
  assert.doesNotMatch(printer, /\/status/);
  assert.match(adminHtml, /Print labels for selected/);
  assert.match(adminHtml, /data-print-labels hidden/);
  assert.match(adminHtml, /Clear selection/);
  assert.match(adminHtml, /data-hidden-selection/);
  assert.match(adminHtml, /data-include-hidden/);
  assert.match(adminJs, /hidden by this filter/);
  assert.match(adminJs, /visibleShipSelected/);
  assert.match(adminHtml, /Avery 5163/);
  assert.doesNotMatch(adminJs, /text: 'Mailing label'/);
  assert.match(adminJs, /printPackingSlip/);
  assert.match(adminJs, /shipTo: data.shipTo/);
  assert.match(adminJs, /openPostageFor/);
  assert.match(adminHtml, /data-work-path/);
  assert.match(adminHtml, /does not buy postage/);
  assert.match(adminHtml, /does not mark an order shipped/);
  assert.match(adminHtml, /Cafe pickup orders cannot be selected/);
  assert.match(adminCss, /width: 4in/);
  assert.match(adminCss, /height: 2in/);
  assert.match(adminCss, /size: letter/);
  assert.match(adminCss, /margin: 0/);
});
