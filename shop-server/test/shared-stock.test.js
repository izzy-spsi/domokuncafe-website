const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');
// Only the offline signature helpers are used; no request leaves the process.
const stripeLib = require('stripe')('sk_test_fixture_not_a_real_key');

// Fixtures only. Counts (3, 2, 1...), keys, and secrets here are not proposed
// production values, and no real inventory file is read or written.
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
        const id = 'cs_test_sh' + (created.length + 1);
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shared-stock-'));
  return { dir, file: path.join(dir, 'inventory.json'), notifyFile: path.join(dir, 'notify.json'), sessions: {}, created: [], mails: [] };
}

async function boot(w, opts) {
  const o = Object.assign({ guard: false, paused: false, shared: true, confirmedAfter: undefined }, opts || {});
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
function expired(id, session) {
  return { id, type: 'checkout.session.expired', data: { object: Object.assign({}, session, { status: 'expired' }) } };
}
function refunded(id, session, amount, amountRefunded) {
  return { id, type: 'charge.refunded', data: { object: { id: 'ch_' + session.id, amount, amount_refunded: amountRefunded, metadata: { reservation_id: session.metadata.reservation_id } } } };
}

function checkout(app, fulfillment, cart, variantId, qty) {
  return call(app.server, 'POST', '/api/checkout', { fulfillment, cartToken: 'cart-' + cart + '-sharedfx', items: [{ variantId, qty }] });
}

async function setShared(app, count, reason) {
  for (const variantId of VARIANT_IDS) {
    const r = await call(app.server, 'POST', '/api/admin/inventory', { variantId, location: 'shared', count, reason: reason || 'fixture count' }, TOKEN);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }
}

function fileOf(w) { return JSON.parse(fs.readFileSync(w.file, 'utf8')); }

test('isolation: no credential-like variables are visible to the fixtures', () => {
  const names = Object.keys(process.env).filter((n) => /KEY|TOKEN|SECRET|PASS|PIN|STRIPE|RESEND|AUTH|CRED/i.test(n));
  assert.deepEqual(names, []);
});

test('gate off: separate cafe/home counts, health, public stock, and admin are unchanged', async () => {
  const w = world();
  const off = await boot(w, { shared: false });
  const h = await call(off.server, 'GET', '/api/health');
  assert.deepEqual(Object.keys(h.json).sort(), ['admin', 'automaticTax', 'inventory', 'ok', 'publicSiteUrl', 'shipping', 'stripe']);
  assert.equal((await checkout(off, 'pickup', 'off-1', 'pink-classic', 2)).status, 200);
  const s = (await call(off.server, 'GET', '/api/stock')).json;
  assert.equal(s.stockMode, undefined);
  assert.deepEqual(s.variants['pink-classic'], { cafe: 48, home: 50, total: 98 });
  const inv = (await call(off.server, 'GET', '/api/admin/inventory', null, TOKEN)).json;
  assert.equal(inv.stockMode, undefined);
  assert.deepEqual(Object.keys(inv.variants[0]).sort(), ['cafeAvailable', 'cafeHeldInCheckout', 'homeAvailable', 'homeHeldInCheckout', 'name', 'variantId']);
  assert.equal(inv.variants[0].cafeHeldInCheckout, 2);
  const bad = await call(off.server, 'POST', '/api/admin/inventory', { variantId: 'pink-classic', location: 'shared', count: 5, reason: 'fixture' }, TOKEN);
  assert.equal(bad.status, 400);
  const d = fileOf(w);
  assert.equal(d.variants['pink-classic'].shared, undefined);
  assert.equal(Object.values(d.reservations)[0].stockPool, undefined);
  await off.close();
});

test('initialization: shared mode never seeds, never sums old cafe/home counts, and needs a count per design', async () => {
  // Missing file, guard off: nothing is sellable and nothing is written.
  const w = world();
  const a = await boot(w);
  const s = (await call(a.server, 'GET', '/api/stock')).json;
  assert.equal(s.stockMode, 'shared');
  for (const id of VARIANT_IDS) assert.deepEqual(s.variants[id], { cafe: 0, home: 0, total: 0, shared: 0 });
  const co = await checkout(a, 'ship', 'init-1', 'pink-classic', 1);
  assert.equal(co.status, 409);
  assert.equal(co.json.error, 'Not enough Pink classic sets left.');
  assert.equal(fs.existsSync(w.file), false);
  await a.close();

  // Existing separate-format file: cafe/home are not converted or summed.
  const w2 = world();
  const legacy = { variants: { 'pink-classic': { cafe: 7, home: 9 }, 'white-chef': { cafe: 4, home: 6 } }, reservations: {}, events: {} };
  fs.writeFileSync(w2.file, JSON.stringify(legacy));
  const b = await boot(w2);
  const s2 = (await call(b.server, 'GET', '/api/stock')).json;
  assert.equal(s2.variants['pink-classic'].total, 0);
  assert.equal((await checkout(b, 'pickup', 'init-2', 'pink-classic', 1)).status, 409);
  assert.deepEqual(fileOf(w2), legacy);
  await b.close();

  // Guard on: the unconfirmed list is one slot per design; cafe/home counts are refused.
  const w3 = world();
  const g = await boot(w3, { guard: true });
  const h = (await call(g.server, 'GET', '/api/health')).json;
  assert.equal(h.inventory, 'uninitialized');
  assert.deepEqual(h.unconfirmed, ['pink-classic:shared', 'white-chef:shared']);
  assert.equal(h.stockMode, 'shared');
  const wrong = await call(g.server, 'POST', '/api/admin/inventory', { variantId: 'pink-classic', location: 'cafe', count: 3, reason: 'fixture count' }, TOKEN);
  assert.equal(wrong.status, 400);
  await call(g.server, 'POST', '/api/admin/inventory', { variantId: 'pink-classic', location: 'shared', count: 3, reason: 'fixture count' }, TOKEN);
  const h2 = (await call(g.server, 'GET', '/api/health')).json;
  assert.deepEqual(h2.unconfirmed, ['white-chef:shared']);
  assert.equal(h2.sellable, false);
  assert.equal((await call(g.server, 'GET', '/api/stock')).status, 503);
  await call(g.server, 'POST', '/api/admin/inventory', { variantId: 'white-chef', location: 'shared', count: 2, reason: 'fixture count' }, TOKEN);
  const h3 = (await call(g.server, 'GET', '/api/health')).json;
  assert.equal(h3.inventory, 'ok');
  assert.equal(h3.sellable, true);
  const s3 = (await call(g.server, 'GET', '/api/stock')).json;
  assert.deepEqual(s3.variants['pink-classic'], { cafe: 3, home: 3, total: 3, shared: 3 });
  await g.close();
});

test('competing holds across pickup and ship draw one shared count, once each', async () => {
  const w = world();
  const a = await boot(w, { guard: true });
  await setShared(a, 3);
  assert.equal((await checkout(a, 'pickup', 'c1', 'pink-classic', 2)).status, 200);
  let s = (await call(a.server, 'GET', '/api/stock')).json.variants['pink-classic'];
  assert.deepEqual(s, { cafe: 1, home: 1, total: 1, shared: 1 });
  const over = await checkout(a, 'ship', 's1', 'pink-classic', 2);
  assert.equal(over.status, 409);
  assert.equal(over.json.error, 'Not enough Pink classic sets left.');
  assert.equal(over.json.stock.variants['pink-classic'].shared, 1);
  assert.equal((await checkout(a, 'ship', 's2', 'pink-classic', 1)).status, 200);
  assert.equal((await checkout(a, 'pickup', 'c2', 'pink-classic', 1)).status, 409);
  s = (await call(a.server, 'GET', '/api/stock')).json.variants;
  assert.equal(s['pink-classic'].total, 0);
  assert.equal(s['white-chef'].total, 3);
  const d = fileOf(w);
  assert.equal(d.variants['pink-classic'].shared, 0);
  assert.equal(d.variants['pink-classic'].cafe, undefined);
  assert.equal(d.variants['pink-classic'].home, undefined);
  for (const r of Object.values(d.reservations)) assert.equal(r.stockPool, 'shared');
  const inv = (await call(a.server, 'GET', '/api/admin/inventory', null, TOKEN)).json;
  const pink = inv.variants.find((v) => v.variantId === 'pink-classic');
  assert.deepEqual([pink.sharedAvailable, pink.sharedHeldInCheckout, pink.cafeHeldInCheckout, pink.homeHeldInCheckout], [0, 3, 2, 1]);
  // Sold out of the shared count: notify-me opens for that design only.
  assert.equal((await call(a.server, 'POST', '/api/notify', { email: 'guest@example.com', variantId: 'pink-classic' })).status, 200);
  assert.equal((await call(a.server, 'POST', '/api/notify', { email: 'guest@example.com', variantId: 'white-chef' })).status, 400);
  await a.close();
});

test('concurrent holds from both channels never oversell or go negative', async () => {
  const w = world();
  const a = await boot(w, { guard: true });
  await setShared(a, 3);
  const tries = [];
  for (let i = 0; i < 8; i++) tries.push(checkout(a, i % 2 ? 'ship' : 'pickup', 'race-' + i, 'white-chef', 1));
  const results = await Promise.all(tries);
  assert.equal(results.filter((r) => r.status === 200).length, 3);
  assert.equal(results.filter((r) => r.status === 409).length, 5);
  const d = fileOf(w);
  assert.equal(d.variants['white-chef'].shared, 0);
  const held = Object.values(d.reservations).filter((r) => r.status === 'held');
  assert.equal(held.reduce((n, r) => n + r.items[0].qty, 0), 3);
  // Direct reserve calls race too.
  const direct = await Promise.allSettled([1, 2, 3, 4].map((i) => a.inventory.reserve({ items: [{ variantId: 'pink-classic', qty: 2 }], location: i % 2 ? 'home' : 'cafe', cartToken: 'direct-' + i })));
  assert.equal(direct.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(fileOf(w).variants['pink-classic'].shared, 1);
  await a.close();
});

test('release, expiry, abandon, sweep, and refunds return units to the shared count exactly once', async () => {
  const w = world();
  const a = await boot(w, { guard: true });
  await setShared(a, 5);
  const p1 = (await checkout(a, 'pickup', 'r1', 'pink-classic', 2)).json.sessionId;
  const s1 = (await checkout(a, 'ship', 'r2', 'pink-classic', 2)).json.sessionId;
  const s2 = (await checkout(a, 'ship', 'r3', 'pink-classic', 1)).json.sessionId;
  assert.equal(fileOf(w).variants['pink-classic'].shared, 0);
  // Expiry webhook on a ship hold: +2, a duplicate delivery adds nothing.
  assert.equal((await webhook(a, expired('evt_exp_1', w.sessions[s1]))).status, 200);
  assert.equal((await webhook(a, expired('evt_exp_1', w.sessions[s1]))).status, 200);
  assert.equal((await webhook(a, expired('evt_exp_1b', w.sessions[s1]))).status, 200);
  assert.equal(fileOf(w).variants['pink-classic'].shared, 2);
  // Abandon on the pickup hold: +2.
  assert.equal((await call(a.server, 'POST', '/api/checkout/abandon', { sessionId: p1 })).status, 200);
  assert.equal(fileOf(w).variants['pink-classic'].shared, 4);
  // Sweep: the remaining ship hold expired without a webhook: +1.
  w.sessions[s2].status = 'expired';
  await a.sweep(Date.now() + 45 * 60 * 1000);
  assert.equal(fileOf(w).variants['pink-classic'].shared, 5);
  assert.deepEqual(fileOf(w).variants['pink-classic'], { shared: 5 });

  // Paid pickup order of 4, then refunds. Pickup refund returns to the shared count.
  const p2 = (await checkout(a, 'pickup', 'r4', 'pink-classic', 4)).json.sessionId;
  assert.equal((await webhook(a, paid('evt_paid_r4', w.sessions[p2]))).status, 200);
  assert.equal(fileOf(w).variants['pink-classic'].shared, 1);
  // Late expiry for a paid session does nothing.
  assert.equal((await webhook(a, expired('evt_exp_late', w.sessions[p2]))).status, 200);
  assert.equal(fileOf(w).variants['pink-classic'].shared, 1);
  // Partial refund of 1/4 of the amount: floor(4 * 600/2400) = 1 unit; repeated event: no change.
  assert.equal((await webhook(a, refunded('evt_ref_1', w.sessions[p2], 2400, 600))).status, 200);
  assert.equal((await webhook(a, refunded('evt_ref_1', w.sessions[p2], 2400, 600))).status, 200);
  assert.equal(fileOf(w).variants['pink-classic'].shared, 2);
  // Full refund: the remaining 3 come back, once.
  assert.equal((await webhook(a, refunded('evt_ref_2', w.sessions[p2], 2400, 2400))).status, 200);
  assert.equal((await webhook(a, refunded('evt_ref_3', w.sessions[p2], 2400, 2400))).status, 200);
  assert.deepEqual(fileOf(w).variants['pink-classic'], { shared: 5 });
  assert.equal(w.mails.length, 1);
  await a.close();
});

test('admin adjustments set the one shared count, are logged, and do not touch held reservations', async () => {
  const w = world();
  const a = await boot(w, { guard: true });
  await setShared(a, 3);
  assert.equal((await checkout(a, 'ship', 'adj-1', 'white-chef', 1)).status, 200);
  const r = await call(a.server, 'POST', '/api/admin/inventory', { variantId: 'white-chef', location: 'shared', count: 6, reason: 'physical count fixture' }, TOKEN);
  assert.deepEqual(r.json, { variantId: 'white-chef', location: 'shared', before: 2, after: 6 });
  const noReason = await call(a.server, 'POST', '/api/admin/inventory', { variantId: 'white-chef', location: 'shared', count: 6 }, TOKEN);
  assert.equal(noReason.status, 400);
  for (const location of ['cafe', 'home', 'total']) {
    assert.equal((await call(a.server, 'POST', '/api/admin/inventory', { variantId: 'white-chef', location, count: 1, reason: 'fixture' }, TOKEN)).status, 400);
  }
  assert.equal((await call(a.server, 'POST', '/api/admin/inventory', { variantId: 'white-chef', location: 'shared', count: -1, reason: 'fixture' }, TOKEN)).status, 400);
  const inv = (await call(a.server, 'GET', '/api/admin/inventory', null, TOKEN)).json;
  assert.equal(inv.stockMode, 'shared');
  assert.equal(inv.otherPoolHolds, 0);
  assert.equal(inv.adjustments[0].location, 'shared');
  assert.equal(inv.adjustments[0].after, 6);
  const wc = inv.variants.find((v) => v.variantId === 'white-chef');
  assert.equal(wc.sharedAvailable, 6);
  assert.equal(wc.homeHeldInCheckout, 1);
  assert.equal(wc.cafeAvailable, undefined);
  assert.equal(inv.guard.state, 'ok');
  // The held reservation still releases on top of the adjusted count.
  const sid = w.created[0] && Object.keys(w.sessions)[0];
  assert.equal((await webhook(a, expired('evt_adj_exp', w.sessions[sid]))).status, 200);
  assert.equal(fileOf(w).variants['white-chef'].shared, 7);
  await a.close();
});

test('sales pause with shared stock: closed to guests, webhooks/sweep/refunds keep the shared count right', async () => {
  const w = world();
  const a = await boot(w, { guard: true });
  await setShared(a, 4);
  const open1 = (await checkout(a, 'pickup', 'pz-1', 'pink-classic', 1)).json.sessionId;
  const open2 = (await checkout(a, 'ship', 'pz-2', 'pink-classic', 2)).json.sessionId;
  await a.close();
  const p = await boot(w, { guard: true, paused: true });
  const h = (await call(p.server, 'GET', '/api/health')).json;
  assert.equal(h.salesPaused, true);
  assert.equal(h.sellable, false);
  assert.equal(h.stockMode, 'shared');
  assert.equal((await call(p.server, 'GET', '/api/stock')).status, 503);
  assert.equal((await checkout(p, 'pickup', 'pz-3', 'white-chef', 1)).status, 503);
  assert.equal((await call(p.server, 'POST', '/api/notify', { email: 'guest@example.com', variantId: 'pink-classic' })).status, 503);
  await assert.rejects(p.inventory.reserve({ items: [{ variantId: 'white-chef', qty: 1 }], location: 'home', cartToken: 'pz-direct' }), (e) => e.status === 503);
  // Paid during the pause: recorded; the other expires and goes back to the shared count.
  assert.equal((await webhook(p, paid('evt_pz_paid', w.sessions[open1]))).status, 200);
  assert.equal((await webhook(p, expired('evt_pz_exp', w.sessions[open2]))).status, 200);
  assert.equal(fileOf(w).variants['pink-classic'].shared, 3);
  assert.equal((await webhook(p, refunded('evt_pz_ref', w.sessions[open1], 1200, 1200))).status, 200);
  assert.equal(fileOf(w).variants['pink-classic'].shared, 4);
  // Admin count changes still work while paused, and the shop stays closed.
  await setShared(p, 4, 'physical count fixture');
  assert.equal((await call(p.server, 'GET', '/api/health')).json.sellable, false);
  await p.close();
});

test('restore and reconciliation with shared stock: restored file stays closed, recovered order leaves stock alone, recount of two designs reopens only after unpause', async () => {
  const w = world();
  const a = await boot(w, { guard: true });
  await setShared(a, 3);
  const backup = fs.readFileSync(w.file, 'utf8');
  const sid = (await checkout(a, 'pickup', 'rs-1', 'pink-classic', 2)).json.sessionId;
  await a.close();
  const cutoff = new Date(Date.now() + 5).toISOString();
  await new Promise((r) => setTimeout(r, 10));
  fs.writeFileSync(w.file, backup); // fixture "restore" of the earlier file
  const p = await boot(w, { guard: true, paused: true, confirmedAfter: cutoff });
  const h = (await call(p.server, 'GET', '/api/health')).json;
  assert.equal(h.inventory, 'unconfirmed');
  assert.deepEqual(h.unconfirmed, ['pink-classic:shared', 'white-chef:shared']);
  assert.equal(h.sellable, false);
  // The guest paid after the backup: the reservation is gone, so it is recovered without a stock change, and the order email is sent (Izzy, Dec 16, 2026).
  assert.equal((await webhook(p, paid('evt_rs_paid', w.sessions[sid]))).status, 200);
  const d = fileOf(w);
  const rec = d.reservations[w.sessions[sid].metadata.reservation_id];
  assert.equal(rec.status, 'fulfilled');
  assert.equal(rec.stockPool, 'shared');
  assert.equal(rec.recovered.stockChanged, false);
  assert.equal(d.variants['pink-classic'].shared, 3);
  assert.equal(w.mails.length, 1, 'recovered order sends the order email');
  assert.equal((await webhook(p, paid('evt_rs_paid_retry', w.sessions[sid]))).status, 200);
  assert.equal(w.mails.length, 1, 'a retry does not resend it');
  // A refund on the recovered order records the amount only.
  assert.equal((await webhook(p, refunded('evt_rs_ref', w.sessions[sid], 2400, 2400))).status, 200);
  assert.equal(fileOf(w).variants['pink-classic'].shared, 3);
  // Recount (fixture numbers): both designs, after the cutoff. Health is ok but sales stay paused.
  await call(p.server, 'POST', '/api/admin/inventory', { variantId: 'pink-classic', location: 'shared', count: 1, reason: 'recount fixture' }, TOKEN);
  assert.deepEqual((await call(p.server, 'GET', '/api/health')).json.unconfirmed, ['white-chef:shared']);
  await call(p.server, 'POST', '/api/admin/inventory', { variantId: 'white-chef', location: 'shared', count: 3, reason: 'recount fixture' }, TOKEN);
  const h2 = (await call(p.server, 'GET', '/api/health')).json;
  assert.equal(h2.inventory, 'ok');
  assert.equal(h2.sellable, false);
  assert.equal((await call(p.server, 'GET', '/api/stock')).status, 503);
  await p.close();
  const open = await boot(w, { guard: true, paused: false, confirmedAfter: cutoff });
  assert.equal((await call(open.server, 'GET', '/api/health')).json.sellable, true);
  assert.equal((await checkout(open, 'ship', 'rs-2', 'pink-classic', 2)).status, 409);
  assert.equal((await checkout(open, 'ship', 'rs-3', 'pink-classic', 1)).status, 200);
  await open.close();
});

test('mode switch: holds return to the pool they came from, and other-pool holds are reported', async () => {
  // Hold taken under separate counts, released after shared mode is on.
  const w = world();
  fs.writeFileSync(w.file, JSON.stringify({ variants: { 'pink-classic': { cafe: 2, home: 2, shared: 3 }, 'white-chef': { cafe: 2, home: 2, shared: 3 } }, reservations: {}, events: {} }));
  const sep = await boot(w, { shared: false });
  const sid = (await checkout(sep, 'ship', 'sw-1', 'pink-classic', 1)).json.sessionId;
  await sep.close();
  const sh = await boot(w);
  const h = (await call(sh.server, 'GET', '/api/health')).json;
  assert.equal(h.otherPoolHolds, 1);
  assert.equal((await call(sh.server, 'GET', '/api/admin/inventory', null, TOKEN)).json.otherPoolHolds, 1);
  assert.equal((await webhook(sh, expired('evt_sw_exp', w.sessions[sid]))).status, 200);
  let d = fileOf(w);
  assert.deepEqual(d.variants['pink-classic'], { cafe: 2, home: 2, shared: 3 });
  assert.equal((await call(sh.server, 'GET', '/api/health')).json.otherPoolHolds, 0);
  // Hold taken under shared mode, released after the gate is turned off.
  const sid2 = (await checkout(sh, 'pickup', 'sw-2', 'white-chef', 1)).json.sessionId;
  await sh.close();
  const back = await boot(w, { shared: false });
  assert.equal((await webhook(back, expired('evt_sw_exp2', w.sessions[sid2]))).status, 200);
  d = fileOf(w);
  assert.deepEqual(d.variants['white-chef'], { cafe: 2, home: 2, shared: 3 });
  await back.close();
});
