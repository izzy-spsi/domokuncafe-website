/**
 * Staff postage rate policy. UPS quotes stay visible so staff can compare
 * prices, but UPS labels cannot be purchased until that is turned back on.
 */

const UPS_DISABLED_REASON = 'UPS disabled for now';

function isUpsRate(rate) {
  return String((rate && rate.provider) || '').trim().toUpperCase() === 'UPS';
}

function ratePurchasePolicy(rate) {
  if (isUpsRate(rate)) {
    return { purchasable: false, disabledReason: UPS_DISABLED_REASON };
  }
  return { purchasable: true, disabledReason: null };
}

function withPurchasePolicy(rate) {
  if (!rate) return rate;
  return Object.assign({}, rate, ratePurchasePolicy(rate));
}

function rateIsPurchasable(rate) {
  return ratePurchasePolicy(rate).purchasable === true;
}

module.exports = {
  UPS_DISABLED_REASON,
  isUpsRate,
  ratePurchasePolicy,
  withPurchasePolicy,
  rateIsPurchasable,
};
