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

function syntheticOrder(overrides) {
  return Object.assign({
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
  }, overrides || {});
}

function packingSlipPayload(order) {
  const shipTo = order.shippingAddress
    ? [order.shippingAddress.name, order.shippingAddress.line1, order.shippingAddress.line2, order.shippingAddress.city + ', ' + order.shippingAddress.state + ' ' + order.shippingAddress.postalCode].filter(Boolean)
    : [];
  return {
    kind: 'packing-slip',
    postagePurchased: false,
    orderId: order.id,
    reference: String(order.id).replace(/^res_/, '').slice(0, 8).toUpperCase(),
    date: order.date,
    customerName: order.customerName,
    fulfillmentType: order.fulfillmentType,
    shipTo,
    lines: order.lines,
  };
}

function startMock(orders) {
  const listed = orders && orders.length ? orders : [syntheticOrder()];
  const byId = {};
  listed.forEach((order) => { byId[order.id] = order; });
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
        return json(200, { orders: listed, counts: { to_pick: listed.filter((order) => order.fulfillmentStatus === 'paid').length, picking_packed: listed.length, ready_label: 0, ready_handoff: 0, in_transit: 0, delivered: 0, exceptions: 0 } });
      }
      if (url.pathname === '/api/admin/package-presets') return json(200, { presets: [] });
      const orderMatch = url.pathname.match(/^\/api\/admin\/orders\/([^/]+)(?:\/packing-slip)?$/);
      if (orderMatch && byId[orderMatch[1]]) {
        if (url.pathname.endsWith('/packing-slip')) return json(200, packingSlipPayload(byId[orderMatch[1]]));
        return json(200, byId[orderMatch[1]]);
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
  while (Date.now() - start < 20000) {
    if (await evaluate(cdp, expression)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for ' + expression);
}

function pdfPageCount(buffer) {
  return (buffer.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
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

async function openSlipPreview(page) {
  await evaluate(page, `Array.from(document.querySelectorAll('[data-orders] tr')).find(function (row) {
    return row.innerText.indexOf('ED354AC7') !== -1;
  }).querySelector('button').click()`);
  await waitFor(page, '!document.querySelector("[data-work-panel]").hidden');
  await evaluate(page, 'document.querySelector("[data-work-slip]").click()');
  await waitFor(page, 'document.querySelector("[data-slip-preview] .slip")');
}

async function printedSnapshot(page) {
  await page.send('Emulation.setEmulatedMedia', { media: 'print' });
  return evaluate(page, `({
    printing: document.body.classList.contains('printing'),
    printReady: document.querySelector('[data-slips]').classList.contains('print-ready'),
    screenDisplay: getComputedStyle(document.querySelector('.screen')).display,
    slipsDisplay: getComputedStyle(document.querySelector('[data-slips]')).display,
    slipCount: document.querySelectorAll('[data-slips] .slip').length,
    visibleText: document.body.innerText,
  })`);
}

async function withAdminPage(viewport, orders, run) {
  const server = await startMock(orders);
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
    await signIn(page);
    return await run(page);
  } finally {
    if (page) page.close();
    chrome.chrome.kill();
    server.close();
  }
}

async function printedSlip(viewport, options) {
  options = options || {};
  return withAdminPage(viewport, options.orders, async (page) => {
    await openSlipPreview(page);
    const preview = await evaluate(page, 'document.querySelector("[data-slip-preview]").innerText');
    assert.match(preview, /Packing slip/);
    assert.match(preview, /SHIP ED354AC7/);
    assert.match(preview, /Ship to/i);
    assert.match(preview, /Ada Buyer/);
    assert.match(preview, /100 Synthetic St/);
    assert.match(preview, /White Chef/);

    const screenLayout = await evaluate(page, `({
      previewHidden: document.querySelector('[data-slip-preview]').hidden,
      slipsDisplay: getComputedStyle(document.querySelector('[data-slips]')).display,
      screenDisplay: getComputedStyle(document.querySelector('.screen')).display,
      adminVisible: /To-Pick/.test(document.body.innerText),
    })`);

    if (options.sharePrint) {
      const printed = await printedSnapshot(page);
      const pdf = await page.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
      const pdfBuffer = Buffer.from(pdf.data, 'base64');
      return { screenLayout, printed, pdfPages: pdfPageCount(pdfBuffer), pdfBytes: pdfBuffer.length, duringPrintCall: { slips: printed.slipCount, printReady: printed.printReady, printing: printed.printing } };
    }

    await evaluate(page, `window.print = function () {
      window.__printed = (window.__printed || 0) + 1;
      ${options.fireAfterprintEarly ? "window.dispatchEvent(new Event('afterprint'));" : ''}
    };`);
    await evaluate(page, `Array.from(document.querySelectorAll('[data-slip-preview] button')).find(function (btn) {
      return btn.textContent === 'Open print dialog';
    }).click()`);
    await waitFor(page, 'window.__printed === 1');
    if (options.fireAfterprintEarly) await new Promise((resolve) => setTimeout(resolve, 300));

    if (options.iosRepaginate) {
      await page.send('Emulation.setEmulatedMedia', { media: 'print' });
      await new Promise((resolve) => setTimeout(resolve, 80));
      await page.send('Emulation.setEmulatedMedia', { media: 'screen' });
      await evaluate(page, "window.dispatchEvent(new Event('afterprint'))");
      await new Promise((resolve) => setTimeout(resolve, 80));
      await page.send('Emulation.setEmulatedMedia', { media: 'print' });
      await new Promise((resolve) => setTimeout(resolve, 80));
      await page.send('Emulation.setEmulatedMedia', { media: 'screen' });
      await evaluate(page, "window.dispatchEvent(new Event('afterprint'))");
      await new Promise((resolve) => setTimeout(resolve, 120));
    }

    const duringPrintCall = await evaluate(page, `({
      printing: document.body.classList.contains('printing'),
      printReady: document.querySelector('[data-slips]').classList.contains('print-ready'),
      slips: document.querySelectorAll('[data-slips] .slip').length,
    })`);
    const printed = await printedSnapshot(page);
    const pdf = await page.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
    const pdfBuffer = Buffer.from(pdf.data, 'base64');
    return { screenLayout, duringPrintCall, printed, pdfPages: pdfPageCount(pdfBuffer), pdfBytes: pdfBuffer.length };
  });
}

function assertSlipOnly(result, label, expectedSlips) {
  expectedSlips = expectedSlips || 1;
  assert.equal(result.screenLayout.previewHidden, false, label + ' should still show the on-screen packing slip preview');
  assert.equal(result.screenLayout.slipsDisplay, 'none', label + ' should keep the print root hidden on screen');
  assert.notEqual(result.screenLayout.screenDisplay, 'none', label + ' should keep the admin layout on screen');
  assert.equal(result.screenLayout.adminVisible, true, label + ' should keep the admin page usable on screen');
  assert.equal(result.duringPrintCall.slips, expectedSlips, label + ' should place packing slips in the print root');
  assert.equal(result.duringPrintCall.printReady, true, label + ' should keep the print root ready after print media toggles');
  assert.equal(result.printed.screenDisplay, 'none', label + ' printed output should hide the admin page');
  assert.equal(result.printed.slipsDisplay, 'block', label + ' printed output should show the packing slip');
  assert.equal(result.printed.slipCount, expectedSlips, label + ' should print the expected packing slips');
  assert.match(result.printed.visibleText, /Packing slip/);
  assert.match(result.printed.visibleText, /Ship to/i);
  assert.match(result.printed.visibleText, /Ship from/i);
  assert.match(result.printed.visibleText, /Thank you for supporting Domo Cafe/);
  assert.doesNotMatch(result.printed.visibleText, /To-Pick/);
  assert.doesNotMatch(result.printed.visibleText, /Picking & Packed/);
  assert.doesNotMatch(result.printed.visibleText, /Work order/);
  assert.doesNotMatch(result.printed.visibleText, /Print slips for all paid/);
  assert.doesNotMatch(result.printed.visibleText, /Batch handoff/);
  assert.doesNotMatch(result.printed.visibleText, /Packing slip preview/);
  assert.doesNotMatch(result.printed.visibleText, /Open print dialog/);
  assert.doesNotMatch(result.printed.visibleText, /\bStock\b/);
  assert.equal(result.pdfPages, expectedSlips, label + ' should print one page per packing slip, got ' + result.pdfPages);
}

test('packing slip print CSS and script keep slips armed through iOS print-media toggles', () => {
  const adminJs = fs.readFileSync(path.join(ROOT, 'shop/admin/admin.js'), 'utf8');
  const adminCss = fs.readFileSync(path.join(ROOT, 'shop/admin/admin.css'), 'utf8');
  const adminHtml = fs.readFileSync(path.join(ROOT, 'shop/admin/index.html'), 'utf8');
  assert.match(adminCss, /\[data-slips\]\.print-ready/);
  assert.match(adminCss, /\[data-slips\]:has\(\.slip\)/);
  assert.match(adminCss, /matchMedia\('print'\)/);
  assert.match(adminJs, /function armPackingSlipPrint/);
  assert.match(adminJs, /Keep the print-only layout armed while slips are loaded/);
  assert.match(adminJs, /beforeprint/);
  assert.match(adminJs, /shipTo: data.shipTo/);
  assert.doesNotMatch(adminJs, /watchSlipPrintEnd/);
  assert.doesNotMatch(adminJs, /window\.matchMedia/);
  assert.doesNotMatch(adminJs, /addEventListener\('afterprint'/);
  assert.match(adminHtml, /admin\.css\?v=slip-print-ios-2/);
  assert.match(adminHtml, /admin\.js\?v=slip-print-ios-2/);
  assert.match(adminJs, /showSlipPreview\(slips\)/);
  assert.doesNotMatch(adminJs, /printSlips\(\[order\]\)/);
  assert.match(adminCss, /@page \{ margin: 0\.18in; \}/);
  assert.match(adminCss, /max-width: 5in/);
  assert.match(adminCss, /max-height: 7in/);
  assert.match(adminCss, /break-inside: avoid/);
  assert.doesNotMatch(adminCss, /@page slips \{[^}]*size:\s*letter/);
});

function longAddress() {
  return {
    name: 'Ada Buyer',
    line1: '1847 Heritage Grove Circle',
    line2: 'Apartment 12B Building C',
    city: 'Rancho Santa Margarita',
    state: 'CA',
    postalCode: '92688',
    country: 'US',
  };
}

function longLines(count) {
  const names = [
    'Domo Cafe Keycap Keychains — White Chef Extra Long Product Name',
    'Domo Cafe Keycap Keychains — Pink Classic Extra Long Product Name',
    'Domo Cafe Keycap Keychains — White Chef Limited Holiday Product Name',
    'Domo Cafe Keycap Keychains — Pink Classic Limited Holiday Product Name',
  ];
  return names.slice(0, count).map((product, index) => ({
    variantId: index % 2 ? 'pink-classic' : 'white-chef',
    sku: index % 2 ? 'pink-classic' : 'white-chef',
    product,
    qty: index === 2 ? 2 : 1,
  }));
}

function realisticOrder(id, lineCount, extra) {
  return syntheticOrder(Object.assign({
    id,
    fulfillmentStatus: 'paid',
    fulfillmentState: 'unfulfilled',
    email: 'ada.buyer.longname@example.com',
    shippingAddress: longAddress(),
    lines: longLines(lineCount),
  }, extra || {}));
}

const PAPER = {
  '4x6': { paperWidth: 4, paperHeight: 6, marginTop: 0.18, marginBottom: 0.18, marginLeft: 0.18, marginRight: 0.18, scale: 1, preferCSSPageSize: false, printBackground: true },
  letter: { paperWidth: 8.5, paperHeight: 11, marginTop: 0.18, marginBottom: 0.18, marginLeft: 0.18, marginRight: 0.18, scale: 1, preferCSSPageSize: false, printBackground: true },
};

async function printPaper(page, paper) {
  await page.send('Emulation.setEmulatedMedia', { media: 'print' });
  const pdf = await page.send('Page.printToPDF', PAPER[paper]);
  return pdfPageCount(Buffer.from(pdf.data, 'base64'));
}

test('iPhone print preview keeps only the packing slip when afterprint fires immediately', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const result = await printedSlip({ width: 390, height: 844, mobile: true }, { fireAfterprintEarly: true });
  assert.equal(result.duringPrintCall.printing, true, 'early afterprint must not drop the packing-slip print class');
  assertSlipOnly(result, 'iPhone');
  assert.match(result.printed.visibleText, /SHIP ED354AC7/);
  assert.match(result.printed.visibleText, /Ada Buyer/);
  assert.match(result.printed.visibleText, /100 Synthetic St/);
  assert.match(result.printed.visibleText, /Unit 2/);
  assert.match(result.printed.visibleText, /Testville, CA 90000/);
  assert.match(result.printed.visibleText, /Domo Cafe Keycap Keychains — White Chef/);
});

test('iPhone print preview stays slip-only when matchMedia print toggles during printer selection', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const result = await printedSlip({ width: 390, height: 844, mobile: true }, { fireAfterprintEarly: true, iosRepaginate: true });
  assert.equal(result.duringPrintCall.printing, true, 'iOS re-pagination must not drop the packing-slip print class');
  assert.equal(result.duringPrintCall.printReady, true, 'iOS re-pagination must not drop print-ready');
  assertSlipOnly(result, 'iPhone re-pagination');
  assert.match(result.printed.visibleText, /SHIP ED354AC7/);
  assert.match(result.printed.visibleText, /Ada Buyer/);
  assert.match(result.printed.visibleText, /100 Synthetic St/);
});

test('Safari Share Print while the packing slip preview is open prints only the slip', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const result = await printedSlip({ width: 390, height: 844, mobile: true }, { sharePrint: true });
  assertSlipOnly(result, 'Share Print');
  assert.match(result.printed.visibleText, /SHIP ED354AC7/);
  assert.match(result.printed.visibleText, /100 Synthetic St/);
});

test('desktop packing slip print still shows only the packing slip', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const result = await printedSlip({ width: 1280, height: 900, mobile: false }, {});
  assert.equal(result.duringPrintCall.printing, true);
  assertSlipOnly(result, 'desktop');
});

