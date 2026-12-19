/**
 * Staff-only API: orders, fulfillment status, packing-slip data, mailing
 * labels, stock counts, and the JSON export the Domo dashboard reads.
 *
 * A mailing label is the ship-to address for Avery 5163 stock. Carrier postage
 * is a separate Shippo workflow under /orders/:id/shipping. GET shipping reads
 * the stored shipment only.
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
 * Auth: a session from POST /login (bearer or HttpOnly cookie), or the
 * break-glass `Authorization: Bearer <ADMIN_TOKEN>`. ADMIN_TOKEN must be at
 * least 24 characters. Without it every admin route answers 503.
 *
 * Staff sessions can list orders, open one order, refresh its stored Stripe
 * details, print a mailing label, and move fulfillment forward (packed,
 * shipped, picked up). Everything else is 403.
 *
 * Marking an order shipped or picked up asks notifyFulfillment to email the
 * buyer and the shop. Mail never decides the status result: a missing Resend
 * key or a Resend error is logged and the status response still succeeds.
 */

const crypto = require('crypto');
const express = require('express');
const { VARIANTS, royaltyRate } = require('./catalog');
const { mailingLabelForOrder } = require('./mailing-label');
const { shippingSummary } = require('./shipping/view');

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
    postage: shippingSummary(reservation),
    detailsLoaded: !missingDetails(reservation).includes('customer'),
    missingDetails: missingDetails(reservation),
    missingMessage: missingMessage(reservation, stripeConfigured),
    stripeRefresh: {
      available: stripeRefreshAvailable(reservation, stripeConfigured),
      explanation: 'Retrieves this order from Stripe and stores the name, email, phone, address, and fee on this shop. It does not send email and does not change fulfillment status.',
    },
  });
}

function readCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return '';
}

function presentedToken(req) {
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  return readCookie(req, 'domo_admin_session');
}

function clientIp(req) {
  return String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown').slice(0, 80);
}

function actorLabel(actor) {
  if (!actor) return 'admin';
  if (actor.breakGlass) return 'break-glass (admin)';
  return actor.id + ' (' + actor.role + ')';
}

function sessionCookie(token, expiresAt, req) {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  const parts = [
    'domo_admin_session=' + encodeURIComponent(token),
    'HttpOnly',
    'SameSite=Strict',
    'Path=/api/admin',
    'Max-Age=' + maxAge,
  ];
  const forwarded = String(req.headers['x-forwarded-proto'] || '');
  if (req.secure || forwarded === 'https') parts.push('Secure');
  return parts.join('; ');
}

function shippingError(res, error) {
  const status = error.status || 500;
  const payload = error.payload && typeof error.payload === 'object'
    ? Object.assign({}, error.payload, { error: error.message })
    : { error: error.public || status < 500 ? error.message : 'Something went wrong.' };
  res.status(status).json(payload);
}

