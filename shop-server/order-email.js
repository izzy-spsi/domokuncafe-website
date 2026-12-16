/**
 * Order confirmation for the buyer, and a new-order alert for the cafe.
 * Rendering is pure. Sending goes through Resend when RESEND_API_KEY is set.
 * The key stays in the environment. Never log it.
 */

const { PRICE_CENTS } = require('./catalog');

const CONTACT_EMAIL = 'info@domokuncafe.com';
const CONTACT_PHONE = '415-360-3666';
const PICKUP_ADDRESS = '8340 La Palma Ave, Unit R, Buena Park, CA 90620';
const PICKUP_PLACE = 'Domo Cafe, ' + PICKUP_ADDRESS;
const SET_NAMES = {
  'pink-classic': 'Pink Classic',
  'white-chef': 'White Chef',
};

function money(cents) {
  const n = Number.isFinite(cents) ? cents : 0;
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return sign + '$' + (abs / 100).toFixed(2);
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function itemLines(reservation) {
  return (reservation.items || []).map((item) => {
    const qty = item.qty;
    return {
      name: (SET_NAMES[item.variantId] || 'Keycap keychain') + ' keycap keychain set',
      qty,
      unit: PRICE_CENTS,
      amount: PRICE_CENTS * qty,
    };
  });
}

function isPickup(reservation) {
  return reservation.location === 'cafe';
}

function shippingCents(reservation) {
  const order = reservation.order || {};
  if (typeof order.amountShipping === 'number') return order.amountShipping;
  if (isPickup(reservation)) return 0;
  const qty = (reservation.items || []).reduce((sum, item) => sum + item.qty, 0);
  return qty >= 2 ? 0 : 495;
}

function shippingLabel(reservation) {
  if (isPickup(reservation)) return 'Free cafe pickup';
  const cents = shippingCents(reservation);
  if (cents === 0) return 'USPS Ground Advantage, free on 2 to 5 sets. Up to 5 sets per shipped order';
  return 'USPS Ground Advantage. Up to 5 sets per shipped order';
}

function addressLines(address) {
  if (!address) return [];
  const cityLine = [address.city, address.state].filter(Boolean).join(', ');
  const cityPostal = [cityLine, address.postalCode].filter(Boolean).join(' ');
  return [address.name, address.line1, address.line2, cityPostal, address.country].filter(Boolean);
}

function totals(reservation) {
  const order = reservation.order || {};
  const lines = itemLines(reservation);
  const subtotal = typeof order.amountSubtotal === 'number'
    ? order.amountSubtotal
    : lines.reduce((sum, line) => sum + line.amount, 0);
  const shipping = shippingCents(reservation);
  const tax = typeof order.amountTax === 'number' ? order.amountTax : 0;
  const total = typeof order.amountTotal === 'number' ? order.amountTotal : subtotal + shipping + tax;
  return { lines, subtotal, shipping, tax, total };
}

function fulfillmentBlock(reservation) {
  if (isPickup(reservation)) {
    return {
      title: 'Cafe pickup',
      lines: [
        'Pick up at ' + PICKUP_PLACE + '.',
        'Questions: ' + CONTACT_EMAIL + ' or ' + CONTACT_PHONE + '.',
      ],
    };
  }
  const address = addressLines((reservation.order || {}).shippingAddress);
  return {
    title: 'Ship to',
    lines: address.length ? address : ['Shipping address collected at checkout.'],
  };
}

/** Overlay the Checkout Session onto a reservation so the email does not depend on a stored snapshot. */
function reservationWithSession(reservation, session) {
  if (!session) return reservation;
  const customer = session.customer_details || {};
  const shipping = (session.collected_information && session.collected_information.shipping_details)
    || session.shipping_details
    || null;
  const address = shipping && shipping.address ? shipping.address : null;
  const totals = session.total_details || {};
  const stored = reservation.order || {};
  return Object.assign({}, reservation, {
    order: {
      email: customer.email || session.customer_email || stored.email || '',
      phone: customer.phone || stored.phone || '',
      customerName: customer.name || (shipping && shipping.name) || stored.customerName || '',
      shippingAddress: address ? {
        name: shipping.name || '',
        line1: address.line1 || '',
        line2: address.line2 || '',
        city: address.city || '',
        state: address.state || '',
        postalCode: address.postal_code || '',
        country: address.country || '',
      } : stored.shippingAddress || null,
      amountSubtotal: session.amount_subtotal || stored.amountSubtotal || 0,
      amountShipping: typeof totals.amount_shipping === 'number' ? totals.amount_shipping : (stored.amountShipping || 0),
      amountTax: typeof totals.amount_tax === 'number' ? totals.amount_tax : (stored.amountTax || 0),
      amountTotal: session.amount_total || stored.amountTotal || 0,
    },
  });
}

function buildOrderMessages(reservation, options) {
  const opts = options || {};
  const order = reservation.order || {};
  const numbers = totals(reservation);
  const where = fulfillmentBlock(reservation);
  const orderNumber = reservation.id;
  const customerEmail = order.email || '';
  const alertTo = opts.alertTo || 'managers@domokuncafe.com';
  const adminUrl = opts.adminUrl || '';

  const textItems = numbers.lines.map((line) => {
    return line.name + ' × ' + line.qty + ' at ' + money(line.unit) + ' — ' + money(line.amount);
  });
  const text = [
    'Domo Cafe',
    '',
    'Order ' + orderNumber,
    '',
    textItems.join('\n'),
    '',
    'Shipping: ' + shippingLabel(reservation) + ' — ' + money(numbers.shipping),
    'Tax: ' + money(numbers.tax),
    'Total: ' + money(numbers.total),
    '',
    where.title,
    where.lines.join('\n'),
    '',
    'Domo Cafe',
    PICKUP_ADDRESS,
    CONTACT_EMAIL,
    CONTACT_PHONE,
  ].join('\n');

  const rows = numbers.lines.map((line) => {
    return '<tr>'
      + '<td style="padding:8px 0;border-bottom:1px solid #f0e6dc;">' + escapeHtml(line.name) + '</td>'
      + '<td style="padding:8px 0;border-bottom:1px solid #f0e6dc;text-align:center;">' + line.qty + '</td>'
      + '<td style="padding:8px 0;border-bottom:1px solid #f0e6dc;text-align:right;">' + money(line.unit) + '</td>'
      + '<td style="padding:8px 0;border-bottom:1px solid #f0e6dc;text-align:right;">' + money(line.amount) + '</td>'
      + '</tr>';
  }).join('');

  const html = '<!doctype html><html><body style="margin:0;background:#FDF6EE;color:#4A250D;font-family:Georgia,Times,serif;">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FDF6EE;"><tr><td align="center" style="padding:28px 12px;">'
    + '<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;">'
    + '<tr><td style="background:#4A250D;color:#FFD98B;padding:18px 28px;font-size:22px;">Domo Cafe</td></tr>'
    + '<tr><td style="padding:28px;font-size:16px;line-height:1.5;">'
    + '<p style="margin:0 0 8px;">Thank you for your order.</p>'
    + '<p style="margin:0 0 20px;">Order <strong>' + escapeHtml(orderNumber) + '</strong></p>'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:15px;">'
    + '<tr><td style="padding-bottom:6px;color:#694d3b;">Item</td><td style="text-align:center;color:#694d3b;">Qty</td><td style="text-align:right;color:#694d3b;">Each</td><td style="text-align:right;color:#694d3b;">Amount</td></tr>'
    + rows
    + '</table>'
    + '<p style="margin:18px 0 4px;">' + escapeHtml(shippingLabel(reservation)) + ': <strong>' + money(numbers.shipping) + '</strong></p>'
    + '<p style="margin:0 0 4px;">Tax: <strong>' + money(numbers.tax) + '</strong></p>'
    + '<p style="margin:0 0 20px;">Total: <strong>' + money(numbers.total) + '</strong></p>'
    + '<p style="margin:0 0 4px;"><strong>' + escapeHtml(where.title) + '</strong></p>'
    + '<p style="margin:0 0 20px;">' + where.lines.map(escapeHtml).join('<br>') + '</p>'
    + '<p style="margin:0;color:#694d3b;font-size:14px;">Domo Cafe<br>' + escapeHtml(PICKUP_ADDRESS) + '<br>'
    + escapeHtml(CONTACT_EMAIL) + ' · ' + escapeHtml(CONTACT_PHONE) + '</p>'
    + '</td></tr></table></td></tr></table></body></html>';

  const customer = customerEmail ? {
    to: customerEmail,
    subject: 'Your Domo Cafe order ' + orderNumber,
    html,
    text,
  } : null;

  const alertLines = [
    'New Domo Cafe order ' + orderNumber,
    '',
    'Customer: ' + (order.customerName || 'not collected'),
    'Email: ' + (customerEmail || 'not collected'),
    'Phone: ' + (order.phone || 'not collected'),
    '',
    text,
    '',
    adminUrl ? 'Packing slip: ' + adminUrl : '',
  ].filter((line) => line !== undefined);

  const alertHtml = html.replace(
    'Thank you for your order.',
    'New order from ' + escapeHtml(order.customerName || 'a guest') + '.<br>'
      + escapeHtml(customerEmail || 'Email not collected') + '<br>'
      + escapeHtml(order.phone || 'Phone not collected')
      + (adminUrl ? '<br><a href="' + escapeHtml(adminUrl) + '">Open the packing slip</a>' : '')
  );

  const alert = {
    to: alertTo,
    subject: 'New Domo Cafe order ' + orderNumber,
    html: alertHtml,
    text: alertLines.join('\n'),
  };

  return { customer, alert };
}

async function sendViaResend(payload) {
  const apiKey = payload.apiKey || '';
  if (!apiKey) {
    console.error('Order email skipped: RESEND_API_KEY is not set.');
    return { skipped: true };
  }
  const from = payload.from;
  const fetchImpl = payload.fetchImpl || fetch;
  const messages = [payload.customer, payload.alert].filter(Boolean);
  for (const message of messages) {
    const response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'domo-order-' + (payload.sessionId || 'order') + '-' + message.to,
      },
      body: JSON.stringify({
        from,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
      }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error('Resend ' + response.status + ' ' + body.slice(0, 180));
    }
  }
  return { sent: messages.length };
}

module.exports = {
  buildOrderMessages,
  reservationWithSession,
  sendViaResend,
  money,
  PICKUP_PLACE,
  CONTACT_EMAIL,
  CONTACT_PHONE,
};
