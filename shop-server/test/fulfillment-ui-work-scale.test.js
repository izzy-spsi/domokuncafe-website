const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('node:child_process');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');

const TOKEN = 'test-admin-token-0123456789abcdef';
const CHROME = ['/usr/local/bin/google-chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((file) => fs.existsSync(file));

function fakeStripe() {
  return {
    checkout: { sessions: { async retrieve(id) { return { id, metadata: {} }; } } },
    paymentIntents: { async retrieve() { return { id: 'pi_work_scale', metadata: {} }; } },
  };
}

async function paidOrder(inventory, handleStripeEvent, qty, sessionId, name) {
  const held = await inventory.reserve({
    items: [{ variantId: 'pink-classic', qty }],
    location: 'home',
    cartToken: 'work-scale-' + sessionId,
  });
  await inventory.attachSession(held.id, sessionId, 'https://checkout.stripe.com/x');
  await handleStripeEvent({
    id: 'evt_' + sessionId,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId,
        payment_intent: 'pi_work_scale',
        payment_status: 'paid',
        metadata: { reservation_id: held.id },
        amount_subtotal: 1200 * qty,
        amount_total: 1200 * qty + (qty === 1 ? 495 : 0) + 99,
        total_details: { amount_shipping: qty === 1 ? 495 : 0, amount_tax: 99, amount_discount: 0 },
        customer_details: { email: 'buyer@example.com', name, phone: '+15555550123' },
        collected_information: {
          shipping_details: {
            name,
            address: { line1: '215 Clayton St', city: 'San Francisco', state: 'CA', postal_code: '94117', country: 'US' },
          },
        },
      },
    },
  });
  return held.id;
}

function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-work-scale-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--remote-debugging-port=0', '--remote-allow-origins=*', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Chrome did not open a debugging port. ' + stderr)), 10000);
    chrome.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (!match) return;
      clearTimeout(timer);
      resolve({ chrome, port: Number(match[1]) });
    });
    chrome.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('Chrome exited ' + code + ' ' + stderr));
    });
  });
}

async function openPage(port, url) {
  let response = await fetch('http://127.0.0.1:' + port + '/json/new?' + encodeURIComponent(url), { method: 'PUT' });
  if (!response.ok) response = await fetch('http://127.0.0.1:' + port + '/json/new?' + encodeURIComponent(url));
  if (!response.ok) throw new Error('Could not open a Chrome tab (' + response.status + ').');
  return response.json();
}

function connect(webSocketUrl) {
  const ws = new WebSocket(webSocketUrl);
  let next = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    }
  });
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => {
      resolve({
        send(method, params) {
          const id = ++next;
          return new Promise((ok, fail) => {
            pending.set(id, { resolve: ok, reject: fail });
            ws.send(JSON.stringify({ id, method, params: params || {} }));
          });
        },
        close() { ws.close(); },
      });
    });
    ws.addEventListener('error', () => reject(new Error('Chrome debugging socket failed.')));
  });
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception && result.exceptionDetails.exception.description || ''));
  }
  return result.result.value;
}

