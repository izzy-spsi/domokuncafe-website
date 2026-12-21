const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('node:child_process');

const TOKEN = 'synthetic-admin-token-0123456789';
const ROOT = path.join(__dirname, '../..');
const CHROME = ['/usr/local/bin/google-chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((file) => fs.existsSync(file));

/* Arrival order is deliberately not price order. "10.20" would sort before
 * "9.50" as text, so the UI must sort by numeric cents. The two $9.50 rates
 * must keep their arrival order. */
const SYNTHETIC_RATES = [
  { object_id: 'rate_ten', provider: 'USPS', service: 'Priority', amount_cents: 1020, estimated_days: 2, purchasable: true, disabledReason: null },
  { object_id: 'rate_nine_a', provider: 'USPS', service: 'Ground', amount_cents: 950, estimated_days: 4, purchasable: true, disabledReason: null },
  { object_id: 'rate_cheap', provider: 'USPS', service: 'Ground Advantage', amount_cents: 612, estimated_days: 3, purchasable: true, disabledReason: null },
  { object_id: 'rate_priority', provider: 'UPS', service: 'Priority', amount_cents: 1500, estimated_days: 1, purchasable: false, disabledReason: 'UPS disabled for now' },
  { object_id: 'rate_nine_b', provider: 'UPS', service: 'Ground', amount_cents: 950, estimated_days: 5, purchasable: false, disabledReason: 'UPS disabled for now' },
];

function mime(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
}

function startMock() {
  const order = {
    id: 'res_a894c7bd',
    date: '2026-12-19T21:07:00.000Z',
    livemode: false,
    customerName: 'Ada Buyer',
    email: 'ada@example.com',
    fulfillmentType: 'ship',
    fulfillmentStatus: 'packed',
    fulfillmentState: 'packed',
    gross: 1794,
    tax: 99,
    detailsLoaded: true,
    missingDetails: [],
    shippingAddress: {
      name: 'Ada Buyer', line1: '100 Synthetic St', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US',
    },
    history: [{ status: 'paid', at: 1 }, { status: 'packed', at: 2 }],
    lines: [{ variantId: 'white-chef', sku: 'white-chef', product: 'Domo Cafe Keycap Keychains — White Chef', qty: 1 }],
    fulfillment: {
      verification: { verified: 1, total: 1, complete: true, lines: [{ variantId: 'white-chef', qty: 1, verifiedQty: 1, matched: true }] },
      auditLog: [],
    },
    postage: { customerShippingCents: 495 },
  };
  const purchases = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/health') return json(200, { automaticTax: false, admin: true });
    if (url.pathname.startsWith('/api/admin/')) {
      const auth = String(req.headers.authorization || '');
      if (url.pathname !== '/api/admin/login' && auth !== 'Bearer ' + TOKEN) return json(401, { error: 'Wrong or missing admin token.' });
      if (url.pathname === '/api/admin/login') return json(200, { token: TOKEN, user: { id: 'break-glass', role: 'admin', name: 'Synthetic admin' } });
      if (url.pathname === '/api/admin/session') return json(200, { user: { id: 'break-glass', role: 'admin', name: 'Synthetic admin' } });
      if (url.pathname === '/api/admin/orders' || url.pathname === '/api/admin/queues') {
        return json(200, { orders: [order], counts: { to_pick: 0, picking_packed: 1, ready_label: 1, ready_handoff: 0, in_transit: 0, delivered: 0, exceptions: 0 } });
      }
      if (url.pathname === '/api/admin/package-presets') return json(200, { presets: [{ id: 'small-mailer', label: '1 set — small mailer' }] });
      if (url.pathname === '/api/admin/orders/' + order.id) return json(200, order);
      if (url.pathname === '/api/admin/orders/' + order.id + '/shipping' && req.method === 'GET') {
        return json(200, {
          orderId: order.id,
          customerShippingCents: 495,
          actualLabelCostCents: null,
          shipment: { status: 'quoted', rates: SYNTHETIC_RATES },
          config: { configured: true, provider: 'shippo', mode: 'test' },
        });
      }
      if (url.pathname === '/api/admin/orders/' + order.id + '/shipping/purchase' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          purchases.push(body);
          json(200, {
            orderId: order.id,
            customerShippingCents: 495,
            actualLabelCostCents: null,
            shipment: { status: 'quoted', rates: SYNTHETIC_RATES },
            config: { configured: true, provider: 'shippo', mode: 'test' },
          });
        });
        return;
      }
      return json(404, { error: 'Not found' });
    }
    if (url.pathname === '/__purchases') return json(200, { purchases });
    let filePath = path.join(ROOT, url.pathname === '/' ? 'index.html' : url.pathname);
    if (url.pathname.endsWith('/')) filePath = path.join(ROOT, url.pathname, 'index.html');
    if (!filePath.startsWith(ROOT)) {
      res.writeHead(403);
      return res.end('forbidden');
    }
    fs.readFile(filePath, (error, data) => {
      if (error) {
        res.writeHead(404);
        return res.end('missing');
      }
      res.writeHead(200, { 'Content-Type': mime(filePath) });
      res.end(data);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-rates-'));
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

test('postage rates display cheapest first and buy buttons keep rate identity', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const adminJs = fs.readFileSync(path.join(ROOT, 'shop/admin/admin.js'), 'utf8');
  assert.match(adminJs, /function ratesByPrice/);
  assert.match(adminJs, /buyRate\(rate\.object_id\)/);
  assert.match(adminJs, /Buy disabled/);
  assert.match(adminJs, /UPS disabled for now/);
  assert.doesNotMatch(adminJs, /\.innerHTML\s*=/);

  const arrival = SYNTHETIC_RATES.map((rate) => rate.object_id + ':' + rate.amount_cents);
  assert.deepEqual(arrival, [
    'rate_ten:1020',
    'rate_nine_a:950',
    'rate_cheap:612',
    'rate_priority:1500',
    'rate_nine_b:950',
  ]);
  const asText = SYNTHETIC_RATES.map((rate) => (rate.amount_cents / 100).toFixed(2)).slice().sort();
  assert.deepEqual(asText, ['10.20', '15.00', '6.12', '9.50', '9.50']);

  const server = await startMock();
  const port = server.address().port;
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
    await evaluate(page, `Array.from(document.querySelectorAll('[data-orders] tr')).find(function (row) {
      return row.innerText.indexOf('A894C7BD') !== -1;
    }).querySelector('button').click()`);
    await waitFor(page, '!document.querySelector("[data-work-panel]").hidden');
    await evaluate(page, 'document.querySelector("[data-work-postage]").click()');
    await waitFor(page, 'document.querySelectorAll("[data-ship-rates-list] .rate-row").length === 5');

    const displayed = await evaluate(page, `Array.from(document.querySelectorAll('[data-ship-rates-list] .rate-row')).map(function (row) {
      var button = row.querySelector('button');
      return {
        id: row.getAttribute('data-rate-id'),
        buttonId: button.getAttribute('data-rate-id'),
        disabled: button.disabled,
        purchasable: row.getAttribute('data-purchasable'),
        buttonText: button.textContent,
        text: row.innerText,
      };
    })`);
    assert.deepEqual(displayed.map((row) => row.id), [
      'rate_cheap',
      'rate_nine_a',
      'rate_nine_b',
      'rate_ten',
      'rate_priority',
    ]);
    displayed.forEach((row) => assert.equal(row.buttonId, row.id));
    assert.match(displayed[0].text, /\$6\.12/);
    assert.match(displayed[1].text, /\$9\.50/);
    assert.match(displayed[2].text, /\$9\.50/);
    assert.match(displayed[3].text, /\$10\.20/);
    assert.match(displayed[4].text, /\$15\.00/);
    assert.match(displayed[1].text, /USPS Ground/);
    assert.match(displayed[2].text, /UPS Ground/);
    assert.equal(displayed[0].disabled, false);
    assert.equal(displayed[0].purchasable, 'true');
    assert.equal(displayed[0].buttonText, 'Buy this rate');
    assert.equal(displayed[1].disabled, false);
    assert.equal(displayed[1].buttonText, 'Buy this rate');
    assert.equal(displayed[2].disabled, true);
    assert.equal(displayed[2].purchasable, 'false');
    assert.equal(displayed[2].buttonText, 'Buy disabled');
    assert.match(displayed[2].text, /UPS disabled for now/);
    assert.equal(displayed[3].disabled, false);
    assert.equal(displayed[3].buttonText, 'Buy this rate');
    assert.equal(displayed[4].disabled, true);
    assert.equal(displayed[4].buttonText, 'Buy disabled');
    assert.match(displayed[4].text, /UPS Priority/);

    await evaluate(page, 'window.confirm = function () { return true; };');
    await evaluate(page, `Array.from(document.querySelectorAll('[data-ship-rates-list] .rate-row')).find(function (row) {
      return row.getAttribute('data-rate-id') === 'rate_nine_b';
    }).querySelector('button').click()`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const blocked = await fetch('http://127.0.0.1:' + port + '/__purchases').then((res) => res.json());
    assert.equal(blocked.purchases.length, 0);

    await evaluate(page, 'document.querySelector("[data-ship-rates-list] .rate-row button").click()');
    await waitFor(page, 'true');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const purchases = await fetch('http://127.0.0.1:' + port + '/__purchases').then((res) => res.json());
    assert.equal(purchases.purchases.length, 1);
    assert.equal(purchases.purchases[0].rateId, 'rate_cheap');
    page.close();
  } finally {
    chrome.chrome.kill();
    server.close();
  }
});
