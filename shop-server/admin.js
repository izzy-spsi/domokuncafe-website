/**
 * Staff-only API: orders, fulfillment status, packing-slip data, stock counts,
 * the JSON export the Domo dashboard reads, and staff accounts.
 *
 * Auth is either:
 *   - Authorization: Bearer <ADMIN_TOKEN> (break-glass; still required to be
 *     24+ characters before any admin route works, unless a user already exists)
 *   - Authorization: Bearer <session token> from POST /api/admin/login
 *   - Cookie domo_shop_session (set on login; same-origin only)
 *
 * Session tokens expire. Passwords are checked in staff.js and are never logged.
 */

const crypto = require('crypto');
const express = require('express');
const { VARIANTS, royaltyRate } = require('./catalog');
const { COOKIE_NAME, readCookie, sessionCookie, clearSessionCookie } = require('./staff');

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

function bearerToken(req) {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function presentedToken(req) {
  return bearerToken(req) || readCookie(req, COOKIE_NAME);
}

function adminReady(adminToken, staff) {
  if (adminToken && adminToken.length >= 24) return true;
  try {
    return Boolean(staff && staff.hasAnyUser());
  } catch (error) {
    return false;
  }
}

function bootstrapUser() {
  return { id: 'bootstrap', name: 'Admin token', email: '', role: 'admin', active: true, bootstrap: true };
}

function createAdminRouter({ adminToken, inventory, stripe, refreshOrder, exportRow, staff }) {
  const router = express.Router();

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    next();
  });

  function rejectIfDown(res) {
    if (adminReady(adminToken, staff)) return false;
    res.status(503).json({ error: 'Admin is not configured. Set ADMIN_TOKEN (24+ characters) on the shop server.' });
    return true;
  }

  router.post('/login', async (req, res, next) => {
    try {
      if (rejectIfDown(res)) return;
      const body = req.body || {};
      const email = String(body.email || '').trim();
      const password = String(body.password || '');
      if (!email || !password) return res.status(400).json({ error: 'Enter your email and password.' });
      const user = await staff.authenticate(email, password);
      if (!user) return res.status(401).json({ error: 'Wrong email or password.' });
      const session = await staff.createSession(user.id);
      res.append('Set-Cookie', sessionCookie(req, session.token, session.expiresAt));
      res.json({
        token: session.token,
        expiresAt: new Date(session.expiresAt).toISOString(),
        user,
      });
    } catch (error) {
      next(error);
    }
  });

  router.use(async (req, res, next) => {
    try {
      if (rejectIfDown(res)) return;
      const given = presentedToken(req);
      if (given && adminToken && adminToken.length >= 24 && tokenMatches(given, adminToken)) {
        req.staffUser = bootstrapUser();
        return next();
      }
      if (given && staff) {
        const user = await staff.userForToken(given);
        if (user) {
          req.staffUser = user;
          return next();
        }
      }
      return res.status(401).json({ error: 'Sign in required.' });
    } catch (error) {
      next(error);
    }
  });

  function requireAdmin(req, res, next) {
    if (!req.staffUser || req.staffUser.role !== 'admin') {
      return res.status(403).json({ error: 'Only an admin can manage users.' });
    }
    return next();
  }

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

  router.post('/logout', async (req, res, next) => {
    try {
      const given = presentedToken(req);
      if (given && !(adminToken && adminToken.length >= 24 && tokenMatches(given, adminToken))) {
        await staff.revokeToken(given);
      }
      res.append('Set-Cookie', clearSessionCookie(req));
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.get('/me', (req, res) => {
    res.json(req.staffUser);
  });

  router.post('/me/password', async (req, res, next) => {
    try {
      if (req.staffUser.bootstrap) {
        return res.status(400).json({ error: 'The admin token has no password. Create a user, then change that password.' });
      }
      const body = req.body || {};
      await staff.changePassword(req.staffUser.id, body.currentPassword, body.newPassword, presentedToken(req));
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.get('/users', requireAdmin, (req, res, next) => {
    try {
      res.json({ users: staff.listUsers() });
    } catch (error) {
      next(error);
    }
  });

  router.post('/users', requireAdmin, async (req, res, next) => {
    try {
      const user = await staff.createUser(req.body || {});
      res.status(201).json(user);
    } catch (error) {
      next(error);
    }
  });

  router.patch('/users/:id', requireAdmin, async (req, res, next) => {
    try {
      if (!/^usr_[a-f0-9]+$/.test(req.params.id)) return res.status(404).json({ error: 'User not found.' });
      const keepToken = req.staffUser.id === req.params.id ? presentedToken(req) : '';
      const user = await staff.updateUser(req.params.id, req.body || {}, { keepToken });
      res.json(user);
    } catch (error) {
      next(error);
    }
  });

  router.delete('/users/:id', requireAdmin, async (req, res, next) => {
    try {
      if (!/^usr_[a-f0-9]+$/.test(req.params.id)) return res.status(404).json({ error: 'User not found.' });
      res.json(await staff.deleteUser(req.params.id));
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { createAdminRouter, tokenMatches, adminReady };