async function waitFor(cdp, expression) {
  const start = Date.now();
  while (Date.now() - start < 8000) {
    if (await evaluate(cdp, expression)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for ' + expression);
}

async function packOrder(port, id, qty) {
  const headers = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
  const verified = await fetch('http://127.0.0.1:' + port + '/api/admin/orders/' + id + '/fulfillment/verify', {
    method: 'POST',
    headers,
    body: JSON.stringify({ lines: [{ variantId: 'pink-classic', verifiedQty: qty }] }),
  });
  assert.equal(verified.status, 200);
  const packed = await fetch('http://127.0.0.1:' + port + '/api/admin/orders/' + id + '/fulfillment/transition', {
    method: 'POST',
    headers,
    body: JSON.stringify({ status: 'packed' }),
  });
  assert.equal(packed.status, 200);
}

test('work order package form defaults Weight / oz to 1.5 per set and carries it into postage', { timeout: 90000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-work-scale-ui-'));
  const inventory = new Inventory(path.join(dir, 'inventory.json'));
  const made = createApp({
    inventory,
    notify: new NotifyList(path.join(dir, 'notify.json')),
    stripe: fakeStripe(),
    adminToken: TOKEN,
    serveStatic: true,
    automaticTax: false,
    publicSiteUrl: 'http://127.0.0.1',
    resendApiKey: '',
    shippoToken: 'shippo_test_fixture_token_do_not_leak',
    shipping: { token: 'shippo_test_fixture_token_do_not_leak' },
    presetsPath: path.join(dir, 'package-presets.json'),
  });
  const one = await paidOrder(inventory, made.handleStripeEvent, 1, 'cs_work_one', 'Ada One');
  const two = await paidOrder(inventory, made.handleStripeEvent, 2, 'cs_work_two', 'Bea Two');
  const server = await new Promise((resolve) => {
    const x = made.app.listen(0, '127.0.0.1', () => resolve(x));
  });
  const port = server.address().port;
  await packOrder(port, one, 1);
  await packOrder(port, two, 2);

  const chrome = await launchChrome();
  try {
    const tab = await openPage(chrome.port, 'http://127.0.0.1:' + port + '/shop/admin/');
    const page = await connect(tab.webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor(page, 'document.querySelector("[data-login-form]")');
    await evaluate(page, `(function () {
      document.querySelector('details').open = true;
      document.querySelector('input[name="token"]').value = ${JSON.stringify(TOKEN)};
      document.querySelector('[data-login-form]').requestSubmit();
    })()`);
    await waitFor(page, 'document.querySelector("[data-orders] tr")');

    async function openWork(shortId) {
      await evaluate(page, `Array.from(document.querySelectorAll('[data-orders] tr')).find(function (row) {
        return row.innerText.indexOf(${JSON.stringify(shortId)}) !== -1;
      }).querySelector('button').click()`);
      await waitFor(page, '!document.querySelector("[data-work-panel]").hidden && !document.querySelector("[data-work-ship-block]").hidden');
      await waitFor(page, 'document.querySelector("[data-work-preset]").options.length > 0 && document.querySelector("[data-work-oz]").value !== ""');
    }

    await openWork(two.replace(/^res_/, '').slice(0, 8).toUpperCase());
    const twoForm = await evaluate(page, `({
      preset: document.querySelector('[data-work-preset]').value,
      presetLabel: document.querySelector('[data-work-preset]').selectedOptions[0].textContent,
      oz: document.querySelector('[data-work-oz]').value,
      unit: document.querySelector('[data-work-scale-unit]').value,
    })`);
    assert.equal(twoForm.preset, 'mailer-2');
    assert.equal(twoForm.presetLabel, '2 sets — medium mailer');
    assert.equal(twoForm.oz, '3');
    assert.equal(twoForm.unit, 'oz');

    await evaluate(page, 'document.querySelector("[data-work-close]").click()');
    await waitFor(page, 'document.querySelector("[data-work-panel]").hidden');

    await openWork(one.replace(/^res_/, '').slice(0, 8).toUpperCase());
    const oneForm = await evaluate(page, `({
      preset: document.querySelector('[data-work-preset]').value,
      presetLabel: document.querySelector('[data-work-preset]').selectedOptions[0].textContent,
      oz: document.querySelector('[data-work-oz]').value,
      unit: document.querySelector('[data-work-scale-unit]').value,
    })`);
    assert.equal(oneForm.preset, 'mailer-1');
    assert.equal(oneForm.presetLabel, '1 set — small mailer');
    assert.equal(oneForm.oz, '1.5');
    assert.equal(oneForm.unit, 'oz');

    await evaluate(page, `(function () {
      var select = document.querySelector('[data-work-preset]');
      select.value = 'mailer-2';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(page, 'document.querySelector("[data-work-oz]").value === "3"');

    await evaluate(page, `(function () {
      var select = document.querySelector('[data-work-preset]');
      select.value = 'mailer-1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(page, 'document.querySelector("[data-work-oz]").value === "1.5"');

    await evaluate(page, 'document.querySelector("[data-work-save-package]").click()');
    await waitFor(page, 'document.querySelector("[data-work-oz]").value === "1.5"');
    await evaluate(page, 'document.querySelector("[data-work-postage]").click()');
    await waitFor(page, '!document.querySelector("[data-shipping-panel]").hidden && document.querySelector("[data-ship-weight]").value !== ""');
    const postage = await evaluate(page, `({
      weight: document.querySelector('[data-ship-weight]').value,
      preset: document.querySelector('[data-ship-preset]').value,
      mass: document.querySelector('[data-ship-mass]').value,
    })`);
    assert.equal(postage.weight, '1.5');
    assert.equal(postage.preset, 'mailer-1');
    assert.equal(postage.mass, 'oz');
    page.close();
  } finally {
    chrome.chrome.kill();
    server.close();
  }
});
