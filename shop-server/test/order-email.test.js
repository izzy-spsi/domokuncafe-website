const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Inventory } = require('../inventory');
const { createApp } = require('../server');
const { buildOrderMessages, sendViaResend } = require('../order-email');

function sampleReservation(overrides) {
  return Object.assign({
    id: 'res_testorder1',
    status: 'fulfilled',
    location: 'home',
    items: [{ variantId: 'pink-classic', qty: 1 }, { variantId: 'white-chef', qty: 1 }],
    order: {
      email: 'hailey@example.com',
      phone: '415-555-0100',
      customerName: 'Hailey <Guest>',
      amountSubtotal: 2598,
      amountShipping: 0,
      amountTax: 214,
      amountTotal: 2812,
      shippingAddress: {
        name: 'Hailey Guest',
        line1: '100 Main St',
        line2: '',
        city: 'Buena Park',
        state: 'CA',
        postalCode: '90620',
        country: 'US',
      },
    },
  }, overrides || {});
}

test('customer and manager emails list both sets, money, and Unit R', () => {
  const ship = buildOrderMessages(sampleReservation(), {
    adminUrl: 'https://shop.example/shop/admin/',
    alertTo: 'managers@domokuncafe.com',
  });
  assert.equal(ship.customer.to, 'hailey@example.com');
  assert.match(ship.customer.subject, /Domo Cafe order res_testorder1/);
  assert.match(ship.customer.text, /Pink Classic keycap keychain set × 1 at \$12\.00/);
  assert.match(ship.customer.text, /White Chef keycap keychain set × 1 at \$12\.00/);
  assert.match(ship.customer.text, /free on 2 to 5 sets/);
  assert.match(ship.customer.text, /Up to 5 sets per shipped order — \$0\.00/);
  assert.match(ship.customer.text, /Tax: \$2\.14/);
  assert.match(ship.customer.text, /Total: \$28\.12/);
  assert.match(ship.customer.text, /100 Main St/);
  assert.match(ship.customer.html, /Unit R/);
  assert.match(ship.customer.html, /info@domokuncafe.com/);
  assert.match(ship.customer.html, /415-360-3666/);
  assert.match(ship.customer.html, /Domo Cafe/);
  assert.doesNotMatch(ship.customer.html + ship.customer.text, /Ste R/);
  assert.doesNotMatch(ship.customer.html + ship.customer.text, /stock|waitlist|sold out|ready to ship/i);
  assert.match(ship.customer.html, /Hailey &lt;Guest&gt;|Hailey Guest/);
  assert.doesNotMatch(ship.customer.html, /Hailey <Guest>/);

  assert.equal(ship.alert.to, 'managers@domokuncafe.com');
  assert.match(ship.alert.text, /Hailey <Guest>|Hailey Guest/);
  assert.match(ship.alert.text, /hailey@example.com/);
  assert.match(ship.alert.text, /415-555-0100/);
  assert.match(ship.alert.html, /https:\/\/shop\.example\/shop\/admin\//);

  const pickup = buildOrderMessages(sampleReservation({
    location: 'cafe',
    items: [{ variantId: 'white-chef', qty: 1 }],
    order: {
      email: 'hailey@example.com',
      phone: '',
      customerName: 'Hailey Guest',
      amountSubtotal: 1299,
      amountShipping: 0,
      amountTax: 107,
      amountTotal: 1406,
      shippingAddress: null,
    },
  }), { adminUrl: 'https://shop.example/shop/admin/' });
  assert.match(pickup.customer.text, /Free cafe pickup/);
  assert.match(pickup.customer.text, /8340 La Palma Ave, Unit R, Buena Park, CA 90620/);
  assert.match(pickup.customer.text, /\$12\.00/);
  assert.match(pickup.alert.text, /Phone: not collected/);
  assert.doesNotMatch(pickup.customer.text, /Ste R/);
});

test('one shipped set shows the 4.95 rate', () => {
  const message = buildOrderMessages(sampleReservation({
    items: [{ variantId: 'pink-classic', qty: 1 }],
    order: {
      email: 'hailey@example.com',
      customerName: 'Hailey Guest',
      amountSubtotal: 1299,
      amountShipping: 495,
      amountTax: 148,
      amountTotal: 1942,
      shippingAddress: { name: 'Hailey Guest', line1: '100 Main St', city: 'Buena Park', state: 'CA', postalCode: '90620', country: 'US' },
    },
  }));
  assert.match(message.customer.text, /USPS Ground Advantage\. Up to 5 sets per shipped order — \$4\.95/);
  assert.match(message.customer.text, /Total: \$19\.42/);
});

test('Resend is skipped without a key and posts both messages with one', async () => {
  const skipped = await sendViaResend({ apiKey: '', from: 'Domo Cafe <onboarding@resend.dev>', customer: { to: 'a@b.c', subject: 's', html: 'h', text: 't' }, alert: null });
  assert.equal(skipped.skipped, true);

  const calls = [];
  const result = await sendViaResend({
    apiKey: 're_test_not_a_real_key',
    from: 'Domo Cafe <onboarding@resend.dev>',
    sessionId: 'cs_test_1',
    customer: { to: 'hailey@example.com', subject: 'Your order', html: '<p>Hi</p>', text: 'Hi' },
    alert: { to: 'managers@domokuncafe.com', subject: 'New order', html: '<p>New</p>', text: 'New' },
    fetchImpl: async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body), key: opts.headers['Idempotency-Key'] });
      assert.equal(opts.headers.Authorization, 'Bearer re_test_not_a_real_key');
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });
  assert.equal(result.sent, 2);
  assert.equal(calls[0].body.to[0], 'hailey@example.com');
  assert.equal(calls[1].body.to[0], 'managers@domokuncafe.com');
  assert.equal(calls[0].body.from, 'Domo Cafe <onboarding@resend.dev>');
  assert.match(calls[0].key, /cs_test_1/);
});

