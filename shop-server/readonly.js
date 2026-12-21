/**
 * Read-only shop data for agent REST and MCP callers.
 *
 * This module only reads the inventory file and the in-code catalog. It never
 * opens users.json, never calls Stripe, and never writes. Responses are
 * sanitized: no cart tokens, checkout URLs, phone numbers, street addresses,
 * card data, password hashes, sessions, or environment values.
 */

const fs = require('fs');
const {
  PRICE_CENTS,
  SHIP_FLAT_CENTS,
  SHIP_FREE_MIN_QTY,
  SHIP_MAX_QTY,
  LINE_MAX_QTY,
  LOW_STOCK_THRESHOLD,
  PICKUP_ADDRESS,
  VARIANTS,
} = require('./catalog');
const {
  CANONICAL_STATES,
  LEGACY_STATUSES,
  canonicalState,
  storedStatus,
  legacyStatus,
} = require('./fulfillment');

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const ORDER_STATUSES = new Set(['held', 'fulfilled', 'released', 'paid']);
const FULFILLMENT_STATUSES = new Set([...LEGACY_STATUSES, ...CANONICAL_STATES]);

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  error.public = true;
  return error;
}

function skuFor(variantId) {
  const variant = VARIANTS[variantId];
  return (variant && variant.sku) || variantId;
}

function variantName(variantId) {
  return (VARIANTS[variantId] && VARIANTS[variantId].name) || variantId;
}

function iso(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function parseTime(value, label) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return n < 1e12 ? n * 1000 : n;
  }
  const at = Date.parse(raw);
  if (Number.isNaN(at)) throw httpError(400, 'Invalid ' + label + ' timestamp.');
  return at;
}

function parseBool(value, fallback) {
  if (value == null || value === '') return fallback;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  throw httpError(400, 'includeUnpaid must be true or false.');
}

function parseLimit(value) {
  if (value == null || value === '') return DEFAULT_LIMIT;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw httpError(400, 'limit must be a positive integer.');
  return Math.min(n, MAX_LIMIT);
}

function parseOffset(value) {
  if (value == null || value === '') return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw httpError(400, 'offset must be a non-negative integer.');
  return n;
}

function refundedCents(reservation) {
  const fin = reservation.order && reservation.order.financials;
  if (fin && Number.isInteger(fin.amountRefunded)) return fin.amountRefunded;
  const refunded = reservation.refunded || {};
  return Object.values(refunded).reduce((sum, amount) => {
    return sum + (Number.isInteger(amount) ? amount : 0);
  }, 0);
}

function orderTime(reservation) {
  return reservation.fulfilledAt || (reservation.order && reservation.order.createdAt) || reservation.createdAt || 0;
}

function lineItems(reservation) {
  return (reservation.items || []).map((item) => ({
    variantId: item.variantId,
    sku: skuFor(item.variantId),
    name: variantName(item.variantId),
    qty: item.qty,
    unitPriceCents: PRICE_CENTS,
    lineTotalCents: PRICE_CENTS * item.qty,
  }));
}

function shipToCityState(reservation) {
  const address = reservation.order && reservation.order.shippingAddress;
  if (!address) return null;
  const city = String(address.city || '').trim();
  const state = String(address.state || '').trim();
  if (!city && !state) return null;
  return { city, state };
}

function publicShippingLabel(reservation) {
  const current = reservation.shipping && reservation.shipping.current;
  if (!current) return null;
  return {
    status: current.status || null,
    trackingNumber: current.tracking_number || null,
    carrier: current.carrier || null,
    service: current.service || null,
    actualLabelCostCents: current.actual_label_cost_cents != null ? current.actual_label_cost_cents : null,
    mode: current.mode || null,
  };
}

