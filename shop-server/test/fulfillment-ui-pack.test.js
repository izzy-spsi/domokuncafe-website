const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('node:child_process');
const { canTransition, requireVerified } = require('../fulfillment');

const TOKEN = 'synthetic-admin-token-0123456789';
const ROOT = path.join(__dirname, '../..');
const CHROME = ['/usr/local/bin/google-chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((file) => fs.existsSync(file));

function mime(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
}

function makeOrder(id, type) {
  const pickup = type === 'pickup';
  return {
    id,
    date: '2026-12-19T21:07:00.000Z',
    livemode: false,
    customerName: pickup ? 'Pat Pickup' : 'Ada Buyer',
    email: pickup ? 'pat@example.com' : 'ada@example.com',
    fulfillmentType: type,
    fulfillmentStatus: 'paid',
    fulfillmentState: 'unfulfilled',
    gross: 1794,
    tax: 99,
    detailsLoaded: true,
    missingDetails: [],
    shippingAddress: pickup ? null : {
      name: 'Ada Buyer', line1: '100 Synthetic St', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US',
    },
    history: [{ status: 'paid', at: Date.parse('2026-12-19T21:07:00.000Z') }],
    lines: [{
      variantId: pickup ? 'pink-classic' : 'white-chef',
      sku: pickup ? 'pink-classic' : 'white-chef',
      product: pickup ? 'Domo Cafe Keycap Keychains — Pink Classic' : 'Domo Cafe Keycap Keychains — White Chef',
      qty: 1,
    }],
    fulfillment: {
      verification: {
        verified: 0, total: 1, complete: false,
        lines: [{ variantId: pickup ? 'pink-classic' : 'white-chef', qty: 1, verifiedQty: null, matched: false }],
      },
      auditLog: [],
    },
    postage: { customerShippingCents: pickup ? 0 : 495 },
  };
}

function reservationOf(order) {
  return {
    location: order.fulfillmentType === 'pickup' ? 'cafe' : 'home',
    items: order.lines.map((line) => ({ variantId: line.variantId, qty: line.qty })),
    fulfillment: {
      status: order.fulfillmentStatus,
      verification: {
        complete: order.fulfillment.verification.complete,
        lines: Object.fromEntries(order.fulfillment.verification.lines.map((row) => [row.variantId, {
          verifiedQty: row.verifiedQty,
          by: row.matched ? 'synthetic' : null,
        }])),
      },
    },
  };
}

function startMock() {
  const orders = {
    res_a894c7bd: makeOrder('res_a894c7bd', 'ship'),
    res_pickup01: makeOrder('res_pickup01', 'pickup'),
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const readBody = () => new Promise((resolve) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
        catch (error) { resolve({}); }
      });
    });
    if (url.pathname === '/api/health') return json(200, { automaticTax: false, admin: true });
    if (url.pathname.startsWith('/api/admin/')) {
      const auth = String(req.headers.authorization || '');
      if (url.pathname !== '/api/admin/login' && auth !== 'Bearer ' + TOKEN) return json(401, { error: 'Wrong or missing admin token.' });
      if (url.pathname === '/api/admin/login') return json(200, { token: TOKEN, user: { id: 'break-glass', role: 'admin', name: 'Synthetic admin' } });
      if (url.pathname === '/api/admin/session') return json(200, { user: { id: 'break-glass', role: 'admin', name: 'Synthetic admin' } });
      if (url.pathname === '/api/admin/orders' || url.pathname === '/api/admin/queues') {
        return json(200, { orders: Object.values(orders), counts: { to_pick: 2, picking_packed: 0, ready_label: 0, ready_handoff: 0, in_transit: 0, delivered: 0, exceptions: 0 } });
      }
      if (url.pathname === '/api/admin/package-presets') return json(200, { presets: [] });
      const match = url.pathname.match(/^\/api\/admin\/orders\/([^/]+)(?:\/(.*))?$/);
      if (match && orders[match[1]]) {
        const order = orders[match[1]];
        const rest = match[2] || '';
        if (!rest && req.method === 'GET') return json(200, order);
        if (rest === 'fulfillment/verify' && req.method === 'POST') {
          return readBody().then((body) => {
            const row = (body.lines || [])[0] || {};
            const line = order.lines[0];
            if (Number(row.verifiedQty) !== line.qty) return json(409, { error: 'Counted quantity must match the ordered quantity.' });
            order.fulfillment.verification = {
              verified: 1, total: 1, complete: true,
              lines: [{ variantId: line.variantId, qty: 1, verifiedQty: 1, matched: true }],
            };
            order.fulfillment.auditLog.push({ at: Date.now(), by: 'break-glass (admin)', action: 'verify', from: order.fulfillmentState, to: order.fulfillmentState });
            json(200, order);
          });
        }
        if (rest === 'fulfillment/transition' && req.method === 'POST') {
          return readBody().then((body) => {
            const reservation = reservationOf(order);
            if (!canTransition(reservation, body.status)) {
              return json(400, { error: 'Cannot move a ' + order.fulfillmentState + ' order to ' + body.status + '.' });
            }
            if (body.status === 'packed') {
              try { requireVerified(reservation); }
              catch (error) { return json(409, { error: error.message }); }
            }
            const from = order.fulfillmentState;
            if (body.status === 'packed') {
              order.fulfillmentState = 'packed';
              order.fulfillmentStatus = 'packed';
            } else if (body.status === 'picked_up') {
              order.fulfillmentState = 'delivered';
              order.fulfillmentStatus = 'picked_up';
            } else if (body.status === 'picking') {
              order.fulfillmentState = 'picking';
            }
            order.history.push({ status: body.status === 'picked_up' ? 'picked_up' : order.fulfillmentState, at: Date.now() });
            order.fulfillment.auditLog.push({ at: Date.now(), by: 'break-glass (admin)', action: 'transition', from, to: order.fulfillmentState });
            json(200, order);
          });
        }
      }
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-pack-'));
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

async function signIn(page) {
  await waitFor(page, 'document.querySelector("[data-login-form]")');
  await evaluate(page, `(function () {
    document.querySelector('details').open = true;
    document.querySelector('input[name="token"]').value = ${JSON.stringify(TOKEN)};
    document.querySelector('[data-login-form]').requestSubmit();
  })()`);
  await waitFor(page, 'document.querySelector("[data-orders] tr")');
}

test('verified unfulfilled ship orders can mark packed without start picking', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const server = await startMock();
  const port = server.address().port;
  const chrome = await launchChrome();
  try {
    const tab = await openPage(chrome.port, 'http://127.0.0.1:' + port + '/shop/admin/');
    const page = await connect(tab.webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await signIn(page);

    await evaluate(page, `Array.from(document.querySelectorAll('[data-orders] tr')).find(function (row) {
      return row.innerText.indexOf('A894C7BD') !== -1;
    }).querySelector('button').click()`);
    await waitFor(page, '!document.querySelector("[data-work-panel]").hidden');
    await evaluate(page, 'document.querySelector("[data-work-pack]").click()');
    await waitFor(page, 'document.querySelector("[data-work-error]").textContent.length > 0');
    const blocked = await evaluate(page, `({
      error: document.querySelector('[data-work-error]').textContent,
      state: document.querySelector('[data-work-state]').textContent
    })`);
    assert.match(blocked.error, /Verify every SKU|count/i);
    assert.match(blocked.state, /Unfulfilled/);

    await evaluate(page, `document.querySelector('[data-work-verify] input').value = '1'; document.querySelector('[data-work-verify] button').click()`);
    await waitFor(page, 'document.querySelector("[data-work-progress]").textContent.indexOf("ready to pack") !== -1');
    const ready = await evaluate(page, 'document.querySelector("[data-work-next-text]").textContent');
    assert.match(ready, /mark packed/i);
    await evaluate(page, 'document.querySelector("[data-work-pack]").click()');
    await waitFor(page, 'document.querySelector("[data-work-state]").textContent.indexOf("Packed") !== -1');
    const packed = await evaluate(page, `({
      state: document.querySelector('[data-work-state]').textContent,
      path: document.querySelector('[data-work-path]').innerText,
      error: document.querySelector('[data-work-error]').textContent,
      next: document.querySelector('[data-work-next-text]').textContent
    })`);
    assert.match(packed.state, /Packed/);
    assert.equal(packed.error, '');
    assert.match(packed.path, /Packed · current/);
    assert.match(packed.path, /Picking · not recorded/);
    assert.doesNotMatch(packed.path, /Picking · done/);
    assert.equal(packed.next.indexOf('Postage / rates') !== -1, true);

    await evaluate(page, 'document.querySelector("[data-work-close]").click()');
    await evaluate(page, `Array.from(document.querySelectorAll('[data-orders] tr')).find(function (row) {
      return row.innerText.indexOf('Pat Pickup') !== -1;
    }).querySelector('button').click()`);
    await waitFor(page, 'document.querySelector("[data-work-path-label]").textContent.indexOf("Cafe pickup") !== -1');
    await evaluate(page, `document.querySelector('[data-work-verify] input').value = '1'; document.querySelector('[data-work-verify] button').click()`);
    await waitFor(page, 'document.querySelector("[data-work-progress]").textContent.indexOf("ready to pack") !== -1');
    await evaluate(page, 'document.querySelector("[data-work-pack]").click()');
    await waitFor(page, 'document.querySelector("[data-work-state]").textContent.indexOf("Packed") !== -1');
    await evaluate(page, 'document.querySelector("[data-work-picked-up]").click()');
    await waitFor(page, 'document.querySelector("[data-work-state]").textContent.indexOf("Delivered") !== -1 || document.querySelector("[data-work-state]").textContent.indexOf("Picked up") !== -1');
    const pickup = await evaluate(page, 'document.querySelector("[data-work-path]").innerText');
    assert.match(pickup, /Picked up · current/);
    page.close();
  } finally {
    chrome.chrome.kill();
    server.close();
  }
});
