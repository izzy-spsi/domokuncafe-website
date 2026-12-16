const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('node:child_process');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');

const TOKEN = 'test-admin-token-0123456789abcdef';
const CHROME = ['/usr/local/bin/google-chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((file) => fs.existsSync(file));
const STREET = Array.from({ length: 4 }, (_, i) => 'North Santa Fe Springs Commercial Boulevard Extension past the old packing house ' + (i + 1)).join(', ');
const LINE2 = Array.from({ length: 4 }, (_, i) => 'Building C Suite 440 Mail Stop Receiving Dock ' + (i + 1)).join(', ');
const SIX = ['Ann Buyer', 'Sam Rivera', 'Casey Nguyen', 'Riley Chen', 'Jordan Patel', 'Avery Quinn'];

function stores() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-label-print-'));
  return {
    inventory: new Inventory(path.join(dir, 'inventory.json')),
    notify: new NotifyList(path.join(dir, 'notify.json')),
  };
}

function fakeStripe() {
  return {
    checkout: { sessions: { async retrieve(id) { return { id, metadata: {} }; } } },
    paymentIntents: {
      async retrieve() {
        return {
          id: 'pi_label_print',
          metadata: {},
          latest_charge: {
            id: 'ch_label_print',
            amount_refunded: 0,
            balance_transaction: { id: 'txn_label_print', fee: 109, net: 1686, available_on: 1790000000 },
          },
        };
      },
    },
  };
}

async function paidOrder(inventory, handleStripeEvent, session) {
  const held = await inventory.reserve({
    items: [{ variantId: 'pink-classic', qty: 1 }],
    location: 'home',
    cartToken: 'print-' + session.id,
  });
  await inventory.attachSession(held.id, session.id, 'https://checkout.stripe.com/x');
  await handleStripeEvent({
    id: 'evt_' + session.id,
    type: 'checkout.session.completed',
    data: { object: Object.assign({ payment_status: 'paid', metadata: { reservation_id: held.id } }, session) },
  });
  return held.id;
}

function shipSession(id, name, address) {
  return {
    id,
    payment_intent: 'pi_' + id,
    amount_subtotal: 1299,
    amount_total: 1895,
    total_details: { amount_shipping: 495, amount_tax: 101, amount_discount: 0 },
    customer_details: { email: id + '@example.com', name, phone: '+15555550100' },
    collected_information: { shipping_details: { name, address } },
  };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    '--user-data-dir=' + profile,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Chrome did not open a debugging port. ' + stderr)), 10000);
    chrome.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (!match) return;
      clearTimeout(timer);
      resolve({ chrome, port: Number(match[1]), profile });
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
  const listeners = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
      return;
    }
    listeners.forEach((listener) => listener(message));
  });
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => {
      resolve({
        ws,
        on(listener) { listeners.push(listener); },
        send(method, params) {
          const id = ++next;
          return new Promise((ok, fail) => {
            pending.set(id, { resolve: ok, reject: fail });
            ws.send(JSON.stringify({ id, method, params: params || {} }));
          });
        },
      });
    });
    ws.addEventListener('error', () => reject(new Error('Chrome debugging socket failed.')));
  });
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception && result.exceptionDetails.exception.description || ''));
  }
  return result.result.value;
}