test('a paid webhook emails once and a retry does not, even if sending throws', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-order-mail-'));
  const inventory = new Inventory(path.join(dir, 'inventory.json'));
  const held = await inventory.reserve({
    items: [{ variantId: 'white-chef', qty: 1 }],
    location: 'home',
    cartToken: 'mail-cart-1',
  });
  const sent = [];
  let fail = false;
  const { handleStripeEvent } = createApp({
    inventory,
    stripe: { paymentIntents: { async retrieve() { return { metadata: {} }; } } },
    serveStatic: false,
    publicSiteUrl: 'https://shop.example',
    sendOrderMail: async (payload) => {
      if (fail) throw new Error('mailbox down');
      sent.push(payload);
    },
  });
  const session = {
    id: 'cs_test_mail',
    payment_status: 'paid',
    customer_details: { email: 'hailey@example.com', name: 'Hailey Guest', phone: '415-555-0100' },
    shipping_details: { name: 'Hailey Guest', address: { line1: '100 Main St', city: 'Buena Park', state: 'CA', postal_code: '90620', country: 'US' } },
    amount_subtotal: 1299,
    amount_total: 1942,
    total_details: { amount_shipping: 495, amount_tax: 148 },
    metadata: { reservation_id: held.id },
  };
  await handleStripeEvent({ id: 'evt_mail_1', type: 'checkout.session.completed', data: { object: session } });
  await handleStripeEvent({ id: 'evt_mail_2', type: 'checkout.session.async_payment_succeeded', data: { object: session } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].customer.to, 'hailey@example.com');
  assert.match(sent[0].customer.text, /\$4\.95/);
  assert.match(sent[0].alert.html, /https:\/\/shop\.example\/shop\/admin\//);
  assert.equal(inventory.publicStock().variants['white-chef'].home, 49);

  fail = true;
  const again = await inventory.reserve({
    items: [{ variantId: 'pink-classic', qty: 1 }],
    location: 'home',
    cartToken: 'mail-cart-2',
  });
  await handleStripeEvent({
    id: 'evt_mail_fail',
    type: 'checkout.session.completed',
    data: { object: Object.assign({}, session, { id: 'cs_test_mail_fail', metadata: { reservation_id: again.id } }) },
  });
  assert.equal(inventory.get(again.id).status, 'fulfilled');
  assert.equal(sent.length, 1);
});
