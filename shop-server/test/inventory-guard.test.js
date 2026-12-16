const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('node:child_process');
const { Inventory, seed } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp, assertTestKey } = require('../server');

// Test-only values. They are fixtures, not proposed production counts.
const TOKEN = 'test-admin-token-0123456789abcdef';
const SLOTS = ['pink-classic:cafe', 'pink-classic:home', 'white-chef:cafe', 'white-chef:home'];

function stores(requireConfirmed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-guard-'));
  return {
    dir,
    inventory: new Inventory(path.join(dir, 'inventory.json'), { requireConfirmed }),
    notify: new NotifyList(path.join(dir, 'notify.json')),
  };
}

function fakeStripe(created) {
  return {
    checkout: {
      sessions: {
        async create(params) {
          created.push(params);
          return { id: 'cs_test_' + created.length, url: 'https://checkout.stripe.com/c/pay/cs_test_' + created.length };
        },
        async retrieve(id) { return { id, status: 'open', payment_status: 'unpaid', metadata: {} }; },
        async expire() { return { status: 'expired' }; },
      },
    },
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
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function withApp(s, created, fn) {
  const { app } = createApp({
    inventory: s.inventory,
    notify: s.notify,
    stripe: fakeStripe(created),
    adminToken: TOKEN,
    automaticTax: true,
    publicSiteUrl: 'http://127.0.0.1:3710',
    serveStatic: false,
  });
  const server = await listen(app);
  try {
    await fn(server);
  } finally {
    server.close();
  }
}

const ship1 = (cartToken) => ({ fulfillment: 'ship', cartToken, items: [{ variantId: 'pink-classic', qty: 1 }] });

async function assertClosed(server, s, created) {
  const stock = await call(server, 'GET', '/api/stock');
  assert.equal(stock.status, 503);
  assert.equal(stock.json.variants, undefined);
  const checkout = await call(server, 'POST', '/api/checkout', ship1('cart-guard-1'));
  assert.equal(checkout.status, 503);
  const notify = await call(server, 'POST', '/api/notify', { email: 'guest@example.com', variantId: 'pink-classic' });
  assert.equal(notify.status, 503);
  assert.equal(created.length, 0);
  await assert.rejects(s.inventory.reserve({ items: [{ variantId: 'pink-classic', qty: 1 }], location: 'home', cartToken: 'cart-direct-1' }), (error) => error.status === 503);
  assert.equal(fs.existsSync(s.notify.filePath), false);
}

test('guard off (staging): missing file still seeds defaults, health 200 seed, checkout sells from the seed', async () => {
  const s = stores(false);
  const created = [];
  await withApp(s, created, async (server) => {
    const health = await call(server, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.inventory, 'seed');
    assert.equal(health.json.inventoryGuard, undefined);
    assert.equal(health.json.sellable, undefined);
    const stock = await call(server, 'GET', '/api/stock');
    assert.equal(stock.status, 200);
    assert.equal(stock.json.variants['pink-classic'].home, 50);
    const checkout = await call(server, 'POST', '/api/checkout', ship1('cart-staging-1'));
    assert.equal(checkout.status, 200);
    assert.equal(created.length, 1);
    assert.equal(s.inventory.publicStock().variants['pink-classic'].home, 49);
    const data = JSON.parse(fs.readFileSync(s.inventory.filePath, 'utf8'));
    assert.equal(data.confirmed, undefined);
    const admin = await call(server, 'GET', '/api/admin/inventory', null, TOKEN);
    assert.equal(admin.json.guard, undefined);
  });
});

test('guard on, missing file: uninitialized, nothing sells, no file or notify list is created', async () => {
  const s = stores(true);
  const created = [];
  await withApp(s, created, async (server) => {
    const health = await call(server, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.inventory, 'uninitialized');
    assert.equal(health.json.inventoryGuard, true);
    assert.equal(health.json.sellable, false);
    assert.deepEqual(health.json.unconfirmed, SLOTS);
    await assertClosed(server, s, created);
    assert.equal(fs.existsSync(s.inventory.filePath), false);
    assert.equal(s.inventory.publicStock().variants['pink-classic'].home, 0);
  });
});

test('guard on, corrupt file: health 503 error, nothing sells, the file is left as is', async () => {
  const s = stores(true);
  fs.writeFileSync(s.inventory.filePath, '{bad');
  const created = [];
  await withApp(s, created, async (server) => {
    const health = await call(server, 'GET', '/api/health');
    assert.equal(health.status, 503);
    assert.equal(health.json.ok, false);
    assert.equal(health.json.inventory, 'error');
    assert.equal(health.json.sellable, false);
    const stock = await call(server, 'GET', '/api/stock');
    assert.equal(stock.status, 503);
    const checkout = await call(server, 'POST', '/api/checkout', ship1('cart-guard-2'));
    assert.equal(checkout.status, 503);
    assert.equal(created.length, 0);
    await assert.rejects(s.inventory.reserve({ items: [{ variantId: 'pink-classic', qty: 1 }], location: 'home', cartToken: 'cart-direct-2' }));
    assert.equal(fs.readFileSync(s.inventory.filePath, 'utf8'), '{bad');
  });
});

test('guard on, present but unconfirmed file (seeded or staging copy): nothing sells, file unchanged', async () => {
  const s = stores(true);
  const seeded = JSON.stringify(seed(), null, 2);
  fs.writeFileSync(s.inventory.filePath, seeded);
  const created = [];
  await withApp(s, created, async (server) => {
    const health = await call(server, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.inventory, 'unconfirmed');
    assert.equal(health.json.sellable, false);
    assert.deepEqual(health.json.unconfirmed, SLOTS);
    await assertClosed(server, s, created);
    assert.equal(fs.readFileSync(s.inventory.filePath, 'utf8'), seeded);
  });
});

test('guard on: explicit initialization of every count opens sales at exactly those counts', async () => {
  const s = stores(true);
  const created = [];
  await withApp(s, created, async (server) => {
    const counts = { 'pink-classic:cafe': 3, 'pink-classic:home': 2, 'white-chef:cafe': 0 };
    for (const [slot, count] of Object.entries(counts)) {
      const [variantId, location] = slot.split(':');
      const set = await call(server, 'POST', '/api/admin/inventory', { variantId, location, count, reason: 'test count' }, TOKEN);
      assert.equal(set.status, 200);
      assert.equal(set.json.before, 0);
    }
    let health = await call(server, 'GET', '/api/health');
    assert.equal(health.json.inventory, 'unconfirmed');
    assert.deepEqual(health.json.unconfirmed, ['white-chef:home']);
    const admin = await call(server, 'GET', '/api/admin/inventory', null, TOKEN);
    assert.equal(admin.status, 200);
    assert.deepEqual(admin.json.guard, { state: 'unconfirmed', sellable: false, unconfirmed: ['white-chef:home'] });
    assert.equal(admin.json.variants.find((row) => row.variantId === 'white-chef').homeAvailable, 0);
    assert.equal((await call(server, 'POST', '/api/checkout', ship1('cart-guard-3'))).status, 503);
    assert.equal(created.length, 0);

    const last = await call(server, 'POST', '/api/admin/inventory', { variantId: 'white-chef', location: 'home', count: 1, reason: 'test count' }, TOKEN);
    assert.equal(last.status, 200);
    health = await call(server, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.inventory, 'ok');
    assert.equal(health.json.sellable, true);
    assert.deepEqual(health.json.unconfirmed, []);
    const stock = await call(server, 'GET', '/api/stock');
    assert.equal(stock.status, 200);
    assert.deepEqual(stock.json.variants['pink-classic'], { cafe: 3, home: 2, total: 5 });
    assert.deepEqual(stock.json.variants['white-chef'], { cafe: 0, home: 1, total: 1 });

    const tooMany = await call(server, 'POST', '/api/checkout', { fulfillment: 'ship', cartToken: 'cart-guard-4', items: [{ variantId: 'pink-classic', qty: 3 }] });
    assert.equal(tooMany.status, 409);
    const ok = await call(server, 'POST', '/api/checkout', ship1('cart-guard-5'));
    assert.equal(ok.status, 200);
    assert.equal(created.length, 1);
    assert.equal(s.inventory.publicStock().variants['pink-classic'].home, 1);
    // Selling keeps counts confirmed.
    assert.equal(s.inventory.readiness().state, 'ok');
  });
});

test('guard on: a restored confirmed file is ok; losing the file afterwards closes sales again', async () => {
  const s = stores(true);
  for (const slot of SLOTS) {
    const [variantId, location] = slot.split(':');
    await s.inventory.setStock(variantId, location, 4, 'test count');
  }
  assert.equal(s.inventory.readiness().state, 'ok');
  const backup = path.join(s.dir, 'backup.json');
  fs.copyFileSync(s.inventory.filePath, backup);

  const restored = stores(true);
  fs.copyFileSync(backup, restored.inventory.filePath);
  assert.equal(restored.inventory.readiness().state, 'ok');
  const held = await restored.inventory.reserve({ items: [{ variantId: 'white-chef', qty: 1 }], location: 'cafe', cartToken: 'cart-restore-1' });
  assert.equal(held.status, 'held');

  fs.unlinkSync(restored.inventory.filePath);
  const created = [];
  await withApp(restored, created, async (server) => {
    const health = await call(server, 'GET', '/api/health');
    assert.equal(health.json.inventory, 'uninitialized');
    await assertClosed(server, restored, created);
  });
  // Webhook-style updates on a lost file do not recreate it with any stock.
  assert.deepEqual(await restored.inventory.fulfill(held.id, 'cs_test_x', 'evt_1'), { missing: true });
  assert.deepEqual(await restored.inventory.release(held.id, 'expired', 'evt_2'), { missing: true });
  assert.equal(fs.existsSync(restored.inventory.filePath), false);
});

test('guard on via INVENTORY_REQUIRE_CONFIRMED=true; any other value leaves it off', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-guard-env-'));
  const saved = { guard: process.env.INVENTORY_REQUIRE_CONFIRMED, inv: process.env.INVENTORY_PATH, notify: process.env.NOTIFY_PATH };
  process.env.INVENTORY_PATH = path.join(dir, 'inventory.json');
  process.env.NOTIFY_PATH = path.join(dir, 'notify.json');
  try {
    for (const [value, expectGuard] of [['true', true], ['TRUE', false], ['1', false], [undefined, false]]) {
      if (value === undefined) delete process.env.INVENTORY_REQUIRE_CONFIRMED;
      else process.env.INVENTORY_REQUIRE_CONFIRMED = value;
      const { app } = createApp({ stripe: null, serveStatic: false, adminToken: '' });
      const server = await listen(app);
      try {
        const health = await call(server, 'GET', '/api/health');
        assert.equal(health.json.inventoryGuard === true, expectGuard, 'value ' + value);
        assert.equal(health.json.inventory, expectGuard ? 'uninitialized' : 'seed');
      } finally {
        server.close();
      }
    }
  } finally {
    for (const [key, name] of [['guard', 'INVENTORY_REQUIRE_CONFIRMED'], ['inv', 'INVENTORY_PATH'], ['notify', 'NOTIFY_PATH']]) {
      if (saved[key] === undefined) delete process.env[name];
      else process.env[name] = saved[key];
    }
  }
  assert.equal(fs.existsSync(path.join(dir, 'inventory.json')), false);
});

test('a live Stripe key starts with STRIPE_ALLOW_LIVE=true while the inventory guard stays off', () => {
  const live = 'sk_' + 'live_' + 'placeholder';
  const restricted = 'rk_' + 'live_' + 'placeholder';
  const saved = {
    allow: process.env.STRIPE_ALLOW_LIVE,
    guard: process.env.INVENTORY_REQUIRE_CONFIRMED,
  };
  const errors = console.error;
  const warns = console.warn;
  const exit = process.exit;
  const exits = [];
  console.error = () => {};
  console.warn = () => {};
  process.exit = (code) => { exits.push(code); };
  try {
    delete process.env.STRIPE_ALLOW_LIVE;
    delete process.env.INVENTORY_REQUIRE_CONFIRMED;
    assertTestKey(live);
    assert.deepEqual(exits, [1]);

    exits.length = 0;
    process.env.STRIPE_ALLOW_LIVE = 'true';
    for (const key of [live, restricted]) {
      assertTestKey(key);
    }
    assert.deepEqual(exits, []);

    process.env.INVENTORY_REQUIRE_CONFIRMED = 'yes';
    assertTestKey(live);
    assert.deepEqual(exits, []);

    exits.length = 0;
    delete process.env.STRIPE_ALLOW_LIVE;
    delete process.env.INVENTORY_REQUIRE_CONFIRMED;
    assertTestKey('');
    assertTestKey('sk_test_placeholder');
    assertTestKey('rk_test_placeholder');
    assert.deepEqual(exits, []);
  } finally {
    console.error = errors;
    console.warn = warns;
    process.exit = exit;
    if (saved.allow === undefined) delete process.env.STRIPE_ALLOW_LIVE;
    else process.env.STRIPE_ALLOW_LIVE = saved.allow;
    if (saved.guard === undefined) delete process.env.INVENTORY_REQUIRE_CONFIRMED;
    else process.env.INVENTORY_REQUIRE_CONFIRMED = saved.guard;
  }
});

function bootShop(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-boot-'));
  const live = 'sk_' + 'live_' + 'placeholder';
  const env = Object.assign({}, process.env, {
    STRIPE_SECRET_KEY: live,
    STRIPE_ALLOW_LIVE: '',
    INVENTORY_REQUIRE_CONFIRMED: '',
    INVENTORY_PATH: path.join(dir, 'inventory.json'),
    NOTIFY_PATH: path.join(dir, 'notify.json'),
    PORT: '0',
    SHOP_SALES_PAUSED: '',
    INVENTORY_CONFIRMED_AFTER: '',
    SHOP_SHARED_STOCK: '',
  }, extra);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGTERM'), 8000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('Domo Cafe shop server on port')) child.kill('SIGTERM');
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        started: stdout.includes('Domo Cafe shop server on port'),
        code,
        stdout,
        stderr,
      });
    });
  });
}

test('shop-server boots a live key when STRIPE_ALLOW_LIVE=true and the inventory guard is unset', async () => {
  const refused = await bootShop({});
  assert.equal(refused.started, false);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /not a test key/);
  assert.equal(refused.stderr.includes('INVENTORY_REQUIRE_CONFIRMED'), false);

  const allowed = await bootShop({ STRIPE_ALLOW_LIVE: 'true' });
  assert.equal(allowed.started, true);
  assert.equal(allowed.stdout.includes('Inventory guard on'), false);
  assert.equal(allowed.stderr.includes('INVENTORY_REQUIRE_CONFIRMED'), false);
  assert.match(allowed.stderr, /STRIPE_ALLOW_LIVE is set/);

  const guarded = await bootShop({ STRIPE_ALLOW_LIVE: 'true', INVENTORY_REQUIRE_CONFIRMED: 'true' });
  assert.equal(guarded.started, true);
  assert.match(guarded.stdout, /Inventory guard on/);
});
