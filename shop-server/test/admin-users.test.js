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
const EMAIL = 'owner@domokuncafe.com';
const PASSWORD = 'fixture-password-1';
const PASSWORD_2 = 'fixture-password-2';
const PIN = '918273';
const PIN_2 = '102938';

function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-users-'));
  return {
    dir,
    inventory: new Inventory(path.join(dir, 'inventory.json')),
    notify: new NotifyList(path.join(dir, 'notify.json')),
    usersPath: path.join(dir, 'users.json'),
  };
}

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
        resolve({ status: res.statusCode, json, headers: res.headers });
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
            id: 'ch_users',
            amount_refunded: 0,
            balance_transaction: { id: 'txn_users', fee: 109, net: 1686, available_on: 1790000000 },
          },
        };
      },
    },
  };
}

async function paidOrder(inventory, handleStripeEvent, location, session) {
  const held = await inventory.reserve({
    items: [{ variantId: 'pink-classic', qty: 1 }],
    location,
    cartToken: 'cart-' + location + '-' + session.id,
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
        amount_total: 1299,
        total_details: { amount_shipping: 0, amount_tax: 99, amount_discount: 0 },
        customer_details: { email: 'guest@example.com', name: 'Guest Buyer', phone: '+15555550123' },
        collected_information: {
          shipping_details: {
            name: 'Guest Buyer',
            address: { line1: '1 Main St', city: 'Irvine', state: 'CA', postal_code: '92618', country: 'US' },
          },
        },
      }, session),
    },
  });
  return held.id;
}

async function boot(w) {
  const { app, handleStripeEvent } = createApp({
    inventory: w.inventory,
    notify: w.notify,
    usersPath: w.usersPath,
    stripe: fakeStripe(),
    adminToken: TOKEN,
    serveStatic: false,
    automaticTax: false,
  });
  const server = await listen(app);
  return { server, handleStripeEvent, close: () => server.close() };
}

test('ADMIN_TOKEN bootstrap creates an admin, stores a hash, and can reset that password', async () => {
  const w = world();
  const app = await boot(w);
  try {
    assert.equal((await call(app.server, 'POST', '/api/admin/users/bootstrap', { email: EMAIL, password: PASSWORD })).status, 401);
    assert.equal((await call(app.server, 'POST', '/api/admin/users/bootstrap', { email: EMAIL, password: 'short' }, TOKEN)).status, 400);
    const created = await call(app.server, 'POST', '/api/admin/users/bootstrap', { email: EMAIL, password: PASSWORD, name: 'Owner' }, TOKEN);
    assert.equal(created.status, 201);
    assert.equal(created.json.user.email, EMAIL);
    assert.equal(created.json.user.role, 'admin');
    assert.equal(created.json.user.password, undefined);
    const raw = fs.readFileSync(w.usersPath, 'utf8');
    assert.equal(raw.includes(PASSWORD), false);
    assert.match(raw, /"hash":/);
    const login = await call(app.server, 'POST', '/api/admin/login', { role: 'admin', email: EMAIL, password: PASSWORD });
    assert.equal(login.status, 200);
    assert.equal(login.json.user.role, 'admin');
    assert.ok(login.json.token);
    assert.match(String(login.headers['set-cookie']), /HttpOnly/);
    assert.match(String(login.headers['set-cookie']), /SameSite=Strict/);
    const session = await call(app.server, 'GET', '/api/admin/session', null, login.json.token);
    assert.equal(session.json.user.id, created.json.user.id);

    const again = await call(app.server, 'POST', '/api/admin/users/bootstrap', { email: EMAIL, password: PASSWORD_2 }, TOKEN);
    assert.equal(again.status, 200);
    assert.equal(again.json.reset, true);
    assert.equal((await call(app.server, 'POST', '/api/admin/login', { role: 'admin', email: EMAIL, password: PASSWORD })).status, 401);
    assert.equal((await call(app.server, 'POST', '/api/admin/login', { role: 'admin', email: 'OWNER@domokuncafe.com', password: PASSWORD_2 })).status, 200);
    assert.equal(fs.readFileSync(w.usersPath, 'utf8').includes(PASSWORD_2), false);
  } finally {
    app.close();
  }
});