function createAdminRouter({ adminToken, inventory, stripe, refreshOrder, exportRow, users, notifyFulfillment, shipping }) {
  const router = express.Router();

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    next();
  });

  function configured(res) {
    if (!adminToken || adminToken.length < 24) {
      res.status(503).json({ error: 'Admin is not configured. Set ADMIN_TOKEN (24+ characters) on the shop server.' });
      return false;
    }
    return true;
  }

  function breakGlass(req) {
    const header = String(req.headers.authorization || '');
    const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    return Boolean(given) && tokenMatches(given, adminToken);
  }

  router.post('/login', async (req, res, next) => {
    try {
      if (!configured(res)) return;
      const body = req.body || {};
      const role = body.role === 'staff' ? 'staff' : 'admin';
      const result = await users.login({
        role,
        email: body.email,
        username: body.username,
        secret: role === 'staff' ? body.pin : body.password,
        ip: clientIp(req),
      });
      res.set('Set-Cookie', sessionCookie(result.token, result.expiresAt, req));
      res.json({ token: result.token, expiresAt: result.expiresAt, user: result.user });
    } catch (error) {
      next(error);
    }
  });

  router.post('/users/bootstrap', async (req, res, next) => {
    try {
      if (!configured(res)) return;
      if (!breakGlass(req)) return res.status(401).json({ error: 'Bootstrap requires the server admin token.' });
      const body = req.body || {};
      const result = await users.bootstrapAdmin({ email: body.email, password: body.password, name: body.name });
      res.status(result.reset ? 200 : 201).json({ user: result.user, reset: result.reset });
    } catch (error) {
      next(error);
    }
  });

  router.use((req, res, next) => {
    if (!configured(res)) return;
    const token = presentedToken(req);
    if (token && breakGlass(req)) {
      req.actor = { id: 'break-glass', role: 'admin', name: 'Break-glass token', breakGlass: true };
      return next();
    }
    const found = token && users ? users.sessionForToken(token) : null;
    if (!found) return res.status(401).json({ error: 'Wrong or missing admin token.' });
    req.actor = found.user;
    return next();
  });

  function requireAdmin(req, res, next) {
    if (!req.actor || req.actor.role !== 'admin') {
      return res.status(403).json({ error: 'Staff can only fulfill orders.' });
    }
    return next();
  }

  router.post('/logout', async (req, res, next) => {
    try {
      await users.logout(presentedToken(req));
      res.set('Set-Cookie', 'domo_admin_session=; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=0');
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.get('/session', (req, res) => {
    res.json({ user: req.actor });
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

  function requireShipping(req, res) {
    if (!shipping) {
      res.status(503).json({ error: 'Shipping labels are not configured. Set SHIPPO_API_TOKEN on the shop server.' });
      return false;
    }
    return true;
  }

  // Stored shipment only. Does not call Shippo or write the inventory file.
  router.get('/orders/:id/shipping', (req, res) => {
    try {
      if (!shipping) {
        const reservation = inventory.get(req.params.id);
        if (!reservation || reservation.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
        return res.json({
          orderId: reservation.id,
          customerShippingCents: reservation.order && reservation.order.amountShipping != null ? reservation.order.amountShipping : null,
          actualLabelCostCents: null,
          shipment: null,
          config: { configured: false, provider: 'shippo', mode: null },
        });
      }
      res.json(shipping.get(req.params.id));
    } catch (error) {
      shippingError(res, error);
    }
  });

  router.post('/orders/:id/shipping/validate', async (req, res) => {
    try {
      if (!requireShipping(req, res)) return;
      const result = await shipping.validateAddresses(req.params.id, req.body || {}, actorLabel(req.actor));
      if (users) {
        await users.audit({
          userId: req.actor.id,
          role: req.actor.role,
          action: 'shipping.validate',
          target: req.params.id,
        });
      }
      res.json(result);
    } catch (error) {
      shippingError(res, error);
    }
  });

  router.post('/orders/:id/shipping/rates', async (req, res) => {
    try {
      if (!requireShipping(req, res)) return;
      const result = await shipping.quote(req.params.id, req.body || {}, actorLabel(req.actor));
      if (users) {
        await users.audit({
          userId: req.actor.id,
          role: req.actor.role,
          action: 'shipping.rates',
          target: req.params.id,
        });
      }
      res.json(result);
    } catch (error) {
      shippingError(res, error);
    }
  });

  router.post('/orders/:id/shipping/purchase', async (req, res) => {
    try {
      if (!requireShipping(req, res)) return;
      const result = await shipping.purchase(req.params.id, req.body || {}, actorLabel(req.actor));
      if (users) {
        await users.audit({
          userId: req.actor.id,
          role: req.actor.role,
          action: 'shipping.purchase',
          target: req.params.id,
          detail: (req.body && (req.body.rateId || req.body.rate_id)) || '',
        });
      }
      res.json(result);
    } catch (error) {
      shippingError(res, error);
    }
  });

  router.post('/orders/:id/shipping/reconcile', async (req, res) => {
    try {
      if (!requireShipping(req, res)) return;
      res.json(await shipping.reconcile(req.params.id, actorLabel(req.actor)));
    } catch (error) {
      shippingError(res, error);
    }
  });

  router.post('/orders/:id/shipping/label', async (req, res) => {
    try {
      if (!requireShipping(req, res)) return;
      res.json(await shipping.refreshLabel(req.params.id, actorLabel(req.actor)));
    } catch (error) {
      shippingError(res, error);
    }
  });

  router.post('/orders/:id/shipping/refund', async (req, res) => {
    try {
      if (!requireShipping(req, res)) return;
      const result = await shipping.refund(req.params.id, actorLabel(req.actor));
      if (users) {
        await users.audit({
          userId: req.actor.id,
          role: req.actor.role,
          action: 'shipping.refund',
          target: req.params.id,
        });
      }
      res.json(result);
    } catch (error) {
      shippingError(res, error);
    }
  });

  router.post('/orders/:id/shipping/refund/refresh', async (req, res) => {
    try {
      if (!requireShipping(req, res)) return;
      res.json(await shipping.refreshRefund(req.params.id, actorLabel(req.actor)));
    } catch (error) {
      shippingError(res, error);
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
      if (req.actor.role === 'staff' && body.status === 'paid') {
        return res.status(403).json({ error: 'Staff can only fulfill orders.' });
      }
      const reservation = await inventory.setFulfillmentStatus(req.params.id, {
        status: body.status,
        trackingNumber: body.trackingNumber,
        carrier: body.carrier,
        note: body.note,
        by: actorLabel(req.actor),
      });
      if (notifyFulfillment) {
        try {
          await notifyFulfillment(reservation.id);
        } catch (error) {
          console.error('Fulfillment email failed', reservation.id, error.message);
        }
      }
      if (users) {
        await users.audit({
          userId: req.actor.id,
          role: req.actor.role,
          action: 'order.status',
          target: req.params.id,
          detail: body.status,
        });
      }
      res.json(adminView(reservation, exportRow, Boolean(stripe)));
    } catch (error) {
      next(error);
    }
  });

  router.post('/orders/:id/cancel', requireAdmin, (req, res) => {
    res.status(404).json({ error: 'Orders cannot be canceled from the shop admin.' });
  });

  router.post('/orders/:id/refund', requireAdmin, (req, res) => {
    res.status(404).json({ error: 'Refunds are not issued from the shop admin.' });
  });

  router.post('/orders/:id/edit', requireAdmin, (req, res) => {
    res.status(400).json({ error: 'Order details cannot be edited here.' });
  });

  router.get('/inventory', requireAdmin, (req, res) => {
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

  router.post('/inventory', requireAdmin, async (req, res, next) => {
    try {
      const body = req.body || {};
      const reason = String(body.reason || '').trim();
      if (reason.length < 3) return res.status(400).json({ error: 'Say why the count changed (e.g. "physical count").' });
      const result = await inventory.setStock(body.variantId, body.location, body.count, reason, actorLabel(req.actor));
      if (users) {
        await users.audit({
          userId: req.actor.id,
          role: req.actor.role,
          action: 'inventory.set',
          target: body.variantId + ':' + body.location,
          detail: String(body.count),
        });
      }
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  /**
   * Dashboard export. Cents, USD. `since` (ISO date) filters by paid date.
   * Reads only what is already stored. It does not call Stripe.
   */
  router.get('/export/orders', requireAdmin, (req, res, next) => {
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

  router.get('/users', requireAdmin, (req, res) => {
    res.json({ users: users.listUsers(), audit: users.listAudit().slice(0, 50) });
  });

  router.post('/users', requireAdmin, async (req, res, next) => {
    try {
      const body = req.body || {};
      const user = await users.addUser({
        role: body.role,
        email: body.email,
        username: body.username,
        name: body.name,
        secret: body.role === 'staff' ? body.pin : body.password,
        actor: req.actor,
      });
      res.status(201).json({ user });
    } catch (error) {
      next(error);
    }
  });

  router.post('/users/me/password', requireAdmin, async (req, res, next) => {
    try {
      if (req.actor.breakGlass) return res.status(400).json({ error: 'Sign in with your email to change that password.' });
      const body = req.body || {};
      const user = await users.changePassword({
        userId: req.actor.id,
        currentPassword: body.currentPassword,
        nextPassword: body.newPassword,
      });
      res.json({ user });
    } catch (error) {
      next(error);
    }
  });

  router.post('/users/:id/pin', requireAdmin, async (req, res, next) => {
    try {
      const user = await users.resetPin({ userId: req.params.id, pin: (req.body || {}).pin, actor: req.actor });
      res.json({ user });
    } catch (error) {
      next(error);
    }
  });

  router.post('/users/:id/disable', requireAdmin, async (req, res, next) => {
    try {
      const user = await users.setDisabled({ userId: req.params.id, disabled: true, actor: req.actor });
      res.json({ user });
    } catch (error) {
      next(error);
    }
  });

  router.post('/users/:id/enable', requireAdmin, async (req, res, next) => {
    try {
      const user = await users.setDisabled({ userId: req.params.id, disabled: false, actor: req.actor });
      res.json({ user });
    } catch (error) {
      next(error);
    }
  });

  router.post('/users/:id/remove', requireAdmin, async (req, res, next) => {
    try {
      if (req.params.id === 'me' || req.params.id === req.actor.id) {
        return res.status(400).json({ error: 'You cannot remove the account you are using.' });
      }
      const result = await users.removeUser({ userId: req.params.id, actor: req.actor });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { createAdminRouter, tokenMatches };
