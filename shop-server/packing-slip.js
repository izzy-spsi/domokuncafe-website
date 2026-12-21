/**
 * Customer-facing packing slip. Never includes postage cost, Shippo ids,
 * credentials, or other internal admin data. Printing a slip never buys postage.
 */

const { VARIANTS } = require('./catalog');
const { verificationProgress, canonicalState } = require('./fulfillment');

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function shortId(id) {
  return String(id || '').replace(/^res_/, '').slice(0, 8).toUpperCase();
}

function addressLines(order, reservation) {
  if (reservation && reservation.location === 'cafe') {
    return [
      clean(order.customerName) || '(name on order)',
      clean(order.phone),
      'CAFE PICKUP — hold at counter',
    ].filter(Boolean);
  }
  const address = (order && order.shippingAddress) || {};
  const cityLine = [clean(address.city), clean(address.state)].filter(Boolean).join(', ');
  const cityPostal = [cityLine, clean(address.postalCode)].filter(Boolean).join(' ');
  const country = clean(address.country);
  return [
    clean(address.name) || clean(order.customerName),
    clean(address.line1),
    clean(address.line2),
    cityPostal,
    country && country !== 'US' ? country : '',
  ].filter(Boolean);
}

function packingSlipForOrder(reservation, catalog) {
  if (!reservation || reservation.status !== 'fulfilled') {
    const error = new Error('Order not found.');
    error.status = 404;
    throw error;
  }
  const order = reservation.order || {};
  const verification = verificationProgress(reservation);
  const lines = (reservation.items || []).map((item) => {
    const variant = (catalog && catalog.get(item.variantId)) || VARIANTS[item.variantId] || {};
    const verified = (verification.lines || []).find((row) => row.variantId === item.variantId) || {};
    return {
      variantId: item.variantId,
      sku: variant.sku || item.variantId,
      product: (variant.productName || 'Merch') + ' — ' + (variant.name || item.variantId),
      qty: item.qty,
      verified: Boolean(verified.matched),
    };
  });
  return {
    kind: 'packing-slip',
    postagePurchased: false,
    orderId: reservation.id,
    reference: shortId(reservation.id),
    date: new Date(reservation.fulfilledAt || order.createdAt || reservation.createdAt).toISOString(),
    customerName: clean(order.customerName) || clean((order.shippingAddress || {}).name),
    fulfillmentType: reservation.location === 'cafe' ? 'pickup' : 'ship',
    fulfillmentState: canonicalState(reservation),
    shipTo: addressLines(order, reservation),
    lines,
    thankYou: 'Thank you for supporting Domo Cafe!',
    branding: {
      name: 'Domo Cafe',
      address: '8340 La Palma Ave, Unit R, Buena Park, CA 90620',
      email: 'info@domokuncafe.com',
    },
  };
}

function packingSlipHasInternalData(slip) {
  const raw = JSON.stringify(slip || {});
  return /actual_label_cost|actualLabelCost|label_url|transaction_id|shippo_|ADMIN_TOKEN|amountShipping|stripeFee/i.test(raw);
}

module.exports = { packingSlipForOrder, packingSlipHasInternalData };
