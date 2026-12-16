const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');
// Only the offline signature helpers are used; no request leaves the process.
const stripeLib = require('stripe')('sk_test_fixture_not_a_real_key');

// Fixtures only. Counts, keys, and secrets here are not proposed production
// values, and no real inventory file is read or written. Email is stubbed.
const TOKEN = 'test-admin-token-0123456789abcdef';
const WHSEC = 'whsec_fixture_not_a_real_secret';
const VARIANT_IDS = ['pink-classic', 'white-chef'];

function call(server, method, urlPath, body, token, extraHeaders) {
  const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const headers = Object.assign({ 'Content-Type': 'application/json', 'Content-Length': payload ? Buffer.byteLength(payload) : 0 }, extraHeaders || {});
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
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

function fakeStripe(sessions, created) {
  return {
    webhooks: stripeLib.webhooks,
    checkout: { sessions: {
      async create(params) {
        const id = 'cs_test_ld' + (created.length + 1);
        created.push(params);
        sessions[id] = { id, status: 'open', payment_status: 'unpaid', metadata: params.metadata, url: 'https://checkout.stripe.com/c/pay/' + id };
        return sessions[id];
      },
      async retrieve(id) { if (!sessions[id]) throw new Error('No such checkout.session'); return sessions[id]; },
      async expire(id) { sessions[id].status = 'expired'; return sessions[id]; },
    } },
    paymentIntents: { async retrieve(id) { return { id, metadata: {} }; } },
  };
}

function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-launch-decisions-'));
  return { dir, file: path.join(dir, 'inventory.json'), notifyFile: path.join(dir, 'notify.json'), sessions: {}, created: [], mails: [] };
}

async function boot(w, opts) {
  const o = Object.assign({ guard: true, paused: false, shared: true, confirmedAfter: undefined }, opts || {});
  const inventory = new Inventory(w.file, { requireConfirmed: o.guard });
  const made = createApp({
    inventory,
    notify: new NotifyList(w.notifyFile),
    stripe: fakeStripe(w.sessions, w.created),
    webhookSecret: WHSEC,
    adminToken: TOKEN,
    automaticTax: true,
    publicSiteUrl: 'http://127.0.0.1:3710',
    serveStatic: false,
    requireConfirmedInventory: o.guard,
    salesPaused: o.paused,
    confirmedAfter: o.confirmedAfter,
    sharedStock: o.shared,
    resendApiKey: '',
    sendOrderMail: async (payload) => { w.mails.push(payload); },
  });
  const server = await new Promise((resolve) => { const s = made.app.listen(0, '127.0.0.1', () => resolve(s)); });
  return Object.assign(made, { server, close: () => new Promise((r) => server.close(r)) });
}

async function webhook(app, event) {
  const payload = JSON.stringify(event);
  const header = stripeLib.webhooks.generateTestHeaderString({ payload, secret: WHSEC });
  return call(app.server, 'POST', '/api/webhook', payload, null, { 'stripe-signature': header });
}

function paid(id, session) {
  return { id, type: 'checkout.session.completed', data: { object: Object.assign({}, session, { status: 'complete', payment_status: 'paid', amount_total: 2400, customer_details: { email: 'guest@example.com', name: 'Fixture Guest' } }) } };
}

async function setCounts(app, shared, count) {
  const locations = shared ? ['shared'] : ['cafe', 'home'];
  for (const variantId of VARIANT_IDS) for (const location of locations) {
    const r = await call(app.server, 'POST', '/api/admin/inventory', { variantId, location, count, reason: 'fixture count' }, TOKEN);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }
}

function stockOf(w, shared) {
  const d = JSON.parse(fs.readFileSync(w.file, 'utf8'));
  return VARIANT_IDS.map((v) => shared ? d.variants[v].shared : [d.variants[v].cafe, d.variants[v].home]);
}

// Confirmed fixture file, backup at T, checkout started after T (paid, webhook
// not yet delivered), then a restore of the backup from T.
async function restoreAfterCheckout(w, shared) {
  const a = await boot(w, { shared });
  await setCounts(a, shared, 3);
  const backup = fs.readFileSync(w.file, 'utf8');
  const co = await call(a.server, 'POST', '/api/checkout', { fulfillment: 'ship', cartToken: 'cart-launch-after-T', items: [{ variantId: 'pink-classic', qty: 2 }] });
  assert.equal(co.status, 200);
  const sid = co.json.sessionId;
  await a.close();
  const cutoff = new Date(Date.now() + 5).toISOString();
  await new Promise((r) => setTimeout(r, 10));
  fs.writeFileSync(w.file, backup);
  const p = await boot(w, { shared, paused: true, confirmedAfter: cutoff });
  return { p, sid, rid: w.sessions[sid].metadata.reservation_id };
}

test('isolation: no credential-like variables are visible to the fixtures', () => {
  const names = Object.keys(process.env).filter((n) => /KEY|TOKEN|SECRET|PASS|PIN|STRIPE|RESEND|AUTH|CRED/i.test(n));
  assert.deepEqual(names, []);
});

