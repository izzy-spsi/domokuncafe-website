/**
 * Back-office shipping-label workflow. Customer-paid shipping on the Stripe
 * order is never overwritten by the carrier label cost.
 *
 * Purchase idempotency is enforced here: persist an attempt id, lock the
 * shipment, and reconcile with the provider before any retry.
 */

const crypto = require('crypto');
const { amountToCents } = require('./money');
const {
  fromOrderAddress,
  fromBody,
  addressComplete,
  toShippoAddress,
  fromShippoAddress,
  validationMessages,
} = require('./addresses');
const { parseParcel } = require('./parcel');
const { presetForQty, publicShippingConfig, formatOz } = require('./config');
const { parcelWeightOz } = require('../catalog-store');
const { shippingView } = require('./view');
const { labelUrlExpired, transactionOlderThanOneYear } = require('./label-url');
const { redact } = require('./shippo');
const { withPurchasePolicy, rateIsPurchasable, UPS_DISABLED_REASON } = require('./rates');

const ACTIVE_PAID = new Set(['purchased', 'refund_queued']);
const BLOCK_NEW_QUOTE = new Set(['purchasing', 'uncertain', 'purchased', 'refund_queued']);
const PENDING_TX = new Set(['SUCCESS', 'QUEUED', 'WAITING']);

function httpError(status, message, extra) {
  const error = new Error(message);
  error.status = status;
  error.public = true;
  if (extra) Object.assign(error, extra);
  return error;
}

function nowFn(options) {
  return typeof options.now === 'function' ? options.now : () => Date.now();
}

function audit(current, status, detail, by) {
  current.audit = (current.audit || []).concat([{
    at: current.updated_at,
    status,
    detail: detail ? String(detail).slice(0, 240) : undefined,
    by: by || undefined,
  }]).slice(-40);
}

function emptyCurrent(config, now) {
  return {
    provider: config.provider || 'shippo',
    mode: config.mode,
    status: null,
    audit: [],
    updated_at: now,
  };
}

function rateFromShippo(rate, quotedAt, expiresAt) {
  const level = (rate && rate.servicelevel) || {};
  return {
    object_id: rate.object_id,
    provider: rate.provider || '',
    service: level.name || rate.servicelevel_name || '',
    service_token: level.token || rate.servicelevel_token || '',
    estimated_days: rate.estimated_days == null ? null : rate.estimated_days,
    duration_terms: rate.duration_terms || '',
    amount_cents: amountToCents(rate.amount),
    currency: String(rate.currency || 'USD').toUpperCase(),
    quoted_at: quotedAt,
    expires_at: expiresAt,
    shipment: rate.shipment || null,
  };
}

function quotedRateFromShippo(rate, quotedAt, expiresAt) {
  return withPurchasePolicy(rateFromShippo(rate, quotedAt, expiresAt));
}

function transactionRateId(transaction) {
  if (!transaction) return null;
  if (typeof transaction.rate === 'string') return transaction.rate;
  if (transaction.rate && transaction.rate.object_id) return transaction.rate.object_id;
  return null;
}

function messagesText(messages) {
  if (!Array.isArray(messages) || !messages.length) return '';
  return messages.map((item) => item && (item.text || item.code)).filter(Boolean).join(' ');
}

function fundingFailure(text) {
  return /insufficient|funding|payment|billing|credit card|balance|declined/i.test(String(text || ''));
}

function rateExpiredMessage(text) {
  return /expir|stale|too old|no longer valid/i.test(String(text || ''));
}