test('admin can add, reset, and disable staff; a disabled staff account cannot sign in', async () => {
  const w = world();
  const app = await boot(w);
  try {
    await call(app.server, 'POST', '/api/admin/users/bootstrap', { email: EMAIL, password: PASSWORD, name: 'Owner' }, TOKEN);
    const admin = await call(app.server, 'POST', '/api/admin/login', { role: 'admin', email: EMAIL, password: PASSWORD });
    const token = admin.json.token;
    const added = await call(app.server, 'POST', '/api/admin/users', {
      role: 'staff', name: 'Jordan Smith', username: 'JSmith', pin: PIN,
    }, token);
    assert.equal(added.status, 201);
    assert.equal(added.json.user.username, 'jsmith');
    assert.equal(added.json.user.role, 'staff');
    const listed = await call(app.server, 'GET', '/api/admin/users', null, token);
    assert.equal(listed.json.users.length, 2);
    assert.equal(JSON.stringify(listed.json).includes(PIN), false);
    assert.equal(fs.readFileSync(w.usersPath, 'utf8').includes('"' + PIN + '"'), false);

    const staff = await call(app.server, 'POST', '/api/admin/login', { role: 'staff', username: 'jsmith', pin: PIN });
    assert.equal(staff.status, 200);
    const reset = await call(app.server, 'POST', '/api/admin/users/' + added.json.user.id + '/pin', { pin: PIN_2 }, token);
    assert.equal(reset.status, 200);
    assert.equal((await call(app.server, 'POST', '/api/admin/login', { role: 'staff', username: 'jsmith', pin: PIN })).status, 401);
    assert.equal((await call(app.server, 'POST', '/api/admin/login', { role: 'staff', username: 'jsmith', pin: PIN_2 })).status, 200);
    const oldSession = await call(app.server, 'GET', '/api/admin/orders', null, staff.json.token);
    assert.equal(oldSession.status, 401);

    const disabled = await call(app.server, 'POST', '/api/admin/users/' + added.json.user.id + '/disable', {}, token);
    assert.equal(disabled.json.user.disabled, true);
    const blocked = await call(app.server, 'POST', '/api/admin/login', { role: 'staff', username: 'jsmith', pin: PIN_2 });
    assert.equal(blocked.status, 403);

    const other = await call(app.server, 'POST', '/api/admin/users', {
      role: 'admin', email: 'second@domokuncafe.com', password: PASSWORD, name: 'Second',
    }, token);
    assert.equal(other.status, 201);
    assert.equal(other.json.user.role, 'admin');

    const changed = await call(app.server, 'POST', '/api/admin/users/me/password', {
      currentPassword: PASSWORD, newPassword: PASSWORD_2,
    }, token);
    assert.equal(changed.status, 200);
    assert.equal((await call(app.server, 'GET', '/api/admin/users', null, token)).status, 401);
    assert.equal((await call(app.server, 'POST', '/api/admin/login', { role: 'admin', email: EMAIL, password: PASSWORD })).status, 401);
    const next = await call(app.server, 'POST', '/api/admin/login', { role: 'admin', email: EMAIL, password: PASSWORD_2 });
    assert.equal(next.status, 200);
    assert.equal((await call(app.server, 'POST', '/api/admin/users/me/password', {
      currentPassword: PASSWORD_2, newPassword: 'too-short',
    }, next.json.token)).status, 400);
  } finally {
    app.close();
  }
});

