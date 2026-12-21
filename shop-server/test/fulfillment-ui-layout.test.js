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

const VIEWPORTS = [
  { label: 'desktop-1920', width: 1920, height: 1080, mobile: false, split: true },
  { label: 'desktop-1440', width: 1440, height: 900, mobile: false, split: true },
  { label: 'desktop-1280', width: 1280, height: 800, mobile: false, split: true },
  { label: 'desktop-1024', width: 1024, height: 768, mobile: false, split: true },
  { label: 'ipad-768', width: 768, height: 1024, mobile: true, split: false },
  { label: 'iphone-390', width: 390, height: 844, mobile: true, split: false },
];

function mime(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
}

function syntheticOrders() {
  const ship = {
    id: 'res_a894c7bd',
    date: '2026-12-19T21:07:00.000Z',
    livemode: false,
    customerName: 'Ada Buyer',
    email: 'ada@example.com',
    phone: '+15555550100',
    fulfillmentType: 'ship',
    fulfillmentStatus: 'paid',
    fulfillmentState: 'unfulfilled',
    gross: 1794,
    tax: 99,
    detailsLoaded: true,
    missingDetails: [],
    shippingAddress: {
      name: 'Ada Buyer', line1: '100 Synthetic St', line2: 'Unit 2',
      city: 'Testville', state: 'CA', postalCode: '90000', country: 'US',
    },
    history: [{ status: 'paid', at: Date.parse('2026-12-19T21:07:00.000Z') }],
    lines: [{ variantId: 'white-chef', sku: 'white-chef', product: 'Domo Cafe Keycap Keychains — White Chef', qty: 1 }],
    fulfillment: {
      verification: { verified: 0, total: 1, complete: false, lines: [{ variantId: 'white-chef', qty: 1, verifiedQty: null, matched: false }] },
      auditLog: [],
    },
    postage: { customerShippingCents: 495 },
  };
  const pickup = Object.assign({}, ship, {
    id: 'res_pickup01',
    customerName: 'Pat Pickup',
    email: 'pat@example.com',
    fulfillmentType: 'pickup',
    shippingAddress: null,
    lines: [{ variantId: 'pink-classic', sku: 'pink-classic', product: 'Domo Cafe Keycap Keychains — Pink Classic', qty: 1 }],
    fulfillment: {
      verification: { verified: 0, total: 1, complete: false, lines: [{ variantId: 'pink-classic', qty: 1, verifiedQty: null, matched: false }] },
      auditLog: [],
    },
    postage: { customerShippingCents: 0 },
  });
  return { [ship.id]: ship, [pickup.id]: pickup };
}

function startMock() {
  const orders = syntheticOrders();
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
        return json(200, { orders: Object.values(orders), counts: { to_pick: 2, picking_packed: 0, ready_label: 0, ready_handoff: 0, in_transit: 0, delivered: 0, exceptions: 0 } });
      }
      if (url.pathname === '/api/admin/package-presets') return json(200, { presets: [{ id: 'small-mailer', label: '1 set — small mailer' }] });
      const match = url.pathname.match(/^\/api\/admin\/orders\/([^/]+)$/);
      if (match && orders[match[1]]) return json(200, orders[match[1]]);
      return json(404, { error: 'Not found' });
    }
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-layout-'));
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

test('order-row actions stay fully visible beside the work panel', { timeout: 120000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const css = fs.readFileSync(path.join(ROOT, 'shop/admin/admin.css'), 'utf8');
  assert.match(css, /fulfillment-layout\.work-open/);
  assert.match(css, /row actions stay fully visible/);

  const server = await startMock();
  const port = server.address().port;
  const chrome = await launchChrome();
  try {
    for (const viewport of VIEWPORTS) {
      const tab = await openPage(chrome.port, 'http://127.0.0.1:' + port + '/shop/admin/');
      const page = await connect(tab.webSocketDebuggerUrl);
      await page.send('Page.enable');
      await page.send('Runtime.enable');
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: viewport.mobile ? 2 : 1,
        mobile: viewport.mobile,
      });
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

      const report = await evaluate(page, `(function () {
        var work = document.querySelector('[data-work-panel]').getBoundingClientRect();
        var list = document.querySelector('[data-fulfillment-list]').getBoundingClientRect();
        var side = document.querySelector('[data-fulfillment-side]').getBoundingClientRect();
        var split = list.right <= side.left + 1;
        var stacked = side.bottom <= list.top + 2;
        var buttons = [];
        Array.from(document.querySelectorAll('[data-orders] .actions button')).forEach(function (btn) {
          btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          work = document.querySelector('[data-work-panel]').getBoundingClientRect();
          list = document.querySelector('[data-fulfillment-list]').getBoundingClientRect();
          var r = btn.getBoundingClientRect();
          var cx = r.left + r.width / 2;
          var cy = r.top + r.height / 2;
          var hit = document.elementFromPoint(cx, cy);
          buttons.push({
            text: btn.textContent,
            width: r.width,
            height: r.height,
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
            fullyInViewport: r.left >= 0 && r.right <= window.innerWidth + 1 && r.top >= 0 && r.bottom <= window.innerHeight + 1,
            fullyInList: r.left >= list.left - 1 && r.right <= list.right + 1,
            overlapsWork: !(r.right <= work.left + 1 || r.left >= work.right - 1 || r.bottom <= work.top + 1 || r.top >= work.bottom - 1),
            hitIsButton: Boolean(hit && (hit === btn || btn.contains(hit))),
            labelFits: btn.scrollWidth <= btn.clientWidth + 1,
          });
        });
        return {
          split: split,
          stacked: stacked,
          buttons: buttons,
        };
      })()`);

      if (viewport.split) assert.equal(report.split, true, viewport.label + ' should keep the order list left of the work panel');
      else assert.equal(report.stacked, true, viewport.label + ' should stack the work panel above the order cards');
      assert.ok(report.buttons.length >= 6, viewport.label + ' should show row actions for the synthetic orders');
      report.buttons.forEach(function (button) {
        assert.ok(button.width >= 72, viewport.label + ' ' + button.text + ' is too narrow');
        assert.equal(button.labelFits, true, viewport.label + ' ' + button.text + ' label is clipped');
        assert.equal(button.fullyInList, true, viewport.label + ' ' + button.text + ' extends outside the order list');
        assert.equal(button.overlapsWork, false, viewport.label + ' ' + button.text + ' overlaps the work panel');
        assert.equal(button.hitIsButton, true, viewport.label + ' ' + button.text + ' is not clickable at its center');
      });
      page.close();
    }
  } finally {
    chrome.chrome.kill();
    server.close();
  }
});