test('batch print slips for all paid prints one page per slip after iOS re-pagination', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const orders = [
    syntheticOrder({
      id: 'res_aaa11111',
      fulfillmentStatus: 'paid',
      fulfillmentState: 'unfulfilled',
      customerName: 'Ada Buyer',
      shippingAddress: { name: 'Ada Buyer', line1: '100 Synthetic St', line2: 'Unit 2', city: 'Testville', state: 'CA', postalCode: '90000', country: 'US' },
    }),
    syntheticOrder({
      id: 'res_bbb22222',
      fulfillmentStatus: 'paid',
      fulfillmentState: 'unfulfilled',
      customerName: 'Bea Buyer',
      email: 'bea@example.com',
      shippingAddress: { name: 'Bea Buyer', line1: '200 Sample Ave', line2: '', city: 'Exampleton', state: 'CA', postalCode: '90001', country: 'US' },
      lines: [{ variantId: 'pink-classic', sku: 'pink-classic', product: 'Domo Cafe Keycap Keychains — Pink Classic', qty: 2 }],
    }),
  ];
  const result = await withAdminPage({ width: 390, height: 844, mobile: true }, orders, async (page) => {
    await evaluate(page, `window.print = function () {
      window.__printed = (window.__printed || 0) + 1;
      window.dispatchEvent(new Event('afterprint'));
    };`);
    await evaluate(page, 'document.querySelector("[data-print-paid]").click()');
    await waitFor(page, 'document.querySelectorAll("[data-slip-preview] .slip").length === 2');
    const screenLayout = await evaluate(page, `({
      previewHidden: document.querySelector('[data-slip-preview]').hidden,
      slipsDisplay: getComputedStyle(document.querySelector('[data-slips]')).display,
      screenDisplay: getComputedStyle(document.querySelector('.screen')).display,
      adminVisible: /To-Pick/.test(document.body.innerText),
    })`);
    await evaluate(page, `Array.from(document.querySelectorAll('[data-slip-preview] button')).find(function (btn) {
      return btn.textContent === 'Open print dialog';
    }).click()`);
    await waitFor(page, 'window.__printed === 1');
    await page.send('Emulation.setEmulatedMedia', { media: 'print' });
    await new Promise((resolve) => setTimeout(resolve, 80));
    await page.send('Emulation.setEmulatedMedia', { media: 'screen' });
    await evaluate(page, "window.dispatchEvent(new Event('afterprint'))");
    await new Promise((resolve) => setTimeout(resolve, 120));
    const duringPrintCall = await evaluate(page, `({
      printing: document.body.classList.contains('printing'),
      printReady: document.querySelector('[data-slips]').classList.contains('print-ready'),
      slips: document.querySelectorAll('[data-slips] .slip').length,
    })`);
    const printed = await printedSnapshot(page);
    const pdf = await page.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
    return { screenLayout, duringPrintCall, printed, pdfPages: pdfPageCount(Buffer.from(pdf.data, 'base64')) };
  });
  assertSlipOnly(result, 'batch', 2);
  assert.match(result.printed.visibleText, /SHIP AAA11111/);
  assert.match(result.printed.visibleText, /SHIP BBB22222/);
  assert.match(result.printed.visibleText, /Ada Buyer/);
  assert.match(result.printed.visibleText, /Bea Buyer/);
  assert.match(result.printed.visibleText, /100 Synthetic St/);
  assert.match(result.printed.visibleText, /200 Sample Ave/);
  assert.match(result.printed.visibleText, /Pink Classic/);
});

