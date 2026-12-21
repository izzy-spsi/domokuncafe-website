const test = require('node:test');
const assert = require('node:assert/strict');
const { canTransition, allowedForward } = require('../fulfillment');

function reservation(location, status) {
  return { location, fulfillment: { status } };
}

test('shipping and pickup can pack from unfulfilled after the count is confirmed', () => {
  const ship = reservation('home', 'paid');
  const pickup = reservation('cafe', 'paid');
  assert.deepEqual(allowedForward(ship), ['picking', 'packed', 'exception']);
  assert.equal(canTransition(ship, 'packed'), true);
  assert.equal(canTransition(ship, 'picking'), true);
  assert.equal(canTransition(ship, 'label_created'), false);
  assert.deepEqual(allowedForward(pickup), ['picking', 'packed', 'exception']);
  assert.equal(canTransition(pickup, 'packed'), true);
  assert.equal(canTransition(pickup, 'delivered'), false);
});
