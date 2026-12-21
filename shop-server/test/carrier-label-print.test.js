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
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function mime(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
}

function fourBySixPdf() {
  const bars = [];
  let x = 18;
  for (let i = 0; i < 46; i += 1) {
    const width = (i % 4) + 1;
    bars.push(x + ' 36 ' + width + ' 92 re f');
    x += width + 2;
  }
  const stream = [
    'BT /F1 16 Tf 18 400 Td (USPS LABEL ED354AC7) Tj ET',
    'BT /F1 11 Tf 18 378 Td (Ada Buyer 100 Synthetic St) Tj ET',
    '0 0 0 rg',
    bars.join('\n'),
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 288 432] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += (index + 1) + ' 0 obj\n' + body + '\nendobj\n';
  });
  const xref = Buffer.byteLength(pdf);
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n';
  pdf += '0000000000 65535 f \n';
  offsets.slice(1).forEach((offset) => {
    pdf += String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  pdf += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(pdf);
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

function startMock(options) {
  options = options || {};
  const order = syntheticOrder();
  const labelBytes = options.png ? TINY_PNG : fourBySixPdf();
  const labelType = options.png ? 'image/png' : 'application/pdf';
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
      if (url.pathname === '/api/admin/orders/' + order.id + '/shipping/reprint' && req.method === 'POST') {
        return json(200, { reprinted: true, purchasedAgain: false, shipment: { label_url: 'https://example.test/label.pdf' } });
      }
      if (url.pathname === '/api/admin/orders/' + order.id + '/shipping/label-file') {
        res.writeHead(200, { 'Content-Type': labelType, 'Cache-Control': 'no-store' });
        return res.end(labelBytes);
      }
      if (url.pathname === '/api/admin/orders/' + order.id + '/packing-slip') return json(200, packingSlipPayload(order));
      if (url.pathname === '/api/admin/orders/' + order.id) return json(200, order);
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-carrier-label-'));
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

function pdfMediaBox(buffer) {
  const match = buffer.toString('latin1').match(/\/MediaBox\s*\[\s*([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s*\]/);
  if (!match) return null;
  return {
    width: Number(match[3]) - Number(match[1]),
    height: Number(match[4]) - Number(match[2]),
  };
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

async function openWork(page) {
  await evaluate(page, `Array.from(document.querySelectorAll('[data-orders] tr')).find(function (row) {
    return row.innerText.indexOf('ED354AC7') !== -1;
  }).querySelector('button').click()`);
  await waitFor(page, '!document.querySelector("[data-work-panel]").hidden');
}

async function openLabelPreview(page) {
  await openWork(page);
  await evaluate(page, 'document.querySelector("[data-work-print-label]").click()');
  await waitFor(page, '!document.querySelector("[data-label-print]").hidden && document.querySelector("[data-label-image]").naturalWidth > 0');
}

async function withAdminPage(run, mockOptions) {
  const server = await startMock(mockOptions);
  const chrome = await launchChrome();
  let page;
  try {
    const tab = await openPage(chrome.port, 'http://127.0.0.1:' + server.address().port + '/shop/admin/');
    page = await connect(tab.webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await signIn(page);
    return await run(page);
  } finally {
    if (page) page.close();
    chrome.chrome.kill();
    server.close();
  }
}

async function printedLabelSnapshot(page) {
  await page.send('Emulation.setEmulatedMedia', { media: 'print' });
  return evaluate(page, `({
    printingLabel: document.body.classList.contains('printing-label'),
    printReady: document.querySelector('[data-label-print-root]').classList.contains('print-ready'),
    screenDisplay: getComputedStyle(document.querySelector('.screen')).display,
    rootDisplay: getComputedStyle(document.querySelector('[data-label-print-root]')).display,
    imageSrc: document.querySelector('[data-label-print-image]').getAttribute('src') || '',
    imageWidth: document.querySelector('[data-label-print-image]').naturalWidth,
    imageHeight: document.querySelector('[data-label-print-image]').naturalHeight,
    visibleText: document.body.innerText,
  })`);
}

const LABEL_PAPER = {
  paperWidth: 4,
  paperHeight: 6,
  marginTop: 0,
  marginBottom: 0,
  marginLeft: 0,
  marginRight: 0,
  scale: 1,
  landscape: false,
  preferCSSPageSize: true,
  printBackground: true,
};

async function printLabelPdf(page) {
  await page.send('Emulation.setEmulatedMedia', { media: 'print' });
  const pdf = await page.send('Page.printToPDF', LABEL_PAPER);
  return Buffer.from(pdf.data, 'base64');
}

function assertLabelOnly(printed, pdfBuffer, label) {
  assert.equal(printed.printingLabel, true, label + ' should keep printing-label armed');
  assert.equal(printed.printReady, true, label + ' should keep the label print root ready');
  assert.equal(printed.screenDisplay, 'none', label + ' printed output should hide the admin page');
  assert.equal(printed.rootDisplay, 'block', label + ' printed output should show the 4x6 label image');
  assert.match(printed.imageSrc, /^blob:/);
  assert.ok(printed.imageWidth >= 1100, label + ' should rasterize a sharp label, width ' + printed.imageWidth);
  assert.ok(printed.imageHeight >= 1700, label + ' should rasterize a sharp label, height ' + printed.imageHeight);
  assert.doesNotMatch(printed.visibleText, /To-Pick/);
  assert.doesNotMatch(printed.visibleText, /Picking & Packed/);
  assert.doesNotMatch(printed.visibleText, /Work order/);
  assert.doesNotMatch(printed.visibleText, /Open print dialog/);
  assert.doesNotMatch(printed.visibleText, /Open raw PDF/);
  assert.doesNotMatch(printed.visibleText, /Print slips for all paid/);
  assert.equal(pdfPageCount(pdfBuffer), 1, label + ' should print exactly 1 page, got ' + pdfPageCount(pdfBuffer));
  const box = pdfMediaBox(pdfBuffer);
  assert.ok(box, label + ' printed PDF should declare a MediaBox');
  assert.ok(Math.abs(box.width - 288) < 2, label + ' page width should be 4in, got ' + box.width);
  assert.ok(Math.abs(box.height - 432) < 2, label + ' page height should be 6in, got ' + box.height);
}

test('carrier label print CSS and script keep the 4x6 image armed through iOS print-media toggles', () => {
  const adminJs = fs.readFileSync(path.join(ROOT, 'shop/admin/admin.js'), 'utf8');
  const adminCss = fs.readFileSync(path.join(ROOT, 'shop/admin/admin.css'), 'utf8');
  const adminHtml = fs.readFileSync(path.join(ROOT, 'shop/admin/index.html'), 'utf8');
  assert.match(adminHtml, /admin\.css\?v=label-print-ios/);
  assert.match(adminHtml, /admin\.js\?v=label-print-ios/);
  assert.match(adminHtml, /Open raw PDF/);
  assert.match(adminHtml, /data-label-print-root/);
  assert.match(adminCss, /@page label4x6 \{ size: 4in 6in portrait; margin: 0; \}/);
  assert.match(adminCss, /\[data-label-print-root\]\.print-ready/);
  assert.match(adminJs, /function armLabelPrint/);
  assert.match(adminJs, /Keep the 4×6 print layout armed while the label preview is open/);
  assert.match(adminJs, /LABEL_DPI = 300/);
  assert.match(adminJs, /window\.print\(\)/);
  assert.doesNotMatch(adminJs, /window\.open\(url/);
  assert.doesNotMatch(adminJs, /noopener/);
  assert.doesNotMatch(adminJs, /addEventListener\('afterprint'/);
  assert.doesNotMatch(adminJs, /window\.matchMedia/);
  assert.doesNotMatch(adminJs, /classList\.remove\('printing-label'\);\s*\}/);
  const printFn = adminJs.slice(adminJs.indexOf('function openLabelPrintDialog'), adminJs.indexOf("$('[data-ship-print]')"));
  assert.match(printFn, /window\.print\(\)/);
  assert.doesNotMatch(printFn, /printing-label/);
});

test('opening a PDF carrier label arms printing-label and prints one 4x6 page', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const result = await withAdminPage(async (page) => {
    await openLabelPreview(page);
    const screen = await evaluate(page, `({
      previewHidden: document.querySelector('[data-label-print]').hidden,
      printingLabel: document.body.classList.contains('printing-label'),
      printReady: document.querySelector('[data-label-print-root]').classList.contains('print-ready'),
      rawPdf: document.querySelector('[data-label-raw-pdf]').textContent,
      rawHref: document.querySelector('[data-label-raw-pdf]').getAttribute('href') || '',
      previewWidth: document.querySelector('[data-label-image]').naturalWidth,
      previewHeight: document.querySelector('[data-label-image]').naturalHeight,
      adminVisible: /To-Pick/.test(document.body.innerText),
      rootDisplay: getComputedStyle(document.querySelector('[data-label-print-root]')).display,
    })`);
    await evaluate(page, `window.print = function () {
      window.__printed = (window.__printed || 0) + 1;
      window.dispatchEvent(new Event('afterprint'));
    };`);
    await evaluate(page, 'document.querySelector("[data-label-print-go]").click()');
    await waitFor(page, 'window.__printed === 1');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await page.send('Emulation.setEmulatedMedia', { media: 'print' });
    await new Promise((resolve) => setTimeout(resolve, 80));
    await page.send('Emulation.setEmulatedMedia', { media: 'screen' });
    await evaluate(page, "window.dispatchEvent(new Event('afterprint'))");
    await new Promise((resolve) => setTimeout(resolve, 80));
    await page.send('Emulation.setEmulatedMedia', { media: 'print' });
    const printed = await printedLabelSnapshot(page);
    const pdfBuffer = await printLabelPdf(page);
    return { screen, printed, pdfBuffer };
  });
  assert.equal(result.screen.previewHidden, false);
  assert.equal(result.screen.printingLabel, true, 'opening the label preview should arm printing-label');
  assert.equal(result.screen.printReady, true);
  assert.equal(result.screen.rawPdf, 'Open raw PDF');
  assert.match(result.screen.rawHref, /^blob:/);
  assert.ok(result.screen.previewWidth >= 1100);
  assert.ok(result.screen.previewHeight >= 1700);
  assert.equal(result.screen.adminVisible, true);
  assert.equal(result.screen.rootDisplay, 'none');
  assertLabelOnly(result.printed, result.pdfBuffer, 'iPhone PDF label');
});

test('opening a PNG carrier label still prints one 4x6 page', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const result = await withAdminPage(async (page) => {
    await openLabelPreview(page);
    const printed = await printedLabelSnapshot(page);
    const pdfBuffer = await printLabelPdf(page);
    return { printed, pdfBuffer };
  }, { png: true });
  assert.equal(result.printed.printingLabel, true);
  assert.equal(pdfPageCount(result.pdfBuffer), 1);
  const box = pdfMediaBox(result.pdfBuffer);
  assert.ok(box);
  assert.ok(Math.abs(box.width - 288) < 2);
  assert.ok(Math.abs(box.height - 432) < 2);
  assert.equal(result.printed.screenDisplay, 'none');
});

test('closing the label panel or opening a packing slip disarms printing-label', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const result = await withAdminPage(async (page) => {
    await openLabelPreview(page);
    await evaluate(page, 'document.querySelector("[data-label-print-close]").click()');
    const closed = await evaluate(page, `({
      previewHidden: document.querySelector('[data-label-print]').hidden,
      printingLabel: document.body.classList.contains('printing-label'),
      printReady: document.querySelector('[data-label-print-root]').classList.contains('print-ready'),
      printSrc: document.querySelector('[data-label-print-image]').getAttribute('src'),
    })`);
    await evaluate(page, 'document.querySelector("[data-work-print-label]").click()');
    await waitFor(page, '!document.querySelector("[data-label-print]").hidden && document.body.classList.contains("printing-label")');
    await evaluate(page, 'document.querySelector("[data-work-slip]").click()');
    await waitFor(page, 'document.querySelector("[data-slip-preview] .slip")');
    const afterSlip = await evaluate(page, `({
      labelHidden: document.querySelector('[data-label-print]').hidden,
      printingLabel: document.body.classList.contains('printing-label'),
      printing: document.body.classList.contains('printing'),
      printReady: document.querySelector('[data-slips]').classList.contains('print-ready'),
    })`);
    return { closed, afterSlip };
  });
  assert.equal(result.closed.previewHidden, true);
  assert.equal(result.closed.printingLabel, false, 'closing the label panel should disarm printing-label');
  assert.equal(result.closed.printReady, false);
  assert.equal(result.closed.printSrc, null);
  assert.equal(result.afterSlip.labelHidden, true);
  assert.equal(result.afterSlip.printingLabel, false, 'opening a packing slip should disarm printing-label');
  assert.equal(result.afterSlip.printing, true);
  assert.equal(result.afterSlip.printReady, true);
});
