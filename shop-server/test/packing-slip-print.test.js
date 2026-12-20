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

function mime(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
}

function syntheticOrder() {
  return {
    id: 'res_ed354ac7',
    date: '2026-12-19T21:07:00.000Z',
    livemode: false,
    customerName: 'Ada Buyer',
    email: 'ada@example.com',
    phone: '+15555550100',
    fulfillmentType: 'ship',
    fulfillmentStatus: 'packed',
    fulfillmentState: 'packed',
    gross: 1794,
    tax: 99,
    detailsLoaded: true,
    missingDetails: [],
    shippingAddress: {
      name: 'Ada Buyer', line1: '100 Synthetic St', line2: 'Unit 2',
      city: 'Testville', state: 'CA', postalCode: '90000', country: 'US',
    },
    history: [{ status: 'packed', at: Date.parse('2026-12-19T21:07:00.000Z') }],
    lines: [{ variantId: 'white-chef', sku: 'white-chef', product: 'Domo Cafe Keycap Keychains — White Chef', qty: 1 }],
    fulfillment: {
      verification: { verified: 1, total: 1, complete: true, lines: [{ variantId: 'white-chef', qty: 1, verifiedQty: 1, matched: true }] },
      auditLog: [],
    },
    postage: { customerShippingCents: 495 },
  };
}