async function waitFor(cdp, expression) {
  const started = Date.now();
  let last;
  while (Date.now() - started < 8000) {
    last = await evaluate(cdp, expression);
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for ' + expression + ' last=' + JSON.stringify(last));
}

test('one oversized address stops the whole selected batch', { timeout: 60000, skip: CHROME ? false : 'Chrome is not installed' }, async () => {
  const s = stores();
  const { app, handleStripeEvent } = createApp({
    inventory: s.inventory,
    notify: s.notify,
    stripe: fakeStripe(),
    adminToken: TOKEN,
    serveStatic: true,
    automaticTax: false,
    publicSiteUrl: 'http://127.0.0.1',
    resendApiKey: '',
  });
  const longId = await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_long', 'Alexandria Montgomery-Williams', {
    line1: STREET,
    line2: LINE2,
    city: 'Rancho Santa Margarita',
    state: 'CA',
    postal_code: '92688-1234',
    country: 'US',
  }));
  for (let i = 0; i < SIX.length; i += 1) {
    await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_short_' + i, SIX[i], {
      line1: (100 + i) + ' Main St',
      line2: 'Apt ' + (i + 1),
      city: 'Buena Park',
      state: 'CA',
      postal_code: '9062' + i,
      country: 'US',
    }));
  }
  const server = await listen(app);
  const port = server.address().port;
  const posts = [];
  server.on('request', (req) => {
    if (req.method === 'POST' && String(req.url).includes('/status')) posts.push(req.url);
  });
  let chrome;
  let page;
  try {
    const stored = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/admin/orders/' + longId + '/mailing-label',
        headers: { Authorization: 'Bearer ' + TOKEN },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(stored.status, 200);
    assert.equal(stored.json.to.lines[1], STREET);
    assert.ok(STREET.length > 300);

    chrome = await launchChrome();
    const tab = await openPage(chrome.port, 'http://127.0.0.1:' + port + '/shop/admin/');
    page = await connect(tab.webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1200, deviceScaleFactor: 1, mobile: false });
    await waitFor(page, 'document.querySelector("[data-login-form]")');
    await evaluate(page, `(function () {
      document.querySelector('input[name="token"]').value = ${JSON.stringify(TOKEN)};
      document.querySelector('[data-login-form]').requestSubmit();
    })()`);
    await waitFor(page, 'document.querySelectorAll("[data-orders] tr").length === 7');
    await evaluate(page, 'window.print = function () { window.__printed = (window.__printed || 0) + 1; }; document.querySelector("[data-select-ship]").click();');
    await evaluate(page, 'document.querySelector("[data-print-labels]").click()');
    await waitFor(page, '!document.querySelector("[data-label-warning]").hidden');
    const printed = await evaluate(page, `({
      warning: document.querySelector('[data-label-warning]').textContent,
      prints: window.__printed || 0,
      sheets: document.querySelectorAll('.label-sheet').length,
      labels: Array.from(document.querySelectorAll('.mail-label')).map(function (node) { return node.innerText; }),
      slots: Array.from(document.querySelectorAll('.mail-label')).map(function (node) { return node.style.left + ' ' + node.style.top; }),
    })`);
    assert.match(printed.warning, /nothing was sent to the printer/);
    assert.match(printed.warning, /This whole selection was stopped/);
    assert.match(printed.warning, /Alexandria Montgomery-Williams/);
    assert.match(printed.warning, /Order /);
    assert.match(printed.warning, /This page cannot change a ship-to address/);
    assert.doesNotMatch(printed.warning, /Ann Buyer/);
    assert.equal(printed.prints, 0);
    assert.equal(printed.sheets, 0);
    assert.equal(printed.labels.length, 0);

    const artifactDir = '/opt/cursor/artifacts';
    if (fs.existsSync(artifactDir)) {
      const screen = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      fs.writeFileSync(path.join(artifactDir, 'label-batch-abort-warning.png'), Buffer.from(screen.data, 'base64'));
    }

    const statuses = await evaluate(page, `fetch('/api/admin/orders', { headers: { Authorization: 'Bearer ' + ${JSON.stringify(TOKEN)} } }).then(function (res) { return res.json(); }).then(function (json) { return json.orders.map(function (order) { return order.fulfillmentStatus + ':' + (order.trackingNumber || ''); }); })`);
    assert.equal(statuses.length, 7);
    assert.ok(statuses.every((row) => row === 'paid:'));
    assert.deepEqual(posts, []);
  } finally {
    if (page) page.ws.close();
    if (chrome) chrome.chrome.kill();
    server.close();
  }
});

