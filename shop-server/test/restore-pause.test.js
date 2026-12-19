const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory, seed } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');
// Only the offline signature helpers are used; no request leaves the process.
const stripeLib = require('stripe')('sk_test_fixture_not_a_real_key');

// Fixtures only. Counts, keys, and secrets here are not proposed production values.
const TOKEN = 'test-admin-token-0123456789abcdef';
const WHSEC = 'whsec_fixture_not_a_real_secret';
const SLOTS = [['pink-classic', 'cafe'], ['pink-classic', 'home'], ['white-chef', 'cafe'], ['white-chef', 'home']];
const SLOT_NAMES = SLOTS.map(([v, l]) => v + ':' + l);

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
        const id = 'cs_test_fx' + (created.length + 1);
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-restore-pause-'));
  return { dir, file: path.join(dir, 'inventory.json'), notifyFile: path.join(dir, 'notify.json'), sessions: {}, created: [], mails: [] };
}

async function boot(w, opts) {
  const o = Object.assign({ guard: true, paused: false, confirmedAfter: undefined }, opts || {});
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
  return { id, type: 'checkout.session.completed', data: { object: Object.assign({}, session, { status: 'complete', payment_status: 'paid', amount_total: 1299, customer_details: { email: 'guest@example.com', name: 'Fixture Guest' } }) } };
}

async function setAll(app, count, reason) {
  for (const [variantId, location] of SLOTS) {
    const r = await call(app.server, 'POST', '/api/admin/inventory', { variantId, location, count, reason }, TOKEN);
    assert.equal(r.status, 200);
  }
}

async function assertClosed(app) {
  const stock = await call(app.server, 'GET', '/api/stock');
  assert.equal(stock.status, 503);
  assert.equal(stock.json.variants, undefined);
  const before = app.inventory.publicStock();
  const co = await call(app.server, 'POST', '/api/checkout', { fulfillment: 'ship', cartToken: 'cart-closed-' + Math.random().toString(36).slice(2, 10), items: [{ variantId: 'pink-classic', qty: 1 }] });
  assert.equal(co.status, 503);
  const nf = await call(app.server, 'POST', '/api/notify', { email: 'guest@example.com', variantId: 'pink-classic' });
  assert.equal(nf.status, 503);
  await assert.rejects(app.inventory.reserve({ items: [{ variantId: 'white-chef', qty: 1 }], location: 'cafe', cartToken: 'cart-direct-xx' }), (e) => e.status === 503);
  assert.deepEqual(app.inventory.publicStock(), before);
}

function stockOf(file) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  return SLOTS.map(([v, l]) => d.variants[v][l]);
}

// Confirmed file, backup at T, then an order paid after T.
async function confirmedThenSold(w) {
  const a = await boot(w);
  await setAll(a, 3, 'fixture count');
  const backup = fs.readFileSync(w.file, 'utf8');
  const co = await call(a.server, 'POST', '/api/checkout', { fulfillment: 'ship', cartToken: 'cart-after-T-1', items: [{ variantId: 'pink-classic', qty: 3 }] });
  assert.equal(co.status, 200);
  const sid = co.json.sessionId;
  assert.equal((await webhook(a, paid('evt_after_T', w.sessions[sid]))).status, 200);
  await a.close();
  return { backup, afterSessionId: sid };
}

test('pause off: health and sales are unchanged (guard off seeds 50/50; guard on sells confirmed stock)', async () => {
  const w = world();
  const off = await boot(w, { guard: false });
  const h = await call(off.server, 'GET', '/api/health');
  assert.equal(h.status, 200);
  assert.deepEqual(Object.keys(h.json).sort(), ['admin', 'automaticTax', 'inventory', 'ok', 'publicSiteUrl', 'shipping', 'stripe']);
  assert.equal(h.json.inventory, 'seed');
  assert.equal((await call(off.server, 'POST', '/api/checkout', { fulfillment: 'ship', cartToken: 'cart-staging-1', items: [{ variantId: 'pink-classic', qty: 1 }] })).status, 200);
  assert.equal(off.inventory.publicStock().variants['pink-classic'].home, 49);
  const adminInv = await call(off.server, 'GET', '/api/admin/inventory', null, TOKEN);
  assert.equal(adminInv.json.salesPaused, undefined);
  assert.equal(adminInv.json.guard, undefined);
  // Staging: a paid event with no reservation still fails, as before (no recovery with the guard off).
  const orphan = await webhook(off, paid('evt_staging_orphan', { id: 'cs_test_orphan', metadata: { reservation_id: 'res_aaaaaaaaaaaa', location: 'home', items: JSON.stringify([{ variantId: 'pink-classic', qty: 1 }]) } }));
  assert.equal(orphan.status, 500);
  await off.close();

  const w2 = world();
  const on = await boot(w2);
  await setAll(on, 2, 'fixture count');
  const h2 = await call(on.server, 'GET', '/api/health');
  assert.equal(h2.json.sellable, true);
  assert.equal(h2.json.salesPaused, undefined);
  assert.equal(h2.json.confirmedAfter, undefined);
  assert.equal((await call(on.server, 'GET', '/api/stock')).status, 200);
  await on.close();
});