test('staff can fulfill and print a label, and get 403 on cancel, edit, inventory, export, and users', async () => {
  const w = world();
  const app = await boot(w);
  try {
    const shipId = await paidOrder(w.inventory, app.handleStripeEvent, 'home', { id: 'cs_users_ship' });
    const pickupId = await paidOrder(w.inventory, app.handleStripeEvent, 'cafe', { id: 'cs_users_pick' });
    await call(app.server, 'POST', '/api/admin/users/bootstrap', { email: EMAIL, password: PASSWORD, name: 'Owner' }, TOKEN);
    const admin = await call(app.server, 'POST', '/api/admin/login', { role: 'admin', email: EMAIL, password: PASSWORD });
    const added = await call(app.server, 'POST', '/api/admin/users', {
      role: 'staff', name: 'Jordan Smith', username: 'jsmith', pin: PIN,
    }, admin.json.token);
    const staff = await call(app.server, 'POST', '/api/admin/login', { role: 'staff', username: 'jsmith', pin: PIN });
    const token = staff.json.token;

    const orders = await call(app.server, 'GET', '/api/admin/orders', null, token);
    assert.equal(orders.status, 200);
    assert.equal(orders.json.orders.length, 2);
    const one = await call(app.server, 'GET', '/api/admin/orders/' + shipId, null, token);
    assert.equal(one.status, 200);
    const packed = await call(app.server, 'POST', '/api/admin/orders/' + shipId + '/status', { status: 'packed' }, token);
    assert.equal(packed.status, 200);
    assert.equal(packed.json.fulfillmentStatus, 'packed');
    assert.match(packed.json.history.map((row) => row.by).join(' '), new RegExp(added.json.user.id + ' \\(staff\\)'));
    const shipped = await call(app.server, 'POST', '/api/admin/orders/' + shipId + '/status', {
      status: 'shipped', trackingNumber: '9400111899223334445566',
    }, token);
    assert.equal(shipped.status, 200);
    assert.equal(shipped.json.trackingNumber, '9400111899223334445566');
    const label = await call(app.server, 'GET', '/api/admin/orders/' + shipId + '/mailing-label', null, token);
    assert.equal(label.status, 200);
    assert.equal(label.json.to.lines[0], 'Guest Buyer');

    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + pickupId + '/status', { status: 'packed' }, token)).status, 200);
    const picked = await call(app.server, 'POST', '/api/admin/orders/' + pickupId + '/status', { status: 'picked_up' }, token);
    assert.equal(picked.status, 200);
    assert.equal(picked.json.fulfillmentStatus, 'picked_up');
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + shipId + '/status', { status: 'paid' }, token)).status, 403);

    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + shipId + '/cancel', {}, token)).status, 403);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + shipId + '/edit', { email: 'x@example.com' }, token)).status, 403);
    assert.equal((await call(app.server, 'POST', '/api/admin/orders/' + shipId + '/refund', {}, token)).status, 403);
    assert.equal((await call(app.server, 'GET', '/api/admin/inventory', null, token)).status, 403);
    assert.equal((await call(app.server, 'POST', '/api/admin/inventory', { variantId: 'pink-classic', location: 'home', count: 1, reason: 'staff try' }, token)).status, 403);
    assert.equal((await call(app.server, 'GET', '/api/admin/export/orders', null, token)).status, 403);
    assert.equal((await call(app.server, 'GET', '/api/admin/users', null, token)).status, 403);
    assert.equal((await call(app.server, 'POST', '/api/admin/users', { role: 'staff', name: 'Nope', username: 'anope', pin: '1111' }, token)).status, 403);
    assert.equal(w.inventory.publicStock().variants['pink-classic'].home, 49);
  } finally {
    app.close();
  }
});

test('five failed sign-ins lock the account for the next attempt', async () => {
  const w = world();
  const app = await boot(w);
  try {
    await call(app.server, 'POST', '/api/admin/users/bootstrap', { email: EMAIL, password: PASSWORD }, TOKEN);
    const admin = await call(app.server, 'POST', '/api/admin/login', { role: 'admin', email: EMAIL, password: PASSWORD });
    await call(app.server, 'POST', '/api/admin/users', { role: 'staff', name: 'Jordan Smith', username: 'jsmith', pin: PIN }, admin.json.token);
    for (let i = 0; i < 5; i += 1) {
      const failed = await call(app.server, 'POST', '/api/admin/login', { role: 'staff', username: 'jsmith', pin: '0000' });
      assert.ok(failed.status === 401 || failed.status === 429, 'attempt ' + i + ' ' + failed.status);
    }
    const locked = await call(app.server, 'POST', '/api/admin/login', { role: 'staff', username: 'jsmith', pin: PIN });
    assert.equal(locked.status, 429);
    assert.match(locked.json.error, /15 minutes/);
  } finally {
    app.close();
  }
});
