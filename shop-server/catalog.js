/**
 * Server-side merch catalog. Prices live here so the browser cannot set them.
 * Keep ids and prices aligned with /shop/catalog.js.
 */

const PRICE_CENTS = 1200;
const SHIP_FLAT_CENTS = 495;
const SHIP_FREE_MIN_QTY = 2;
const SHIP_FREE_MIN_CENTS = 2400;
const SHIP_MAX_QTY = 5;
const LINE_MAX_QTY = 50;
const LOW_STOCK_THRESHOLD = 20;
const SHIP_LIMIT_MESSAGE = 'Shipped orders are limited to 5 sets. For more, choose cafe pickup or email us.';
const CAFE_INITIAL = 50;
const HOME_INITIAL = 50;
const PICKUP_ADDRESS = '8340 La Palma Ave, Unit R, Buena Park, CA 90620';
const DEFAULT_ROYALTY_RATE = 0.08;

const VARIANTS = {
  'pink-classic': {
    id: 'pink-classic',
    name: 'Pink classic',
    productName: 'Domo Cafe Keycap Keychains',
    image: '/shop/img/keycap-keychain-pink-classic.jpg',
    description: '4 classic Domo keycaps on a white strip, pink caps. Clear bag with a red and white Domo Cafe Keycap Keychains header card.',
  },
  'white-chef': {
    id: 'white-chef',
    name: 'White Chef',
    productName: 'Domo Cafe Keycap Keychains',
    image: '/shop/img/keycap-keychain-white-chef.jpg',
    description: '3 chef-hat Domo keycaps and 1 Domo Cafe logo keycap. Clear bag with a red and white Domo Cafe Keycap Keychains header card.',
  },
};

/**
 * Guest badge for one variant's remaining available count (holds already removed).
 * 21 and above: no low-stock badge. 1–20: Almost Sold Out. 0: Sold Out, controls off.
 */
function guestStockState(remaining) {
  const count = Number.isInteger(remaining) ? remaining : 0;
  if (count <= 0) {
    return { badge: null, soldOut: true, label: 'Sold Out', controlsDisabled: true };
  }
  if (count <= LOW_STOCK_THRESHOLD) {
    return { badge: 'Almost Sold Out', soldOut: false, label: 'Almost Sold Out', controlsDisabled: false };
  }
  return { badge: null, soldOut: false, label: null, controlsDisabled: false };
}

/** Absolute https image for Stripe Checkout. Relative paths and non-https origins are omitted. */
function checkoutImageUrl(publicSiteUrl, imagePath) {
  const origin = String(publicSiteUrl || '').replace(/\/$/, '');
  if (!origin.startsWith('https://')) return null;
  const file = String(imagePath || '');
  if (!file.startsWith('/')) return null;
  return origin + file;
}

function shippingQuote(fulfillment, totalQty, options) {
  if (fulfillment === 'pickup') {
    return {
      cents: 0,
      location: 'cafe',
      label: 'Cafe pickup — ' + PICKUP_ADDRESS,
      estimate: { minimum: 1, maximum: 2 },
    };
  }
  if (fulfillment !== 'ship') {
    const error = new Error('Choose shipping or cafe pickup.');
    error.status = 400;
    throw error;
  }
  if (!Number.isInteger(totalQty) || totalQty < 1) {
    const error = new Error('Your cart is empty.');
    error.status = 400;
    throw error;
  }
  if (totalQty > SHIP_MAX_QTY) {
    const error = new Error(SHIP_LIMIT_MESSAGE);
    error.status = 400;
    throw error;
  }
  const subtotalCents = options && Number.isInteger(options.subtotalCents) ? options.subtotalCents : null;
  if (totalQty >= SHIP_FREE_MIN_QTY || (subtotalCents != null && subtotalCents >= SHIP_FREE_MIN_CENTS)) {
    return {
      cents: 0,
      location: 'home',
      label: 'USPS Ground Advantage — free on 2 to 5 sets',
      estimate: { minimum: 2, maximum: 7 },
    };
  }
  return {
    cents: SHIP_FLAT_CENTS,
    location: 'home',
    label: 'USPS Ground Advantage',
    estimate: { minimum: 2, maximum: 7 },
  };
}

function lookupVariant(id, variants) {
  if (variants && variants[id]) return variants[id];
  if (!variants && VARIANTS[id]) return VARIANTS[id];
  return null;
}

function normalizeItems(items, variants, options) {
  if (!Array.isArray(items) || items.length === 0) {
    const error = new Error('Your cart is empty.');
    error.status = 400;
    throw error;
  }
  const allowUnavailable = Boolean(options && options.allowUnavailable);
  const merged = new Map();
  for (const raw of items) {
    const id = raw && raw.variantId;
    const qty = raw && raw.qty;
    const variant = lookupVariant(id, variants);
    if (!variant) {
      const error = new Error('Unknown item.');
      error.status = 400;
      throw error;
    }
    if (!allowUnavailable && variants && (variant.visible !== true || variant.archived === true)) {
      const error = new Error('Item is not currently available.');
      error.status = 400;
      throw error;
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > LINE_MAX_QTY) {
      const error = new Error('Check the quantity.');
      error.status = 400;
      throw error;
    }
    merged.set(id, (merged.get(id) || 0) + qty);
  }
  const list = [];
  for (const [variantId, qty] of merged) {
    if (qty > LINE_MAX_QTY) {
      const error = new Error('Check the quantity.');
      error.status = 400;
      throw error;
    }
    list.push({ variantId, qty });
  }
  return list;
}

function sameItems(reservation, items, location) {
  if (!reservation || reservation.location !== location) return false;
  if (!reservation.items || reservation.items.length !== items.length) return false;
  const wanted = new Map(items.map((item) => [item.variantId, item.qty]));
  for (const item of reservation.items) {
    if (wanted.get(item.variantId) !== item.qty) return false;
    wanted.delete(item.variantId);
  }
  return wanted.size === 0;
}

/** Royalty on product revenue. Does not change the $12.00 price. */
function royaltyRate(variantId, env) {
  const source = env || process.env;
  let overrides = {};
  try {
    overrides = source.ROYALTY_RATES ? JSON.parse(source.ROYALTY_RATES) : {};
  } catch (error) {
    overrides = {};
  }
  const pick = overrides && overrides[variantId];
  if (typeof pick === 'number' && pick >= 0 && pick <= 1) return pick;
  const fallback = Number(source.ROYALTY_DEFAULT_RATE);
  if (source.ROYALTY_DEFAULT_RATE != null && source.ROYALTY_DEFAULT_RATE !== '' && fallback >= 0 && fallback <= 1) return fallback;
  return DEFAULT_ROYALTY_RATE;
}

module.exports = {
  DEFAULT_ROYALTY_RATE,
  royaltyRate,
  PRICE_CENTS,
  SHIP_FLAT_CENTS,
  SHIP_FREE_MIN_QTY,
  SHIP_FREE_MIN_CENTS,
  SHIP_MAX_QTY,
  SHIP_LIMIT_MESSAGE,
  LOW_STOCK_THRESHOLD,
  guestStockState,
  CAFE_INITIAL,
  HOME_INITIAL,
  PICKUP_ADDRESS,
  VARIANTS,
  checkoutImageUrl,
  shippingQuote,
  normalizeItems,
  sameItems,
};
