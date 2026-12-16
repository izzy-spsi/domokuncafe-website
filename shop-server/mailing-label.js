/**
 * Printable address label for a shipped merch order.
 *
 * This is the ship-to address and the cafe return address. It does not buy
 * postage, call a carrier, or create a tracking number. Staff buy USPS
 * Ground Advantage postage when they pack, then type the tracking number
 * in staff admin.
 *
 * Cafe pickup orders are refused. The return address is the cafe, written
 * "Domo Cafe" and "Unit R".
 */

const { PICKUP_ADDRESS } = require('./catalog');

const FROM_NAME = 'Domo Cafe';
const FROM_STREET = '8340 La Palma Ave, Unit R';
const FROM_CITY = 'Buena Park, CA 90620';

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function orderReference(id) {
  return String(id || '').replace(/^res_/, '').slice(0, 8).toUpperCase();
}

function shipToLines(order) {
  const address = (order && order.shippingAddress) || {};
  const name = clean(address.name) || clean(order && order.customerName);
  const cityLine = [clean(address.city), clean(address.state)].filter(Boolean).join(', ');
  const cityPostal = [cityLine, clean(address.postalCode)].filter(Boolean).join(' ');
  const country = clean(address.country);
  const countryLine = country && country !== 'US' ? country : '';
  return [name, clean(address.line1), clean(address.line2), cityPostal, countryLine].filter(Boolean);
}

function refuse(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/**
 * @param {object} order Admin order view (fulfillmentType, shippingAddress, id).
 * @returns {object} Label fields for the staff print view.
 */
function mailingLabelForOrder(order) {
  if (!order || !order.id) throw refuse(404, 'Order not found.');
  if (order.fulfillmentType === 'pickup') {
    throw refuse(400, 'Cafe pickup orders stay at the counter. They do not get a mailing label.');
  }
  if (order.fulfillmentType !== 'ship') throw refuse(400, 'This order is not a ship order.');

  const address = order.shippingAddress || {};
  const hasName = Boolean(clean(address.name) || clean(order.customerName));
  if (!hasName || !clean(address.line1) || !clean(address.city) || !clean(address.state) || !clean(address.postalCode)) {
    throw refuse(400, 'This order has no complete ship-to address.');
  }

  const fromLines = [FROM_NAME, FROM_STREET, FROM_CITY];
  const returnAddress = fromLines.slice(1).join(', ');
  if (returnAddress !== PICKUP_ADDRESS || fromLines.some((line) => line.includes('Ste R'))) {
    throw refuse(500, 'Return address is not the Domo Cafe Unit R address.');
  }

  const toLines = shipToLines(order);
  return {
    kind: 'address-label',
    orderId: order.id,
    reference: orderReference(order.id),
    postagePurchased: false,
    carrier: 'USPS',
    service: 'USPS Ground Advantage',
    from: { name: FROM_NAME, lines: fromLines },
    to: { name: toLines[0] || '', lines: toLines },
    note: 'Address label only. Postage is not included. Buy postage when you pack, then enter the tracking number in staff admin.',
  };
}

module.exports = { mailingLabelForOrder, orderReference, shipToLines };
