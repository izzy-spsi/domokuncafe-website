/**
 * Shippo label_url values are signed and expire. The Expires query param is a
 * Unix timestamp in seconds. GET /transactions (list) may still return the
 * original expired URL; a fresh URL comes from GET /transactions/{id}.
 */

function labelUrlExpiresAt(labelUrl) {
  if (!labelUrl) return null;
  try {
    const url = new URL(String(labelUrl));
    const expires = url.searchParams.get('Expires') || url.searchParams.get('expires');
    if (!expires) return null;
    const seconds = Number(expires);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return seconds * 1000;
  } catch (error) {
    return null;
  }
}

function labelUrlExpired(labelUrl, now) {
  const expiresAt = labelUrlExpiresAt(labelUrl);
  if (expiresAt == null) return false;
  return expiresAt <= (now || Date.now());
}

function transactionOlderThanOneYear(objectCreated, now) {
  if (!objectCreated) return false;
  const created = Date.parse(objectCreated);
  if (Number.isNaN(created)) return false;
  return (now || Date.now()) - created > 365 * 24 * 60 * 60 * 1000;
}

module.exports = { labelUrlExpiresAt, labelUrlExpired, transactionOlderThanOneYear };
