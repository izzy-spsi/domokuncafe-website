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
 * details, print a mailing label, work the fulfillment queues, verify SKUs,
 * buy or reprint a 4×6 carrier label, and move fulfillment forward. Admin-only
 * actions (users, stock, export, void/refund labels, overrides) answer 403.
 *
 * Marking an order shipped or picked up, including handoff, in transit, and
 * pickup delivered, asks notifyFulfillment to email the buyer and the shop.
 * Mail never decides the status result: a missing Resend key or a Resend error
 * is logged and the status response still succeeds.
 */

const crypto = require('crypto');
const express = require('express');
const { VARIANTS, royaltyRate } = require('./catalog');
const { mailingLabelForOrder } = require('./mailing-label');
const { shippingSummary } = require('./shipping/view');
const { packingSlipForOrder } = require('./packing-slip');
const { scaleToParcelMass } = require('./scale');
const { parseParcel } = require('./shipping/parcel');
const {
  CANONICAL_STATES,
  QUEUES,
  canonicalState,
  canTransition,
  verificationProgress,
  requireVerified,
  appendAudit,
  auditEntry,
  matchesQueue,
  queueCounts,
  orderDay,
  permissionMatrix,
  isAdmin,
  publicFulfillment,
  isPickup,
} = require('./fulfillment');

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
    fulfillment: publicFulfillment(reservation),
    fulfillmentState: canonicalState(reservation),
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

