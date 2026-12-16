/**
 * Staff-only API: orders, fulfillment status, packing-slip data, mailing
 * labels, stock counts, and the JSON export the Domo dashboard reads.
 *
 * A mailing label is the ship-to address. This router does not buy postage.
 *
 * Every GET here is read-only: it reads the stored inventory file and never
 * calls Stripe or writes a file. GET /orders/:id ignores ?refresh=1 and still
 * answers from the stored order. Reading an order from Stripe is a deliberate,
 * per-order POST /orders/:id/refresh (staff page: Refresh from Stripe, with a
 * confirmation). That POST stores the details; it never sends email and never
 * changes fulfillment status.
 *
 * A stored sessionId is not proof that the customer details are complete. A
 * ship order whose stored ship-to lacks a name, line 1, city, state, or postal
 * code is listed with missingDetails ['customer'], detailsLoaded false, and its
 * mailing-label GET answers 409 so an incomplete address cannot print.
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>`. ADMIN_TOKEN must be at least 24
 * characters. Without it every admin route answers 503, so a missing env var
 * fails closed.
 */

const crypto = require('crypto');
const express = require('express');
const { VARIANTS, royaltyRate } = require('./catalog');
const { mailingLabelForOrder } = require('./mailing-label');

function tokenMatches(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

const MISSING_TEXT = {
  customer: 'customer name, email, phone, and ship-to address',
  fees: 'Stripe fee and net',
};

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function shipToIncomplete(reservation) {
  const order = reservation.order || {};
  const address = order.shippingAddress || {};
  const hasName = Boolean(cleanText(address.name) || cleanText(order.customerName));
  return !hasName || !cleanText(address.line1) || !cleanText(address.city) || !cleanText(address.state) || !cleanText(address.postalCode);
}

function stripeRefreshAvailable(reservation, stripeConfigured) {
  const order = reservation.order || {};
  return Boolean(stripeConfigured) && Boolean(reservation.sessionId || order.sessionId);
}

function missingDetails(reservation) {
  const order = reservation.order || {};
  const missing = [];
  const ship = reservation.location !== 'cafe';
  // A ship label depends on the stored ship-to address, not on order.sessionId.
  // Pickup has no ship-to, so a missing snapshot is still missing customer details.
  if (ship ? shipToIncomplete(reservation) : !order.sessionId) missing.push('customer');
  if (!order.financials) missing.push('fees');
  return missing;
}

function refreshFallback(reservation, stripeConfigured) {
  if (stripeRefreshAvailable(reservation, stripeConfigured)) {
    return ' Use Refresh from Stripe on this order to read it from Stripe and store it here.'
      + ' Refreshing does not send email or change fulfillment status.';
  }
  const unavailable = !stripeConfigured
    ? ' Stripe refresh is unavailable because Stripe is not configured on this shop server.'
    : ' Stripe refresh is unavailable for this order because no Checkout Session ID is stored.';
  if (reservation.location === 'cafe') {
    return unavailable + ' Cafe pickup orders stay at the counter and do not get a mailing label.';
  }
  if (!shipToIncomplete(reservation)) {
    return unavailable + ' The stored ship-to address is complete, so this order\'s mailing label can still be printed.';
  }
  return unavailable
    + ' Leave the label batch unprinted and print this order\'s packing slip.'
    + ' Obtain and verify the full address before handwriting it on an Avery 5163 label.';
}

function missingMessage(reservation, stripeConfigured) {
  const missing = missingDetails(reservation);
  if (!missing.length) return '';
  return 'Not stored on the shop server yet: ' + missing.map((key) => MISSING_TEXT[key]).join('; ')
    + '.' + refreshFallback(reservation, stripeConfigured);
}

function adminView(reservation, exportRow, stripeConfigured) {
  const order = reservation.order || {};
  const row = exportRow(reservation);
  return Object.assign(row, {
    customerName: order.customerName || '',
    email: order.email || '',
    phone: order.phone || '',
    shippingAddress: order.shippingAddress || null,
    billingAddress: order.billingAddress || null,
    history: (reservation.fulfillment && reservation.fulfillment.history) || [],
    tracking: (reservation.fulfillment && reservation.fulfillment.tracking) || null,
    recovered: reservation.recovered || null,
    detailsLoaded: !missingDetails(reservation).includes('customer'),
    missingDetails: missingDetails(reservation),
    missingMessage: missingMessage(reservation, stripeConfigured),
    stripeRefresh: {
      available: stripeRefreshAvailable(reservation, stripeConfigured),
      explanation: 'Retrieves this order from Stripe and stores the name, email, phone, address, and fee on this shop. It does not send email and does not change fulfillment status.',
    },
  });
}

function createAdminRouter({ adminToken, inventory, stripe, refreshOrder, exportRow }) {
  const router = express.Router();

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    if (!adminToken || adminToken.length < 24) {
      return res.status(503).json({ error: 'Admin is not configured. Set ADMIN_TOKEN (24+ characters) on the shop server.' });
    }
    const header = String(req.headers.authorization || '');
    const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!given || !tokenMatches(given, adminToken)) {
      return res.status(401).json({ error: 'Wrong or missing admin token.' });
    }
    next();
  });

  router.get('/orders', (req, res) => {
    res.json({ orders: inventory.listOrders().map((reservation) => adminView(reservation, exportRow, Boolean(stripe))) });
  });

  router.get('/orders/:id/mailing-label', (req, res, next) => {
    try {
      const reservation = inventory.get(req.params.id);
      if (!reservation || reservation.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
      const view = adminView(reservation, exportRow, Boolean(stripe));
      if (view.fulfillmentType === 'ship' && view.missingDetails.includes('customer')) {
        return res.status(409).json({
          error: 'Order ' + req.params.id + ' has no complete ship-to address stored yet, so no labels were printed.'
            + refreshFallback(reservation, Boolean(stripe)),
          missingDetails: view.missingDetails,
        });
      }
      res.json(mailingLabelForOrder(view));
    } catch (error) {
      next(error);
    }
  });

  // ?refresh=1 is ignored on purpose: a GET never reads Stripe or writes the order.
  router.get('/orders/:id', (req, res) => {
    const reservation = inventory.get(req.params.id);
    if (!reservation || reservation.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
    res.json(adminView(reservation, exportRow, Boolean(stripe)));
  });

  router.post('/orders/:id/refresh', async (req, res, next) => {
    try {
      if (!stripe || !refreshOrder) {
        return res.status(503).json({ error: 'Stripe is not configured, so this order cannot be copied from Stripe.' });
      }
      const before = inventory.get(req.params.id);
      if (!before || before.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
      const statusBefore = (before.fulfillment && before.fulfillment.status) || 'paid';
      const reservation = await refreshOrder(req.params.id, { force: true, rereadSession: true });
      if (!reservation || reservation.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
      const statusAfter = (reservation.fulfillment && reservation.fulfillment.status) || 'paid';
      if (statusAfter !== statusBefore) {
        const error = new Error('Refresh changed fulfillment status.');
        error.status = 500;
        throw error;
      }
      if (reservation.addressRefreshRejected) {
        const keptComplete = reservation.location === 'cafe' ? false : !shipToIncomplete(reservation);
        const error = keptComplete
          ? 'Stripe did not return a complete ship-to address for order ' + req.params.id + '. The stored address was kept and was not replaced or combined with the Stripe address. This refresh did not send email or change fulfillment status.'
          : 'Stripe did not return a complete ship-to address for order ' + req.params.id + '. The stored address was kept and was not combined with the Stripe address. Leave the label batch unprinted, print this order\'s packing slip, and obtain and verify the full address before handwriting it on an Avery 5163 label. This refresh did not send email or change fulfillment status.';
        return res.status(409).json(Object.assign(adminView(reservation, exportRow, Boolean(stripe)), { error }));
      }
      res.json(adminView(reservation, exportRow, Boolean(stripe)));
    } catch (error) {
      next(error);
    }
  });

  router.post('/orders/:id/status', async (req, res, next) => {
    try {
      const body = req.body || {};
      const allowed = ['paid', 'packed', 'shipped', 'picked_up'];
      if (!allowed.includes(body.status)) return res.status(400).json({ error: 'Unknown status.' });
      const reservation = await inventory.setFulfillmentStatus(req.params.id, {
        status: body.status,
        trackingNumber: body.trackingNumber,
        carrier: body.carrier,
        note: body.note,
      });
      res.json(adminView(reservation, exportRow, Boolean(stripe)));
    } catch (error) {
      next(error);
    }
  });

  router.get('/inventory', (req, res) => {
    const stock = inventory.publicStock().variants;
    const held = inventory.heldCounts();
    const shared = Boolean(inventory.sharedStock);
    const variants = Object.keys(VARIANTS).map((id) => (shared ? {
      variantId: id,
      sku: VARIANTS[id].sku,
      name: VARIANTS[id].name,
      sharedAvailable: stock[id].shared,
      sharedHeldInCheckout: (held[id] && held[id].shared) || 0,
      cafeHeldInCheckout: (held[id] && held[id].cafe) || 0,
      homeHeldInCheckout: (held[id] && held[id].home) || 0,
    } : {
      variantId: id,
      sku: VARIANTS[id].sku,
      name: VARIANTS[id].name,
      cafeAvailable: stock[id].cafe,
      homeAvailable: stock[id].home,
      cafeHeldInCheckout: (held[id] && held[id].cafe) || 0,
      homeHeldInCheckout: (held[id] && held[id].home) || 0,
    }));
    const payload = { variants, adjustments: inventory.adjustments().slice(-50).reverse() };
    if (shared) Object.assign(payload, { stockMode: 'shared', otherPoolHolds: inventory.otherPoolHolds() });
    if (inventory.requireConfirmed) {
      const readiness = inventory.readiness();
      payload.guard = { state: readiness.state, sellable: readiness.sellable, unconfirmed: readiness.unconfirmed };
      if (inventory.confirmedAfterInfo && inventory.confirmedAfterInfo()) payload.guard.confirmedAfter = inventory.confirmedAfterInfo();
    }
    if (inventory.salesPaused) payload.salesPaused = true;
    res.json(payload);
  });

  router.post('/inventory', async (req, res, next) => {
    try {
      const body = req.body || {};
      const reason = String(body.reason || '').trim();
      if (reason.length < 3) return res.status(400).json({ error: 'Say why the count changed (e.g. "physical count").' });
      const result = await inventory.setStock(body.variantId, body.location, body.count, reason);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  /**
   * Dashboard export. Cents, USD. `since` (ISO date) filters by paid date.
   * Reads only what is already stored. It does not call Stripe.
   */
  router.get('/export/orders', (req, res, next) => {
    try {
      const since = req.query.since ? Date.parse(String(req.query.since)) : null;
      if (req.query.since && Number.isNaN(since)) return res.status(400).json({ error: 'since must be an ISO date.' });
      const pick = () => inventory.listOrders().filter((reservation) => !since || (reservation.fulfilledAt || 0) >= since);
      const royaltyRates = {};
      for (const id of Object.keys(VARIANTS)) royaltyRates[id] = royaltyRate(id);
      res.json({
        source: 'domo-merch-shop',
        generatedAt: new Date().toISOString(),
        currency: 'usd',
        amountsIn: 'cents',
        livemode: Boolean(stripe && process.env.STRIPE_SECRET_KEY && process.env.STRIPE_SECRET_KEY.startsWith('sk_live_')),
        royaltyDefaultRate: royaltyRate('__default__'),
        royaltyRates,
        orders: pick().map((reservation) => exportRow(reservation)),
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { createAdminRouter, tokenMatches };
