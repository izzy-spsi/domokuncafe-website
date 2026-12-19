/** Convert a Shippo decimal amount string (or number) to integer cents. */
function amountToCents(amount) {
  if (amount == null || amount === '') return null;
  const n = typeof amount === 'number' ? amount : Number(String(amount).trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

function centsToAmount(cents) {
  if (!Number.isInteger(cents) || cents < 0) return null;
  return (cents / 100).toFixed(2);
}

module.exports = { amountToCents, centsToAmount };
