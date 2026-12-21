const { labelUrlExpired, labelUrlExpiresAt } = require('./label-url');
const { ratePurchasePolicy } = require('./rates');

function customerShippingCents(reservation) {
  const order = reservation && reservation.order;
  if (!order || order.amountShipping == null) return null;
  return order.amountShipping;
}

function publicRate(rate) {
  if (!rate) return null;
  const policy = ratePurchasePolicy(rate);
  return {
    object_id: rate.object_id,
    provider: rate.provider,
    service: rate.service,
    service_token: rate.service_token,
    estimated_days: rate.estimated_days,
    duration_terms: rate.duration_terms,
    amount_cents: rate.amount_cents,
    currency: rate.currency,
    quoted_at: rate.quoted_at,
    expires_at: rate.expires_at,
    purchasable: policy.purchasable,
    disabledReason: policy.disabledReason,
  };
}

function shippingView(reservation, now) {
  const shipping = (reservation && reservation.shipping) || null;
  const current = shipping && shipping.current ? shipping.current : null;
  const at = now || Date.now();
  const view = {
    orderId: reservation && reservation.id,
    customerShippingCents: customerShippingCents(reservation),
    customerShippingCurrency: (reservation && reservation.order && reservation.order.currency) || 'usd',
    actualLabelCostCents: current && current.actual_label_cost_cents != null ? current.actual_label_cost_cents : null,
    actualLabelCostCurrency: current && current.currency ? current.currency : null,
    shipment: null,
    history: (shipping && Array.isArray(shipping.history) ? shipping.history : []).map((row) => publicShipment(row, at)),
  };
  if (current) view.shipment = publicShipment(current, at);
  return view;
}

function publicShipment(current, now) {
  const labelUrl = current.label_url || null;
  return {
    provider: current.provider || null,
    mode: current.mode || null,
    status: current.status || null,
    address_from: current.address_from || null,
    address_to: current.address_to || null,
    address_from_id: current.address_from_id || null,
    address_to_id: current.address_to_id || null,
    address_from_validation: current.address_from_validation || null,
    address_to_validation: current.address_to_validation || null,
    parcel: current.parcel || null,
    shipment_id: current.shipment_id || null,
    rates: Array.isArray(current.rates) ? current.rates.map(publicRate) : [],
    quoted_at: current.quoted_at || null,
    rate_expires_at: current.rate_expires_at || null,
    rate_id: current.rate_id || null,
    transaction_id: current.transaction_id || null,
    refund_id: current.refund_id || null,
    refund_status: current.refund_status || null,
    tracking_number: current.tracking_number || null,
    tracking_url_provider: current.tracking_url_provider || null,
    carrier: current.carrier || null,
    service: current.service || null,
    service_token: current.service_token || null,
    label_file_type: current.label_file_type || null,
    label_url: labelUrl,
    label_url_expires_at: labelUrl ? labelUrlExpiresAt(labelUrl) : null,
    label_url_expired: labelUrl ? labelUrlExpired(labelUrl, now) : false,
    actual_label_cost_cents: current.actual_label_cost_cents != null ? current.actual_label_cost_cents : null,
    currency: current.currency || null,
    idempotency_key: current.idempotency_key || null,
    purchase_attempt_id: current.purchase_attempt_id || null,
    error: current.error || null,
    error_code: current.error_code || null,
    audit: Array.isArray(current.audit) ? current.audit : [],
    updated_at: current.updated_at || null,
  };
}

function shippingSummary(reservation) {
  const current = reservation && reservation.shipping && reservation.shipping.current;
  if (!current) {
    return {
      status: null,
      customerShippingCents: customerShippingCents(reservation),
      actualLabelCostCents: null,
      trackingNumber: null,
      mode: null,
    };
  }
  return {
    status: current.status || null,
    customerShippingCents: customerShippingCents(reservation),
    actualLabelCostCents: current.actual_label_cost_cents != null ? current.actual_label_cost_cents : null,
    trackingNumber: current.tracking_number || null,
    mode: current.mode || null,
    carrier: current.carrier || null,
    service: current.service || null,
  };
}

module.exports = { shippingView, shippingSummary, customerShippingCents, publicRate };