function startMock() {
  const order = syntheticOrder();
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
        return json(200, { orders: [order], counts: { to_pick: 0, picking_packed: 1, ready_label: 0, ready_handoff: 0, in_transit: 0, delivered: 0, exceptions: 0 } });
      }
      if (url.pathname === '/api/admin/package-presets') return json(200, { presets: [] });
      if (url.pathname === '/api/admin/orders/' + order.id) return json(200, order);
      if (url.pathname === '/api/admin/orders/' + order.id + '/packing-slip') {
        return json(200, {
          kind: 'packing-slip',
          postagePurchased: false,
          orderId: order.id,
          reference: 'ED354AC7',
          date: order.date,
          customerName: order.customerName,
          fulfillmentType: 'ship',
          shipTo: ['Ada Buyer', '100 Synthetic St', 'Unit 2', 'Testville, CA 90000'],
          lines: order.lines,
        });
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-slip-print-'));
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

function pdfPageCount(buffer) {
  return (buffer.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
}

async function printedSlip(viewport, fireAfterprintEarly) {
  const server = await startMock();
  const chrome = await launchChrome();
  let page;
  try {
    const tab = await openPage(chrome.port, 'http://127.0.0.1:' + server.address().port + '/shop/admin/');
    page = await connect(tab.webSocketDebuggerUrl);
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
      return row.innerText.indexOf('ED354AC7') !== -1;
    }).querySelector('button').click()`);
    await waitFor(page, '!document.querySelector("[data-work-panel]").hidden');
    await evaluate(page, 'document.querySelector("[data-work-slip]").click()');
    await waitFor(page, 'document.querySelector("[data-slip-preview] .slip")');
    const preview = await evaluate(page, 'document.querySelector("[data-slip-preview]").innerText');
    assert.match(preview, /Packing slip/);
    assert.match(preview, /SHIP ED354AC7/);
    assert.match(preview, /Ship to/i);
    assert.match(preview, /Ada Buyer/);
    assert.match(preview, /100 Synthetic St/);
    assert.match(preview, /White Chef/);

    await evaluate(page, `window.print = function () {
      window.__printed = (window.__printed || 0) + 1;
      ${fireAfterprintEarly ? "window.dispatchEvent(new Event('afterprint'));" : ''}
    };`);
    await evaluate(page, `Array.from(document.querySelectorAll('[data-slip-preview] button')).find(function (btn) {
      return btn.textContent === 'Open print dialog';
    }).click()`);
    await waitFor(page, 'window.__printed === 1');
    if (fireAfterprintEarly) await new Promise((resolve) => setTimeout(resolve, 300));

    const duringPrintCall = await evaluate(page, `({
      printing: document.body.classList.contains('printing'),
      printReady: document.querySelector('[data-slips]').classList.contains('print-ready'),
      slips: document.querySelectorAll('[data-slips] .slip').length,
    })`);
    await page.send('Emulation.setEmulatedMedia', { media: 'print' });
    const printed = await evaluate(page, `({
      printing: document.body.classList.contains('printing'),
      printReady: document.querySelector('[data-slips]').classList.contains('print-ready'),
      screenDisplay: getComputedStyle(document.querySelector('.screen')).display,
      slipsDisplay: getComputedStyle(document.querySelector('[data-slips]')).display,
      slipCount: document.querySelectorAll('[data-slips] .slip').length,
      visibleText: document.body.innerText,
    })`);
    const pdf = await page.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
    const pdfBuffer = Buffer.from(pdf.data, 'base64');
    return { duringPrintCall, printed, pdfPages: pdfPageCount(pdfBuffer), pdfBytes: pdfBuffer.length };
  } finally {
    if (page) page.close();
    chrome.chrome.kill();
    server.close();
  }
}

function assertSlipOnly(result, label) {
  assert.equal(result.duringPrintCall.slips, 1, label + ' should place one packing slip in the print root');
  assert.equal(result.duringPrintCall.printReady, true, label + ' should keep the print root ready after print() returns');
  assert.equal(result.printed.screenDisplay, 'none', label + ' printed output should hide the admin page');
  assert.equal(result.printed.slipsDisplay, 'block', label + ' printed output should show the packing slip');
  assert.equal(result.printed.slipCount, 1, label + ' should print one packing slip');
  assert.match(result.printed.visibleText, /Packing slip/);
  assert.match(result.printed.visibleText, /SHIP ED354AC7/);
  assert.match(result.printed.visibleText, /Ship to/i);
  assert.match(result.printed.visibleText, /Ada Buyer/);
  assert.match(result.printed.visibleText, /100 Synthetic St/);
  assert.match(result.printed.visibleText, /Unit 2/);
  assert.match(result.printed.visibleText, /Testville, CA 90000/);
  assert.match(result.printed.visibleText, /Ship from/i);
  assert.match(result.printed.visibleText, /Domo Cafe Keycap Keychains — White Chef/);
  assert.match(result.printed.visibleText, /Thank you for supporting Domo Cafe/);
  assert.doesNotMatch(result.printed.visibleText, /To-Pick/);
  assert.doesNotMatch(result.printed.visibleText, /Picking & Packed/);
  assert.doesNotMatch(result.printed.visibleText, /Work order/);
  assert.doesNotMatch(result.printed.visibleText, /Print slips for all paid/);
  assert.doesNotMatch(result.printed.visibleText, /Batch handoff/);
  assert.doesNotMatch(result.printed.visibleText, /\bStock\b/);
  assert.equal(result.pdfPages, 1, label + ' should print one page per packing slip, got ' + result.pdfPages);
}

test('packing slip print CSS and script keep the slip layout if afterprint fires early', () => {
  const adminJs = fs.readFileSync(path.join(ROOT, 'shop/admin/admin.js'), 'utf8');
  const adminCss = fs.readFileSync(path.join(ROOT, 'shop/admin/admin.css'), 'utf8');
  const printer = adminJs.slice(adminJs.indexOf('function openPrint'), adminJs.indexOf('function printSlips'));
  assert.match(adminCss, /\[data-slips\]\.print-ready/);
  assert.match(adminCss, /iPhone Safari fires afterprint/);
  assert.match(printer, /print-ready/);
  assert.match(printer, /watchSlipPrintEnd/);
  assert.doesNotMatch(printer, /classList\.remove\('printing'\)/);
  assert.match(adminJs, /iPhone Safari fires afterprint as soon as the print sheet opens/);
  assert.match(adminJs, /shipTo: data.shipTo/);
  assert.doesNotMatch(printer, /\/shipping\/purchase/);
});

test('iPhone print preview keeps only the packing slip when afterprint fires immediately', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const result = await printedSlip({ width: 390, height: 844, mobile: true }, true);
  assert.equal(result.duringPrintCall.printing, true, 'early afterprint must not drop the packing-slip print class');
  assertSlipOnly(result, 'iPhone');
});

test('desktop packing slip print still shows only the packing slip', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const result = await printedSlip({ width: 1280, height: 900, mobile: false }, false);
  assert.equal(result.duringPrintCall.printing, true);
  assertSlipOnly(result, 'desktop');
});
