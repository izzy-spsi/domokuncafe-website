function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function fromOrderAddress(order) {
  const address = (order && order.shippingAddress) || {};
  return {
    name: clean(address.name) || clean(order && order.customerName),
    street1: clean(address.line1),
    street2: clean(address.line2),
    city: clean(address.city),
    state: clean(address.state),
    zip: clean(address.postalCode),
    country: clean(address.country) || 'US',
    phone: clean(order && order.phone),
    email: clean(order && order.email),
  };
}

function fromBody(body) {
  if (!body || typeof body !== 'object') return null;
  const src = body.address || body;
  if (!src || typeof src !== 'object') return null;
  const hasAny = ['name', 'street1', 'line1', 'city', 'state', 'zip', 'postalCode'].some((key) => src[key]);
  if (!hasAny) return null;
  return {
    name: clean(src.name),
    street1: clean(src.street1 || src.line1),
    street2: clean(src.street2 || src.line2),
    city: clean(src.city),
    state: clean(src.state),
    zip: clean(src.zip || src.postalCode),
    country: clean(src.country) || 'US',
    phone: clean(src.phone),
    email: clean(src.email),
  };
}

function addressComplete(address) {
  return Boolean(
    address
    && clean(address.name)
    && clean(address.street1)
    && clean(address.city)
    && clean(address.state)
    && clean(address.zip)
    && clean(address.country),
  );
}

function toShippoAddress(address) {
  const payload = {
    name: clean(address.name),
    street1: clean(address.street1),
    city: clean(address.city),
    state: clean(address.state),
    zip: clean(address.zip),
    country: clean(address.country) || 'US',
    validate: true,
  };
  if (clean(address.street2)) payload.street2 = clean(address.street2);
  if (clean(address.phone)) payload.phone = clean(address.phone);
  if (clean(address.email)) payload.email = clean(address.email);
  return payload;
}

function fromShippoAddress(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    name: clean(raw.name),
    street1: clean(raw.street1),
    street2: clean(raw.street2),
    city: clean(raw.city),
    state: clean(raw.state),
    zip: clean(raw.zip),
    country: clean(raw.country) || 'US',
    phone: clean(raw.phone),
    email: clean(raw.email),
  };
}

function validationMessages(raw) {
  const results = raw && raw.validation_results;
  const messages = results && Array.isArray(results.messages) ? results.messages : [];
  return messages.map((item) => ({
    source: clean(item && item.source),
    code: clean(item && item.code),
    type: clean(item && item.type),
    text: clean(item && item.text),
  })).filter((item) => item.text || item.code);
}

function addressChanged(a, b) {
  if (!a || !b) return true;
  return ['name', 'street1', 'street2', 'city', 'state', 'zip', 'country']
    .some((key) => clean(a[key]).toLowerCase() !== clean(b[key]).toLowerCase());
}

module.exports = {
  clean,
  fromOrderAddress,
  fromBody,
  addressComplete,
  toShippoAddress,
  fromShippoAddress,
  validationMessages,
  addressChanged,
};