test('pause on before restore: verifiable in health, closes stock/checkout/notify, while webhooks, sweep, abandon, success page, and admin keep working', async () => {
  const w = world();
  const a = await boot(w);
  await setAll(a, 3, 'fixture count');
  // Three checkouts are open when the pause goes on.
  const open = [];
  for (const [i, item] of [[1, 'pink-classic'], [2, 'white-chef'], [3, 'white-chef']].map(([i, v]) => [i, v])) {
    const r = await call(a.server, 'POST', '/api/checkout', { fulfillment: 'pickup', cartToken: 'cart-open-' + i + '-pause', items: [{ variantId: item, qty: 1 }] });
    assert.equal(r.status, 200);
    open.push(r.json.sessionId);
  }
  await a.close();
  const p = await boot(w, { paused: true });
  const h = await call(p.server, 'GET', '/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.json.salesPaused, true);
  assert.equal(h.json.sellable, false);
  assert.equal(h.json.inventory, 'ok');
  assert.deepEqual(h.json.unconfirmed, []);
  assert.equal(h.json.stripe, true);
  await assertClosed(p);
  const adminInv = await call(p.server, 'GET', '/api/admin/inventory', null, TOKEN);
  assert.equal(adminInv.status, 200);
  assert.equal(adminInv.json.salesPaused, true);
  assert.equal(adminInv.json.guard.sellable, false);
  // Guest 1 pays during the pause: the signed webhook is accepted and the order is recorded and emailed once.
  const wh = await webhook(p, paid('evt_paid_in_pause', w.sessions[open[0]]));
  assert.equal(wh.status, 200);
  const orders = (await call(p.server, 'GET', '/api/admin/orders', null, TOKEN)).json.orders;
  assert.equal(orders.length, 1);
  assert.equal(orders[0].recovered, null);
  assert.equal(w.mails.length, 1);
  // Guest 2 paid but the webhook has not arrived: the sweep fulfills it from Stripe. Guest 3 let it expire: released.
  w.sessions[open[1]].payment_status = 'paid';
  w.sessions[open[2]].status = 'expired';
  await p.sweep(Date.now() + 45 * 60 * 1000);
  const d = JSON.parse(fs.readFileSync(w.file, 'utf8'));
  const byCart = (c) => Object.values(d.reservations).find((r) => r.cartToken === c);
  assert.equal(byCart('cart-open-2-pause').status, 'fulfilled');
  assert.equal(byCart('cart-open-3-pause').status, 'released');
  assert.equal(d.variants['white-chef'].cafe, 2);
  // Success page and abandon still answer.
  assert.equal((await call(p.server, 'GET', '/api/checkout/session?session_id=' + open[0])).status, 200);
  assert.equal((await call(p.server, 'POST', '/api/checkout/abandon', { sessionId: open[2] })).status, 200);
  // A duplicate delivery does not double-fulfill or re-email.
  assert.equal((await webhook(p, paid('evt_paid_in_pause', w.sessions[open[0]]))).status, 200);
  assert.equal(w.mails.length, 1);
  await p.close();
});

test('restore of a previously confirmed file while paused with a recount cutoff: stays closed; a paid order from after T is recovered without changing stock', async () => {
  const w = world();
  const { backup, afterSessionId } = await confirmedThenSold(w);
  const cutoff = new Date(Date.now() + 5).toISOString();
  await new Promise((r) => setTimeout(r, 10));
  fs.writeFileSync(w.file, backup); // Railway restore of the backup from T
  const p = await boot(w, { paused: true, confirmedAfter: cutoff });
  const h = await call(p.server, 'GET', '/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.json.salesPaused, true);
  assert.equal(h.json.sellable, false);
  assert.equal(h.json.inventory, 'unconfirmed');
  assert.deepEqual(h.json.unconfirmed, SLOT_NAMES);
  assert.deepEqual(h.json.confirmedAfter, { value: cutoff, valid: true });
  await assertClosed(p);
  assert.deepEqual(stockOf(w.file), [3, 3, 3, 3]); // stale restored numbers, not sellable
  // Stripe retries the after-T order's webhook: recorded as a recovered paid order, stock untouched, order email sent (Izzy, Dec 16, 2026).
  const retry = await webhook(p, paid('evt_after_T_retry1', w.sessions[afterSessionId]));
  assert.equal(retry.status, 200);
  const orders = (await call(p.server, 'GET', '/api/admin/orders', null, TOKEN)).json.orders;
  assert.equal(orders.length, 1);
  assert.equal(orders[0].recovered.reason, 'reservation-missing');
  assert.equal(orders[0].recovered.stockChanged, false);
  assert.equal(orders[0].fulfillmentType, 'ship');
  assert.equal(w.mails.length, 2, 'the original pre-restore email plus the recovered order email');
  assert.equal(w.mails[1].sessionId, afterSessionId);
  assert.deepEqual(stockOf(w.file), [3, 3, 3, 3]);
  // Another retry is a no-op: still one order.
  assert.equal((await webhook(p, paid('evt_after_T_retry2', w.sessions[afterSessionId]))).status, 200);
  assert.equal((await call(p.server, 'GET', '/api/admin/orders', null, TOKEN)).json.orders.length, 1);
  assert.equal(w.mails.length, 2, 'a retry does not resend the recovered order email');
  // A refund of the recovered order is recorded without adding stock.
  const rid = w.sessions[afterSessionId].metadata.reservation_id;
  const refund = await webhook(p, { id: 'evt_refund_recovered', type: 'charge.refunded', data: { object: { id: 'ch_fx1', amount: 4392, amount_refunded: 4392, metadata: { reservation_id: rid } } } });
  assert.equal(refund.status, 200);
  assert.deepEqual(stockOf(w.file), [3, 3, 3, 3]);
  // A malformed or unsigned event is still refused.
  assert.equal((await call(p.server, 'POST', '/api/webhook', '{}', null, { 'stripe-signature': 't=1,v1=bad' })).status, 400);
  await p.close();
});

test('pause persists through reconciliation, restart, and recount; recount alone does not reopen; reopen only after the pause is removed', async () => {
  const w = world();
  const { backup } = await confirmedThenSold(w);
  const cutoff = new Date(Date.now() + 5).toISOString();
  await new Promise((r) => setTimeout(r, 10));
  fs.writeFileSync(w.file, backup);
  let p = await boot(w, { paused: true, confirmedAfter: cutoff });
  // Reconciliation: staff can read orders and inventory while paused.
  assert.equal((await call(p.server, 'GET', '/api/admin/inventory', null, TOKEN)).status, 200);
  assert.equal((await call(p.server, 'GET', '/api/admin/export/orders', null, TOKEN)).status, 200);
  // Recount, 3 of 4 entered: still unconfirmed and closed.
  for (const [variantId, location] of SLOTS.slice(0, 3)) {
    await call(p.server, 'POST', '/api/admin/inventory', { variantId, location, count: 1, reason: 'restore reconcile fixture' }, TOKEN);
  }
  let h = (await call(p.server, 'GET', '/api/health')).json;
  assert.equal(h.inventory, 'unconfirmed');
  assert.deepEqual(h.unconfirmed, ['white-chef:home']);
  await p.close();
  // Restart (redeploy) with the same environment: still paused.
  p = await boot(w, { paused: true, confirmedAfter: cutoff });
  await call(p.server, 'POST', '/api/admin/inventory', { variantId: 'white-chef', location: 'home', count: 0, reason: 'restore reconcile fixture' }, TOKEN);
  h = (await call(p.server, 'GET', '/api/health')).json;
  assert.equal(h.inventory, 'ok');
  assert.deepEqual(h.unconfirmed, []);
  assert.equal(h.salesPaused, true);
  assert.equal(h.sellable, false, 'a full recount does not reopen while paused');
  await assertClosed(p);
  const adminInv = (await call(p.server, 'GET', '/api/admin/inventory', null, TOKEN)).json;
  assert.deepEqual(adminInv.variants.map((v) => [v.cafeAvailable, v.homeAvailable]), [[1, 1], [1, 0]]);
  assert.equal(adminInv.adjustments.filter((a) => a.reason === 'restore reconcile fixture').length, 4);
  await p.close();
  // Reopen: pause removed (cutoff can stay). Sells exactly the recounted numbers.
  const o = await boot(w, { paused: false, confirmedAfter: cutoff });
  h = (await call(o.server, 'GET', '/api/health')).json;
  assert.equal(h.sellable, true);
  assert.equal(h.salesPaused, undefined);
  const stock = await call(o.server, 'GET', '/api/stock');
  assert.equal(stock.status, 200);
  assert.equal(stock.json.variants['pink-classic'].home, 1);
  assert.equal((await call(o.server, 'POST', '/api/checkout', { fulfillment: 'ship', cartToken: 'cart-reopen-1', items: [{ variantId: 'pink-classic', qty: 2 }] })).status, 409);
  assert.equal((await call(o.server, 'POST', '/api/checkout', { fulfillment: 'ship', cartToken: 'cart-reopen-2', items: [{ variantId: 'pink-classic', qty: 1 }] })).status, 200);
  await o.close();
});

test('removing the pause before the recount does not reopen: the cutoff keeps the restored file unsellable', async () => {
  const w = world();
  const { backup } = await confirmedThenSold(w);
  const cutoff = new Date(Date.now() + 5).toISOString();
  await new Promise((r) => setTimeout(r, 10));
  fs.writeFileSync(w.file, backup);
  const early = await boot(w, { paused: false, confirmedAfter: cutoff });
  const h = (await call(early.server, 'GET', '/api/health')).json;
  assert.equal(h.inventory, 'unconfirmed');
  assert.equal(h.sellable, false);
  await assertClosed(early);
  await early.close();
});

test('pause without a cutoff still holds a restored confirmed file closed; an invalid cutoff fails closed', async () => {
  const w = world();
  const { backup } = await confirmedThenSold(w);
  fs.writeFileSync(w.file, backup);
  const p = await boot(w, { paused: true });
  const h = (await call(p.server, 'GET', '/api/health')).json;
  assert.equal(h.inventory, 'ok');
  assert.equal(h.sellable, false);
  await assertClosed(p);
  await p.close();
  const bad = await boot(w, { paused: false, confirmedAfter: 'not-a-date' });
  const hb = (await call(bad.server, 'GET', '/api/health')).json;
  assert.deepEqual(hb.confirmedAfter, { value: 'not-a-date', valid: false });
  assert.equal(hb.inventory, 'unconfirmed');
  assert.equal(hb.sellable, false);
  await assertClosed(bad);
  await bad.close();
});

test('guard on, missing file: a paid event with no reservation still fails and creates no file (lost volume stays visible)', async () => {
  const w = world();
  const p = await boot(w, { paused: true });
  const r = await webhook(p, paid('evt_no_file', { id: 'cs_test_nofile', metadata: { reservation_id: 'res_bbbbbbbbbbbb', location: 'home', items: JSON.stringify([{ variantId: 'pink-classic', qty: 1 }]) } }));
  assert.equal(r.status, 500);
  assert.equal(fs.existsSync(w.file), false);
  assert.equal((await call(p.server, 'GET', '/api/health')).json.inventory, 'uninitialized');
  // Bad metadata on an existing file is not recovered either.
  await p.close();
  const w2 = world();
  const q = await boot(w2, { paused: true });
  await setAll(q, 1, 'fixture count');
  const bad = await webhook(q, paid('evt_bad_meta', { id: 'cs_test_bad', metadata: { reservation_id: 'res_cccccccccccc', location: 'moon', items: '[]' } }));
  assert.equal(bad.status, 500);
  assert.equal((await call(q.server, 'GET', '/api/admin/orders', null, TOKEN)).json.orders.length, 0);
  await q.close();
});

test('guard off with the pause on (e.g. a staging rehearsal): sales close, health says so', async () => {
  const w = world();
  const p = await boot(w, { guard: false, paused: true });
  const h = (await call(p.server, 'GET', '/api/health')).json;
  assert.equal(h.inventory, 'seed');
  assert.equal(h.salesPaused, true);
  assert.equal(h.sellable, false);
  await assertClosed(p);
  assert.equal(fs.existsSync(w.file), false);
  await p.close();
});
