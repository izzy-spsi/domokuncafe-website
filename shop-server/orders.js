/**
 * Order details for the admin page, packing slips, and the dashboard export.
 *
 * Stock lives in inventory.json. Money and customer details come from Stripe:
 * the Checkout Session (amounts, tax, address) and the charge's balance
 * transaction (Stripe fee and net). They are copied onto the reservation as
 * `order` so the admin page works without calling Stripe on every view.
 */

const { VARIANTS, PRICE_CENTS, royaltyRate } = require('./catalog');

function addressFrom(details) {
  if (!details) return null;
  const address = details.address || {};
  return {
    name: details.name || '',
    line1: address.line1 || '',
    line2: address.line2 || '',
    city: address.city || '',
    state: address.state || '',
    postalCode: address.postal_code || '',
    country: address.country || '',
  };
}

/** Copy what we need from a Checkout Session (webhook payload or retrieve). */
function snapshotFromSession(session) {
  const customer = session.customer_details || {};
  const shipping = (session.collected_information && session.collected_information.shipping_details)
    || session.shipping_details
    || null;
  const totals = session.total_details || {};
  const paymentIntent = typeof session.payment_intent === 'string'
    ? session.payment_intent
    : (session.payment_intent && session.payment_intent.id) || null;
  return {
    sessionId: session.id,
    paymentIntentId: paymentIntent,
    createdAt: session.created ? session.created * 1000 : null,
    livemode: Boolean(session.livemode),
    email: customer.email || session.customer_email || '',
    phone: customer.phone || '',
    customerName: customer.name || (shipping && shipping.name) || '',
    shippingAddress: addressFrom(shipping),
    billingAddress: addressFrom(customer.address ? { name: customer.name, address: customer.address } : null),
    amountSubtotal: session.amount_subtotal || 0,
    amountShipping: totals.amount_shipping || 0,
    amountTax: totals.amount_tax || 0,
    amountDiscount: totals.amount_discount || 0,
    amountTotal: session.amount_total || 0,
    currency: session.currency || 'usd',
  };
}

/** Stripe fee and net from the charge's balance transaction. */
async function financialsFromPaymentIntent(stripe, paymentIntentId) {
  if (!stripe || !paymentIntentId) return null;
  const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, {
    expand: ['latest_charge.balance_transaction'],
  });
  const charge = paymentIntent.latest_charge && typeof paymentIntent.latest_charge === 'object'
    ? paymentIntent.latest_charge
    : null;
  const balance = charge && typeof charge.balance_transaction === 'object' ? charge.balance_transaction : null;
  if (!balance) return null;
  return {
    chargeId: charge.id,
    balanceTransactionId: balance.id,
    stripeFee: balance.fee || 0,
    net: balance.net || 0,
    amountRefunded: charge.amount_refunded || 0,
    availableOn: balance.available_on ? balance.available_on * 1000 : null,
  };
}

/**
 * One row for the dashboard. All money in integer cents (USD).
 * productRevenue excludes shipping and tax. Royalty is on product revenue.
 */
function exportRow(reservation, env, catalog) {
  const order = reservation.order || {};
  const fin = order.financials || null;
  const fulfillment = reservation.fulfillment || { status: 'paid', history: [] };
  const lines = (reservation.items || []).map((item) => {
    const sku = catalog && catalog.get(item.variantId);
    const variant = sku || VARIANTS[item.variantId] || {};
    const unit = sku && Number.isInteger(sku.priceCents) ? sku.priceCents : PRICE_CENTS;
    const revenue = unit * item.qty;
    const rate = sku && typeof sku.royaltyRate === 'number' ? sku.royaltyRate : royaltyRate(item.variantId, env);
    return {
      variantId: item.variantId,
      sku: variant.sku || item.variantId,
      product: (variant.productName || 'Merch') + ' — ' + (variant.name || item.variantId),
      qty: item.qty,
      unitPrice: unit,
      productRevenue: revenue,
      royaltyRate: rate,
      royalty: Math.round(revenue * rate),
    };
  });
  const productRevenue = order.amountSubtotal != null
    ? order.amountSubtotal
    : lines.reduce((sum, line) => sum + line.productRevenue, 0);
  return {
    id: reservation.id,
    stripeSessionId: reservation.sessionId || order.sessionId || null,
    stripePaymentIntentId: order.paymentIntentId || null,
    date: new Date(reservation.fulfilledAt || order.createdAt || reservation.createdAt).toISOString(),
    livemode: Boolean(order.livemode),
    channel: 'online',
    fulfillmentType: reservation.location === 'cafe' ? 'pickup' : 'ship',
    fulfillmentStatus: fulfillment.status,
    trackingNumber: fulfillment.tracking ? fulfillment.tracking.number : null,
    currency: order.currency || 'usd',
    gross: order.amountTotal != null ? order.amountTotal : null,
    productRevenue,
    shipping: order.amountShipping != null ? order.amountShipping : null,
    actualLabelCostCents: reservation.shipping && reservation.shipping.current
      && reservation.shipping.current.actual_label_cost_cents != null
      ? reservation.shipping.current.actual_label_cost_cents
      : null,
    labelMode: reservation.shipping && reservation.shipping.current
      ? reservation.shipping.current.mode || null
      : null,
    tax: order.amountTax != null ? order.amountTax : null,
    discount: order.amountDiscount || 0,
    stripeFee: fin ? fin.stripeFee : null,
    net: fin ? fin.net : null,
    refunded: fin ? fin.amountRefunded : 0,
    royaltyTotal: lines.reduce((sum, line) => sum + line.royalty, 0),
    lines,
  };
}

module.exports = { snapshotFromSession, financialsFromPaymentIntent, exportRow, addressFrom };
