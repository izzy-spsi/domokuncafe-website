/**
 * Staff-only API: orders, fulfillment status, packing-slip data, mailing
 * labels, stock counts, and the JSON export the Domo dashboard reads.
 *
 * A mailing label is the ship-to address. This router does not buy postage.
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

function adminView(reservation, exportRow) {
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
    detailsLoaded: Boolean(order.sessionId),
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

  async function fillMissing(reservations) {
    if (!stripe) return;
    for (const reservation of reservations) {
      const order = reservation.order || {};
      if (order.sessionId && order.financials) continue;
      try {
        await refreshOrder(reservation.id);
      } catch (error) {
        console.error('Order refresh failed', reservation.id, error.message);
      }
    }
  }

  router.get('/orders', async (req, res, next) => {
    try {
      await fillMissing(inventory.listOrders());
      res.json({ orders: inventory.listOrders().map((reservation) => adminView(reservation, exportRow)) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/orders/:id/mailing-label', async (req, res, next) => {
    try {
      let reservation = inventory.get(req.params.id);
      if (!reservation || reservation.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
      if (refreshOrder) {
        try {
          reservation = await refreshOrder(req.params.id) || reservation;
        } catch (error) {
          console.error('Order refresh failed', req.params.id, error.message);
        }
      }
      res.json(mailingLabelForOrder(adminView(reservation, exportRow)));
    } catch (error) {
      next(error);
    }
  });

  router.get('/orders/:id', async (req, res, next) => {
    try {
      const reservation = await refreshOrder(req.params.id, { force: req.query.refresh === '1' });
      if (!reservation || reservation.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
      res.json(adminView(reservation, exportRow));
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
      res.json(adminView(reservation, exportRow));
    } catch (error) {
      next(error);
    }
  });

  router.get('/inventory', (req, res) => {
    const stock = inventory.publicStock().variants;
    const held = inventory.heldCounts();
    const variants = Object.keys(VARIANTS).map((id) => ({
      variantId: id,
      sku: VARIANTS[id].sku,
      name: VARIANTS[id].name,
      cafeAvailable: stock[id].cafe,
      homeAvailable: stock[id].home,
      cafeHeldInCheckout: (held[id] && held[id].cafe) || 0,
      homeHeldInCheckout: (held[id] && held[id].home) || 0,
    }));
    res.json({ variants, adjustments: inventory.adjustments().slice(-50).reverse() });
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
   * Fetches any missing Stripe fee/net first so rows are complete.
   */
  router.get('/export/orders', async (req, res, next) => {
    try {
      const since = req.query.since ? Date.parse(String(req.query.since)) : null;
      if (req.query.since && Number.isNaN(since)) return res.status(400).json({ error: 'since must be an ISO date.' });
      const pick = () => inventory.listOrders().filter((reservation) => !since || (reservation.fulfilledAt || 0) >= since);
      await fillMissing(pick());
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
