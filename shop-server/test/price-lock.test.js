const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PRICE_CENTS, SHIP_FLAT_CENTS, SHIP_FREE_MIN_QTY, SHIP_MAX_QTY, PICKUP_ADDRESS } = require('../catalog');

test('the shop deploy price stays $12.00 and shipping stays $4.95', () => {
  assert.equal(PRICE_CENTS, 1200);
  assert.equal(SHIP_FLAT_CENTS, 495);
  assert.equal(SHIP_FREE_MIN_QTY, 2);
  assert.equal(SHIP_MAX_QTY, 5);
  assert.equal(PICKUP_ADDRESS, '8340 La Palma Ave, Unit R, Buena Park, CA 90620');
  assert.doesNotMatch(PICKUP_ADDRESS, /Ste R/);
  const browser = fs.readFileSync(path.join(__dirname, '../../shop/catalog.js'), 'utf8');
  assert.match(browser, /priceCents: 1200/);
  assert.match(browser, /shipMaxQty: 5/);
  assert.match(browser, /priceLabel: '\$12\.00'/);
  assert.doesNotMatch(browser, /\$12\.99/);
});