function publicOrder(reservation) {
  const order = reservation.order || {};
  const fulfillment = reservation.fulfillment || null;
  const label = publicShippingLabel(reservation);
  const tracking = fulfillment && fulfillment.tracking
    ? {
      number: fulfillment.tracking.number || null,
      carrier: fulfillment.tracking.carrier || null,
      at: iso(fulfillment.tracking.at),
    }
    : (label && label.trackingNumber
      ? { number: label.trackingNumber, carrier: label.carrier, at: null }
      : null);
  const paid = reservation.status === 'fulfilled';
  return {
    id: reservation.id,
    status: reservation.status,
    paid,
    fulfillmentType: reservation.location === 'cafe' ? 'pickup' : 'ship',
    location: reservation.location,
    createdAt: iso(reservation.createdAt),
    fulfilledAt: iso(reservation.fulfilledAt),
    releasedAt: iso(reservation.releasedAt),
    releaseReason: reservation.status === 'released' ? (reservation.releaseReason || null) : null,
    items: lineItems(reservation),
    totals: {
      currency: order.currency || 'usd',
      subtotalCents: order.amountSubtotal != null ? order.amountSubtotal : null,
      shippingCents: order.amountShipping != null ? order.amountShipping : null,
      taxCents: order.amountTax != null ? order.amountTax : null,
      discountCents: order.amountDiscount != null ? order.amountDiscount : 0,
      totalCents: order.amountTotal != null ? order.amountTotal : null,
      refundedCents: refundedCents(reservation),
    },
    fulfillmentStatus: paid ? storedStatus(reservation) : null,
    fulfillmentState: paid ? canonicalState(reservation) : null,
    tracking,
    shippingLabel: label,
    stripeSessionId: reservation.sessionId || order.sessionId || null,
    stripePaymentIntentId: order.paymentIntentId || null,
    customerName: order.customerName || '',
    email: order.email || '',
    shipTo: shipToCityState(reservation),
    recovered: Boolean(reservation.recovered),
  };
}

function inventoryReadable(inventory) {
  if (!inventory.filePath) return { state: 'ok', readable: true };
  if (!fs.existsSync(inventory.filePath)) {
    if (inventory.requireConfirmed) return { state: 'uninitialized', readable: true };
    if (inventory.sharedStock) return { state: 'empty', readable: true };
    return { state: 'seed', readable: true };
  }
  try {
    inventory.read();
    if (inventory.requireConfirmed) {
      const readiness = inventory.readiness();
      return { state: readiness.state, readable: readiness.state !== 'error' };
    }
    return { state: 'ok', readable: true };
  } catch (error) {
    return { state: 'error', readable: false };
  }
}

function readInventoryOrThrow(inventory) {
  const info = inventoryReadable(inventory);
  if (!info.readable) throw httpError(503, 'Shop inventory data is not readable.');
  return inventory.read();
}

function stockCounts(inventory, data, catalog) {
  const held = inventory.heldCounts();
  const variants = {};
  const stockIds = catalog ? catalog.ids({ includeArchived: true }) : Object.keys(VARIANTS);
  for (const id of stockIds) {
    const row = (data.variants && data.variants[id]) || {};
    const heldRow = held[id] || {};
    if (inventory.sharedStock) {
      const onHand = typeof row.shared === 'number' && row.shared > 0 ? row.shared : 0;
      variants[id] = {
        sku: skuFor(id),
        name: variantName(id),
        onHand: { shared: onHand },
        held: {
          shared: heldRow.shared || 0,
          cafe: heldRow.cafe || 0,
          home: heldRow.home || 0,
        },
        available: { shared: onHand },
      };
    } else {
      const cafe = typeof row.cafe === 'number' && row.cafe > 0 ? row.cafe : 0;
      const home = typeof row.home === 'number' && row.home > 0 ? row.home : 0;
      variants[id] = {
        sku: skuFor(id),
        name: variantName(id),
        onHand: { cafe, home, total: cafe + home },
        held: { cafe: heldRow.cafe || 0, home: heldRow.home || 0 },
        available: { cafe, home, total: cafe + home },
      };
    }
  }
  return variants;
}

function allReservations(data) {
  return Object.values(data.reservations || {}).filter(Boolean);
}

function matchesFilters(reservation, filters) {
  const includeUnpaid = Boolean(filters.includeUnpaid);
  if (!includeUnpaid && reservation.status !== 'fulfilled') return false;
  if (filters.status) {
    const wanted = filters.status === 'paid' ? 'fulfilled' : filters.status;
    if (reservation.status !== wanted) return false;
  }
  if (filters.fulfillmentStatus) {
    if (reservation.status !== 'fulfilled') return false;
    const wanted = filters.fulfillmentStatus;
    const stored = storedStatus(reservation);
    const canonical = canonicalState(reservation);
    const legacy = legacyStatus(reservation);
    if (stored !== wanted && canonical !== wanted && legacy !== wanted) return false;
  }
  const at = orderTime(reservation);
  if (filters.since != null && at < filters.since) return false;
  if (filters.until != null && at > filters.until) return false;
  return true;
}

