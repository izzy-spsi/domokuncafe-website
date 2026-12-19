const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');
const { snapshotFromSession } = require('../orders');

const RO_KEY = 'readonly-test-key-0123456789abcdef';
const ADMIN_TOKEN = 'test-admin-token-0123456789abcdef';
const STRIPE_SECRET = 'sk_test_this_must_never_leak_from_readonly';
const USER_HASH = 'scrypt-hash-must-never-leak-aaaabbbbccccdddd';
const SESSION_TOKEN = 'admin-session-token-must-never-leak';
const LOCKOUT_IP = '203.0.113.77';

function stores() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-readonly-'));
  const inventoryPath = path.join(dir, 'inventory.json');
  const usersPath = path.join(dir, 'users.json');
  fs.writeFileSync(usersPath, JSON.stringify({
    users: [{
      id: 'usr_secret',
      role: 'admin',
      email: 'hidden-admin@domokuncafe.com',
      password: { salt: 'abcd', hash: USER_HASH, n: 16384 },
    }],
    sessions: [{ tokenHash: SESSION_TOKEN, userId: 'usr_secret', expiresAt: Date.now() + 60000 }],
    ipLockouts: { [LOCKOUT_IP]: { fails: 5, until: Date.now() + 60000 } },
    audit: [{ action: 'login', secret: 'should-not-appear' }],
  }, null, 2));
  return {
    dir,
    inventory: new Inventory(inventoryPath),
    notify: new NotifyList(path.join(dir, 'notify.json')),
    usersPath,
  };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(server, method, urlPath, body, headers) {
  const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: urlPath,
      method,
      headers: Object.assign({
        'Content-Type': payload ? 'application/json' : 'text/plain',
        'Content-Length': payload ? Buffer.byteLength(payload) : 0,
      }, headers || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (error) { json = null; }
        resolve({ status: res.statusCode, json, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function auth(token) {
  return { Authorization: 'Bearer ' + token };
}

function assertNoStore(res) {
  assert.equal(res.headers['cache-control'], 'no-store');
}

function assertNoSecrets(raw) {
  const text = String(raw || '');
  for (const secret of [
    USER_HASH,
    SESSION_TOKEN,
    LOCKOUT_IP,
    STRIPE_SECRET,
    ADMIN_TOKEN,
    RO_KEY,
    'users.json',
    'password',
    'scrypt',
    'ipLockouts',
    'hidden-admin@domokuncafe.com',
    'sk_test_',
    'whsec_',
    'shippo_test_',
    'label_url',
    'https://deliver.goshippo.com/secret-label.pdf',
  ]) {
    assert.equal(text.includes(secret), false, 'response leaked ' + secret);
  }
}

const SESSION = {
  id: 'cs_test_readonly',
  payment_intent: 'pi_test_readonly',
  created: 1790000000,
  livemode: false,
  amount_subtotal: 2400,
  amount_total: 2598,
  currency: 'usd',
  total_details: { amount_shipping: 0, amount_tax: 198, amount_discount: 0 },
  customer_details: {
    email: 'ada@example.com',
    name: 'Ada Buyer',
    phone: '+15555550123',
    address: { line1: '10 Oak St', city: 'Irvine', state: 'CA', postal_code: '92618', country: 'US' },
  },
  collected_information: {
    shipping_details: {
      name: 'Ada Buyer',
      address: { line1: '10 Oak St', city: 'Irvine', state: 'CA', postal_code: '92618', country: 'US' },
    },
  },
};

async function seedShop(inventory) {
  const paid = await inventory.reserve({
    items: [{ variantId: 'pink-classic', qty: 2 }],
    location: 'home',
    cartToken: 'cart-paid-token',
  });
  await inventory.attachSession(paid.id, SESSION.id, 'https://checkout.stripe.com/c/pay/' + SESSION.id);
  await inventory.fulfill(paid.id, SESSION.id);
  await inventory.setOrder(paid.id, Object.assign(snapshotFromSession(SESSION), {
    financials: { chargeId: 'ch_readonly', amountRefunded: 0, stripeFee: 109, net: 2489 },
  }));
  await inventory.setFulfillmentStatus(paid.id, { status: 'packed', by: 'admin' });
  const stored = inventory.get(paid.id);
  stored.shipping = {
    current: {
      status: 'purchased',
      tracking_number: '9400111899223334445566',
      carrier: 'USPS',
      service: 'Ground Advantage',
      actual_label_cost_cents: 612,
      mode: 'test',
      label_url: 'https://deliver.goshippo.com/secret-label.pdf',
      address_to: { street1: '10 Oak St', city: 'Irvine', state: 'CA', zip: '92618' },
    },
    history: [],
  };
  const data = inventory.read();
  data.reservations[paid.id] = stored;
  inventory.write(data);

  const held = await inventory.reserve({
    items: [{ variantId: 'white-chef', qty: 1 }],
    location: 'cafe',
    cartToken: 'cart-held-token',
  });
  await inventory.attachSession(held.id, 'cs_test_held', 'https://checkout.stripe.com/c/pay/cs_test_held');

  const released = await inventory.reserve({
    items: [{ variantId: 'white-chef', qty: 1 }],
    location: 'home',
    cartToken: 'cart-released-token',
  });
  await inventory.release(released.id, 'expired');

  await inventory.setStock('pink-classic', 'home', 40, 'recount', 'admin');
  return { paidId: paid.id, heldId: held.id, releasedId: released.id };
}

async function withServer(options, fn) {
  const s = stores();
  const ids = options.seed === false ? {} : await seedShop(s.inventory);
  const created = createApp({
    inventory: s.inventory,
    notify: s.notify,
    stripe: null,
    serveStatic: false,
    adminToken: ADMIN_TOKEN,
    usersPath: s.usersPath,
    readonlyApiKey: options.readonlyApiKey,
    readonlyRateLimit: options.readonlyRateLimit,
    publicSiteUrl: 'http://127.0.0.1:3710',
  });
  const server = await listen(created.app);
  try {
    await fn({ server, ids, stores: s, app: created });
  } finally {
    server.close();
  }
}

async function mcp(server, body, token, extraHeaders) {
  return request(server, 'POST', '/mcp', body, Object.assign({
    Accept: 'application/json, text/event-stream',
  }, token ? auth(token) : {}, extraHeaders || {}));
}

test('read-only API fails closed when SHOP_READONLY_API_KEY is unset or empty', async () => {
  await withServer({ readonlyApiKey: '' }, async ({ server }) => {
    const health = await request(server, 'GET', '/api/ro/health', null, auth(RO_KEY));
    assert.equal(health.status, 503);
    assertNoStore(health);
    assert.match(health.json.error, /SHOP_READONLY_API_KEY/);
    const mcpInit = await mcp(server, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }, RO_KEY);
    assert.equal(mcpInit.status, 503);
    assertNoStore(mcpInit);
  });
  await withServer({ readonlyApiKey: '   ' }, async ({ server }) => {
    const summary = await request(server, 'GET', '/api/ro/summary', null, auth('anything'));
    assert.equal(summary.status, 503);
  });
});

test('read-only API returns 401 for missing or invalid bearer tokens and 200 for a valid token', async () => {
  await withServer({ readonlyApiKey: RO_KEY }, async ({ server }) => {
    const missing = await request(server, 'GET', '/api/ro/health');
    assert.equal(missing.status, 401);
    assertNoStore(missing);
    const wrong = await request(server, 'GET', '/api/ro/summary', null, auth(RO_KEY + 'x'));
    assert.equal(wrong.status, 401);
    const admin = await request(server, 'GET', '/api/ro/catalog', null, auth(ADMIN_TOKEN));
    assert.equal(admin.status, 401);
    const ok = await request(server, 'GET', '/api/ro/health', null, auth(RO_KEY));
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    assert.equal(ok.json.readonly, true);
    assert.ok(ok.json.timestamp);
    assertNoStore(ok);
    const mcpMissing = await mcp(server, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(mcpMissing.status, 401);
  });
});

test('GET /api/ro endpoints return sanitized shop data and reject writes', async () => {
  await withServer({ readonlyApiKey: RO_KEY }, async ({ server, ids }) => {
    const summary = await request(server, 'GET', '/api/ro/summary', null, auth(RO_KEY));
    assert.equal(summary.status, 200);
    assert.equal(summary.json.paidOrderCount, 1);
    assert.equal(summary.json.grossRevenueCents, 2598);
    assert.equal(summary.json.subtotalCents, 2400);
    assert.equal(summary.json.shippingCents, 0);
    assert.equal(summary.json.taxCents, 198);
    assert.equal(summary.json.discountCents, 0);
    assert.equal(summary.json.refundsCents, 0);
    assert.equal(summary.json.averageOrderValueCents, 2598);
    assert.equal(summary.json.unitsSoldBySku['pink-classic'], 2);
    assert.equal(summary.json.fulfillmentStatusCounts.packed, 1);
    assert.equal(summary.json.fulfillmentStateCounts.packed, 1);
    assert.equal(summary.json.unpaidOrExpiredCheckoutCount, 2);
    assert.ok(summary.json.lastOrderAt);
    assert.equal(summary.json.stock['pink-classic'].held.home, 0);
    assert.equal(summary.json.stock['white-chef'].held.cafe, 1);
    assertNoSecrets(summary.raw);

    const orders = await request(server, 'GET', '/api/ro/orders', null, auth(RO_KEY));
    assert.equal(orders.status, 200);
    assert.equal(orders.json.orders.length, 1);
    assert.equal(orders.json.includeUnpaid, false);
    const order = orders.json.orders[0];
    assert.equal(order.id, ids.paidId);
    assert.equal(order.customerName, 'Ada Buyer');
    assert.equal(order.email, 'ada@example.com');
    assert.deepEqual(order.shipTo, { city: 'Irvine', state: 'CA' });
    assert.equal(order.stripeSessionId, SESSION.id);
    assert.equal(order.stripePaymentIntentId, 'pi_test_readonly');
    assert.equal(order.items[0].qty, 2);
    assert.equal(order.fulfillmentStatus, 'packed');
    assert.equal(order.fulfillmentState, 'packed');
    assert.equal(order.totals.totalCents, 2598);
    assert.equal(order.shippingLabel.actualLabelCostCents, 612);
    assert.equal(order.shippingLabel.trackingNumber, '9400111899223334445566');
    assert.equal(orders.raw.includes('10 Oak St'), false);
    assert.equal(orders.raw.includes('secret-label.pdf'), false);
    assert.equal(orders.raw.includes('+15555550123'), false);
    assert.equal(orders.raw.includes('cart-paid-token'), false);
    assert.equal(orders.raw.includes('checkout.stripe.com'), false);
    assertNoSecrets(orders.raw);

    const unpaid = await request(server, 'GET', '/api/ro/orders?includeUnpaid=true', null, auth(RO_KEY));
    assert.equal(unpaid.status, 200);
    assert.equal(unpaid.json.orders.length, 3);
    const heldOnly = await request(server, 'GET', '/api/ro/orders?includeUnpaid=true&status=held', null, auth(RO_KEY));
    assert.equal(heldOnly.json.orders.length, 1);
    assert.equal(heldOnly.json.orders[0].id, ids.heldId);
    const packed = await request(server, 'GET', '/api/ro/orders?fulfillmentStatus=packed', null, auth(RO_KEY));
    assert.equal(packed.json.orders.length, 1);
    const paged = await request(server, 'GET', '/api/ro/orders?includeUnpaid=true&limit=1&offset=1', null, auth(RO_KEY));
    assert.equal(paged.json.orders.length, 1);
    assert.equal(paged.json.total, 3);

    const one = await request(server, 'GET', '/api/ro/orders/' + ids.paidId, null, auth(RO_KEY));
    assert.equal(one.status, 200);
    assert.equal(one.json.id, ids.paidId);
    const missing = await request(server, 'GET', '/api/ro/orders/res_missing', null, auth(RO_KEY));
    assert.equal(missing.status, 404);

    const inventory = await request(server, 'GET', '/api/ro/inventory', null, auth(RO_KEY));
    assert.equal(inventory.status, 200);
    assert.equal(inventory.json.variants['pink-classic'].onHand.home, 40);
    assert.equal(inventory.json.variants['white-chef'].held.cafe, 1);
    assert.equal(inventory.json.holds.length, 1);
    assert.ok(inventory.json.adjustments.length >= 1);
    assert.equal(inventory.raw.includes('cart-held-token'), false);
    assertNoSecrets(inventory.raw);

    const catalog = await request(server, 'GET', '/api/ro/catalog', null, auth(RO_KEY));
    assert.equal(catalog.status, 200);
    assert.equal(catalog.json.priceCents, 1200);
    assert.equal(catalog.json.variants.length, 2);
    assert.equal(catalog.json.shipping.flatCents, 495);
    assert.equal(catalog.json.shipping.maxShipQty, 5);
    assertNoSecrets(catalog.raw);

    const write = await request(server, 'POST', '/api/ro/orders', { status: 'shipped' }, auth(RO_KEY));
    assert.equal(write.status, 405);
    const del = await request(server, 'DELETE', '/api/ro/inventory', null, auth(RO_KEY));
    assert.equal(del.status, 405);
  });
});

test('MCP initialize, tools/list, and tools/call stay read-only and never leak secrets', async () => {
  await withServer({ readonlyApiKey: RO_KEY }, async ({ server, ids }) => {
    const init = await mcp(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'readonly-test', version: '1.0.0' },
      },
    }, RO_KEY);
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, 'domo-shop-readonly');
    assert.ok(init.json.result.capabilities.tools);
    assertNoStore(init);
    const sessionId = init.headers['mcp-session-id'];
    assert.ok(sessionId);

    const initialized = await mcp(server, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }, RO_KEY, { 'Mcp-Session-Id': sessionId });
    assert.equal(initialized.status, 202);

    const ping = await mcp(server, { jsonrpc: '2.0', id: 2, method: 'ping' }, RO_KEY, { 'Mcp-Session-Id': sessionId });
    assert.equal(ping.status, 200);
    assert.deepEqual(ping.json.result, {});

    const listed = await mcp(server, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, RO_KEY, { 'Mcp-Session-Id': sessionId });
    assert.equal(listed.status, 200);
    const names = listed.json.result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ['get_catalog', 'get_inventory', 'get_order', 'get_shop_summary', 'list_orders']);
    for (const tool of listed.json.result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.idempotentHint, true);
      assert.equal(tool.annotations.openWorldHint, false);
      assert.equal(tool.inputSchema.type, 'object');
    }
    assertNoSecrets(listed.raw);

    async function callTool(name, args) {
      return mcp(server, {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name, arguments: args || {} },
      }, RO_KEY, { 'Mcp-Session-Id': sessionId });
    }

    const summary = await callTool('get_shop_summary');
    assert.equal(summary.status, 200);
    assert.equal(summary.json.result.isError, false);
    assert.equal(summary.json.result.structuredContent.paidOrderCount, 1);
    assertNoSecrets(summary.raw);

    const orders = await callTool('list_orders', { includeUnpaid: false });
    assert.equal(orders.json.result.structuredContent.orders.length, 1);
    assert.equal(orders.raw.includes('10 Oak St'), false);

    const one = await callTool('get_order', { id: ids.paidId });
    assert.equal(one.json.result.structuredContent.id, ids.paidId);
    assert.equal(one.json.result.structuredContent.email, 'ada@example.com');

    const inventory = await callTool('get_inventory');
    assert.equal(inventory.json.result.structuredContent.holds.length, 1);

    const catalog = await callTool('get_catalog');
    assert.equal(catalog.json.result.structuredContent.priceCents, 1200);

    const unknown = await callTool('refund_order', { id: ids.paidId });
    assert.equal(unknown.json.error.code, -32602);

    const get = await request(server, 'GET', '/mcp', null, Object.assign({ Accept: 'application/json' }, auth(RO_KEY)));
    assert.equal(get.status, 405);

    const gone = await request(server, 'DELETE', '/mcp', null, Object.assign(auth(RO_KEY), { 'Mcp-Session-Id': sessionId }));
    assert.equal(gone.status, 200);
  });
});

test('read-only rate limit returns 429 after the configured budget', async () => {
  await withServer({ readonlyApiKey: RO_KEY, readonlyRateLimit: { windowMs: 60000, max: 2 } }, async ({ server }) => {
    assert.equal((await request(server, 'GET', '/api/ro/health', null, auth(RO_KEY))).status, 200);
    assert.equal((await request(server, 'GET', '/api/ro/catalog', null, auth(RO_KEY))).status, 200);
    const limited = await request(server, 'GET', '/api/ro/summary', null, auth(RO_KEY));
    assert.equal(limited.status, 429);
    assertNoStore(limited);
  });
});

test('existing checkout health still works when the read-only key is unset', async () => {
  await withServer({ readonlyApiKey: '', seed: false }, async ({ server }) => {
    const health = await request(server, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
  });
});
