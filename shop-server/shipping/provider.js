/**
 * Shipping provider factory. Back-office workflows talk to this interface so
 * EasyPost (or another carrier API) can replace Shippo later:
 *
 *   validateAddress(address)
 *   createShipment({ addressFrom, addressTo, parcel, metadata })
 *   purchaseLabel({ rateId, metadata, labelFileType })
 *   getTransaction(id)
 *   listTransactionsByRate(rateId)
 *   createRefund(transactionId)
 *   getRefund(id)
 */

const { createShippoProvider } = require('./shippo');

function createShippingProvider(config, options = {}) {
  if (options.provider) return options.provider;
  const name = (config && config.provider) || 'shippo';
  if (name !== 'shippo') {
    const error = new Error('Unknown shipping provider. This shop server implements shippo.');
    error.status = 503;
    error.public = true;
    throw error;
  }
  return createShippoProvider({
    token: config && config.token,
    mode: config && config.mode,
    timeoutMs: config && config.timeoutMs,
    fetch: options.fetch,
    baseUrl: options.baseUrl,
  });
}

module.exports = { createShippingProvider };