for (const lineCount of [2, 4]) {
  for (const paper of ['4x6', 'letter']) {
    test(lineCount + '-item packing slip prints on 1 page at ' + paper + ' and 100% scale', { timeout: 60000 }, async () => {
      assert.ok(CHROME, 'Chrome is required');
      const order = realisticOrder('res_c5c0e2aa', lineCount, { fulfillmentStatus: 'packed', fulfillmentState: 'packed' });
      const pages = await withAdminPage({ width: 390, height: 844, mobile: true }, [order], async (page) => {
        await evaluate(page, `Array.from(document.querySelectorAll('[data-orders] tr')).find(function (row) {
          return row.innerText.indexOf('C5C0E2AA') !== -1;
        }).querySelector('button').click()`);
        await waitFor(page, '!document.querySelector("[data-work-panel]").hidden');
        await evaluate(page, 'document.querySelector("[data-work-slip]").click()');
        await waitFor(page, 'document.querySelector("[data-slip-preview] .slip")');
        const preview = await evaluate(page, 'document.querySelector("[data-slip-preview]").innerText');
        assert.match(preview, /Rancho Santa Margarita, CA 92688/);
        assert.match(preview, /Extra Long Product Name/);
        await evaluate(page, `window.print = function () { window.__printed = (window.__printed || 0) + 1; };`);
        await evaluate(page, `Array.from(document.querySelectorAll('[data-slip-preview] button')).find(function (btn) {
          return btn.textContent === 'Open print dialog';
        }).click()`);
        await waitFor(page, 'window.__printed === 1');
        const printed = await printedSnapshot(page);
        assert.equal(printed.screenDisplay, 'none');
        assert.match(printed.visibleText, /Thank you for supporting Domo Cafe/);
        assert.match(printed.visibleText, /USPS Ground Advantage/);
        assert.doesNotMatch(printed.visibleText, /To-Pick/);
        return printPaper(page, paper);
      });
      assert.equal(pages, 1, lineCount + '-item slip should be 1 page at ' + paper + ', got ' + pages);
    });
  }
}

