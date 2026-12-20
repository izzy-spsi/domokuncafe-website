/**
 * Fulfillment lifecycle for paid shop orders.
 *
 * Canonical states: unfulfilled, picking, packed, label_created, handed_off,
 * in_transit, delivered, exception.
 *
 * Stored legacy statuses stay readable: paid, packed, shipped, picked_up.
 * GET views normalize those names without rewriting the inventory file.
 */

const CANONICAL_STATES = Object.freeze([
  'unfulfilled',
  'picking',
  'packed',
  'label_created',
  'handed_off',
  'in_transit',
  'delivered',
  'exception',
]);

const LEGACY_STATUSES = Object.freeze(['paid', 'packed', 'shipped', 'picked_up']);

const LEGACY_TO_CANONICAL = Object.freeze({
  paid: 'unfulfilled',
  packed: 'packed',
  shipped: 'in_transit',
  picked_up: 'delivered',
});

const CANONICAL_TO_LEGACY = Object.freeze({
  unfulfilled: 'paid',
  picking: 'paid',
  packed: 'packed',
  label_created: 'packed',
  handed_off: 'shipped',
  in_transit: 'shipped',
  delivered: 'shipped',
  exception: 'packed',
});

const SHIP_FORWARD = Object.freeze({
  unfulfilled: ['picking', 'packed', 'exception'],
  picking: ['packed', 'exception'],
  packed: ['label_created', 'exception'],
  label_created: ['handed_off', 'exception'],
  handed_off: ['in_transit', 'exception'],
  in_transit: ['delivered', 'exception'],
  delivered: [],
  exception: [],
});

const PICKUP_FORWARD = Object.freeze({
  unfulfilled: ['picking', 'packed', 'exception'],
  picking: ['packed', 'exception'],
  packed: ['delivered', 'exception'],
  label_created: ['delivered', 'exception'],
  handed_off: ['delivered', 'exception'],
  in_transit: ['delivered', 'exception'],
  delivered: [],
  exception: [],
});

const QUEUES = Object.freeze([
  { id: 'to_pick', label: "Today's To-Pick / Unfulfilled", states: ['unfulfilled'] },
  { id: 'picking_packed', label: 'Picking & Packed', states: ['picking', 'packed'] },
  { id: 'ready_label', label: 'Ready for Label', states: ['packed'] },
  { id: 'ready_handoff', label: 'Ready for Handoff / Drop-off', states: ['label_created'] },
  { id: 'in_transit', label: 'In Transit', states: ['handed_off', 'in_transit'] },
  { id: 'delivered', label: 'Delivered', states: ['delivered'] },
  { id: 'exceptions', label: 'Exceptions', states: ['exception'] },
]);

const STAFF_ACTIONS = Object.freeze([
  'queues',
  'verify',
  'scale',
  'packing_slip',
  'validate_address',
  'fetch_rates',
  'buy_label',
  'reprint_label',
  'handoff',
  'acceptance_notes',
  'transition',
  'flag_exception',
]);

const ADMIN_ONLY_ACTIONS = Object.freeze([
  'users',
  'stock',
  'void_label',
  'override_transition',
  'rewind',
  'resolve_exception',
  'export',
  'audit_export',
  'edit_presets',
]);

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function storedStatus(reservation) {
  return (reservation && reservation.fulfillment && reservation.fulfillment.status) || 'paid';
}

function canonicalState(reservation) {
  const stored = storedStatus(reservation);
  if (CANONICAL_STATES.includes(stored)) return stored;
  if (stored === 'picked_up') return 'delivered';
  return LEGACY_TO_CANONICAL[stored] || 'unfulfilled';
}

function legacyStatus(reservation) {
  const stored = storedStatus(reservation);
  if (LEGACY_STATUSES.includes(stored)) return stored;
  if (stored === 'delivered' && reservation && reservation.location === 'cafe') return 'picked_up';
  return CANONICAL_TO_LEGACY[stored] || stored;
}

function isPickup(reservation) {
  return Boolean(reservation && reservation.location === 'cafe');
}

/**
 * Buyer and shop mail treats these stored states as the shipped or picked-up
 * moment. Handoff and in transit are the shipped step. A cafe order marked
 * delivered is picked up. A ship order marked delivered stays a shipped order.
 */
function fulfillmentEmailKind(reservation) {
  const status = storedStatus(reservation);
  if (isPickup(reservation)) {
    if (status === 'picked_up' || status === 'delivered') return 'picked_up';
    return null;
  }
  if (status === 'shipped' || status === 'handed_off' || status === 'in_transit' || status === 'delivered') return 'shipped';
  return null;
}

function allowedForward(reservation) {
  const table = isPickup(reservation) ? PICKUP_FORWARD : SHIP_FORWARD;
  return table[canonicalState(reservation)] || [];
}

function canTransition(reservation, next, { admin, override } = {}) {
  const current = canonicalState(reservation);
  const wanted = LEGACY_TO_CANONICAL[next] || next;
  if (!CANONICAL_STATES.includes(wanted) && wanted !== 'picked_up') return false;
  const target = wanted === 'picked_up' ? 'delivered' : wanted;
  if (target === current) return true;
  if (allowedForward(reservation).includes(target)) return true;
  if (admin && override) return CANONICAL_STATES.includes(target);
  return false;
}

function verificationOf(reservation) {
  const fulfillment = (reservation && reservation.fulfillment) || {};
  return fulfillment.verification || { lines: {}, complete: false, override: null };
}

function lineKey(item) {
  return String(item.variantId || item.sku || '');
}

function expectedLines(reservation) {
  return (reservation && reservation.items ? reservation.items : []).map((item) => ({
    variantId: item.variantId,
    qty: item.qty,
  }));
}