async function printFittingOrders(count, artifactName) {
  const s = stores();
  const { app, handleStripeEvent } = createApp({
    inventory: s.inventory,
    notify: s.notify,
    stripe: fakeStripe(),
    adminToken: TOKEN,
    serveStatic: true,
    automaticTax: false,
    publicSiteUrl: 'http://127.0.0.1',
    resendApiKey: '',
  });
  for (let i = 0; i < count; i += 1) {
    await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_fit_' + count + '_' + i, 'Guest ' + (i + 1), {
      line1: (200 + i) + ' Oak St',
      city: 'Irvine',
      state: 'CA',
      postal_code: '92618',
      country: 'US',
    }));
  }
  const server = await listen(app);
  const port = server.address().port;
  const posts = [];
  server.on('request', (req) => {
    if (req.method === 'POST' && String(req.url).includes('/status')) posts.push(req.url);
  });
  let chrome;
  let page;
  try {
    chrome = await launchChrome();
    const tab = await openPage(chrome.port, 'http://127.0.0.1:' + port + '/shop/admin/');
    page = await connect(tab.webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor(page, 'document.querySelector("[data-login-form]")');
    await evaluate(page, `(function () {
      document.querySelector('input[name="token"]').value = ${JSON.stringify(TOKEN)};
      document.querySelector('[data-login-form]').requestSubmit();
    })()`);
    await waitFor(page, 'document.querySelectorAll("[data-orders] tr").length === ' + count);
    await evaluate(page, 'window.print = function () { window.__printed = (window.__printed || 0) + 1; }; document.querySelector("[data-select-ship]").click();');
    await evaluate(page, 'document.querySelector("[data-print-labels]").click()');
    await waitFor(page, 'window.__printed === 1');
    await page.send('Emulation.setEmulatedMedia', { media: 'print' });
    const printed = await evaluate(page, `({
      glyphs: (function () {
        var inch = document.createElement('div');
        inch.style.cssText = 'width:1in;height:1in;position:absolute;left:0;top:0';
        document.body.appendChild(inch);
        var inchPx = inch.getBoundingClientRect().height;
        inch.remove();
        function ink(font, text) {
          var scale = 8;
          var probe = document.createElement('canvas').getContext('2d');
          probe.font = font;
          var px = parseFloat((/([\\d.]+)px/.exec(font) || [0, 16])[1]);
          var width = Math.ceil(probe.measureText(text).width) + 8;
          var height = Math.ceil(px * 3) + 8;
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(width, 8) * scale;
          canvas.height = height * scale;
          var ctx = canvas.getContext('2d');
          ctx.scale(scale, scale);
          ctx.font = font;
          ctx.textBaseline = 'alphabetic';
          ctx.fillStyle = '#000';
          ctx.fillText(text, 2, Math.ceil(px * 2));
          var data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          var minY = canvas.height;
          var maxY = -1;
          for (var y = 0; y < canvas.height; y++) {
            for (var x = 0; x < canvas.width; x++) {
              if (data[(y * canvas.width + x) * 4 + 3] > 16) {
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
              }
            }
          }
          return maxY < 0 ? 0 : ((maxY - minY + 1) / scale) / inchPx;
        }
        function fontOf(el) {
          var s = getComputedStyle(el);
          return s.fontStyle + ' ' + s.fontWeight + ' ' + s.fontSize + ' ' + s.fontFamily;
        }
        function minOf(el) {
          var font = fontOf(el);
          var min = Infinity;
          'acemnorsuvwxz'.split('').forEach(function (ch) {
            var h = ink(font, ch);
            if (h < min) min = h;
          });
          return { fontSize: getComputedStyle(el).fontSize, minLower: min };
        }
        return {
          from: minOf(document.querySelector('.from div:not(.name)')),
          to: minOf(document.querySelector('.to div:not(.name)')),
          toName: minOf(document.querySelector('.to .name')),
        };
      })(),
      warningHidden: document.querySelector('[data-label-warning]').hidden,
      warning: document.querySelector('[data-label-warning]').textContent,
      prints: window.__printed || 0,
      perSheet: Array.from(document.querySelectorAll('.label-sheet')).map(function (sheet) {
        return Array.from(sheet.querySelectorAll('.mail-label')).map(function (node) { return node.style.left + ' ' + node.style.top; });
      }),
      text: Array.from(document.querySelectorAll('.mail-label')).map(function (node) { return node.innerText; }).join('\\n'),
    })`);
    console.log('rendered lowercase inches', JSON.stringify(printed.glyphs));
    assert.equal(printed.warningHidden, true);
    assert.equal(printed.warning, '');
    assert.equal(printed.prints, 1);
    assert.ok(printed.glyphs.from.minLower >= 0.08, 'return address ' + printed.glyphs.from.minLower);
    assert.ok(printed.glyphs.to.minLower >= 0.08, 'ship-to ' + printed.glyphs.to.minLower);
    assert.ok(printed.glyphs.toName.minLower >= 0.08, 'ship-to name ' + printed.glyphs.toName.minLower);
    assert.equal(printed.perSheet.flat().length, count);
    assert.match(printed.text, /Domo Cafe/);
    assert.match(printed.text, /Unit R/);
    assert.doesNotMatch(printed.text, /Ste R/);
    const statuses = await evaluate(page, `fetch('/api/admin/orders', { headers: { Authorization: 'Bearer ' + ${JSON.stringify(TOKEN)} } }).then(function (res) { return res.json(); }).then(function (json) { return json.orders.map(function (order) { return order.fulfillmentStatus; }); })`);
    assert.ok(statuses.every((status) => status === 'paid'));
    assert.deepEqual(posts, []);
    const artifactDir = '/opt/cursor/artifacts';
    if (artifactName && fs.existsSync(artifactDir)) {
      const shot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      fs.writeFileSync(path.join(artifactDir, artifactName), Buffer.from(shot.data, 'base64'));
    }
    return printed;
  } finally {
    if (page) page.ws.close();
    if (chrome) chrome.chrome.kill();
    server.close();
  }
}

test('six fitting labels print on one 5163 sheet and leave four slots blank', { timeout: 60000, skip: CHROME ? false : 'Chrome is not installed' }, async () => {
  const printed = await printFittingOrders(6, 'avery-5163-six-rerun.png');
  assert.equal(printed.perSheet.length, 1);
  assert.deepEqual(printed.perSheet[0].slice().sort(), [
    '0.15625in 0.5in',
    '0.15625in 2.5in',
    '0.15625in 4.5in',
    '4.34375in 0.5in',
    '4.34375in 2.5in',
    '4.34375in 4.5in',
  ].sort());
  for (let i = 1; i <= 6; i += 1) assert.match(printed.text, new RegExp('Guest ' + i));
});

test('eleven fitting labels fill one 5163 sheet and put the eleventh on the next', { timeout: 60000, skip: CHROME ? false : 'Chrome is not installed' }, async () => {
  const printed = await printFittingOrders(11, 'avery-5163-eleven-rerun.png');
  assert.equal(printed.perSheet.length, 2);
  assert.equal(printed.perSheet[0].length, 10);
  assert.deepEqual(printed.perSheet[1], ['0.15625in 0.5in']);
  for (let i = 1; i <= 11; i += 1) assert.match(printed.text, new RegExp('Guest ' + i));
});
