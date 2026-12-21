const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '../..');
const PIXEL_SRC = fs.readFileSync(path.join(ROOT, 'shop/meta-pixel.js'), 'utf8');
const PIXEL_ID = '29927113976873719';
const CHROME = ['/usr/local/bin/google-chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((file) => fs.existsSync(file));

const PUBLIC_PAGES = [
  'shop/index.html',
  'shop/cart/index.html',
  'shop/success/index.html',
  'shop/cancel/index.html',
  'shop/pink-classic/index.html',
  'shop/white-chef/index.html',
  'shop/keycap-keychains/index.html',
  'shop/shipping/index.html',
  'shop/returns/index.html',
  'shop/privacy/index.html',
  'shop/terms/index.html',
];

function mime(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.png')) return 'image/png';
  if (file.endsWith('.jpg') || file.endsWith('.jpeg')) return 'image/jpeg';
  if (file.endsWith('.webp')) return 'image/webp';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

function pixelWorld(hostname) {
  const inserted = [];
  const window = { location: { hostname } };
  window.window = window;
  window.document = {
    createElement(tag) {
      return { tagName: String(tag).toUpperCase(), async: false, src: '' };
    },
    getElementsByTagName() {
      return [{
        parentNode: {
          insertBefore(el) { inserted.push(el); },
        },
      }];
    },
  };
  const ctx = vm.createContext(window);
  vm.runInContext(PIXEL_SRC, ctx);
  return { window, inserted };
}

function queuedCalls(window) {
  if (!window.fbq || !window.fbq.queue) return [];
  return window.fbq.queue.map((args) => Array.from(args, (value) => value));
}

test('public shop pages include the Meta Pixel loader and admin does not', () => {
  for (const rel of PUBLIC_PAGES) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(html, /<script src="\/shop\/meta-pixel\.js"><\/script>/, rel);
    assert.doesNotMatch(html, /facebook\.com\/tr/, rel + ' must not include an ungated noscript pixel');
    assert.doesNotMatch(html, /<noscript>[\s\S]*fbevents/, rel);
  }
  const admin = fs.readFileSync(path.join(ROOT, 'shop/admin/index.html'), 'utf8');
  assert.doesNotMatch(admin, /meta-pixel\.js/);
  assert.doesNotMatch(admin, /fbq\(/);
  assert.doesNotMatch(admin, /fbevents\.js/);
  assert.doesNotMatch(PIXEL_SRC, /<noscript[\s>]/i);
  assert.doesNotMatch(PIXEL_SRC, /facebook\.com\/tr/);
  assert.doesNotMatch(PIXEL_SRC, /<img/i);
  assert.match(PIXEL_SRC, /location\.hostname !== 'shop\.domokuncafe\.com'/);
  assert.match(PIXEL_SRC, new RegExp(PIXEL_ID));
});

test('Meta Pixel loads fbevents.js and PageView only on shop.domokuncafe.com', () => {
  const live = pixelWorld('shop.domokuncafe.com');
  assert.equal(typeof live.window.fbq, 'function');
  assert.equal(live.inserted.length, 1);
  assert.equal(live.inserted[0].src, 'https://connect.facebook.net/en_US/fbevents.js');
  assert.equal(live.inserted[0].async, true);
  assert.equal(JSON.stringify(queuedCalls(live.window)), JSON.stringify([
    ['init', PIXEL_ID],
    ['track', 'PageView'],
  ]));
});

test('Meta Pixel stays off on staging, Railway, local, marketing, and look-alike hosts', () => {
  for (const host of [
    'localhost', '127.0.0.1',
    'domokuncafe.com', 'www.domokuncafe.com',
    'domokuncafe-website-staging.up.railway.app',
    'domo-merch-shop-web-staging.up.railway.app',
    'anything.railway.app',
    'staging.domokuncafe.com', 'shop-staging.domokuncafe.com', 'staging-shop.domokuncafe.com',
    'shop-api.domokuncafe.com', 'www.shop.domokuncafe.com', 'shop.domokuncafe.com.example.com',
    'shopdomokuncafe.com', 'evilshop.domokuncafe.com',
  ]) {
    const result = pixelWorld(host);
    assert.equal(result.window.fbq, undefined, host + ' must not define fbq');
    assert.equal(result.inserted.length, 0, host + ' must not load fbevents.js');
  }
});

function startShopMock(state) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/stock') {
      return json(200, {
        variants: {
          'pink-classic': { cafe: 40, home: 40, total: 40 },
          'white-chef': { cafe: 40, home: 40, total: 40 },
        },
      });
    }
    if (url.pathname === '/api/checkout' && req.method === 'POST') {
      state.checkouts += 1;
      return;
    }
    if (url.pathname === '/api/checkout/session') {
      const sessionId = url.searchParams.get('session_id');
      const order = state.orders[sessionId];
      if (!order) return json(404, { error: 'Missing order.' });
      return json(200, order);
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-pixel-'));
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
  const listeners = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    } else {
      listeners.forEach((fn) => fn(message));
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
        on(fn) { listeners.push(fn); },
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

const STUB = `
  window.__pixelEvents = [];
  window.__gaEvents = [];
  window.fbq = function () { window.__pixelEvents.push(Array.from(arguments)); };
  window.gtag = function () { window.__gaEvents.push(Array.from(arguments)); };
`;

async function withPage(chromePort, url, fn, opts) {
  const tab = await openPage(chromePort, 'about:blank');
  const page = await connect(tab.webSocketDebuggerUrl);
  const facebookHits = [];
  try {
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Network.enable');
    page.on((message) => {
      if (message.method === 'Network.requestWillBeSent') {
        const href = message.params && message.params.request && message.params.request.url;
        if (href && /facebook\.net|facebook\.com\/tr|connect\.facebook/.test(href)) facebookHits.push(href);
      }
    });
    if (!opts || opts.stub !== false) {
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB });
    }
    await page.send('Page.navigate', { url });
    await waitFor(page, 'document.readyState === "complete"');
    return await fn(page, facebookHits);
  } finally {
    page.close();
  }
}

