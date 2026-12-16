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

async function paidOrder(inventory, handleStripeEvent, session, location) {
  const held = await inventory.reserve({
    items: [{ variantId: 'pink-classic', qty: 1 }],
    location: location || 'home',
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

test('one oversized address stops the whole selected batch', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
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

test('six fitting labels print on one 5163 sheet and leave four slots blank', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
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

test('eleven fitting labels fill one 5163 sheet and put the eleventh on the next', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const printed = await printFittingOrders(11, 'avery-5163-eleven-rerun.png');
  assert.equal(printed.perSheet.length, 2);
  assert.equal(printed.perSheet[0].length, 10);
  assert.deepEqual(printed.perSheet[1], ['0.15625in 0.5in']);
  for (let i = 1; i <= 11; i += 1) assert.match(printed.text, new RegExp('Guest ' + i));
});

function postStatus(port, id, body) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/admin/orders/' + id + '/status',
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function openStaff(port) {
  const chrome = await launchChrome();
  const tab = await openPage(chrome.port, 'http://127.0.0.1:' + port + '/shop/admin/');
  const page = await connect(tab.webSocketDebuggerUrl);
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1400, deviceScaleFactor: 1, mobile: false });
  await waitFor(page, 'document.querySelector("[data-login-form]")');
  await evaluate(page, `(function () {
    document.querySelector('input[name="token"]').value = ${JSON.stringify(TOKEN)};
    document.querySelector('[data-login-form]').requestSubmit();
  })()`);
  await waitFor(page, 'document.querySelector("[data-orders] tr")');
  await evaluate(page, 'window.print = function () { window.__printed = (window.__printed || 0) + 1; };');
  return { chrome, page };
}

test('changing the filter does not silently print hidden selected orders', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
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
  const ada = await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_ada', 'Ada Paid', { line1: '1 Ada St', city: 'Irvine', state: 'CA', postal_code: '92618', country: 'US' }));
  const bea = await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_bea', 'Bea Paid', { line1: '2 Bea St', city: 'Irvine', state: 'CA', postal_code: '92618', country: 'US' }));
  const cam = await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_cam', 'Cam Packed', { line1: '3 Cam St', city: 'Irvine', state: 'CA', postal_code: '92618', country: 'US' }));
  const dee = await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_dee', 'Dee Packed', { line1: '4 Dee St', city: 'Irvine', state: 'CA', postal_code: '92618', country: 'US' }));
  await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_bo', 'Bo Pickup', { line1: '9 Cafe St', city: 'Irvine', state: 'CA', postal_code: '92618', country: 'US' }), 'cafe');
  const server = await listen(app);
  const port = server.address().port;
  const posts = [];
  server.on('request', (req) => {
    if (req.method === 'POST' && String(req.url).includes('/status')) posts.push(req.url);
  });
  assert.equal(await postStatus(port, cam, { status: 'packed' }), 200);
  assert.equal(await postStatus(port, dee, { status: 'packed' }), 200);
  posts.length = 0;
  let chrome;
  let page;
  try {
    ({ chrome, page } = await openStaff(port));
    await waitFor(page, 'document.querySelectorAll("[data-orders] tr").length === 5');
    const pickupDisabled = await evaluate(page, `Array.from(document.querySelectorAll('[data-orders] tr')).some(function (row) {
      return row.innerText.indexOf('Bo Pickup') !== -1 && row.querySelector('input[type="checkbox"]').disabled && row.innerText.indexOf('Mailing label') === -1;
    })`);
    assert.equal(pickupDisabled, true);
    await evaluate(page, `(function () {
      document.querySelectorAll('[data-orders] tr').forEach(function (row) {
        var box = row.querySelector('input[type="checkbox"]');
        if (!box || box.disabled) return;
        var want = row.innerText.indexOf('Ada Paid') !== -1 || row.innerText.indexOf('Bea Paid') !== -1;
        if (want && !box.checked) box.click();
      });
    })()`);
    await evaluate(page, `(function () {
      var filter = document.querySelector('[data-filter]');
      filter.value = 'packed';
      filter.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const hidden = await evaluate(page, `({
      note: document.querySelector('[data-hidden-selection]').textContent,
      noteHidden: document.querySelector('[data-hidden-selection]').hidden,
      button: document.querySelector('[data-print-labels]').textContent,
      visibleChecked: Array.from(document.querySelectorAll('[data-orders] tr')).filter(function (row) {
        var box = row.querySelector('input[type="checkbox"]');
        return box && box.checked;
      }).length,
    })`);
    assert.equal(hidden.noteHidden, false);
    assert.match(hidden.note, /hidden by this filter/);
    assert.match(hidden.note, /Ada Paid/);
    assert.match(hidden.note, /Bea Paid/);
    assert.equal(hidden.visibleChecked, 0);
    assert.equal(hidden.button, 'Print labels for selected (0 shown)');
    await evaluate(page, 'document.querySelector("[data-select-ship]").click()');
    const afterAll = await evaluate(page, 'document.querySelector("[data-print-labels]").textContent');
    assert.equal(afterAll, 'Print labels for selected (2 shown)');
    const artifactDir = '/opt/cursor/artifacts';
    if (fs.existsSync(artifactDir)) {
      const shot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      fs.writeFileSync(path.join(artifactDir, 'label-hidden-selection.png'), Buffer.from(shot.data, 'base64'));
    }
    await evaluate(page, 'document.querySelector("[data-print-labels]").click()');
    await waitFor(page, 'window.__printed === 1');
    const firstPrint = await evaluate(page, `({
      labels: Array.from(document.querySelectorAll('.mail-label')).map(function (node) { return node.innerText; }).join('\\n'),
      count: document.querySelectorAll('.mail-label').length,
    })`);
    assert.equal(firstPrint.count, 2);
    assert.match(firstPrint.labels, /Cam Packed/);
    assert.match(firstPrint.labels, /Dee Packed/);
    assert.doesNotMatch(firstPrint.labels, /Ada Paid/);
    assert.doesNotMatch(firstPrint.labels, /Bea Paid/);
    assert.doesNotMatch(firstPrint.labels, /Bo Pickup/);
    await evaluate(page, 'document.querySelector("[data-include-hidden]").click()');
    const included = await evaluate(page, 'document.querySelector("[data-print-labels]").textContent');
    assert.match(included, /including 2 hidden/);
    await evaluate(page, 'document.querySelector("[data-print-labels]").click()');
    await waitFor(page, 'window.__printed === 2');
    const secondPrint = await evaluate(page, `Array.from(document.querySelectorAll('.mail-label')).map(function (node) { return node.innerText; }).join('\\n')`);
    assert.match(secondPrint, /Ada Paid/);
    assert.match(secondPrint, /Bea Paid/);
    assert.match(secondPrint, /Cam Packed/);
    assert.match(secondPrint, /Dee Packed/);
    assert.doesNotMatch(secondPrint, /Bo Pickup/);
    await evaluate(page, 'document.querySelector("[data-clear-selection]").click()');
    const cleared = await evaluate(page, `({
      noteHidden: document.querySelector('[data-hidden-selection]').hidden,
      includeHidden: document.querySelector('[data-include-hidden-label]').hidden,
      button: document.querySelector('[data-print-labels]').textContent,
      checked: Array.from(document.querySelectorAll('[data-orders] input[type="checkbox"]')).filter(function (box) { return box.checked && !box.disabled; }).length,
    })`);
    assert.equal(cleared.noteHidden, true);
    assert.equal(cleared.includeHidden, true);
    assert.equal(cleared.button, 'Print labels for selected');
    assert.equal(cleared.checked, 0);
    assert.deepEqual(posts, []);
  } finally {
    if (page) page.ws.close();
    if (chrome) chrome.chrome.kill();
    server.close();
  }
});

test('a manual six-order subset skips extra ship orders and pickup', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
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
  for (let i = 1; i <= 8; i += 1) {
    await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_subset_' + i, 'Subset ' + i, {
      line1: (300 + i) + ' Oak St',
      city: 'Irvine',
      state: 'CA',
      postal_code: '92618',
      country: 'US',
    }));
  }
  await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_subset_pick', 'Bo Pickup', {
    line1: '1 Cafe Ln',
    city: 'Buena Park',
    state: 'CA',
    postal_code: '90620',
    country: 'US',
  }), 'cafe');
  const server = await listen(app);
  const port = server.address().port;
  const posts = [];
  server.on('request', (req) => {
    if (req.method === 'POST' && String(req.url).includes('/status')) posts.push(req.url);
  });
  let chrome;
  let page;
  try {
    ({ chrome, page } = await openStaff(port));
    await waitFor(page, 'document.querySelectorAll("[data-orders] tr").length === 9');
    const pickupDisabled = await evaluate(page, `Array.from(document.querySelectorAll('[data-orders] tr')).some(function (row) {
      return row.innerText.indexOf('Bo Pickup') !== -1 && row.querySelector('input[type="checkbox"]').disabled;
    })`);
    assert.equal(pickupDisabled, true);
    await evaluate(page, `(function () {
      var want = ['Subset 1', 'Subset 2', 'Subset 3', 'Subset 4', 'Subset 5', 'Subset 6'];
      document.querySelectorAll('[data-orders] tr').forEach(function (row) {
        var box = row.querySelector('input[type="checkbox"]');
        if (!box || box.disabled) return;
        var on = want.some(function (name) { return row.innerText.indexOf(name) !== -1; });
        if (on && !box.checked) box.click();
      });
    })()`);
    const button = await evaluate(page, 'document.querySelector("[data-print-labels]").textContent');
    assert.equal(button, 'Print labels for selected (6)');
    await evaluate(page, 'document.querySelector("[data-print-labels]").click()');
    await waitFor(page, 'window.__printed === 1');
    await page.send('Emulation.setEmulatedMedia', { media: 'print' });
    const printed = await evaluate(page, `({
      count: document.querySelectorAll('.mail-label').length,
      sheets: document.querySelectorAll('.label-sheet').length,
      text: Array.from(document.querySelectorAll('.mail-label')).map(function (node) { return node.innerText; }).join('\\n'),
    })`);
    assert.equal(printed.sheets, 1);
    assert.equal(printed.count, 6);
    for (let i = 1; i <= 6; i += 1) assert.match(printed.text, new RegExp('Subset ' + i));
    assert.doesNotMatch(printed.text, /Subset 7/);
    assert.doesNotMatch(printed.text, /Subset 8/);
    assert.doesNotMatch(printed.text, /Bo Pickup/);
    assert.match(printed.text, /Domo Cafe/);
    assert.match(printed.text, /Unit R/);
    assert.deepEqual(posts, []);
  } finally {
    if (page) page.ws.close();
    if (chrome) chrome.chrome.kill();
    server.close();
  }
});

test('refresh or a status update that changes the hidden orders resets Include hidden orders', { timeout: 90000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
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
  const addr = (n) => ({ line1: n + ' Test St', city: 'Irvine', state: 'CA', postal_code: '92618', country: 'US' });
  const ada = await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_ada', 'Ada Test', addr(1)));
  const bea = await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_bea', 'Bea Test', addr(2)));
  const cam = await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_cam', 'Cam Test', addr(3)));
  const dee = await paidOrder(s.inventory, handleStripeEvent, shipSession('cs_dee', 'Dee Test', addr(4)));
  const server = await listen(app);
  const port = server.address().port;
  const posts = [];
  server.on('request', (req) => {
    if (req.method === 'POST' && String(req.url).includes('/status')) posts.push(req.url);
  });
  const move = async (id, body) => assert.equal(await postStatus(port, id, body), 200);
  const ship = { status: 'shipped', trackingNumber: 'TEST12345', carrier: 'USPS' };
  await move(cam, { status: 'packed' });
  await move(dee, { status: 'packed' });
  posts.length = 0;
  let chrome;
  let page;
  const run = (expression) => evaluate(page, expression);
  const checkRows = (names) => run(`(function () {
    document.querySelectorAll('[data-orders] tr').forEach(function (row) {
      var box = row.querySelector('input[type="checkbox"]');
      if (!box || box.disabled) return;
      var want = ${JSON.stringify(names)}.some(function (name) { return row.innerText.indexOf(name) !== -1; });
      if (want && !box.checked) box.click();
    });
  })()`);
  const setFilter = (value) => run(`(function () {
    var filter = document.querySelector('[data-filter]');
    filter.value = ${JSON.stringify(value)};
    filter.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const state = () => run(`({
    note: document.querySelector('[data-hidden-selection]').textContent,
    includeShown: !document.querySelector('[data-include-hidden-label]').hidden,
    includeChecked: document.querySelector('[data-include-hidden]').checked,
    button: document.querySelector('[data-print-labels]').textContent,
    printed: window.__printed || 0,
    alerts: window.__alerts || [],
  })`);
  const hiddenNames = (note) => ['Ada Test', 'Bea Test', 'Cam Test', 'Dee Test'].filter((name) => note.includes(name)).sort();
  const refresh = async () => {
    const before = await run('window.__loads || 0');
    await run('document.querySelector("[data-refresh]").click()');
    await waitFor(page, '(window.__loads || 0) > ' + before);
  };
  const clickRowButton = (name, text) => run(`(function () {
    var rows = document.querySelectorAll('[data-orders] tr');
    for (var i = 0; i < rows.length; i += 1) {
      if (rows[i].innerText.indexOf(${JSON.stringify(name)}) === -1) continue;
      var buttons = rows[i].querySelectorAll('button');
      for (var j = 0; j < buttons.length; j += 1) {
        if (buttons[j].textContent === ${JSON.stringify(text)}) {
          var input = rows[i].querySelector('input[type="text"]');
          if (input) input.value = 'TEST45678';
          buttons[j].click();
          return true;
        }
      }
    }
    return false;
  })()`);
  const printLabels = async () => {
    const before = (await state()).printed;
    const alertsBeforePrint = (await state()).alerts.length;
    await run('document.querySelector("[data-print-labels]").click()');
    await waitFor(page, '(window.__printed || 0) === ' + (before + 1) + ' || (window.__alerts || []).length > ' + alertsBeforePrint);
    return run(`({
      printed: window.__printed || 0,
      alerts: window.__alerts || [],
      labels: Array.from(document.querySelectorAll('.mail-label')).map(function (node) { return node.innerText; }).join('\\n'),
    })`);
  };
  const consent = async () => {
    await run('document.querySelector("[data-include-hidden]").click()');
    const now = await state();
    assert.equal(now.includeChecked, true);
    return now;
  };
  const startFresh = async (names, filter) => {
    await run('document.querySelector("[data-clear-selection]").click()');
    await setFilter('open');
    await checkRows(names);
    await setFilter(filter);
    const now = await state();
    assert.equal(now.includeShown, true);
    assert.equal(now.includeChecked, false);
    return now;
  };
  try {
    ({ chrome, page } = await openStaff(port));
    await run(`(function () {
      window.__alerts = [];
      window.alert = function (message) { window.__alerts.push(String(message)); };
      window.confirm = function () { return true; };
      window.__loads = 0;
      var realFetch = window.fetch;
      window.fetch = function (url) {
        var result = realFetch.apply(this, arguments);
        if (String(url).indexOf('/api/admin/orders') !== -1 && (!arguments[1] || !arguments[1].method || arguments[1].method === 'GET')) {
          return result.then(function (response) { window.__loads += 1; return response; });
        }
        return result;
      };
    })()`);
    await waitFor(page, 'document.querySelectorAll("[data-orders] tr").length === 4');

    // 1. Refresh that returns the same hidden orders keeps consent.
    let now = await startFresh(['Ada Test', 'Cam Test'], 'packed');
    assert.deepEqual(hiddenNames(now.note), ['Ada Test']);
    await consent();
    await refresh();
    now = await state();
    assert.deepEqual(hiddenNames(now.note), ['Ada Test']);
    assert.equal(now.includeChecked, true, 'same hidden orders after Refresh keep consent');
    assert.match(now.button, /including 1 hidden/);
    let printed = await printLabels();
    assert.match(printed.labels, /Ada Test/);
    assert.match(printed.labels, /Cam Test/);

    // 2. Refresh, same-count replacement: hidden {Ada} becomes hidden {Cam}.
    now = await startFresh(['Ada Test', 'Cam Test'], 'packed');
    assert.deepEqual(hiddenNames(now.note), ['Ada Test']);
    await consent();
    await move(ada, { status: 'packed' });
    await move(cam, ship);
    await refresh();
    now = await state();
    assert.deepEqual(hiddenNames(now.note), ['Cam Test']);
    assert.equal(now.includeShown, true);
    assert.equal(now.includeChecked, false, 'same-count replacement of the hidden order resets consent');
    assert.equal(now.button, 'Print labels for selected (1 shown)');
    printed = await printLabels();
    assert.match(printed.labels, /Ada Test/);
    assert.doesNotMatch(printed.labels, /Cam Test/);
    await move(cam, { status: 'packed' });
    await move(ada, { status: 'paid' });
    await refresh();

    // 3. Refresh, nonempty to a different nonempty set with a smaller count: {Ada, Bea} becomes {Cam}.
    now = await startFresh(['Ada Test', 'Bea Test', 'Cam Test'], 'packed');
    assert.deepEqual(hiddenNames(now.note), ['Ada Test', 'Bea Test']);
    await consent();
    await move(ada, { status: 'packed' });
    await move(bea, { status: 'packed' });
    await move(cam, ship);
    await refresh();
    now = await state();
    assert.deepEqual(hiddenNames(now.note), ['Cam Test']);
    assert.equal(now.includeChecked, false, 'nonempty-to-nonempty hidden change on Refresh resets consent');
    printed = await printLabels();
    assert.match(printed.labels, /Ada Test/);
    assert.match(printed.labels, /Bea Test/);
    assert.doesNotMatch(printed.labels, /Cam Test/);
    await move(cam, { status: 'packed' });
    await move(ada, { status: 'paid' });
    await move(bea, { status: 'paid' });
    await refresh();

    // 4. Status update on this page: a selected shown order joins the hidden set, {Ada, Bea} becomes {Ada, Bea, Dee}.
    now = await startFresh(['Ada Test', 'Bea Test', 'Dee Test'], 'packed');
    assert.deepEqual(hiddenNames(now.note), ['Ada Test', 'Bea Test']);
    await consent();
    let loads = await run('window.__loads || 0');
    assert.equal(await clickRowButton('Dee Test', 'Mark shipped'), true);
    await waitFor(page, '(window.__loads || 0) > ' + loads);
    now = await state();
    assert.deepEqual(hiddenNames(now.note), ['Ada Test', 'Bea Test', 'Dee Test']);
    assert.equal(now.includeChecked, false, 'a hidden order joining after a status update resets consent');
    const alertsBefore = now.alerts.length;
    await run('document.querySelector("[data-print-labels]").click()');
    await waitFor(page, '(window.__alerts || []).length > ' + alertsBefore);
    now = await state();
    assert.equal(now.printed, printed.printed, 'nothing printed while every selected order is hidden and consent is reset');
    assert.match(now.alerts[now.alerts.length - 1], /hidden by this filter/);
    await move(dee, { status: 'packed' });
    await refresh();

    // 5. Status update on this page: a hidden order leaves but another stays hidden, {Ada, Bea} becomes {Bea}.
    //    Ada is packed elsewhere; the page reloads because unselected Dee is marked shipped here.
    now = await startFresh(['Ada Test', 'Bea Test'], 'packed');
    assert.deepEqual(hiddenNames(now.note), ['Ada Test', 'Bea Test']);
    await consent();
    await move(ada, { status: 'packed' });
    loads = await run('window.__loads || 0');
    assert.equal(await clickRowButton('Dee Test', 'Mark shipped'), true);
    await waitFor(page, '(window.__loads || 0) > ' + loads);
    now = await state();
    assert.deepEqual(hiddenNames(now.note), ['Bea Test']);
    assert.equal(now.includeChecked, false, 'a hidden order leaving while another stays hidden resets consent');
    printed = await printLabels();
    assert.match(printed.labels, /Ada Test/);
    assert.doesNotMatch(printed.labels, /Cam Test/);
    assert.doesNotMatch(printed.labels, /Bea Test/);
    assert.doesNotMatch(printed.labels, /Dee Test/);
    await move(dee, { status: 'packed' });
    await move(ada, { status: 'paid' });
    await refresh();

    // Existing resets still hold: filter change and Clear selection.
    now = await startFresh(['Ada Test', 'Cam Test'], 'packed');
    await consent();
    await setFilter('paid');
    now = await state();
    assert.equal(now.includeChecked, false, 'filter change resets consent');
    await consent();
    await run('document.querySelector("[data-clear-selection]").click()');
    now = await state();
    assert.equal(now.includeChecked, false, 'Clear selection resets consent');
    assert.equal(now.includeShown, false);
  } finally {
    if (page) page.ws.close();
    if (chrome) chrome.chrome.kill();
    server.close();
  }
});

test('a partial ship-to address is flagged, stops the label print, and only a confirmed Refresh from Stripe reads Stripe', { timeout: 90000 }, async (t) => {
  assert.ok(CHROME, 'Chrome is required');
  const s = stores();
  const calls = { sessions: 0, payments: 0 };
  const sessions = {};
  const stripe = {
    checkout: { sessions: { async retrieve(id) { calls.sessions += 1; return sessions[id]; } } },
    paymentIntents: { async retrieve() { calls.payments += 1; return fakeStripe().paymentIntents.retrieve(); } },
  };
  const { app, handleStripeEvent } = createApp({
    inventory: s.inventory,
    notify: s.notify,
    stripe,
    adminToken: TOKEN,
    serveStatic: true,
    automaticTax: false,
    publicSiteUrl: 'http://127.0.0.1',
    resendApiKey: '',
    sendOrderMail: async () => {},
  });
  for (let i = 0; i < 2; i += 1) {
    const session = shipSession('cs_whole_' + i, SIX[i], { line1: (200 + i) + ' Main St', city: 'Buena Park', state: 'CA', postal_code: '9062' + i, country: 'US' });
    sessions[session.id] = session;
    await paidOrder(s.inventory, handleStripeEvent, session);
  }
  const partialSession = shipSession('cs_partial_city', 'Pat Partial', { line1: '55 Elm St', city: 'Garden Grove', state: 'CA', postal_code: '92840', country: 'US' });
  sessions[partialSession.id] = partialSession;
  const partialId = await paidOrder(s.inventory, handleStripeEvent, partialSession);
  await s.inventory.setOrder(partialId, { shippingAddress: { name: 'Pat Partial', line1: '55 Elm St', line2: '', city: '', state: 'CA', postalCode: '92840', country: 'US' } });
  calls.sessions = 0;
  calls.payments = 0;
  const server = await listen(app);
  const port = server.address().port;
  const requests = [];
  server.on('request', (req) => { requests.push(req.method + ' ' + String(req.url).split('?')[0]); });
  let chrome;
  let page;
  t.after(() => {
    if (page) page.ws.close();
    if (chrome) chrome.chrome.kill();
    server.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
  const opened = await openStaff(port);
  chrome = opened.chrome;
  page = opened.page;
  const run = (expression) => evaluate(page, expression);
  await waitFor(page, 'document.querySelectorAll("[data-orders] tr").length === 3');
  await run('window.__alerts = []; window.alert = function (m) { window.__alerts.push(String(m)); }; window.__confirms = []; window.__confirmAnswer = false; window.confirm = function (m) { window.__confirms.push(String(m)); return window.__confirmAnswer === true; };');
  const notes = await run('Array.from(document.querySelectorAll("[data-missing-details]")).map(function (n) { return n.getAttribute("data-missing-details") + "|" + n.textContent; })');
  assert.equal(notes.length, 1, 'only the partial order is flagged');
  assert.ok(notes[0].startsWith(partialId + '|'));
  assert.match(notes[0], /ship-to address/);
  assert.match(notes[0], /Refresh from Stripe/);

  await run('document.querySelector("[data-select-ship]").click()');
  assert.match(await run('document.querySelector("[data-print-labels]").textContent'), /\(3\)/);
  await run('document.querySelector("[data-print-labels]").click()');
  await waitFor(page, 'window.__alerts.length > 0');
  const blocked = await run('({ alert: window.__alerts[0], prints: window.__printed || 0, sheets: document.querySelectorAll(".label-sheet").length, labels: document.querySelectorAll(".mail-label").length })');
  assert.match(blocked.alert, /no labels were printed/);
  assert.match(blocked.alert, /Refresh from Stripe/);
  assert.equal(blocked.prints, 0);
  assert.equal(blocked.sheets, 0);
  assert.equal(blocked.labels, 0);
  assert.equal(calls.sessions, 0, 'page load and label GETs did not read Stripe');
  assert.equal(calls.payments, 0);
  assert.deepEqual(requests.filter((r) => r.startsWith('POST')), []);

  // Declined confirmation: nothing is sent.
  const refreshButton = 'document.querySelector("[data-stripe-refresh=' + "'" + partialId + "'" + ']")';
  await run(refreshButton + '.click()');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await run('window.__confirms.length'), 1);
  assert.match(await run('window.__confirms[0]'), /does not send email/);
  assert.match(await run('window.__confirms[0]'), /does not change fulfillment status/);
  assert.deepEqual(requests.filter((r) => r.startsWith('POST')), []);
  assert.equal(calls.sessions, 0);

  // Confirmed: one POST for this one order, which re-reads its Checkout session.
  await run('window.__confirmAnswer = true; ' + refreshButton + '.click()');
  await waitFor(page, '!document.querySelector("[data-missing-details]")');
  assert.deepEqual(requests.filter((r) => r.startsWith('POST')), ['POST /api/admin/orders/' + partialId + '/refresh']);
  assert.equal(calls.sessions, 1);
  const statuses = await run('fetch("/api/admin/orders", { headers: { Authorization: "Bearer " + ' + JSON.stringify(TOKEN) + ' } }).then(function (r) { return r.json(); }).then(function (j) { return j.orders.map(function (o) { return o.fulfillmentStatus; }); })');
  assert.deepEqual(statuses, ['paid', 'paid', 'paid']);

  await run('document.querySelector("[data-clear-selection]").click(); document.querySelector("[data-select-ship]").click(); document.querySelector("[data-print-labels]").click();');
  await waitFor(page, 'document.querySelectorAll(".mail-label").length === 3 && (window.__printed || 0) === 1');
  const labels = await run('Array.from(document.querySelectorAll(".mail-label")).map(function (n) { return n.innerText; }).join(" / ")');
  assert.match(labels, /Garden Grove/);
  assert.equal(calls.sessions, 1, 'printing after the refresh did not read Stripe again');
  assert.deepEqual(requests.filter((r) => r.startsWith('POST') && r.includes('/status')), []);
});