for (const paper of ['4x6', 'letter']) {
  test('batch packing slips print 1 page per order at ' + paper, { timeout: 60000 }, async () => {
    assert.ok(CHROME, 'Chrome is required');
    const orders = [
      realisticOrder('res_aaa11111', 2),
      realisticOrder('res_bbb22222', 4, {
        customerName: 'Bea Buyer',
        email: 'bea.buyer.longname@example.com',
        shippingAddress: Object.assign(longAddress(), { name: 'Bea Buyer', line1: '200 Sample Avenue West' }),
      }),
    ];
    const pages = await withAdminPage({ width: 390, height: 844, mobile: true }, orders, async (page) => {
      await evaluate(page, `window.print = function () { window.__printed = (window.__printed || 0) + 1; };`);
      await evaluate(page, 'document.querySelector("[data-print-paid]").click()');
      await waitFor(page, 'document.querySelectorAll("[data-slip-preview] .slip").length === 2');
      await evaluate(page, `Array.from(document.querySelectorAll('[data-slip-preview] button')).find(function (btn) {
        return btn.textContent === 'Open print dialog';
      }).click()`);
      await waitFor(page, 'window.__printed === 1');
      const printed = await printedSnapshot(page);
      assert.equal(printed.slipCount, 2);
      assert.match(printed.visibleText, /SHIP AAA11111/);
      assert.match(printed.visibleText, /SHIP BBB22222/);
      assert.doesNotMatch(printed.visibleText, /Print slips for all paid/);
      return printPaper(page, paper);
    });
    assert.equal(pages, 2, 'batch of 2 slips should be 2 pages at ' + paper + ', got ' + pages);
  });
}