function createShippingService({ inventory, config, provider, catalog, options = {} }) {
  const now = nowFn(options);

  function defaultParcelFor(reservation) {
    const qty = (reservation.items || []).reduce((sum, item) => sum + item.qty, 0);
    const preset = presetForQty(qty);
    if (!catalog) return preset;
    return Object.assign({}, preset, { weight: formatOz(parcelWeightOz(reservation.items, catalog)) });
  }
  const inFlight = new Map();

  function configuredOrThrow() {
    if (!config.configured) {
      throw httpError(503, 'Shipping labels are not configured. Set SHIPPO_API_TOKEN on the shop server.');
    }
    if (!config.mode) {
      throw httpError(503, 'SHIPPO_API_TOKEN must start with shippo_test_ or shippo_live_.');
    }
  }

  function shipOrder(reservationId) {
    const reservation = inventory.get(reservationId);
    if (!reservation || reservation.status !== 'fulfilled') throw httpError(404, 'Order not found.');
    if (reservation.location === 'cafe') throw httpError(400, 'Cafe pickup orders stay at the counter. They do not get a shipping label.');
    return reservation;
  }

  function currentOf(reservation) {
    return reservation.shipping && reservation.shipping.current ? reservation.shipping.current : null;
  }

  async function save(reservationId, mutator) {
    return inventory.updateShipping(reservationId, mutator);
  }

  function destinationFor(reservation, body) {
    const override = fromBody(body);
    if (override) return override;
    const stored = currentOf(reservation);
    if (stored && stored.address_to && addressComplete(stored.address_to) && body && body.useStoredDestination) {
      return stored.address_to;
    }
    return fromOrderAddress(reservation.order || {});
  }

  async function validateOne(address, role) {
    if (!addressComplete(address)) {
      throw httpError(400, role === 'origin'
        ? 'The origin address is incomplete. Set the SHIPPO_FROM_* address on the shop server.'
        : 'This order has no complete ship-to address. Correct the destination and validate again.');
    }
    const raw = await provider.validateAddress(toShippoAddress(address));
    const normalized = fromShippoAddress(raw);
    const messages = validationMessages(raw);
    const valid = Boolean(raw && raw.validation_results && raw.validation_results.is_valid) && raw.is_complete !== false;
    return {
      valid,
      complete: raw ? raw.is_complete !== false : false,
      providerId: raw && raw.object_id,
      original: address,
      normalized,
      messages,
      rawValid: raw && raw.validation_results ? raw.validation_results.is_valid : null,
    };
  }

  function publicValidation(result) {
    return {
      valid: result.valid,
      complete: result.complete,
      providerId: result.providerId,
      original: result.original,
      normalized: result.normalized,
      messages: result.messages,
    };
  }

  async function validateAddresses(reservationId, body, actor) {
    configuredOrThrow();
    const reservation = shipOrder(reservationId);
    const current = currentOf(reservation);
    if (current && BLOCK_NEW_QUOTE.has(current.status) && current.status !== 'quoted') {
      // Address can still be inspected, but a purchased label keeps its stored addresses.
    }
    const destination = destinationFor(reservation, body);
    const originResult = await validateOne(config.origin, 'origin');
    const destResult = await validateOne(destination, 'destination');
    const at = now();
    await save(reservationId, (shipping) => {
      const next = shipping.current && !BLOCK_NEW_QUOTE.has(shipping.current.status)
        ? shipping.current
        : (shipping.current || emptyCurrent(config, at));
      if (shipping.current && BLOCK_NEW_QUOTE.has(shipping.current.status)) {
        shipping.current.address_from_validation = publicValidation(originResult);
        shipping.current.address_to_validation = publicValidation(destResult);
        shipping.current.updated_at = at;
        audit(shipping.current, shipping.current.status, 'address validation refreshed', actor);
        return shipping;
      }
      next.provider = config.provider;
      next.mode = config.mode;
      next.address_from = originResult.valid ? originResult.normalized : originResult.original;
      next.address_to = destResult.valid ? destResult.normalized : destResult.original;
      next.address_from_id = originResult.providerId;
      next.address_to_id = destResult.providerId;
      next.address_from_validation = publicValidation(originResult);
      next.address_to_validation = publicValidation(destResult);
      next.updated_at = at;
      if (!next.status || next.status === 'failed' || next.status === 'refunded') next.status = next.status;
      audit(next, next.status || 'validated', destResult.valid && originResult.valid ? 'addresses valid' : 'address validation failed', actor);
      shipping.current = next;
      return shipping;
    });
    const view = shippingView(inventory.get(reservationId), at);
    if (!originResult.valid || !destResult.valid) {
      const error = httpError(400, 'Address validation failed. Correct the address and validate again before buying a label.');
      error.payload = Object.assign(view, {
        origin: publicValidation(originResult),
        destination: publicValidation(destResult),
      });
      throw error;
    }
    return Object.assign(view, {
      origin: publicValidation(originResult),
      destination: publicValidation(destResult),
    });
  }

  async function quote(reservationId, body, actor) {
    configuredOrThrow();
    const reservation = shipOrder(reservationId);
    const current = currentOf(reservation);
    if (current && BLOCK_NEW_QUOTE.has(current.status)) {
      throw httpError(409, current.status === 'purchased' || current.status === 'refund_queued'
        ? 'This order already has an active paid label. Void or refund it before quoting a replacement.'
        : 'A label purchase is in progress or uncertain. Reconcile it before quoting again.');
    }
    const qty = (reservation.items || []).reduce((sum, item) => sum + item.qty, 0);
    const savedParcel = reservation.fulfillment && reservation.fulfillment.package && reservation.fulfillment.package.parcel;
    const parcel = parseParcel(body && body.parcel, savedParcel || defaultParcelFor(reservation));
    const destination = destinationFor(reservation, body);
    const originResult = await validateOne(config.origin, 'origin');
    const destResult = await validateOne(destination, 'destination');
    if (!originResult.valid || !destResult.valid) {
      const at = now();
      await save(reservationId, (shipping) => {
        const next = emptyCurrent(config, at);
        next.status = 'failed';
        next.error = 'Address validation failed.';
        next.error_code = 'invalid_address';
        next.address_from_validation = publicValidation(originResult);
        next.address_to_validation = publicValidation(destResult);
        next.address_from = originResult.original;
        next.address_to = destResult.original;
        audit(next, 'failed', 'invalid address', actor);
        if (shipping.current && (shipping.current.status === 'refunded' || shipping.current.status === 'failed')) {
          shipping.history = (shipping.history || []).concat([shipping.current]);
        }
        shipping.current = next;
        return shipping;
      });
      const error = httpError(400, 'Address validation failed. Correct the address and validate again before rating.');
      error.payload = Object.assign(shippingView(inventory.get(reservationId), now()), {
        origin: publicValidation(originResult),
        destination: publicValidation(destResult),
      });
      throw error;
    }

    const shipment = await provider.createShipment({
      addressFrom: Object.assign(toShippoAddress(originResult.normalized), { validate: false }),
      addressTo: Object.assign(toShippoAddress(destResult.normalized), { validate: false }),
      parcel,
      metadata: String(reservationId).slice(0, 100),
    });
    const quotedAt = now();
    const expiresAt = quotedAt + config.rateTtlMs;
    const rates = (shipment && Array.isArray(shipment.rates) ? shipment.rates : [])
      .map((rate) => quotedRateFromShippo(rate, quotedAt, expiresAt))
      .filter((rate) => rate.object_id && rate.amount_cents != null);
    if (!rates.length) {
      throw httpError(502, 'Shippo returned no rates for this parcel. Check carrier accounts and try again.');
    }
    await save(reservationId, (shipping) => {
      if (shipping.current && BLOCK_NEW_QUOTE.has(shipping.current.status)) {
        throw httpError(409, 'A label purchase is in progress or already paid. Reconcile or void it before quoting again.');
      }
      if (shipping.current && (shipping.current.status === 'refunded' || shipping.current.shipment_id)) {
        shipping.history = (shipping.history || []).concat([shipping.current]).slice(-20);
      }
      const next = emptyCurrent(config, quotedAt);
      next.status = 'quoted';
      next.address_from = originResult.normalized;
      next.address_to = destResult.normalized;
      next.address_from_id = originResult.providerId || (shipment.address_from && shipment.address_from.object_id) || null;
      next.address_to_id = destResult.providerId || (shipment.address_to && shipment.address_to.object_id) || null;
      next.address_from_validation = publicValidation(originResult);
      next.address_to_validation = publicValidation(destResult);
      next.parcel = parcel;
      next.shipment_id = shipment.object_id;
      next.rates = rates;
      next.quoted_at = quotedAt;
      next.rate_expires_at = expiresAt;
      audit(next, 'quoted', rates.length + ' rates', actor);
      shipping.current = next;
      return shipping;
    });
    return shippingView(inventory.get(reservationId), quotedAt);
  }

  function selectedRate(current, rateId) {
    if (!rateId) throw httpError(400, 'Select a rate before buying a label.');
    const rates = (current && current.rates) || [];
    const rate = rates.find((item) => item.object_id === rateId);
    if (!rate) throw httpError(400, 'That rate does not belong to the current shipment quote. Get rates again.');
    if (rate.shipment && current.shipment_id && rate.shipment !== current.shipment_id) {
      throw httpError(400, 'That rate does not belong to the current shipment quote. Get rates again.');
    }
    const expiresAt = rate.expires_at || current.rate_expires_at;
    if (expiresAt && expiresAt <= now()) {
      throw httpError(409, 'That rate has expired. Get rates again before buying a label.');
    }
    if (!rateIsPurchasable(rate)) {
      throw httpError(403, UPS_DISABLED_REASON + '. Choose a USPS rate.');
    }
    return rate;
  }

  function matchTransaction(transactions, current) {
    const key = current.idempotency_key;
    const rateId = current.rate_id;
    const storedId = current.transaction_id;
    const list = Array.isArray(transactions) ? transactions : [];
    const scored = list.filter((tx) => {
      if (!tx) return false;
      if (storedId && tx.object_id === storedId) return true;
      if (key && tx.metadata && String(tx.metadata) === key) return true;
      const txRate = transactionRateId(tx);
      return Boolean(rateId && txRate === rateId);
    });
    const paid = scored.find((tx) => tx.status === 'SUCCESS' || tx.status === 'REFUNDPENDING');
    if (paid) return paid;
    const pending = scored.find((tx) => tx.status === 'QUEUED' || tx.status === 'WAITING');
    if (pending) return pending;
    return scored[0] || null;
  }

  async function adoptTransaction(reservationId, current, transaction, actor, detail) {
    const rate = ((current.rates || []).find((item) => item.object_id === current.rate_id)) || {};
    const rateObj = transaction.rate && typeof transaction.rate === 'object' ? transaction.rate : {};
    const cost = amountToCents(rateObj.amount) != null ? amountToCents(rateObj.amount) : rate.amount_cents;
    const at = now();
    await save(reservationId, (shipping) => {
      const next = shipping.current;
      next.status = transaction.status === 'SUCCESS' ? 'purchased' : 'purchasing';
      next.transaction_id = transaction.object_id;
      next.tracking_number = transaction.tracking_number || next.tracking_number || null;
      next.tracking_url_provider = transaction.tracking_url_provider || next.tracking_url_provider || null;
      next.label_url = transaction.label_url || next.label_url || null;
      next.carrier = rateObj.provider || rate.provider || next.carrier;
      next.service = rateObj.servicelevel_name || rate.service || next.service;
      next.service_token = rateObj.servicelevel_token || rate.service_token || next.service_token;
      next.actual_label_cost_cents = cost;
      next.currency = String(rateObj.currency || rate.currency || 'USD').toUpperCase();
      next.transaction_created = transaction.object_created || next.transaction_created || null;
      next.label_file_type = transaction.label_file_type || next.label_file_type || config.labelFileType;
      next.error = null;
      next.error_code = null;
      next.updated_at = at;
      if (transaction.status === 'QUEUED' || transaction.status === 'WAITING') {
        next.status = 'uncertain';
      }
      audit(next, next.status, detail || ('adopted ' + transaction.status), actor);
      return shipping;
    });
    return inventory.get(reservationId);
  }

  async function reconcileUnlocked(reservationId, actor) {
    const reservation = shipOrder(reservationId);
    const current = currentOf(reservation);
    if (!current) throw httpError(409, 'This order has no shipping label attempt to reconcile.');
    if (current.status === 'purchased' && current.transaction_id) {
      return shippingView(reservation, now());
    }
    if (!current.rate_id && !current.transaction_id) {
      throw httpError(409, 'This order has no rate or transaction to reconcile.');
    }
    let found = null;
    if (current.transaction_id) {
      try {
        found = await provider.getTransaction(current.transaction_id);
      } catch (error) {
        if (!error.uncertain) throw error;
      }
    }
    if (!found && current.rate_id) {
      const listed = await provider.listTransactionsByRate(current.rate_id);
      found = matchTransaction(listed, current);
    }
    if (found && (found.status === 'SUCCESS' || found.status === 'REFUNDED' || found.status === 'REFUNDPENDING')) {
      if (found.status === 'REFUNDED') {
        await save(reservationId, (shipping) => {
          shipping.current.status = 'refunded';
          shipping.current.transaction_id = found.object_id;
          shipping.current.updated_at = now();
          audit(shipping.current, 'refunded', 'reconciled refunded transaction', actor);
          return shipping;
        });
        return shippingView(inventory.get(reservationId), now());
      }
      await adoptTransaction(reservationId, current, found, actor, 'reconciled existing paid label');
      return shippingView(inventory.get(reservationId), now());
    }
    if (found && (found.status === 'QUEUED' || found.status === 'WAITING')) {
      await adoptTransaction(reservationId, current, found, actor, 'reconciled pending transaction');
      const error = httpError(409, 'Shippo is still processing this label. Reconcile again in a moment. A second purchase was not started.');
      error.payload = shippingView(inventory.get(reservationId), now());
      throw error;
    }
    if (found && found.status === 'ERROR') {
      await save(reservationId, (shipping) => {
        shipping.current.status = 'failed';
        shipping.current.transaction_id = found.object_id;
        shipping.current.error = messagesText(found.messages) || 'Shippo could not purchase this label.';
        shipping.current.error_code = fundingFailure(shipping.current.error) ? 'funding' : 'carrier';
        shipping.current.updated_at = now();
        audit(shipping.current, 'failed', shipping.current.error, actor);
        return shipping;
      });
      const error = httpError(402, shippingView(inventory.get(reservationId), now()).shipment.error);
      error.payload = shippingView(inventory.get(reservationId), now());
      throw error;
    }
    await save(reservationId, (shipping) => {
      if (shipping.current.status === 'uncertain' || shipping.current.status === 'purchasing') {
        shipping.current.status = 'quoted';
        shipping.current.error = null;
        shipping.current.error_code = null;
        shipping.current.updated_at = now();
        audit(shipping.current, 'quoted', 'reconcile found no paid transaction', actor);
      }
      return shipping;
    });
    return Object.assign(shippingView(inventory.get(reservationId), now()), { reconciled: true, paidLabelFound: false });
  }

  async function purchase(reservationId, body, actor) {
    configuredOrThrow();
    if (inFlight.has(reservationId)) return inFlight.get(reservationId);
    const run = purchaseOnce(reservationId, body, actor).finally(() => {
      inFlight.delete(reservationId);
    });
    inFlight.set(reservationId, run);
    return run;
  }

  async function purchaseOnce(reservationId, body, actor) {
    const rateId = body && (body.rateId || body.rate_id);
    let reservation = shipOrder(reservationId);
    let current = currentOf(reservation);

    if (current && current.status === 'purchased' && current.transaction_id) {
      return shippingView(reservation, now());
    }
    if (current && (current.status === 'uncertain' || current.status === 'purchasing')) {
      const reconciled = await reconcileUnlocked(reservationId, actor);
      reservation = inventory.get(reservationId);
      current = currentOf(reservation);
      if (current && current.status === 'purchased') return shippingView(reservation, now());
      if (current && current.status === 'uncertain') return reconciled;
      if (current && current.status === 'failed') {
        throw httpError(402, current.error || 'The previous label purchase failed.');
      }
    }
    if (current && current.status === 'refund_queued') {
      throw httpError(409, 'A refund is still queued for the current label. Refresh the refund before buying a replacement.');
    }
    if (current && current.status === 'purchased') {
      throw httpError(409, 'This order already has an active paid label.');
    }

    reservation = shipOrder(reservationId);
    current = currentOf(reservation);
    if (!current || (current.status !== 'quoted' && current.status !== 'failed')) {
      throw httpError(409, 'Get live rates and select a rate before buying a label.');
    }
    if (current.address_to_validation && current.address_to_validation.valid === false) {
      throw httpError(400, 'The destination address is invalid. Correct it and validate again before buying a label.');
    }
    if (current.address_from_validation && current.address_from_validation.valid === false) {
      throw httpError(400, 'The origin address is invalid. Fix SHIPPO_FROM_* and validate again.');
    }
    const rate = selectedRate(current, rateId);
    const attemptId = crypto.randomBytes(8).toString('hex');
    const idempotencyKey = ('domo:' + reservationId + ':' + attemptId).slice(0, 100);

    const claimed = await inventory.claimShippingPurchase(reservationId, {
      rateId,
      idempotencyKey,
      purchaseAttemptId: attemptId,
      actor,
      now: now(),
    });
    if (claimed.alreadyPurchased) return shippingView(inventory.get(reservationId), now());
    if (claimed.busy) {
      if (inFlight.has(reservationId)) return inFlight.get(reservationId);
      const reconciled = await reconcileUnlocked(reservationId, actor);
      const latest = currentOf(inventory.get(reservationId));
      if (latest && latest.status === 'purchased') return shippingView(inventory.get(reservationId), now());
      return reconciled;
    }

    let transaction;
    try {
      transaction = await provider.purchaseLabel({
        rateId,
        metadata: idempotencyKey,
        labelFileType: (body && body.labelFileType) || config.labelFileType,
      });
    } catch (error) {
      if (error.uncertain) {
        await save(reservationId, (shipping) => {
          shipping.current.status = 'uncertain';
          shipping.current.error = 'The purchase result is unknown. Reconcile with Shippo before retrying.';
          shipping.current.error_code = error.timeout ? 'timeout' : 'uncertain';
          shipping.current.updated_at = now();
          audit(shipping.current, 'uncertain', shipping.current.error, actor);
          return shipping;
        });
        const wrapped = httpError(504, 'The purchase result is unknown. Reconcile with Shippo before retrying. A second label was not purchased.');
        wrapped.payload = shippingView(inventory.get(reservationId), now());
        throw wrapped;
      }
      const message = redact(error.message || 'Shippo could not purchase this label.', config.token);
      const expired = rateExpiredMessage(message);
      await save(reservationId, (shipping) => {
        shipping.current.status = expired ? 'quoted' : 'failed';
        shipping.current.error = expired ? 'That rate has expired. Get rates again before buying a label.' : message;
        shipping.current.error_code = expired ? 'rate_expired' : (fundingFailure(message) ? 'funding' : 'carrier');
        shipping.current.updated_at = now();
        audit(shipping.current, shipping.current.status, shipping.current.error, actor);
        return shipping;
      });
      throw httpError(expired ? 409 : (fundingFailure(message) ? 402 : (error.status || 502)), expired
        ? 'That rate has expired. Get rates again before buying a label.'
        : message);
    }

    if (!transaction || transaction.status === 'ERROR') {
      const message = messagesText(transaction && transaction.messages) || 'Shippo could not purchase this label.';
      await save(reservationId, (shipping) => {
        shipping.current.status = 'failed';
        shipping.current.transaction_id = transaction && transaction.object_id;
        shipping.current.error = message;
        shipping.current.error_code = fundingFailure(message) ? 'funding' : 'carrier';
        shipping.current.updated_at = now();
        audit(shipping.current, 'failed', message, actor);
        return shipping;
      });
      const error = httpError(fundingFailure(message) ? 402 : 502, fundingFailure(message)
        ? 'Shippo could not fund this label. Add postage funds, then retry. ' + message
        : message);
      error.payload = shippingView(inventory.get(reservationId), now());
      throw error;
    }

    if (transaction.status === 'QUEUED' || transaction.status === 'WAITING') {
      await adoptTransaction(reservationId, Object.assign({}, current, { rate_id: rateId }), transaction, actor, 'purchase pending');
      const error = httpError(409, 'Shippo is still processing this label. Reconcile before retrying. A second purchase was not started.');
      error.payload = shippingView(inventory.get(reservationId), now());
      throw error;
    }

    await adoptTransaction(reservationId, Object.assign({}, currentOf(inventory.get(reservationId)), { rate_id: rateId, rates: current.rates }), transaction, actor, 'purchased');
    // Keep customer-paid shipping untouched; only the shipment record stores label cost.
    const stored = inventory.get(reservationId);
    if (stored.order && stored.shipping && stored.shipping.current) {
      // amountShipping stays on the order snapshot.
    }
    void rate;
    return shippingView(stored, now());
  }

  async function reconcile(reservationId, actor) {
    configuredOrThrow();
    if (inFlight.has(reservationId)) return inFlight.get(reservationId);
    return reconcileUnlocked(reservationId, actor);
  }

  async function reprintLabel(reservationId, actor) {
    configuredOrThrow();
    const reservation = shipOrder(reservationId);
    const current = currentOf(reservation);
    if (!current || !current.transaction_id || (current.status !== 'purchased' && current.status !== 'refund_queued')) {
      throw httpError(409, 'This order has no purchased label to reprint.');
    }
    const view = (!current.label_url || labelUrlExpired(current.label_url, now()))
      ? await refreshLabel(reservationId, actor)
      : shippingView(reservation, now());
    await save(reservationId, (shipping) => {
      shipping.current.updated_at = now();
      audit(shipping.current, shipping.current.status, 'label reprinted without repurchase', actor);
      return shipping;
    });
    return Object.assign(shippingView(inventory.get(reservationId), now()), {
      reprinted: true,
      purchasedAgain: false,
      labelFileType: (currentOf(inventory.get(reservationId)) && currentOf(inventory.get(reservationId)).label_file_type) || config.labelFileType,
      print: {
        pageSize: '4x6',
        confirmInBrowser: true,
        helper: 'Your browser or AirPrint dialog will ask you to confirm the Rollo printer and 4×6 paper size. Printing is never silent.',
      },
      shipment: view.shipment,
    });
  }

  async function fetchLabelPdf(reservationId, actor, fetchImpl) {
    const reprinted = await reprintLabel(reservationId, actor);
    const url = reprinted.shipment && reprinted.shipment.label_url;
    if (!url) throw httpError(409, 'This order has no label file to print.');
    const getter = fetchImpl || options.fetchLabel || globalThis.fetch;
    if (typeof getter !== 'function') throw httpError(503, 'Cannot download the label file on this shop server.');
    const response = await getter(url);
    if (!response || !response.ok) throw httpError(502, 'Could not download the purchased label file.');
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      buffer,
      contentType: (response.headers && response.headers.get && response.headers.get('content-type')) || 'application/pdf',
      view: reprinted,
    };
  }

  async function refreshLabel(reservationId, actor) {
    configuredOrThrow();
    const reservation = shipOrder(reservationId);
    const current = currentOf(reservation);
    if (!current || !current.transaction_id || (current.status !== 'purchased' && current.status !== 'refund_queued')) {
      throw httpError(409, 'This order has no purchased label to refresh.');
    }
    if (current.label_url && !labelUrlExpired(current.label_url, now())) {
      return shippingView(reservation, now());
    }
    if (transactionOlderThanOneYear(current.transaction_created, now())) {
      throw httpError(410, 'This label file is more than one year old and Shippo no longer returns it.');
    }
    const transaction = await provider.getTransaction(current.transaction_id);
    await save(reservationId, (shipping) => {
      shipping.current.label_url = transaction.label_url || shipping.current.label_url;
      shipping.current.tracking_number = transaction.tracking_number || shipping.current.tracking_number;
      shipping.current.tracking_url_provider = transaction.tracking_url_provider || shipping.current.tracking_url_provider;
      shipping.current.transaction_created = transaction.object_created || shipping.current.transaction_created;
      shipping.current.updated_at = now();
      audit(shipping.current, shipping.current.status, 'label URL refreshed', actor);
      return shipping;
    });
    return shippingView(inventory.get(reservationId), now());
  }

  async function refund(reservationId, actor) {
    configuredOrThrow();
    const reservation = shipOrder(reservationId);
    const current = currentOf(reservation);
    if (!current || !current.transaction_id) throw httpError(409, 'This order has no purchased label to void.');
    if (current.status === 'refunded') return shippingView(reservation, now());
    if (current.refund_id && (current.status === 'refund_queued' || current.refund_status === 'QUEUED' || current.refund_status === 'PENDING')) {
      return refreshRefund(reservationId, actor);
    }
    if (current.status !== 'purchased' && current.status !== 'refund_queued') {
      throw httpError(409, 'Only a purchased label can be voided.');
    }
    if (current.refund_id && current.refund_status === 'SUCCESS') {
      return shippingView(reservation, now());
    }
    const created = await provider.createRefund(current.transaction_id);
    await save(reservationId, (shipping) => {
      shipping.current.refund_id = created.object_id;
      shipping.current.refund_status = created.status || 'QUEUED';
      shipping.current.status = created.status === 'SUCCESS' ? 'refunded' : (created.status === 'ERROR' ? 'purchased' : 'refund_queued');
      if (created.status === 'ERROR') {
        shipping.current.error = 'Shippo could not refund this label.';
        shipping.current.error_code = 'refund_error';
      } else {
        shipping.current.error = null;
        shipping.current.error_code = null;
      }
      shipping.current.updated_at = now();
      audit(shipping.current, shipping.current.status, 'refund ' + shipping.current.refund_status, actor);
      return shipping;
    });
    return shippingView(inventory.get(reservationId), now());
  }

  async function refreshRefund(reservationId, actor) {
    configuredOrThrow();
    const reservation = shipOrder(reservationId);
    const current = currentOf(reservation);
    if (!current || !current.refund_id) throw httpError(409, 'This order has no label refund to refresh.');
    const refundObj = await provider.getRefund(current.refund_id);
    await save(reservationId, (shipping) => {
      shipping.current.refund_status = refundObj.status;
      if (refundObj.status === 'SUCCESS') {
        shipping.current.status = 'refunded';
        shipping.current.error = null;
        shipping.current.error_code = null;
      } else if (refundObj.status === 'ERROR') {
        shipping.current.status = 'purchased';
        shipping.current.error = 'Shippo could not refund this label.';
        shipping.current.error_code = 'refund_error';
      } else {
        shipping.current.status = 'refund_queued';
      }
      shipping.current.updated_at = now();
      audit(shipping.current, shipping.current.status, 'refund ' + refundObj.status, actor);
      return shipping;
    });
    return shippingView(inventory.get(reservationId), now());
  }

  function get(reservationId) {
    const reservation = shipOrder(reservationId);
    const savedPackage = reservation.fulfillment && reservation.fulfillment.package;
    return Object.assign(shippingView(reservation, now()), {
      config: publicShippingConfig(config),
      defaultParcel: defaultParcelFor(reservation),
      savedParcel: savedPackage && savedPackage.parcel ? savedPackage.parcel : null,
      savedPresetId: savedPackage && savedPackage.presetId ? savedPackage.presetId : null,
    });
  }

  return {
    configured: Boolean(config.configured && config.mode),
    config,
    get,
    validateAddresses,
    quote,
    purchase,
    reconcile,
    refreshLabel,
    reprintLabel,
    fetchLabelPdf,
    refund,
    refreshRefund,
  };
}

module.exports = { createShippingService, ACTIVE_PAID, BLOCK_NEW_QUOTE };