function createAdminRouter({ adminToken, inventory, stripe, refreshOrder, exportRow, users, notifyFulfillment, shipping, presets, catalog }) {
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

  router.get('/permissions', (req, res) => {
    res.json({
      role: req.actor.role,
      matrix: permissionMatrix(),
      can: {
        adminOnly: isAdmin(req.actor),
        voidLabel: isAdmin(req.actor),
        override: isAdmin(req.actor),
        export: isAdmin(req.actor),
      },
    });
  });

  router.get('/queues', (req, res) => {
    const date = req.query.date ? String(req.query.date) : '';
    const queue = req.query.queue ? String(req.query.queue) : '';
    const orders = inventory.listOrders();
    const filtered = orders.filter((reservation) => {
      if (date && orderDay(reservation) !== date) return false;
      if (queue && !matchesQueue(reservation, queue)) return false;
      return true;
    });
    res.json({
      date: date || null,
      queue: queue || null,
      queues: QUEUES,
      counts: queueCounts(orders, date || null),
      orders: filtered.map((reservation) => adminView(reservation, exportRow, Boolean(stripe))),
    });
  });

  router.get('/package-presets', (req, res) => {
    res.json({ presets: presets ? presets.list() : [] });
  });

  router.post('/package-presets', requireAdmin, (req, res, next) => {
    try {
      if (!presets) return res.status(503).json({ error: 'Package presets are not configured.' });
      const saved = presets.write((req.body && req.body.presets) || []);
      res.json({ presets: saved });
    } catch (error) {
      next(error);
    }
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

  async function emailFulfillment(reservationId) {
    if (!notifyFulfillment) return;
    try {
      await notifyFulfillment(reservationId);
    } catch (error) {
      console.error('Fulfillment email failed', reservationId, error.message);
    }
  }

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
      const reservation = inventory.get(req.params.id);
      if (!reservation || reservation.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
      try {
        requireVerified(reservation, { admin: isAdmin(req.actor), override: Boolean(req.body && req.body.overrideVerification) });
      } catch (error) {
        return res.status(error.status || 409).json({ error: error.message });
      }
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

  router.post('/orders/:id/shipping/reprint', async (req, res) => {
    try {
      if (!requireShipping(req, res)) return;
      const result = await shipping.reprintLabel(req.params.id, actorLabel(req.actor));
      await inventory.updateFulfillment(req.params.id, (fulfillment, reservation) => {
        appendAudit(fulfillment, auditEntry({
          actor: req.actor,
          action: 'label.reprint',
          from: canonicalState(reservation),
          to: canonicalState(reservation),
          note: 'Reprinted stored Shippo label without purchasing another.',
        }));
        return fulfillment;
      });
      if (users) {
        await users.audit({
          userId: req.actor.id,
          role: req.actor.role,
          action: 'shipping.reprint',
          target: req.params.id,
        });
      }
      res.json(result);
    } catch (error) {
      shippingError(res, error);
    }
  });

  router.get('/orders/:id/shipping/label-file', async (req, res) => {
    try {
      if (!requireShipping(req, res)) return;
      const file = await shipping.fetchLabelPdf(req.params.id, actorLabel(req.actor));
      res.set('Content-Type', file.contentType || 'application/pdf');
      res.set('Content-Disposition', 'inline; filename="domo-label-' + req.params.id + '.pdf"');
      res.send(file.buffer);
    } catch (error) {
      shippingError(res, error);
    }
  });

  router.post('/orders/:id/shipping/refund', requireAdmin, async (req, res) => {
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

  router.post('/orders/:id/shipping/refund/refresh', requireAdmin, async (req, res) => {
    try {
      if (!requireShipping(req, res)) return;
      res.json(await shipping.refreshRefund(req.params.id, actorLabel(req.actor)));
    } catch (error) {
      shippingError(res, error);
    }
  });

  router.get('/orders/:id/packing-slip', (req, res, next) => {
    try {
      const reservation = inventory.get(req.params.id);
      res.json(packingSlipForOrder(reservation, catalog));
    } catch (error) {
      next(error);
    }
  });

  router.get('/orders/:id/fulfillment', (req, res) => {
    const reservation = inventory.get(req.params.id);
    if (!reservation || reservation.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
    res.json(Object.assign(adminView(reservation, exportRow, Boolean(stripe)), {
      permissions: permissionMatrix(),
    }));
  });

  router.post('/orders/:id/fulfillment/verify', async (req, res, next) => {
    try {
      const body = req.body || {};
      const reservation = await inventory.updateFulfillment(req.params.id, (fulfillment, current) => {
        const lines = fulfillment.verification && fulfillment.verification.lines ? fulfillment.verification.lines : {};
        const wanted = Array.isArray(body.lines) ? body.lines : [{ variantId: body.variantId, qty: body.qty, verifiedQty: body.verifiedQty }];
        for (const row of wanted) {
          const item = (current.items || []).find((entry) => entry.variantId === row.variantId);
          if (!item) {
            const error = new Error('Unknown SKU on this order.');
            error.status = 400;
            throw error;
          }
          const verifiedQty = row.verifiedQty != null ? Number(row.verifiedQty) : Number(row.qty);
          if (!Number.isInteger(verifiedQty) || verifiedQty < 0) {
            const error = new Error('Enter the counted quantity for ' + item.variantId + '.');
            error.status = 400;
            throw error;
          }
          if (verifiedQty !== item.qty) {
            const error = new Error('Counted quantity for ' + item.variantId + ' must match the ordered quantity of ' + item.qty + '.');
            error.status = 409;
            throw error;
          }
          lines[item.variantId] = {
            qty: item.qty,
            verifiedQty,
            by: actorLabel(req.actor),
            at: Date.now(),
          };
        }
        fulfillment.verification = {
          lines,
          complete: false,
          override: (fulfillment.verification && fulfillment.verification.override) || null,
        };
        const progress = verificationProgress(Object.assign({}, current, { fulfillment }));
        fulfillment.verification.complete = progress.complete;
        appendAudit(fulfillment, auditEntry({
          actor: req.actor,
          action: 'verify',
          from: canonicalState(current),
          to: canonicalState(current),
          note: body.note,
          extra: { lines: wanted.map((row) => row.variantId) },
        }));
        return fulfillment;
      });
      res.json(adminView(reservation, exportRow, Boolean(stripe)));
    } catch (error) {
      next(error);
    }
  });

  router.post('/orders/:id/fulfillment/override-verify', requireAdmin, async (req, res, next) => {
    try {
      const reason = String((req.body && req.body.reason) || '').trim();
      if (reason.length < 3) return res.status(400).json({ error: 'Say why verification is overridden.' });
      const reservation = await inventory.updateFulfillment(req.params.id, (fulfillment, current) => {
        fulfillment.verification = fulfillment.verification || { lines: {}, complete: false };
        fulfillment.verification.override = { by: actorLabel(req.actor), at: Date.now(), reason: reason.slice(0, 200) };
        fulfillment.verification.complete = true;
        appendAudit(fulfillment, auditEntry({
          actor: req.actor,
          action: 'verify.override',
          from: canonicalState(current),
          to: canonicalState(current),
          note: reason,
        }));
        return fulfillment;
      });
      res.json(adminView(reservation, exportRow, Boolean(stripe)));
    } catch (error) {
      next(error);
    }
  });

  router.post('/orders/:id/fulfillment/package', async (req, res, next) => {
    try {
      const body = req.body || {};
      const reservation = inventory.get(req.params.id);
      if (!reservation || reservation.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
      const qty = (reservation.items || []).reduce((sum, item) => sum + item.qty, 0);
      const foundPreset = body.presetId && presets
        ? (presets.list().find((item) => item.id === body.presetId) || presets.forQty(qty))
        : (presets ? presets.forQty(qty) : null);
      const preset = foundPreset ? Object.assign({}, foundPreset) : null;
      if (preset && catalog) {
        const { parcelWeightOz } = require('./catalog-store');
        const { formatOz } = require('./shipping/config');
        preset.weight = formatOz(parcelWeightOz(reservation.items, catalog));
      }
      let parcelInput = Object.assign({}, preset || {}, body.parcel || {});
      if (body.scale) {
        const mass = scaleToParcelMass(body.scale);
        parcelInput.weight = mass.weight;
        parcelInput.mass_unit = mass.mass_unit;
        parcelInput.scale = body.scale;
      }
      const parcel = parseParcel(parcelInput, preset);
      const saved = await inventory.updateFulfillment(req.params.id, (fulfillment, current) => {
        fulfillment.package = {
          presetId: (body.presetId || (preset && preset.id) || 'custom'),
          parcel,
          scale: body.scale || null,
          by: actorLabel(req.actor),
          at: Date.now(),
        };
        appendAudit(fulfillment, auditEntry({
          actor: req.actor,
          action: 'package',
          from: canonicalState(current),
          to: canonicalState(current),
          note: body.note || ((fulfillment.package.presetId || '') + ' ' + parcel.weight + parcel.mass_unit),
        }));
        return fulfillment;
      });
      res.json(Object.assign(adminView(saved, exportRow, Boolean(stripe)), { parcel }));
    } catch (error) {
      next(error);
    }
  });

  router.post('/orders/:id/fulfillment/transition', async (req, res, next) => {
    try {
      const body = req.body || {};
      const wanted = String(body.status || body.state || '').trim();
      const reservation = inventory.get(req.params.id);
      if (!reservation || reservation.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
      const admin = isAdmin(req.actor);
      const override = Boolean(body.override) && admin;
      if (body.override && !admin) return res.status(403).json({ error: 'Only an admin can override a restricted transition.' });
      if (!canTransition(reservation, wanted, { admin, override })) {
        return res.status(400).json({ error: 'Cannot move a ' + canonicalState(reservation) + ' order to ' + wanted + '.' });
      }
      const target = wanted === 'picked_up' ? 'delivered' : (wanted === 'paid' ? 'unfulfilled' : wanted);
      if (canonicalState(reservation) === target && target !== 'exception') {
        return res.json(adminView(reservation, exportRow, Boolean(stripe)));
      }
      if ((target === 'packed' || target === 'label_created') && !override) {
        try {
          requireVerified(reservation, { admin, override: false });
        } catch (error) {
          return res.status(error.status || 409).json({ error: error.message });
        }
      }
      if (target === 'label_created' && !isPickup(reservation)) {
        const postage = reservation.shipping && reservation.shipping.current;
        if (!postage || postage.status !== 'purchased' || !postage.transaction_id) {
          return res.status(409).json({ error: 'Buy the carrier label before marking this order label created.' });
        }
      }
      if (target === 'exception' && !String(body.note || '').trim()) {
        return res.status(400).json({ error: 'Enter an exception reason.' });
      }
      if (canonicalState(reservation) === 'exception' && target !== 'exception' && !admin) {
        return res.status(403).json({ error: 'Only an admin can resolve an exception.' });
      }
      const tracking = String(body.trackingNumber || (reservation.shipping && reservation.shipping.current && reservation.shipping.current.tracking_number) || '').trim();
      const updated = await inventory.updateFulfillment(req.params.id, (fulfillment, current) => {
        const from = canonicalState(current);
        fulfillment.status = target === 'delivered' && isPickup(current) && wanted === 'picked_up' ? 'picked_up' : target;
        fulfillment.history = (fulfillment.history || []).concat([{
          status: fulfillment.status,
          at: Date.now(),
          by: actorLabel(req.actor),
          note: body.note ? String(body.note).slice(0, 200) : undefined,
        }]);
        if (target === 'exception') {
          fulfillment.exception = { reason: String(body.note).slice(0, 200), at: Date.now(), by: actorLabel(req.actor), from };
        }
        if (from === 'exception' && target !== 'exception') fulfillment.exception = null;
        if ((target === 'handed_off' || target === 'in_transit') && tracking) {
          fulfillment.tracking = {
            number: tracking.replace(/\s+/g, ''),
            carrier: String(body.carrier || (current.shipping && current.shipping.current && current.shipping.current.carrier) || 'USPS').slice(0, 20),
            at: Date.now(),
          };
        }
        appendAudit(fulfillment, auditEntry({
          actor: req.actor,
          action: override ? 'transition.override' : 'transition',
          from,
          to: fulfillment.status,
          note: body.note,
        }));
        return fulfillment;
      });
      await emailFulfillment(updated.id);
      if (users) {
        await users.audit({
          userId: req.actor.id,
          role: req.actor.role,
          action: 'fulfillment.transition',
          target: req.params.id,
          detail: target,
        });
      }
      res.json(adminView(updated, exportRow, Boolean(stripe)));
    } catch (error) {
      next(error);
    }
  });

  router.post('/orders/:id/fulfillment/handoff', async (req, res, next) => {
    try {
      const body = req.body || {};
      const reservation = inventory.get(req.params.id);
      if (!reservation || reservation.status !== 'fulfilled') return res.status(404).json({ error: 'Order not found.' });
      if (canonicalState(reservation) !== 'label_created' && !(isAdmin(req.actor) && body.override)) {
        return res.status(409).json({ error: 'Handoff is recorded after the label is created.' });
      }
      const method = String(body.method || body.carrier || 'USPS drop-off').trim().slice(0, 80);
      const note = String(body.note || body.acceptanceNote || '').trim().slice(0, 400);
      const updated = await inventory.updateFulfillment(req.params.id, (fulfillment, current) => {
        const from = canonicalState(current);
        fulfillment.handoff = {
          by: actorLabel(req.actor),
          at: Date.now(),
          method,
          carrier: String(body.carrier || 'USPS').slice(0, 40),
          acceptanceNote: note || null,
        };
        fulfillment.status = 'handed_off';
        fulfillment.history = (fulfillment.history || []).concat([{
          status: 'handed_off',
          at: Date.now(),
          by: actorLabel(req.actor),
          note: note || method,
        }]);
        const tracking = (current.shipping && current.shipping.current && current.shipping.current.tracking_number) || (fulfillment.tracking && fulfillment.tracking.number);
        if (tracking) {
          fulfillment.tracking = {
            number: String(tracking).replace(/\s+/g, ''),
            carrier: String(body.carrier || 'USPS').slice(0, 20),
            at: Date.now(),
          };
        }
        appendAudit(fulfillment, auditEntry({
          actor: req.actor,
          action: 'handoff',
          from,
          to: 'handed_off',
          note: note || method,
          extra: { method, acceptanceNote: note || null },
        }));
        return fulfillment;
      });
      await emailFulfillment(updated.id);
      res.json(adminView(updated, exportRow, Boolean(stripe)));
    } catch (error) {
      next(error);
    }
  });

  router.post('/handoff/batch', async (req, res, next) => {
    try {
      const body = req.body || {};
      const date = body.date ? String(body.date) : null;
      const method = String(body.method || body.carrier || 'USPS drop-off').trim().slice(0, 80);
      const note = String(body.note || body.acceptanceNote || '').trim().slice(0, 400);
      const ids = Array.isArray(body.orderIds) ? body.orderIds : inventory.listOrders()
        .filter((reservation) => canonicalState(reservation) === 'label_created' && (!date || orderDay(reservation) === date))
        .map((reservation) => reservation.id);
      const results = [];
      for (const id of ids) {
        const reservation = inventory.get(id);
        if (!reservation || canonicalState(reservation) !== 'label_created') continue;
        const updated = await inventory.updateFulfillment(id, (fulfillment, current) => {
          fulfillment.handoff = {
            by: actorLabel(req.actor),
            at: Date.now(),
            method,
            carrier: String(body.carrier || 'USPS').slice(0, 40),
            acceptanceNote: note || null,
            batch: true,
          };
          fulfillment.status = 'handed_off';
          fulfillment.history = (fulfillment.history || []).concat([{
            status: 'handed_off',
            at: Date.now(),
            by: actorLabel(req.actor),
            note: note || method,
          }]);
          appendAudit(fulfillment, auditEntry({
            actor: req.actor,
            action: 'handoff.batch',
            from: 'label_created',
            to: 'handed_off',
            note: note || method,
            extra: { method, acceptanceNote: note || null },
          }));
          return fulfillment;
        });
        await emailFulfillment(updated.id);
        results.push(adminView(updated, exportRow, Boolean(stripe)));
      }
      res.json({ handedOff: results.length, orders: results });
    } catch (error) {
      next(error);
    }
  });

  router.post('/orders/:id/fulfillment/note', async (req, res, next) => {
    try {
      const note = String((req.body && (req.body.note || req.body.acceptanceNote)) || '').trim();
      if (!note) return res.status(400).json({ error: 'Enter an acceptance scan note.' });
      const reservation = await inventory.updateFulfillment(req.params.id, (fulfillment, current) => {
        fulfillment.handoff = Object.assign({}, fulfillment.handoff || {}, {
          acceptanceNote: note.slice(0, 400),
          noteBy: actorLabel(req.actor),
          noteAt: Date.now(),
        });
        appendAudit(fulfillment, auditEntry({
          actor: req.actor,
          action: 'acceptance.note',
          from: canonicalState(current),
          to: canonicalState(current),
          note,
        }));
        return fulfillment;
      });
      res.json(adminView(reservation, exportRow, Boolean(stripe)));
    } catch (error) {
      next(error);
    }
  });

  router.get('/export/audit', requireAdmin, (req, res) => {
    const orders = inventory.listOrders().map((reservation) => ({
      id: reservation.id,
      fulfillmentState: canonicalState(reservation),
      storedStatus: (reservation.fulfillment && reservation.fulfillment.status) || 'paid',
      auditLog: (reservation.fulfillment && reservation.fulfillment.auditLog) || [],
      verification: verificationProgress(reservation),
      handoff: (reservation.fulfillment && reservation.fulfillment.handoff) || null,
    }));
    res.json({
      source: 'domo-merch-shop-audit',
      generatedAt: new Date().toISOString(),
      orders,
    });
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
    const catalogIds = catalog ? catalog.ids({ includeArchived: true }) : Object.keys(VARIANTS);
    const variants = catalogIds.map((id) => {
      const sku = (catalog && catalog.get(id)) || VARIANTS[id] || {};
      const row = stock[id] || {};
      return shared ? {
        variantId: id,
        sku: sku.sku,
        name: sku.name || id,
        sharedAvailable: row.shared || 0,
        sharedHeldInCheckout: (held[id] && held[id].shared) || 0,
        cafeHeldInCheckout: (held[id] && held[id].cafe) || 0,
        homeHeldInCheckout: (held[id] && held[id].home) || 0,
      } : {
        variantId: id,
        sku: sku.sku,
        name: sku.name || id,
        cafeAvailable: row.cafe || 0,
        homeAvailable: row.home || 0,
        cafeHeldInCheckout: (held[id] && held[id].cafe) || 0,
        homeHeldInCheckout: (held[id] && held[id].home) || 0,
      };
    });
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
      const royaltyIds = catalog ? catalog.ids({ includeArchived: true }) : Object.keys(VARIANTS);
      for (const id of royaltyIds) {
        const sku = catalog && catalog.get(id);
        royaltyRates[id] = sku && typeof sku.royaltyRate === 'number' ? sku.royaltyRate : royaltyRate(id);
      }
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

  function catalogStockPayload() {
    const stock = inventory.publicStock().variants;
    const held = inventory.heldCounts();
    return catalog.list()
      .sort((a, b) => (a.sortOrder - b.sortOrder) || a.id.localeCompare(b.id))
      .map((sku) => {
        const row = stock[sku.id] || {};
        const heldRow = held[sku.id] || {};
        return Object.assign({}, sku, {
          homeStock: row.home || 0,
          cafeStock: row.cafe || 0,
          sharedStock: row.shared,
          reservedHome: heldRow.home || 0,
          reservedCafe: heldRow.cafe || 0,
          reservedShared: heldRow.shared || 0,
        });
      });
  }

  router.get('/catalog', requireAdmin, (req, res) => {
    if (!catalog) return res.status(503).json({ error: 'Catalog is not configured.' });
    res.json({ items: catalogStockPayload() });
  });

  router.post('/catalog', requireAdmin, async (req, res, next) => {
    try {
      if (!catalog) return res.status(503).json({ error: 'Catalog is not configured.' });
      const created = await catalog.createMany(req.body || {});
      for (const row of created) {
        await inventory.ensureSku(row.sku.id, {
          home: row.homeStock,
          cafe: row.cafeStock,
          shared: row.homeStock + row.cafeStock,
        });
      }
      if (users) {
        await users.audit({
          userId: req.actor.id,
          role: req.actor.role,
          action: 'catalog.create',
          target: created.map((row) => row.sku.id).join(','),
          detail: created.length + ' sku(s)',
        });
      }
      res.status(201).json({ items: catalogStockPayload(), created: created.map((row) => row.sku) });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/catalog/:id', requireAdmin, async (req, res, next) => {
    try {
      if (!catalog) return res.status(503).json({ error: 'Catalog is not configured.' });
      const sku = await catalog.update(req.params.id, req.body || {});
      if (users) {
        await users.audit({
          userId: req.actor.id,
          role: req.actor.role,
          action: 'catalog.update',
          target: sku.id,
          detail: sku.visible ? 'visible' : 'internal',
        });
      }
      res.json({ item: Object.assign({}, sku, catalogStockPayload().find((row) => row.id === sku.id)) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/catalog/:id/image', requireAdmin, express.raw({ type: () => true, limit: '6mb' }), async (req, res, next) => {
    try {
      if (!catalog) return res.status(503).json({ error: 'Catalog is not configured.' });
      const saved = await catalog.saveImage(req.params.id, req.body, req.headers['content-type']);
      if (users) {
        await users.audit({
          userId: req.actor.id,
          role: req.actor.role,
          action: 'catalog.image',
          target: req.params.id,
          detail: saved.filename,
        });
      }
      res.json({ url: saved.url, item: saved.sku });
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
