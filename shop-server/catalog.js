/**
 * Server-side merch catalog. Prices live here so the browser cannot set them.
 * Keep ids and prices aligned with /shop/catalog.js.
 */

const PRICE_CENTS = 1299;
const SHIP_FLAT_CENTS = 495;
const SHIP_FREE_MIN_QTY = 2;
const CAFE_INITIAL = 50;
const HOME_INITIAL = 50;
const PICKUP_ADDRESS = '8340 La Palma Ave, Unit R, Buena Park, CA 90620';
// Stripe address for cafe pickup orders. Stripe Tax uses it as the tax location
// (the goods change hands at the cafe), and it is also the Stripe Tax head office.
const CAFE_TAX_ADDRESS = {
  line1: '8340 La Palma Ave',
  line2: 'Unit R',
  city: 'Buena Park',
  state: 'CA',
  postal_code: '90620',
  country: 'US',
};
// Stripe tax codes. txcd_99999999 = general tangible goods, txcd_92010001 = shipping.
const PRODUCT_TAX_CODE = 'txcd_99999999';
const SHIPPING_TAX_CODE = 'txcd_92010001';
// NHK DTC royalty rate from the merch PRD. Override per product with ROYALTY_RATES.
const DEFAULT_ROYALTY_RATE = 0.08;

const VARIANTS = {
  'pink-classic': {
    id: 'pink-classic',
    sku: 'DOMO-KEYCAP-PINK',
    name: 'Pink classic',
    productName: 'Domo Cafe Keycap Keychains',
    image: '/shop/img/keycap-keychains-side-by-side.jpg',
    description: '4 classic Domo keycaps on a white strip, pink caps. Clear bag with a red and white Domo Cafe Keycap Keychains header card.',
  },
  'white-chef': {
    id: 'white-chef',
    sku: 'DOMO-KEYCAP-CHEF',
    name: 'White Chef',
    productName: 'Domo Cafe Keycap Keychains',
    image: '/shop/img/keycap-keychains-side-by-side.jpg',
    description: '3 chef-hat Domo keycaps and 1 Domo Cafe logo keycap. Clear bag with a red and white Domo Cafe Keycap Keychains header card.',
  },
};

function shippingQuote(fulfillment, totalQty) {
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
  if (totalQty >= SHIP_FREE_MIN_QTY) {
    return {
      cents: 0,
      location: 'home',
      label: 'USPS Ground Advantage — free on 2 or more',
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

function normalizeItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    const error = new Error('Your cart is empty.');
    error.status = 400;
    throw error;
  }
  const merged = new Map();
  for (const raw of items) {
    const id = raw && raw.variantId;
    const qty = raw && raw.qty;
    if (!VARIANTS[id]) {
      const error = new Error('Unknown item.');
      error.status = 400;
      throw error;
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
      const error = new Error('Check the quantity.');
      error.status = 400;
      throw error;
    }
    merged.set(id, (merged.get(id) || 0) + qty);
  }
  const list = [];
  for (const [variantId, qty] of merged) {
    if (qty > 50) {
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

/**
 * Royalty rate per variant. ROYALTY_RATES is JSON keyed by variant id, e.g.
 * {"pink-classic":0.08,"white-chef":0}. ROYALTY_DEFAULT_RATE covers the rest.
 */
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
  CAFE_TAX_ADDRESS,
  PRODUCT_TAX_CODE,
  SHIPPING_TAX_CODE,
  DEFAULT_ROYALTY_RATE,
  royaltyRate,
  PRICE_CENTS,
  SHIP_FLAT_CENTS,
  SHIP_FREE_MIN_QTY,
  CAFE_INITIAL,
  HOME_INITIAL,
  PICKUP_ADDRESS,
  VARIANTS,
  shippingQuote,
  normalizeItems,
  sameItems,
};
