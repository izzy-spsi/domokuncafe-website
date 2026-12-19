/**
 * Shippo HTTP adapter. All calls stay on the shop server.
 *
 * POST /transactions does not accept an Idempotency-Key header. Callers persist
 * a purchase attempt id first and pass it in metadata (max 100 characters).
 */

const SHIPPO_BASE = 'https://api.goshippo.com';
const SHIPPO_VERSION = '2018-02-08';

function redact(text, token) {
  let out = String(text || '');
  if (token) out = out.split(token).join('[redacted]');
  out = out.replace(/ShippoToken\s+\S+/gi, 'ShippoToken [redacted]');
  out = out.replace(/shippo_(?:test|live)_[A-Za-z0-9]+/g, '[redacted]');
  return out;
}

function shippoError(status, message, extra) {
  const error = new Error(message);
  error.status = status;
  error.public = true;
  if (extra) Object.assign(error, extra);
  return error;
}

function createShippoProvider(options = {}) {
  const token = String(options.token || '');
  const fetchImpl = options.fetch || globalThis.fetch;
  const timeoutMs = options.timeoutMs || 20000;
  const baseUrl = String(options.baseUrl || SHIPPO_BASE).replace(/\/$/, '');

  function headers() {
    return {
      Authorization: 'ShippoToken ' + token,
      'Content-Type': 'application/json',
      'Shippo-API-Version': SHIPPO_VERSION,
    };
  }

  async function request(method, path, body) {
    if (!token) {
      throw shippoError(503, 'Shipping labels are not configured. Set SHIPPO_API_TOKEN on the shop server.', { config: true });
    }
    if (typeof fetchImpl !== 'function') {
      throw shippoError(503, 'Shipping HTTP client is not available on this shop server.', { config: true });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(baseUrl + path, {
        method,
        headers: headers(),
        body: body == null ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = error && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
      const wrapped = shippoError(
        aborted ? 504 : 502,
        aborted ? 'Shippo request timed out.' : 'Shippo request failed.',
        { uncertain: true, timeout: aborted, network: !aborted },
      );
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }

    const raw = await response.text();
    let json = null;
    if (raw) {
      try { json = JSON.parse(raw); } catch (error) { json = null; }
    }
    if (response.status >= 500) {
      throw shippoError(502, 'Shippo returned a server error.', {
        uncertain: true,
        providerStatus: response.status,
      });
    }
    if (!response.ok) {
      const detail = json && (json.detail || json.error || json.message);
      const message = redact(
        typeof detail === 'string' && detail ? detail : 'Shippo rejected the request.',
        token,
      );
      throw shippoError(response.status === 401 || response.status === 403 ? 502 : 400, message, {
        providerStatus: response.status,
        providerBody: json,
      });
    }
    return json;
  }

  return {
    name: 'shippo',
    mode: options.mode || null,

    async validateAddress(address) {
      return request('POST', '/addresses/', address);
    },

    async createShipment({ addressFrom, addressTo, parcel, metadata }) {
      return request('POST', '/shipments/', {
        address_from: addressFrom,
        address_to: addressTo,
        parcels: [parcel],
        async: false,
        metadata: metadata ? String(metadata).slice(0, 100) : undefined,
      });
    },

    async purchaseLabel({ rateId, metadata, labelFileType }) {
      return request('POST', '/transactions/', {
        rate: rateId,
        async: false,
        label_file_type: labelFileType || 'PDF_4x6',
        metadata: metadata ? String(metadata).slice(0, 100) : undefined,
      });
    },

    async getTransaction(transactionId) {
      return request('GET', '/transactions/' + encodeURIComponent(transactionId));
    },

    async listTransactionsByRate(rateId) {
      const json = await request('GET', '/transactions/?rate=' + encodeURIComponent(rateId));
      if (Array.isArray(json)) return json;
      if (json && Array.isArray(json.results)) return json.results;
      return [];
    },

    async createRefund(transactionId) {
      return request('POST', '/refunds/', {
        transaction: transactionId,
        async: false,
      });
    },

    async getRefund(refundId) {
      return request('GET', '/refunds/' + encodeURIComponent(refundId));
    },
  };
}

module.exports = { createShippoProvider, SHIPPO_BASE, SHIPPO_VERSION, redact };
