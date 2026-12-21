/**
 * File-backed inventory. One process should own the file (one Railway replica
 * plus a volume). Stock is split by location: cafe = pickup, home = ship.
 * With shared stock on (SHOP_SHARED_STOCK=true) each design has one count,
 * variants[id].shared, that pickup and ship reservations both draw from once.
 * A reservation decrements stock immediately so two checkouts cannot sell the
 * same set. Webhooks fulfill, release, or restore that reservation.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { VARIANTS, CAFE_INITIAL, HOME_INITIAL } = require('./catalog');
const { fulfillmentEmailKind } = require('./fulfillment');

function seed() {
  const variants = {};
  for (const id of Object.keys(VARIANTS)) {
    variants[id] = { cafe: CAFE_INITIAL, home: HOME_INITIAL };
  }
  return { variants, reservations: {}, events: {} };
}

// With the guard on, a missing file means no stock at all, never the defaults.
function emptyState() {
  return { variants: {}, reservations: {}, events: {}, confirmed: {} };
}

function guardError() {
  const error = new Error('The shop is not taking orders right now.');
  error.status = 503;
  error.public = true;
  error.inventoryGuard = true;
  return error;
}

function unitsForAmount(qty, amount, refunded) {
  if (!Number.isInteger(qty) || qty < 0) return 0;
  if (!Number.isInteger(amount) || amount <= 0) return 0;
  if (!Number.isInteger(refunded) || refunded <= 0) return 0;
  if (refunded >= amount) return qty;
  return Math.floor((qty * refunded) / amount);
}

class Inventory {
  /**
   * options.requireConfirmed (production guard, INVENTORY_REQUIRE_CONFIRMED=true):
   * a missing file is not seeded with CAFE_INITIAL/HOME_INITIAL, and nothing can
   * be reserved until every variant and location has a count set through
   * setStock while the guard is on. Off by default, so staging keeps the seed.
   */
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.requireConfirmed = Boolean(options.requireConfirmed);
    this.salesPaused = Boolean(options.salesPaused);
    this.sharedStock = Boolean(options.sharedStock);
    this.setConfirmedAfter(options.confirmedAfter);
    this.queue = Promise.resolve();
    this.knownIds = typeof options.knownIds === 'function' ? options.knownIds : null;
  }

  setKnownIds(fn) {
    this.knownIds = typeof fn === 'function' ? fn : null;
  }

  variantIds(options = {}) {
    if (this.knownIds) {
      const ids = this.knownIds(options);
      if (Array.isArray(ids) && ids.length) return ids;
    }
    return Object.keys(VARIANTS);
  }

  isKnownVariant(variantId) {
    if (VARIANTS[variantId]) return true;
    return this.variantIds({ includeArchived: true }).includes(variantId);
  }

  /**
   * Restore pause (SHOP_SALES_PAUSED=true): nothing new can be reserved, whatever
   * the file says. It lives in the service environment, not in the inventory
   * file, so a volume restore cannot clear it. Webhooks, the sweep, refunds, and
   * staff admin keep working so paid orders are not lost.
   *
   * Recount cutoff (INVENTORY_CONFIRMED_AFTER=<ISO time>, guard on only): a count
   * confirmed before the cutoff no longer counts, so a restored file stays
   * unsellable until all counts are entered again after the cutoff. An
   * unparseable value fails closed (nothing is confirmed).
   */
  setConfirmedAfter(value) {
    this.confirmedAfterRaw = value == null || value === '' ? null : String(value);
    if (this.confirmedAfterRaw === null) {
      this.confirmedAfter = null;
      return;
    }
    const at = Date.parse(this.confirmedAfterRaw);
    this.confirmedAfter = Number.isNaN(at) ? NaN : at;
  }

  confirmedAfterInfo() {
    if (this.confirmedAfterRaw === null) return null;
    return Number.isNaN(this.confirmedAfter)
      ? { value: this.confirmedAfterRaw, valid: false }
      : { value: new Date(this.confirmedAfter).toISOString(), valid: true };
  }

  lock(fn) {
    const run = this.queue.then(() => fn());
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  read() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object') throw new Error('Inventory file is not an object.');
      data.variants = data.variants || {};
      data.reservations = data.reservations || {};
      data.events = data.events || {};
      return data;
    } catch (error) {
      // Shared stock never seeds: a missing file has no shared count until staff enter one.
      if (error.code === 'ENOENT') return this.requireConfirmed || this.sharedStock ? emptyState() : seed();
      throw error;
    }
  }

  /**
   * Guard state: 'ok' (file present, every variant/location confirmed),
   * 'uninitialized' (no file), 'unconfirmed' (file present, some count never
   * confirmed, e.g. a seeded or staging file), 'error' (unreadable).
   */
  readiness() {
    if (!fs.existsSync(this.filePath)) return { state: 'uninitialized', sellable: false, unconfirmed: this.allSlots() };
    let data;
    try {
      data = this.read();
    } catch (error) {
      return { state: 'error', sellable: false, unconfirmed: [] };
    }
    const unconfirmed = this.unconfirmedSlots(data);
    const state = unconfirmed.length ? 'unconfirmed' : 'ok';
    return { state, sellable: state === 'ok' && !this.salesPaused, unconfirmed };
  }

  /** Stock pools counted for each design: cafe and home, or one shared pool. */
  pools() {
    return this.sharedStock ? ['shared'] : ['cafe', 'home'];
  }

  /** Where a reservation for this fulfillment location takes stock from. */
  poolFor(location) {
    return this.sharedStock ? 'shared' : location;
  }

  /** Stock goes back to the pool it was taken from, even if the mode changed since. */
  poolOf(reservation) {
    return (reservation && reservation.stockPool) || reservation.location;
  }

  /** Held reservations that took stock from a pool the current mode does not count. */
  otherPoolHolds() {
    const counted = this.pools();
    return this.listHeld().filter((reservation) => !counted.includes(this.poolOf(reservation))).length;
  }

  allSlots() {
    const slots = [];
    for (const id of this.variantIds()) {
      for (const location of this.pools()) slots.push(id + ':' + location);
    }
    return slots;
  }

  unconfirmedSlots(data) {
    const confirmed = (data && data.confirmed) || {};
    return this.allSlots().filter((slot) => {
      const [id, location] = slot.split(':');
      const row = data.variants[id];
      const count = row && row[location];
      const at = confirmed[id] && confirmed[id][location];
      if (this.confirmedAfter !== null && !(typeof at === 'number' && at >= this.confirmedAfter)) return true;
      return !(Number.isInteger(count) && count >= 0 && typeof at === 'number');
    });
  }

  /** Throws 503 when the guard is on and stock has not been confirmed. */
  assertSellable(data) {
    if (this.salesPaused) throw guardError();
    if (!this.requireConfirmed) return;
    if (this.unconfirmedSlots(data).length) throw guardError();
  }

  write(data) {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.filePath + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  available(variantId, location) {
    const data = this.read();
    const row = data.variants[variantId];
    const pool = this.poolFor(location);
    if (!row || typeof row[pool] !== 'number' || row[pool] < 0) return 0;
    return row[pool];
  }

  publicStock() {
    return this.stockSnapshot(this.read());
  }

  findByCartToken(cartToken) {
    const data = this.read();
    const matches = Object.values(data.reservations).filter((reservation) => {
      return reservation && reservation.cartToken === cartToken && reservation.status === 'held';
    });
    matches.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return matches[0] || null;
  }

  findBySession(sessionId) {
    const data = this.read();
    return Object.values(data.reservations).find((reservation) => reservation && reservation.sessionId === sessionId) || null;
  }

  get(reservationId) {
    const data = this.read();
    return data.reservations[reservationId] || null;
  }

  listHeld(now) {
    const data = this.read();
    return Object.values(data.reservations).filter((reservation) => {
      return reservation && reservation.status === 'held' && (!now || reservation.createdAt <= now);
    });
  }

  reserve({ items, location, cartToken }) {
    return this.lock(() => {
      if (this.salesPaused) throw guardError();
      if (this.requireConfirmed && !fs.existsSync(this.filePath)) throw guardError();
      const data = this.read();
      this.assertSellable(data);
      const pool = this.poolFor(location);
      // Sum lines per design so a cart can never take more than the one count holds.
      const wanted = {};
      for (const item of items) wanted[item.variantId] = (wanted[item.variantId] || 0) + item.qty;
      for (const [variantId, qty] of Object.entries(wanted)) {
        const row = data.variants[variantId];
        const have = row && typeof row[pool] === 'number' ? row[pool] : 0;
        if (have < qty) {
          const error = new Error('Not enough in stock.');
          error.status = 409;
          error.stock = this.stockSnapshot(data);
          error.variantId = variantId;
          error.location = location;
          if (this.sharedStock) error.shared = true;
          throw error;
        }
      }
      for (const item of items) {
        data.variants[item.variantId][pool] -= item.qty;
      }
      const id = 'res_' + crypto.randomBytes(9).toString('hex');
      data.reservations[id] = {
        id,
        status: 'held',
        location,
        ...(this.sharedStock ? { stockPool: 'shared' } : {}),
        cartToken: cartToken || null,
        items: items.map((item) => ({ variantId: item.variantId, qty: item.qty })),
        sessionId: null,
        sessionUrl: null,
        createdAt: Date.now(),
        refunded: {},
      };
      this.write(data);
      return data.reservations[id];
    });
  }

  attachSession(reservationId, sessionId, sessionUrl) {
    return this.lock(() => {
      const data = this.read();
      const reservation = data.reservations[reservationId];
      if (!reservation || reservation.status !== 'held') return null;
      reservation.sessionId = sessionId;
      reservation.sessionUrl = sessionUrl || null;
      this.write(data);
      return reservation;
    });
  }

  release(reservationId, reason, eventId) {
    return this.lock(() => {
      const data = this.read();
      if (eventId && data.events[eventId]) return { duplicate: true };
      const reservation = data.reservations[reservationId];
      if (!reservation) return { missing: true };
      if (reservation.status !== 'held') {
        if (eventId) data.events[eventId] = Date.now();
        this.write(data);
        return { noop: true, status: reservation.status };
      }
      this.returnItems(data, reservation, reservation.items);
      reservation.status = 'released';
      reservation.releasedAt = Date.now();
      reservation.releaseReason = reason || 'released';
      if (eventId) data.events[eventId] = Date.now();
      this.pruneEvents(data);
      this.write(data);
      return { released: true };
    });
  }

  fulfill(reservationId, sessionId, eventId) {
    return this.lock(() => {
      const data = this.read();
      if (eventId && data.events[eventId]) return { duplicate: true };
      const reservation = data.reservations[reservationId];
      // Leave the event unclaimed so Stripe retries until attachSession lands.
      if (!reservation) return { missing: true };
      if (reservation.status === 'fulfilled') {
        if (eventId) data.events[eventId] = Date.now();
        this.write(data);
        return { noop: true, status: 'fulfilled' };
      }
      if (reservation.status !== 'held') {
        if (eventId) data.events[eventId] = Date.now();
        this.write(data);
        return { noop: true, status: reservation.status };
      }
      reservation.status = 'fulfilled';
      reservation.fulfilledAt = Date.now();
      reservation.fulfillment = {
        status: 'paid',
        history: [{ status: 'paid', at: reservation.fulfilledAt }],
      };
      if (sessionId) reservation.sessionId = sessionId;
      if (eventId) data.events[eventId] = Date.now();
      this.pruneEvents(data);
      this.write(data);
      return { fulfilled: true };
    });
  }

  /**
   * Guard on only. A paid Checkout Session whose reservation is not in the file
   * (for example it was created after the backup that was restored) is recorded
   * as a paid order flagged recovered, so it shows in admin instead of failing
   * its webhook forever. Stock is not changed: the post-restore recount decides
   * stock. A missing or unreadable file is left alone (the webhook still fails
   * and Stripe retries), so a lost volume is never hidden by a new file.
   */
  recoverPaidOrder(reservationId, { sessionId, location, items, eventId }) {
    return this.lock(() => {
      if (!this.requireConfirmed || !fs.existsSync(this.filePath)) return { missing: true };
      const data = this.read();
      if (eventId && data.events[eventId]) return { duplicate: true };
      if (data.reservations[reservationId]) return { exists: true };
      if (!/^res_[a-f0-9]{6,40}$/.test(String(reservationId || ''))) return { missing: true };
      if (location !== 'cafe' && location !== 'home') return { missing: true };
      const at = Date.now();
      data.reservations[reservationId] = {
        id: reservationId,
        status: 'fulfilled',
        location,
        ...(this.sharedStock ? { stockPool: 'shared' } : {}),
        cartToken: null,
        items: items.map((item) => ({ variantId: item.variantId, qty: item.qty })),
        sessionId: sessionId || null,
        sessionUrl: null,
        createdAt: at,
        fulfilledAt: at,
        fulfillment: { status: 'paid', history: [{ status: 'paid', at }] },
        refunded: {},
        recovered: { at, reason: 'reservation-missing', eventId: eventId || null, stockChanged: false },
      };
      if (eventId) data.events[eventId] = at;
      this.pruneEvents(data);
      this.write(data);
      return { recovered: true };
    });
  }

  /**
   * Claim the right to email this paid order. Keyed by Checkout Session id so
   * a webhook retry, or a second paid event for the same session, does not
   * send another copy. The claim is written before the send.
   */
  claimOrderEmail(reservationId, sessionId) {
    return this.lock(() => {
      const data = this.read();
      const reservation = data.reservations[reservationId];
      if (!reservation || reservation.status !== 'fulfilled') return { missing: true };
      const key = sessionId || reservation.sessionId || reservationId;
      if (reservation.orderEmail && reservation.orderEmail.sessionId) {
        return { already: true, sessionId: reservation.orderEmail.sessionId };
      }
      reservation.orderEmail = { sessionId: key, claimedAt: Date.now() };
      this.write(data);
      return { claimed: true, sessionId: key };
    });
  }

  /**
   * Claim the right to email one shipped or picked-up episode. Handoff,
   * in transit, and a later delivered mark on a ship order are the same
   * shipped episode. A repeated save, or the next step inside that episode,
   * does not send another copy. Stepping back and shipping or picking up
   * again starts a new episode and can send again. The claim is written
   * before the send.
   */
  claimFulfillmentEmail(reservationId, status) {
    return this.lock(() => {
      const data = this.read();
      const reservation = data.reservations[reservationId];
      if (!reservation || reservation.status !== 'fulfilled') return { missing: true };
      if (status !== 'shipped' && status !== 'picked_up') return { skipped: true, status };
      const kind = fulfillmentEmailKind(reservation);
      if (kind !== status) return { skipped: true, status: (reservation.fulfillment && reservation.fulfillment.status) || 'paid' };
      const history = (reservation.fulfillment && reservation.fulfillment.history) || [];
      let index = history.length - 1;
      while (index > 0 && fulfillmentEmailKind({ location: reservation.location, fulfillment: { status: history[index - 1] && history[index - 1].status } }) === kind) {
        index -= 1;
      }
      const entry = history[index];
      if (!entry || fulfillmentEmailKind({ location: reservation.location, fulfillment: { status: entry.status } }) !== kind || !Number.isFinite(entry.at)) {
        return { skipped: true, status: kind };
      }
      // The episode start stays the same when staff save again or move from handoff to in transit.
      const key = kind + ':' + index + ':' + entry.at;
      const claims = reservation.fulfillmentEmails || {};
      if (claims[key]) return { already: true, key, index, at: entry.at, by: entry.by || '' };
      claims[key] = { status: kind, index, at: entry.at, by: entry.by || '', claimedAt: Date.now() };
      reservation.fulfillmentEmails = claims;
      this.write(data);
      return { claimed: true, key, index, at: entry.at, by: entry.by || '' };
    });
  }

  /** Paid orders (fulfilled reservations), newest first. */
  listOrders() {
    const data = this.read();
    return Object.values(data.reservations)
      .filter((reservation) => reservation && reservation.status === 'fulfilled')
      .sort((a, b) => (b.fulfilledAt || 0) - (a.fulfilledAt || 0));
  }

  /**
   * Persist the back-office shipping-label record on a paid order.
   * Customer-paid shipping stays on reservation.order.amountShipping.
   */
  updateShipping(reservationId, mutator) {
    return this.lock(() => {
      const data = this.read();
      const reservation = data.reservations[reservationId];
      if (!reservation || reservation.status !== 'fulfilled') {
        const error = new Error('Order not found.');
        error.status = 404;
        throw error;
      }
      reservation.shipping = reservation.shipping || { current: null, history: [] };
      reservation.shipping.history = Array.isArray(reservation.shipping.history) ? reservation.shipping.history : [];
      const next = mutator(reservation.shipping);
      if (next) reservation.shipping = next;
      this.write(data);
      return reservation;
    });
  }

  /**
   * Atomically claim the right to buy a label. Duplicate clicks see purchasing
   * or purchased and do not start a second provider transaction.
   */
  claimShippingPurchase(reservationId, { rateId, idempotencyKey, purchaseAttemptId, actor, now }) {
    return this.lock(() => {
      const data = this.read();
      const reservation = data.reservations[reservationId];
      if (!reservation || reservation.status !== 'fulfilled') {
        const error = new Error('Order not found.');
        error.status = 404;
        throw error;
      }
      const shipping = reservation.shipping || { current: null, history: [] };
      const current = shipping.current;
      if (!current) {
        const error = new Error('Get live rates and select a rate before buying a label.');
        error.status = 409;
        throw error;
      }
      if (current.status === 'purchased' && current.transaction_id) return { alreadyPurchased: true };
      if (current.status === 'purchasing' || current.status === 'uncertain') return { busy: true };
      if (current.status !== 'quoted' && current.status !== 'failed') {
        const error = new Error('This order cannot buy a label in its current shipping status.');
        error.status = 409;
        throw error;
      }
      const at = now || Date.now();
      current.status = 'purchasing';
      current.rate_id = rateId;
      current.idempotency_key = idempotencyKey;
      current.purchase_attempt_id = purchaseAttemptId;
      current.error = null;
      current.error_code = null;
      current.updated_at = at;
      current.audit = (current.audit || []).concat([{
        at,
        status: 'purchasing',
        detail: 'purchase claimed',
        by: actor || undefined,
      }]).slice(-40);
      reservation.shipping = shipping;
      this.write(data);
      return { claimed: true };
    });
  }

  /** Merge Stripe-derived order details (customer, address, amounts, fees). */
  setOrder(reservationId, patch) {
    return this.lock(() => {
      const data = this.read();
      const reservation = data.reservations[reservationId];
      if (!reservation) return null;
      reservation.order = Object.assign({}, reservation.order || {}, patch);
      this.write(data);
      return reservation;
    });
  }

  /**
   * Move a paid order along: paid -> packed -> shipped (ship, tracking required)
   * or packed -> picked_up (pickup). One step back is allowed to fix mistakes.
   */
  setFulfillmentStatus(reservationId, { status, trackingNumber, carrier, note, by }) {
    return this.lock(() => {
      const data = this.read();
      const reservation = data.reservations[reservationId];
      if (!reservation || reservation.status !== 'fulfilled') {
        const error = new Error('Order not found.');
        error.status = 404;
        throw error;
      }
      const current = (reservation.fulfillment && reservation.fulfillment.status) || 'paid';
      const finalStep = reservation.location === 'cafe' ? 'picked_up' : 'shipped';
      const forward = { paid: 'packed', packed: finalStep };
      const back = { packed: 'paid', shipped: 'packed', picked_up: 'packed' };
      if (status !== forward[current] && status !== back[current]) {
        const error = new Error('Cannot move a ' + current + ' order to ' + status + '.');
        error.status = 400;
        throw error;
      }
      const tracking = String(trackingNumber || '').trim();
      if (status === 'shipped' && !/^[A-Za-z0-9 -]{8,40}$/.test(tracking)) {
        const error = new Error('Enter the tracking number to mark this order shipped.');
        error.status = 400;
        throw error;
      }
      const at = Date.now();
      const fulfillment = reservation.fulfillment || { status: 'paid', history: [] };
      fulfillment.status = status;
      fulfillment.history = (fulfillment.history || []).concat([{ status, at, by: by || 'admin', note: note ? String(note).slice(0, 200) : undefined }]);
      fulfillment.auditLog = (Array.isArray(fulfillment.auditLog) ? fulfillment.auditLog : []).concat([{
        at,
        by: by || 'admin',
        action: 'legacy.status',
        from: current,
        to: status,
        note: note ? String(note).slice(0, 200) : undefined,
      }]);
      if (status === 'shipped') {
        fulfillment.tracking = { number: tracking.replace(/\s+/g, ''), carrier: String(carrier || 'USPS').slice(0, 20), at };
      }
      if (status === 'packed' && current === 'shipped') delete fulfillment.tracking;
      reservation.fulfillment = fulfillment;
      this.write(data);
      return reservation;
    });
  }

  /**
   * Mutate the stored fulfillment record (verification, canonical state,
   * handoff, package, append-only audit log). GET routes never call this.
   */
  updateFulfillment(reservationId, mutator) {
    return this.lock(() => {
      const data = this.read();
      const reservation = data.reservations[reservationId];
      if (!reservation || reservation.status !== 'fulfilled') {
        const error = new Error('Order not found.');
        error.status = 404;
        throw error;
      }
      reservation.fulfillment = reservation.fulfillment || { status: 'paid', history: [] };
      reservation.fulfillment.history = Array.isArray(reservation.fulfillment.history) ? reservation.fulfillment.history : [];
      reservation.fulfillment.auditLog = Array.isArray(reservation.fulfillment.auditLog) ? reservation.fulfillment.auditLog : [];
      const next = mutator(reservation.fulfillment, reservation);
      if (next) reservation.fulfillment = next;
      this.write(data);
      return reservation;
    });
  }

  /** Set a stock count after a physical count. Logged with the reason. */
  setStock(variantId, location, count, reason, by) {
    return this.lock(() => {
      if (!this.isKnownVariant(variantId) || !this.pools().includes(location)) {
        const error = new Error('Unknown variant or location.');
        error.status = 400;
        throw error;
      }
      if (!Number.isInteger(count) || count < 0 || count > 10000) {
        const error = new Error('Count must be a whole number from 0 to 10000.');
        error.status = 400;
        throw error;
      }
      const data = this.read();
      if (!data.variants[variantId]) data.variants[variantId] = this.sharedStock ? {} : { cafe: 0, home: 0 };
      const before = data.variants[variantId][location] || 0;
      data.variants[variantId][location] = count;
      const at = Date.now();
      data.adjustments = (data.adjustments || []).concat([{
        at, variantId, location, before, after: count, reason: String(reason || '').slice(0, 200),
        ...(by ? { by: String(by).slice(0, 120) } : {}),
      }]).slice(-500);
      if (this.requireConfirmed) {
        data.confirmed = data.confirmed || {};
        data.confirmed[variantId] = Object.assign({}, data.confirmed[variantId], { [location]: at });
      }
      this.write(data);
      return { variantId, location, before, after: count };
    });
  }

  heldCounts() {
    const counts = {};
    for (const reservation of this.listHeld()) {
      for (const item of reservation.items || []) {
        counts[item.variantId] = counts[item.variantId] || (this.sharedStock ? { cafe: 0, home: 0, shared: 0 } : { cafe: 0, home: 0 });
        counts[item.variantId][reservation.location] += item.qty;
        if (this.sharedStock && this.poolOf(reservation) === 'shared') counts[item.variantId].shared += item.qty;
      }
    }
    return counts;
  }

  adjustments() {
    return this.read().adjustments || [];
  }

  /**
   * Restore stock after a refund. `amountRefunded` is cumulative for the charge.
   * Full refunds restore every unit still out. Partial refunds restore
   * floor(qty * amountRefunded / amount) per line, once.
   */
  restoreRefund(reservationId, { chargeId, amount, amountRefunded, eventId }) {
    return this.lock(() => {
      const data = this.read();
      if (eventId && data.events[eventId]) return { duplicate: true };
      const reservation = data.reservations[reservationId];
      if (!reservation) return { missing: true };
      if (reservation.status !== 'fulfilled') {
        if (eventId) data.events[eventId] = Date.now();
        this.write(data);
        return { noop: true, status: reservation.status };
      }
      reservation.refunded = reservation.refunded || {};
      const already = reservation.refunded[chargeId] || 0;
      if (reservation.recovered) {
        // Stock for recovered orders is set by the recount, so a refund records the amount only.
        if (Number.isInteger(amountRefunded) && amountRefunded > already) reservation.refunded[chargeId] = amountRefunded;
        if (eventId) data.events[eventId] = Date.now();
        this.write(data);
        return { noop: true, recovered: true };
      }
      if (!Number.isInteger(amountRefunded) || amountRefunded <= already) {
        if (eventId) data.events[eventId] = Date.now();
        this.write(data);
        return { noop: true };
      }
      const restored = [];
      for (const item of reservation.items) {
        const prevUnits = unitsForAmount(item.qty, amount, already);
        const nextUnits = unitsForAmount(item.qty, amount, amountRefunded);
        const delta = nextUnits - prevUnits;
        if (delta > 0) {
          this.addStock(data, item.variantId, this.poolOf(reservation), delta);
          restored.push({ variantId: item.variantId, qty: delta });
        }
      }
      reservation.refunded[chargeId] = amountRefunded;
      if (eventId) data.events[eventId] = Date.now();
      this.pruneEvents(data);
      this.write(data);
      return { restored };
    });
  }

  returnItems(data, reservation, items) {
    for (const item of items) this.addStock(data, item.variantId, this.poolOf(reservation), item.qty);
  }

  addStock(data, variantId, location, qty) {
    if (!data.variants[variantId]) data.variants[variantId] = location === 'shared' ? {} : { cafe: 0, home: 0 };
    const current = data.variants[variantId][location];
    data.variants[variantId][location] = (typeof current === 'number' ? current : 0) + qty;
  }

  stockSnapshot(data) {
    const variants = {};
    if (this.sharedStock) {
      // One count per design. cafe and home both show it so the storefront caps
      // each fulfillment at the shared count; total is that count, not a sum.
      for (const id of this.variantIds({ includeArchived: true })) {
        const row = data.variants[id] || {};
        const shared = typeof row.shared === 'number' && row.shared > 0 ? row.shared : 0;
        variants[id] = { cafe: shared, home: shared, total: shared, shared };
      }
      return { variants, stockMode: 'shared' };
    }
    for (const id of this.variantIds({ includeArchived: true })) {
      const row = data.variants[id] || {};
      const cafe = typeof row.cafe === 'number' && row.cafe > 0 ? row.cafe : 0;
      const home = typeof row.home === 'number' && row.home > 0 ? row.home : 0;
      variants[id] = { cafe, home, total: cafe + home };
    }
    return { variants };
  }

  /**
   * Add a catalog SKU to inventory.json without touching existing counts or
   * reservations. Starting stock defaults to 0/0. When the inventory guard is
   * on, the new counts are marked confirmed because an admin just entered them.
   */
  ensureSku(variantId, counts = {}) {
    return this.lock(() => {
      const data = this.read();
      if (data.variants[variantId]) return { existed: true, variantId };
      const home = Number.isInteger(counts.home) && counts.home >= 0 ? counts.home : 0;
      const cafe = Number.isInteger(counts.cafe) && counts.cafe >= 0 ? counts.cafe : 0;
      const shared = Number.isInteger(counts.shared) && counts.shared >= 0 ? counts.shared : home + cafe;
      data.variants[variantId] = this.sharedStock ? { shared } : { cafe, home };
      if (this.requireConfirmed) {
        const at = Date.now();
        data.confirmed = data.confirmed || {};
        data.confirmed[variantId] = this.sharedStock ? { shared: at } : { cafe: at, home: at };
      }
      this.write(data);
      return { existed: false, variantId };
    });
  }

  pruneEvents(data) {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    for (const [id, at] of Object.entries(data.events)) {
      if (typeof at === 'number' && at < cutoff) delete data.events[id];
    }
  }
}

module.exports = { Inventory, seed, emptyState, unitsForAmount };