for (const shared of [true, false]) {
  test('recovered paid order sends the order email once, stock unchanged (' + (shared ? 'shared stock' : 'separate counts') + ')', async () => {
    const w = world();
    const { p, sid, rid } = await restoreAfterCheckout(w, shared);
    const before = stockOf(w, shared);
    assert.equal((await webhook(p, paid('evt_ld_recover', w.sessions[sid]))).status, 200);
    const rec = JSON.parse(fs.readFileSync(w.file, 'utf8')).reservations[rid];
    assert.equal(rec.status, 'fulfilled');
    assert.equal(rec.recovered.stockChanged, false);
    assert.deepEqual(stockOf(w, shared), before);
    const orders = (await call(p.server, 'GET', '/api/admin/orders', null, TOKEN)).json.orders;
    assert.equal(orders.length, 1);
    assert.equal(w.mails.length, 1, 'recovered order sends the order email');
    assert.equal(w.mails[0].sessionId, sid);
    assert.ok(w.mails[0].customer && w.mails[0].alert, 'customer and alert messages are built');
    assert.equal(rec.orderEmail.sessionId, sid, 'email claim recorded on the recovered order');
    // Retries (same event, and a new event id for the same session) do not resend.
    assert.equal((await webhook(p, paid('evt_ld_recover', w.sessions[sid]))).status, 200);
    assert.equal((await webhook(p, paid('evt_ld_recover_retry', w.sessions[sid]))).status, 200);
    assert.equal(w.mails.length, 1, 'retries do not send duplicates while the claim exists');
    // Restart keeps the claim.
    await p.close();
    const q = await boot(w, { shared, paused: true });
    assert.equal((await webhook(q, paid('evt_ld_recover_after_restart', w.sessions[sid]))).status, 200);
    assert.equal(w.mails.length, 1);
    // If the claim is lost (for example another restore), the next delivery sends again.
    const d = JSON.parse(fs.readFileSync(w.file, 'utf8'));
    delete d.reservations[rid].orderEmail;
    fs.writeFileSync(w.file, JSON.stringify(d));
    assert.equal((await webhook(q, paid('evt_ld_recover_claim_lost', w.sessions[sid]))).status, 200);
    assert.equal(w.mails.length, 2);
    assert.deepEqual(stockOf(w, shared), before);
    assert.equal((await call(q.server, 'GET', '/api/admin/orders', null, TOKEN)).json.orders.length, 1);
    await q.close();
  });
}

test('recovered paid order with no email configured: recorded, no send, no crash', async () => {
  const w = world();
  const { p, sid, rid } = await restoreAfterCheckout(w, true);
  await p.close();
  const inventory = new Inventory(w.file, { requireConfirmed: true });
  const made = createApp({
    inventory, notify: new NotifyList(w.notifyFile), stripe: fakeStripe(w.sessions, w.created),
    webhookSecret: WHSEC, adminToken: TOKEN, serveStatic: false, requireConfirmedInventory: true,
    salesPaused: true, sharedStock: true, resendApiKey: '',
  });
  const server = await new Promise((resolve) => { const s = made.app.listen(0, '127.0.0.1', () => resolve(s)); });
  const q = Object.assign(made, { server });
  assert.equal((await webhook(q, paid('evt_ld_nomail', w.sessions[sid]))).status, 200);
  const rec = JSON.parse(fs.readFileSync(w.file, 'utf8')).reservations[rid];
  assert.equal(rec.status, 'fulfilled');
  assert.equal(rec.orderEmail, undefined);
  await new Promise((r) => server.close(r));
});

// GA4 host gating.
const GA4 = fs.readFileSync(path.join(__dirname, '..', '..', 'ga4.js'), 'utf8');
function ga4Runs(hostname) {
  // In a browser, window is the global object, so bare dataLayer resolves.
  const window = { location: { hostname } };
  window.window = window;
  const ctx = vm.createContext(window);
  vm.runInContext(GA4, ctx);
  const dl = window.dataLayer;
  if (!dl) return null;
  return dl.map((args) => Array.from(args));
}

test('GA4 runs on domokuncafe.com, www.domokuncafe.com, and shop.domokuncafe.com with the same measurement ID', () => {
  for (const host of ['domokuncafe.com', 'www.domokuncafe.com', 'shop.domokuncafe.com']) {
    const calls = ga4Runs(host);
    assert.ok(calls, host + ' should configure GA4');
    assert.deepEqual(calls.find((c) => c[0] === 'config'), ['config', 'G-MYQJZDB2MR'], host);
  }
});

test('GA4 stays off on staging, Railway, local, and look-alike hosts', () => {
  for (const host of [
    'localhost', '127.0.0.1',
    'domokuncafe-website-staging.up.railway.app', 'domokuncafe-website-production.up.railway.app', 'anything.railway.app',
    'staging.domokuncafe.com', 'shop-staging.domokuncafe.com', 'staging-shop.domokuncafe.com',
    'shop-api.domokuncafe.com', 'www.shop.domokuncafe.com', 'shop.domokuncafe.com.example.com',
    'shopdomokuncafe.com', 'evilshop.domokuncafe.com',
  ]) {
    assert.equal(ga4Runs(host), null, host + ' must not send GA4 hits');
  }
});

test('shop pages that load GA4 load /ga4.js', () => {
  const shopDir = path.join(__dirname, '..', '..', 'shop');
  const pages = fs.readdirSync(shopDir).map((d) => path.join(shopDir, d, 'index.html')).filter((f) => fs.existsSync(f));
  const withGa = pages.filter((f) => fs.readFileSync(f, 'utf8').includes('ga4.js'));
  assert.ok(withGa.length > 0);
  for (const f of withGa) assert.match(fs.readFileSync(f, 'utf8'), /<script src="\/ga4\.js"><\/script>/, f);
});