function pixelTracks(events, name) {
  return events.filter((call) => call[0] === 'track' && call[1] === name);
}

function gaEvents(events, name) {
  return events.filter((call) => call[0] === 'event' && call[1] === name);
}

test('localhost shop pages do not load fbevents.js or define fbq', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const state = { checkouts: 0, orders: {} };
  const server = await startShopMock(state);
  const chrome = await launchChrome();
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    await withPage(chrome.port, origin + '/shop/', async (page, facebookHits) => {
      const snap = await evaluate(page, `({
        host: location.hostname,
        fbqType: typeof window.fbq,
        pixelScripts: Array.from(document.scripts).map(function (s) { return s.src; }).filter(function (src) { return /fbevents|facebook/.test(src); }),
        loader: Array.from(document.scripts).some(function (s) { return s.src.indexOf('/shop/meta-pixel.js') !== -1; }),
      })`);
      assert.equal(snap.host, '127.0.0.1');
      assert.equal(snap.loader, true);
      assert.equal(snap.fbqType, 'undefined');
      assert.deepEqual(snap.pixelScripts, []);
      assert.deepEqual(facebookHits, []);
    }, { stub: false });
  } finally {
    chrome.chrome.kill();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('ViewContent and GA4 view_item fire on catalog and product pages', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const state = { checkouts: 0, orders: {} };
  const server = await startShopMock(state);
  const chrome = await launchChrome();
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    await withPage(chrome.port, origin + '/shop/', async (page) => {
      await waitFor(page, 'window.__pixelEvents && window.__pixelEvents.length');
      const pixel = await evaluate(page, 'window.__pixelEvents');
      const ga = await evaluate(page, 'window.__gaEvents');
      const views = pixelTracks(pixel, 'ViewContent');
      assert.equal(views.length, 1);
      assert.deepEqual(views[0][2], {
        content_type: 'product',
        content_ids: ['pink-classic', 'white-chef'],
        content_name: 'Domo Cafe Keycap Keychains',
        currency: 'USD',
        value: 12,
      });
      const items = gaEvents(ga, 'view_item');
      assert.equal(items.length, 1);
      assert.equal(items[0][2].currency, 'USD');
      assert.equal(items[0][2].value, 12);
      assert.deepEqual(items[0][2].items.map((row) => row.item_id), ['pink-classic', 'white-chef']);
    });

    await withPage(chrome.port, origin + '/shop/pink-classic/', async (page) => {
      await waitFor(page, 'window.__pixelEvents && window.__pixelEvents.length');
      const pixel = await evaluate(page, 'window.__pixelEvents');
      const ga = await evaluate(page, 'window.__gaEvents');
      const views = pixelTracks(pixel, 'ViewContent');
      assert.equal(views.length, 1);
      assert.deepEqual(views[0][2], {
        content_type: 'product',
        content_ids: ['pink-classic'],
        content_name: 'Pink Classic',
        currency: 'USD',
        value: 12,
      });
      const items = gaEvents(ga, 'view_item');
      assert.equal(items.length, 1);
      assert.equal(items[0][2].items[0].item_id, 'pink-classic');
      assert.equal(items[0][2].items[0].item_variant, 'Pink Classic');
    });

    await withPage(chrome.port, origin + '/shop/cart/', async (page) => {
      await waitFor(page, 'document.getElementById("cart-root")');
      const pixel = await evaluate(page, 'window.__pixelEvents');
      const ga = await evaluate(page, 'window.__gaEvents');
      assert.equal(pixelTracks(pixel, 'ViewContent').length, 0);
      assert.equal(pixelTracks(pixel, 'InitiateCheckout').length, 0);
      assert.equal(gaEvents(ga, 'view_item').length, 0);
    });
  } finally {
    chrome.chrome.kill();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('AddToCart fires alongside GA4 add_to_cart with product payload', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const state = { checkouts: 0, orders: {} };
  const server = await startShopMock(state);
  const chrome = await launchChrome();
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    await withPage(chrome.port, origin + '/shop/white-chef/', async (page) => {
      await waitFor(page, 'document.getElementById("add-to-cart") && !document.getElementById("add-to-cart").disabled');
      await evaluate(page, 'document.getElementById("qty").value = "2"');
      await evaluate(page, 'document.getElementById("add-to-cart").click()');
      await waitFor(page, 'window.__pixelEvents.some(function (call) { return call[1] === "AddToCart"; })');
      const pixel = await evaluate(page, 'window.__pixelEvents');
      const ga = await evaluate(page, 'window.__gaEvents');
      const added = pixelTracks(pixel, 'AddToCart');
      assert.equal(added.length, 1);
      assert.deepEqual(added[0][2], {
        content_type: 'product',
        content_ids: ['white-chef'],
        contents: [{ id: 'white-chef', quantity: 2, item_price: 12 }],
        currency: 'USD',
        value: 24,
        num_items: 2,
      });
      const gaAdd = gaEvents(ga, 'add_to_cart');
      assert.equal(gaAdd.length, 1);
      assert.equal(gaAdd[0][2].value, 24);
      assert.equal(gaAdd[0][2].items[0].item_id, 'white-chef');
      assert.equal(gaAdd[0][2].items[0].quantity, 2);
    });
  } finally {
    chrome.chrome.kill();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('InitiateCheckout fires alongside GA4 begin_checkout on the cart page', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const state = { checkouts: 0, orders: {} };
  const server = await startShopMock(state);
  const chrome = await launchChrome();
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    await withPage(chrome.port, origin + '/shop/cart/', async (page) => {
      await evaluate(page, `localStorage.setItem('domo-shop-cart-v1', JSON.stringify({
        fulfillment: 'ship',
        items: [{ variantId: 'pink-classic', qty: 1 }],
      }))`);
      await page.send('Page.reload');
      await waitFor(page, 'document.getElementById("checkout")');
      await evaluate(page, 'document.getElementById("checkout").click()');
      await waitFor(page, 'window.__pixelEvents.some(function (call) { return call[1] === "InitiateCheckout"; })');
      const pixel = await evaluate(page, 'window.__pixelEvents');
      const ga = await evaluate(page, 'window.__gaEvents');
      const started = pixelTracks(pixel, 'InitiateCheckout');
      assert.equal(started.length, 1);
      assert.deepEqual(started[0][2], {
        content_type: 'product',
        content_ids: ['pink-classic'],
        contents: [{ id: 'pink-classic', quantity: 1, item_price: 12 }],
        currency: 'USD',
        value: 16.95,
        num_items: 1,
      });
      const gaBegin = gaEvents(ga, 'begin_checkout');
      assert.equal(gaBegin.length, 1);
      assert.equal(gaBegin[0][2].value, 16.95);
      assert.equal(gaBegin[0][2].items[0].item_id, 'pink-classic');
    });
  } finally {
    chrome.chrome.kill();
    await new Promise((resolve) => server.close(resolve));
  }
});

function paidOrder(id, extra) {
  return Object.assign({
    id,
    paymentStatus: 'paid',
    email: 'guest@example.com',
    fulfillment: 'ship',
    items: [{ variantId: 'pink-classic', name: 'Pink Classic', qty: 2 }],
    amountSubtotal: 2400,
    amountShipping: 0,
    amountTax: 0,
    amountTotal: 2400,
    currency: 'usd',
    preview: false,
  }, extra || {});
}

test('Purchase fires once after a paid session, with eventID and sessionStorage dedupe', { timeout: 60000 }, async () => {
  assert.ok(CHROME, 'Chrome is required');
  const order = paidOrder('cs_test_paid_order');
  const state = {
    checkouts: 0,
    orders: {
      cs_test_paid_order: order,
      cs_test_free_order: paidOrder('cs_test_free_order', { paymentStatus: 'no_payment_required', amountTotal: 0 }),
      cs_test_unpaid_order: paidOrder('cs_test_unpaid_order', { paymentStatus: 'unpaid' }),
      cs_test_preview: paidOrder('cs_test_preview', { preview: true }),
    },
  };
  const server = await startShopMock(state);
  const chrome = await launchChrome();
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    await withPage(chrome.port, origin + '/shop/success/?session_id=cs_test_paid_order', async (page) => {
      await waitFor(page, 'window.__pixelEvents.some(function (call) { return call[1] === "Purchase"; })');
      const pixel = await evaluate(page, 'window.__pixelEvents');
      const ga = await evaluate(page, 'window.__gaEvents');
      const purchases = pixelTracks(pixel, 'Purchase');
      assert.equal(purchases.length, 1);
      assert.deepEqual(purchases[0][2], {
        content_type: 'product',
        content_ids: ['pink-classic'],
        contents: [{ id: 'pink-classic', quantity: 2, item_price: 12 }],
        currency: 'USD',
        value: 24,
        num_items: 2,
      });
      assert.deepEqual(purchases[0][3], { eventID: 'cs_test_paid_order' });
      const gaBuy = gaEvents(ga, 'purchase');
      assert.equal(gaBuy.length, 1);
      assert.equal(gaBuy[0][2].transaction_id, 'cs_test_paid_order');
      assert.equal(gaBuy[0][2].value, 24);
      const stored = await evaluate(page, 'sessionStorage.getItem("domo-shop-purchase-tracked")');
      assert.match(stored, /cs_test_paid_order/);

      await page.send('Page.reload');
      await waitFor(page, 'document.getElementById("order-root") && document.getElementById("order-root").innerText.indexOf("Payment received") !== -1');
      const again = pixelTracks(await evaluate(page, 'window.__pixelEvents'), 'Purchase');
      const gaAgain = gaEvents(await evaluate(page, 'window.__gaEvents'), 'purchase');
      assert.equal(again.length, 0, 'reload must not send a second Purchase in this fresh stubbed page');
      assert.equal(gaAgain.length, 0, 'reload must not send a second GA4 purchase');
    });

    await withPage(chrome.port, origin + '/shop/success/?session_id=cs_test_free_order', async (page) => {
      await waitFor(page, 'window.__pixelEvents.some(function (call) { return call[1] === "Purchase"; })');
      const purchases = pixelTracks(await evaluate(page, 'window.__pixelEvents'), 'Purchase');
      assert.equal(purchases.length, 1);
      assert.equal(purchases[0][3].eventID, 'cs_test_free_order');
    });

    await withPage(chrome.port, origin + '/shop/success/?session_id=cs_test_unpaid_order', async (page) => {
      await waitFor(page, 'document.getElementById("order-root") && document.getElementById("order-root").innerText.indexOf("still processing") !== -1');
      assert.equal(pixelTracks(await evaluate(page, 'window.__pixelEvents'), 'Purchase').length, 0);
      assert.equal(gaEvents(await evaluate(page, 'window.__gaEvents'), 'purchase').length, 0);
    });

    await withPage(chrome.port, origin + '/shop/success/?session_id=cs_test_preview', async (page) => {
      await waitFor(page, 'document.getElementById("order-root") && document.getElementById("order-root").innerText.indexOf("Sample order") !== -1');
      assert.equal(pixelTracks(await evaluate(page, 'window.__pixelEvents'), 'Purchase').length, 0);
      assert.equal(gaEvents(await evaluate(page, 'window.__gaEvents'), 'purchase').length, 0);
    });
  } finally {
    chrome.chrome.kill();
    await new Promise((resolve) => server.close(resolve));
  }
});