function normalizeListQuery(query) {
  const q = query || {};
  const status = q.status ? String(q.status) : '';
  if (status && !ORDER_STATUSES.has(status)) {
    throw httpError(400, 'status must be held, fulfilled, released, or paid.');
  }
  const fulfillmentStatus = q.fulfillmentStatus ? String(q.fulfillmentStatus) : '';
  if (fulfillmentStatus && !FULFILLMENT_STATUSES.has(fulfillmentStatus)) {
    throw httpError(400, 'fulfillmentStatus must be a stored, legacy, or canonical fulfillment state.');
  }
  return {
    status: status || null,
    fulfillmentStatus: fulfillmentStatus || null,
    since: parseTime(q.since, 'since'),
    until: parseTime(q.until, 'until'),
    includeUnpaid: parseBool(q.includeUnpaid, false),
    limit: parseLimit(q.limit),
    offset: parseOffset(q.offset),
  };
}

function createReadonlyStore(inventory, catalog) {
  function health() {
    const info = inventoryReadable(inventory);
    if (!info.readable) {
      const error = httpError(503, 'Shop inventory data is not readable.');
      error.payload = {
        ok: false,
        readonly: true,
        inventory: info.state,
        timestamp: new Date().toISOString(),
      };
      throw error;
    }
    return {
      ok: true,
      readonly: true,
      inventory: info.state,
      timestamp: new Date().toISOString(),
    };
  }

  function summary() {
    const data = readInventoryOrThrow(inventory);
    const reservations = allReservations(data);
    const paid = reservations.filter((reservation) => reservation.status === 'fulfilled');
    const unpaidOrExpired = reservations.filter((reservation) => {
      return reservation.status === 'held' || reservation.status === 'released';
    });
    const unitsSoldBySku = {};
    for (const id of Object.keys(VARIANTS)) unitsSoldBySku[skuFor(id)] = 0;
    const fulfillmentStatusCounts = { paid: 0, packed: 0, shipped: 0, picked_up: 0 };
    const fulfillmentStateCounts = {
      unfulfilled: 0,
      picking: 0,
      packed: 0,
      label_created: 0,
      handed_off: 0,
      in_transit: 0,
      delivered: 0,
      exception: 0,
    };
    let grossRevenueCents = 0;
    let subtotalCents = 0;
    let shippingCents = 0;
    let taxCents = 0;
    let discountCents = 0;
    let refundsCents = 0;
    let lastOrderAt = 0;
    for (const reservation of paid) {
      const order = reservation.order || {};
      const items = reservation.items || [];
      const fallbackSubtotal = items.reduce((sum, item) => sum + PRICE_CENTS * item.qty, 0);
      const subtotal = order.amountSubtotal != null ? order.amountSubtotal : fallbackSubtotal;
      const shipping = order.amountShipping != null ? order.amountShipping : 0;
      const tax = order.amountTax != null ? order.amountTax : 0;
      const discount = order.amountDiscount != null ? order.amountDiscount : 0;
      const total = order.amountTotal != null ? order.amountTotal : (subtotal + shipping + tax - discount);
      grossRevenueCents += total;
      subtotalCents += subtotal;
      shippingCents += shipping;
      taxCents += tax;
      discountCents += discount;
      refundsCents += refundedCents(reservation);
      for (const item of items) {
        const sku = skuFor(item.variantId);
        unitsSoldBySku[sku] = (unitsSoldBySku[sku] || 0) + item.qty;
      }
      const fulfillmentStatus = storedStatus(reservation);
      fulfillmentStatusCounts[fulfillmentStatus] = (fulfillmentStatusCounts[fulfillmentStatus] || 0) + 1;
      const fulfillmentState = canonicalState(reservation);
      fulfillmentStateCounts[fulfillmentState] = (fulfillmentStateCounts[fulfillmentState] || 0) + 1;
      const at = orderTime(reservation);
      if (at > lastOrderAt) lastOrderAt = at;
    }
    const paidOrderCount = paid.length;
    return {
      paidOrderCount,
      grossRevenueCents,
      subtotalCents,
      shippingCents,
      taxCents,
      discountCents,
      refundsCents,
      averageOrderValueCents: paidOrderCount ? Math.round(grossRevenueCents / paidOrderCount) : 0,
      unitsSoldBySku,
      fulfillmentStatusCounts,
      fulfillmentStateCounts,
      stock: stockCounts(inventory, data, catalog),
      unpaidOrExpiredCheckoutCount: unpaidOrExpired.length,
      lastOrderAt: iso(lastOrderAt || null),
      currency: 'usd',
      stockMode: inventory.sharedStock ? 'shared' : 'split',
    };
  }

  function listOrders(query) {
    const filters = normalizeListQuery(query);
    const data = readInventoryOrThrow(inventory);
    const matched = allReservations(data)
      .filter((reservation) => matchesFilters(reservation, filters))
      .sort((a, b) => orderTime(b) - orderTime(a));
    const page = matched.slice(filters.offset, filters.offset + filters.limit).map(publicOrder);
    return {
      orders: page,
      total: matched.length,
      limit: filters.limit,
      offset: filters.offset,
      includeUnpaid: filters.includeUnpaid,
    };
  }

  function getOrder(id) {
    const reservationId = String(id || '').trim();
    if (!reservationId) throw httpError(400, 'Missing order id.');
    const data = readInventoryOrThrow(inventory);
    const reservation = data.reservations[reservationId];
    if (!reservation) throw httpError(404, 'Order not found.');
    return publicOrder(reservation);
  }

  function inventoryView() {
    const data = readInventoryOrThrow(inventory);
    const holds = inventory.listHeld().map((reservation) => ({
      id: reservation.id,
      location: reservation.location,
      fulfillmentType: reservation.location === 'cafe' ? 'pickup' : 'ship',
      createdAt: iso(reservation.createdAt),
      items: lineItems(reservation),
      stripeSessionId: reservation.sessionId || null,
    }));
    const payload = {
      stockMode: inventory.sharedStock ? 'shared' : 'split',
      variants: stockCounts(inventory, data, catalog),
      holds,
      adjustments: (data.adjustments || []).slice().reverse(),
    };
    if (inventory.salesPaused) payload.salesPaused = true;
    if (inventory.requireConfirmed) {
      const readiness = inventory.readiness();
      payload.guard = {
        state: readiness.state,
        sellable: readiness.sellable,
        unconfirmed: readiness.unconfirmed,
      };
    }
    return payload;
  }

  function catalogView() {
    const source = catalog
      ? catalog.list().filter((sku) => sku.archived !== true)
      : Object.keys(VARIANTS).map((id) => Object.assign({ priceCents: PRICE_CENTS }, VARIANTS[id]));
    const variants = source.map((variant) => {
      return {
        id: variant.id,
        sku: variant.sku || variant.id,
        name: variant.name,
        productName: variant.productName,
        description: variant.description,
        image: variant.image,
        priceCents: variant.priceCents || PRICE_CENTS,
        visible: variant.visible !== false,
        currency: 'usd',
      };
    });
    const products = [];
    const seen = new Map();
    for (const variant of variants) {
      const productId = (catalog && catalog.get(variant.id) && catalog.get(variant.id).productId) || 'keycap-keychains';
      if (!seen.has(productId)) {
        const product = {
          id: productId,
          name: variant.productName,
          priceCents: variant.priceCents,
          variantIds: [],
        };
        seen.set(productId, product);
        products.push(product);
      }
      seen.get(productId).variantIds.push(variant.id);
    }
    return {
      currency: 'usd',
      priceCents: PRICE_CENTS,
      products: products.length ? products : [{
        id: 'keycap-keychains',
        name: 'Domo Cafe Keycap Keychains',
        priceCents: PRICE_CENTS,
        variantIds: variants.map((variant) => variant.id),
      }],
      variants,
      shipping: {
        usOnly: true,
        allowedCountries: ['US'],
        flatCents: SHIP_FLAT_CENTS,
        freeMinQty: SHIP_FREE_MIN_QTY,
        maxShipQty: SHIP_MAX_QTY,
        lineMaxQty: LINE_MAX_QTY,
        pickupAddress: PICKUP_ADDRESS,
        pickupCents: 0,
        rules: [
          'USPS Ground Advantage, United States only.',
          '$4.95 when the order has 1 set.',
          'Free shipping on 2 to 5 sets.',
          'Up to 5 sets per shipped order.',
          'Cafe pickup is free at ' + PICKUP_ADDRESS + '.',
        ],
      },
      lowStockThreshold: LOW_STOCK_THRESHOLD,
    };
  }

  return { health, summary, listOrders, getOrder, inventory: inventoryView, catalog: catalogView };
}

module.exports = {
  createReadonlyStore,
  publicOrder,
  DEFAULT_LIMIT,
  MAX_LIMIT,
};