function verificationComplete(reservation) {
  const verification = verificationOf(reservation);
  if (verification.override && verification.override.by) return true;
  const expected = expectedLines(reservation);
  if (!expected.length) return false;
  return expected.every((item) => {
    const row = verification.lines && verification.lines[item.variantId];
    return row && Number(row.verifiedQty) === Number(item.qty) && row.by;
  });
}

function verificationProgress(reservation) {
  const expected = expectedLines(reservation);
  const verification = verificationOf(reservation);
  const done = expected.filter((item) => {
    const row = verification.lines && verification.lines[item.variantId];
    return row && Number(row.verifiedQty) === Number(item.qty);
  }).length;
  return {
    verified: done,
    total: expected.length,
    complete: verificationComplete(reservation),
    override: verification.override || null,
    lines: expected.map((item) => {
      const row = (verification.lines && verification.lines[item.variantId]) || {};
      return {
        variantId: item.variantId,
        qty: item.qty,
        verifiedQty: row.verifiedQty == null ? null : row.verifiedQty,
        by: row.by || null,
        at: row.at || null,
        matched: Number(row.verifiedQty) === Number(item.qty),
      };
    }),
  };
}

function requireVerified(reservation, { admin, override } = {}) {
  if (verificationComplete(reservation)) return;
  if (admin && override) return;
  throw httpError(409, 'Verify every SKU and the exact ordered quantity before packing or creating a label.');
}

function auditLogOf(reservation) {
  const fulfillment = (reservation && reservation.fulfillment) || {};
  return Array.isArray(fulfillment.auditLog) ? fulfillment.auditLog : [];
}

function appendAudit(fulfillment, entry) {
  const next = fulfillment || { status: 'paid', history: [] };
  next.auditLog = (Array.isArray(next.auditLog) ? next.auditLog : []).concat([entry]);
  return next;
}

function actorFields(actor) {
  if (!actor) return { by: 'admin', role: 'admin', userId: null };
  if (typeof actor === 'string') return { by: actor, role: null, userId: null };
  return {
    by: actor.by || ((actor.id || 'admin') + (actor.role ? ' (' + actor.role + ')' : '')),
    role: actor.role || null,
    userId: actor.id || null,
  };
}

function auditEntry({ actor, action, from, to, note, extra }) {
  const who = actorFields(actor);
  return Object.assign({
    at: Date.now(),
    by: who.by,
    role: who.role,
    userId: who.userId,
    action,
    from: from || null,
    to: to || null,
    note: note ? String(note).slice(0, 400) : undefined,
  }, extra || {});
}

function dayStamp(ms) {
  const date = new Date(ms || Date.now());
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return year + '-' + month + '-' + day;
}

function orderDay(reservation) {
  return dayStamp(reservation.fulfilledAt || (reservation.order && reservation.order.createdAt) || reservation.createdAt);
}

function matchesQueue(reservation, queueId) {
  const state = canonicalState(reservation);
  const queue = QUEUES.find((item) => item.id === queueId);
  if (!queue) return true;
  if (queueId === 'ready_label') {
    return state === 'packed' && !isPickup(reservation);
  }
  if (queueId === 'picking_packed') {
    return state === 'picking' || state === 'packed';
  }
  return queue.states.includes(state);
}

function queueCounts(reservations, date) {
  const counts = {};
  for (const queue of QUEUES) counts[queue.id] = 0;
  for (const reservation of reservations) {
    if (date && orderDay(reservation) !== date) continue;
    for (const queue of QUEUES) {
      if (matchesQueue(reservation, queue.id)) counts[queue.id] += 1;
    }
  }
  return counts;
}

function permissionMatrix() {
  return {
    staff: STAFF_ACTIONS.slice(),
    admin: STAFF_ACTIONS.concat(ADMIN_ONLY_ACTIONS),
    adminOnly: ADMIN_ONLY_ACTIONS.slice(),
    notes: {
      staff: 'Daily queues, SKU verification, scale/presets, packing slips, address validation, rates, buy/reprint 4×6 labels, handoff, acceptance notes, normal transitions, flag exception.',
      admin: 'Everything staff can do, plus user management, stock adjustments, void/refund labels, override or rewind restricted transitions, resolve exceptions, and export audit/accounting data.',
    },
  };
}

function isAdmin(actor) {
  return Boolean(actor && (actor.role === 'admin' || actor.breakGlass));
}

function publicFulfillment(reservation) {
  const fulfillment = (reservation && reservation.fulfillment) || {};
  return {
    storedStatus: storedStatus(reservation),
    fulfillmentStatus: storedStatus(reservation),
    fulfillmentState: canonicalState(reservation),
    legacyStatus: legacyStatus(reservation),
    verification: verificationProgress(reservation),
    auditLog: auditLogOf(reservation),
    handoff: fulfillment.handoff || null,
    package: fulfillment.package || null,
    exception: fulfillment.exception || null,
    allowedTransitions: allowedForward(reservation),
  };
}

module.exports = {
  CANONICAL_STATES,
  LEGACY_STATUSES,
  LEGACY_TO_CANONICAL,
  QUEUES,
  STAFF_ACTIONS,
  ADMIN_ONLY_ACTIONS,
  storedStatus,
  canonicalState,
  legacyStatus,
  isPickup,
  fulfillmentEmailKind,
  allowedForward,
  canTransition,
  verificationOf,
  verificationComplete,
  verificationProgress,
  requireVerified,
  auditLogOf,
  appendAudit,
  auditEntry,
  actorFields,
  dayStamp,
  orderDay,
  matchesQueue,
  queueCounts,
  permissionMatrix,
  isAdmin,
  publicFulfillment,
  httpError,
  lineKey,
};
