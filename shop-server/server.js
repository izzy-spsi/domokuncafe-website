/**
 * Domo Cafe merch checkout.
 *
 * Static pages live in /shop and can ship on GitHub Pages. This process is the
 * piece Pages cannot run: Stripe Checkout Sessions, the webhook, and inventory.
 *
 * Secrets come from the environment only. Never commit them.
 *   STRIPE_SECRET_KEY       sk_test_... (live keys are refused unless STRIPE_ALLOW_LIVE=true)
 *   STRIPE_WEBHOOK_SECRET   whsec_...
 *   PUBLIC_SITE_URL         origin of the shop pages, no path (success and cancel URLs).
 *                           On shop.domokuncafe.com set https://shop.domokuncafe.com
 *   SHOP_HOST               hostname whose / opens the shop (default shop.domokuncafe.com)
 *   CAFE_SITE_URL           main-site origin for cafe nav on that host (default https://domokuncafe.com)
 *   ADMIN_TOKEN             bearer token for /api/admin/* (orders, packing slips, export)
 *   SERVE_STATIC            true when this process also serves the pages (the shop subdomain)
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const { Inventory } = require('./inventory');
const { NotifyList } = require('./notify');
const { snapshotFromSession, financialsFromPaymentIntent, exportRow } = require('./orders');
const { buildOrderMessages, reservationWithSession, sendViaResend } = require('./order-email');
const { createAdminRouter } = require('./admin');
const {
  PRICE_CENTS,
  VARIANTS,
  PICKUP_ADDRESS,
  CAFE_TAX_ADDRESS,
  PRODUCT_TAX_CODE,
  SHIPPING_TAX_CODE,
  shippingQuote,
  normalizeItems,
  sameItems,
} = require('./catalog');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CART_TOKEN_RE = /^[A-Za-z0-9_-]{8,80}$/;
const HOLD_WITHOUT_SESSION_MS = 15 * 60 * 1000;
const SWEEP_AFTER_MS = 40 * 60 * 1000;
const STALE_HOLD_MS = 26 * 60 * 60 * 1000;
const DEFAULT_SHOP_HOST = 'shop.domokuncafe.com';
const DEFAULT_CAFE_SITE_URL = 'https://domokuncafe.com';
const ASSET_HREF_RE = /\.(css|js|mjs|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|otf|json|txt|xml|webmanifest|pdf)$/i;

function stripTrailingSlash(value) {
  return String(value || '').replace(/\/$/, '');
}

function cleanHost(value) {
  const host = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host)) return DEFAULT_SHOP_HOST;
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return DEFAULT_SHOP_HOST;
  return host;
}

function cleanOrigin(value, fallback) {
  const origin = stripTrailingSlash(String(value || '').trim());
  if (!/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(origin)) return fallback;
  return origin;
}

function requestHostname(req) {
  const host = String((req.headers && req.headers.host) || '').trim().toLowerCase();
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(0, end + 1);
  }
  return host.split(':')[0];
}

/**
 * On the shop host, cafe links (home, menu, events, community, and anything
 * else that is not the shop or a static asset) point at the main site.
 * Shop paths and stylesheets stay on this host. Absolute /shop URLs that were
 * written for domokuncafe.com follow PUBLIC_SITE_URL.
 */
function rewriteShopHtml(html, options = {}) {
  const cafe = cleanOrigin(options.cafeSiteUrl, DEFAULT_CAFE_SITE_URL);
  const shopOrigin = stripTrailingSlash(options.publicSiteUrl || '');
  let out = String(html);
  if (/^https?:\/\//i.test(shopOrigin)) {
    const shopPrefix = shopOrigin + '/shop';
    for (const prefix of ['https://domokuncafe.com/shop', 'https://www.domokuncafe.com/shop']) {
      if (prefix !== shopPrefix) out = out.split(prefix).join(shopPrefix);
    }
  }
  return out.replace(/href=(["'])(\/[^"']*)\1/g, (full, quote, href) => {
    if (href.startsWith('//')) return full;
    if (href === '/shop' || href.startsWith('/shop/') || href.startsWith('/shop?') || href.startsWith('/shop#')) return full;
    const pathOnly = href.split(/[?#]/)[0];
    if (pathOnly.startsWith('/assets/')) return full;
    if (ASSET_HREF_RE.test(pathOnly)) return full;
    return 'href=' + quote + cafe + href + quote;
  });
}

function resolveInsideRoot(root, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch (error) {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rootResolved = path.resolve(root);
  const abs = path.resolve(rootResolved, '.' + (decoded.startsWith('/') ? decoded : '/' + decoded));
  if (abs !== rootResolved && !abs.startsWith(rootResolved + path.sep)) return null;
  return abs;
}

function classifyStatic(root, urlPath) {
  const abs = resolveInsideRoot(root, urlPath);
  if (!abs) return { kind: 'invalid' };
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (error) {
    return { kind: 'missing' };
  }
  if (stat.isDirectory()) {
    const index = path.join(abs, 'index.html');
    try {
      if (fs.statSync(index).isFile()) return { kind: 'html', file: index, directory: true };
    } catch (error) {
      return { kind: 'other' };
    }
    return { kind: 'other' };
  }
  if (stat.isFile() && /\.html?$/i.test(abs)) return { kind: 'html', file: abs, directory: false };
  return { kind: 'other' };
}

function isShopPagePath(urlPath) {
  return urlPath === '/shop' || urlPath.startsWith('/shop/');
}

function loadEnvFile() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function assertTestKey(key) {
  if (!key) return;
  if (key.startsWith('sk_test_') || key.startsWith('rk_test_')) return;
  if (process.env.STRIPE_ALLOW_LIVE === 'true') {
    console.warn('STRIPE_ALLOW_LIVE is set. This process can charge real cards.');
    return;
  }
  console.error('STRIPE_SECRET_KEY is not a test key. Refusing to start. Use an sk_test_ key.');
  process.exit(1);
}

function httpError(status, message, extra) {
  const error = new Error(message);
  error.status = status;
  error.public = status < 500 || status === 502 || status === 503;
  if (extra) Object.assign(error, extra);
  return error;
}

function publicStripeMessage(error) {
  const msg = error && error.message ? error.message : 'Could not start checkout.';
  if (/automatic tax|origin address|Stripe Tax/i.test(msg)) {
    return 'Stripe Tax is not ready on this account. In the Stripe Dashboard (test mode), add an origin address and turn on Stripe Tax, or set STRIPE_AUTOMATIC_TAX=false on the shop server.';
  }
  return 'Could not start checkout. ' + msg;
}

function originAllowed(origin, publicSiteUrl, shopOrigin) {
  if (!origin) return false;
  const fixed = [
    publicSiteUrl,
    shopOrigin,
    'https://domokuncafe.com',
    'https://www.domokuncafe.com',
    'http://localhost:3710',
    'http://127.0.0.1:3710',
    'http://localhost:3700',
    'http://127.0.0.1:3700',
  ];
  if (fixed.includes(origin)) return true;
  const extra = (process.env.CORS_ORIGINS || '').split(',').map((item) => item.trim()).filter(Boolean);
  return extra.includes(origin);
}

function variantName(id) {
  return (VARIANTS[id] && VARIANTS[id].name) || 'Keychain';
}

function stockMessage(error) {
  const name = variantName(error.variantId);
  const where = error.location === 'cafe' ? 'for cafe pickup' : 'to ship';
  return 'Not enough ' + name + ' sets ' + where + '.';
}

function createApp(options = {}) {
  const publicSiteUrl = String(options.publicSiteUrl || process.env.PUBLIC_SITE_URL || 'http://127.0.0.1:3710').replace(/\/$/, '');
  const shopHost = cleanHost(options.shopHost != null ? options.shopHost : process.env.SHOP_HOST);
  const cafeSiteUrl = cleanOrigin(options.cafeSiteUrl != null ? options.cafeSiteUrl : process.env.CAFE_SITE_URL, DEFAULT_CAFE_SITE_URL);
  const shopOrigin = 'https://' + shopHost;
  const webhookSecret = options.webhookSecret || process.env.STRIPE_WEBHOOK_SECRET || '';
  const automaticTax = options.automaticTax != null
    ? options.automaticTax
    : process.env.STRIPE_AUTOMATIC_TAX !== 'false';
  const allowPreview = options.allowPreview != null
    ? options.allowPreview
    : process.env.ALLOW_CHECKOUT_PREVIEW === 'true';
  const serveStatic = options.serveStatic != null
    ? options.serveStatic
    : process.env.SERVE_STATIC === 'true';
  const inventory = options.inventory || new Inventory(process.env.INVENTORY_PATH || path.join(__dirname, 'data', 'inventory.json'));
  const notify = options.notify || new NotifyList(process.env.NOTIFY_PATH || path.join(__dirname, 'data', 'notify.json'));
  const stripe = options.stripe !== undefined
    ? options.stripe
    : (process.env.STRIPE_SECRET_KEY ? require('stripe')(process.env.STRIPE_SECRET_KEY) : null);
  const adminToken = options.adminToken != null ? options.adminToken : (process.env.ADMIN_TOKEN || '');
  const orderEmailFrom = options.orderEmailFrom != null
    ? options.orderEmailFrom
    : (process.env.ORDER_EMAIL_FROM || 'Domo Cafe <onboarding@resend.dev>');
  const orderAlertTo = options.orderAlertTo != null
    ? options.orderAlertTo
    : (process.env.ORDER_ALERT_TO || 'managers@domokuncafe.com');
  const resendApiKey = options.resendApiKey != null
    ? options.resendApiKey
    : (process.env.RESEND_API_KEY || '');
  const sendOrderMail = options.sendOrderMail || ((payload) => sendViaResend(Object.assign({
    apiKey: resendApiKey,
    from: orderEmailFrom,
  }, payload)));

  const cartChains = new Map();
  const app = express();

  function withCartToken(token, fn) {
    const prev = cartChains.get(token) || Promise.resolve();
    const run = prev.then(() => fn(), () => fn());
    cartChains.set(token, run.then(() => undefined, () => undefined));
    return run;
  }

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && originAllowed(origin, publicSiteUrl, shopOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      stripe: Boolean(stripe),
      automaticTax,
      publicSiteUrl,
      admin: adminToken.length >= 24,
    });
  });

  app.get('/api/stock', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(inventory.publicStock());
  });

  app.post('/api/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    if (!stripe || !webhookSecret) {
      return res.status(503).send('Webhook is not configured.');
    }
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], webhookSecret);
    } catch (error) {
      return res.status(400).send('Webhook signature verification failed.');
    }
    try {
      await handleStripeEvent(event);
      res.json({ received: true });
    } catch (error) {
      console.error('Webhook handler failed', event.type, error.message);
      res.status(500).json({ error: 'Webhook handler failed.' });
    }
  });

  app.use(express.json({ limit: '32kb' }));

  app.use('/api/admin', createAdminRouter({
    adminToken,
    inventory,
    stripe,
    refreshOrder,
    exportRow,
  }));

  app.post('/api/notify', async (req, res, next) => {
    try {
      const email = String((req.body && req.body.email) || '').trim();
      const variantId = req.body && req.body.variantId;
      if (!EMAIL_RE.test(email) || email.length > 200) throw httpError(400, 'Enter a valid email.');
      if (!VARIANTS[variantId]) throw httpError(400, 'Unknown item.');
      const stock = inventory.publicStock().variants[variantId];
      if (!stock || stock.total > 0) throw httpError(400, 'These are still available.');
      await notify.add(email, variantId);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/checkout/session', async (req, res, next) => {
    try {
      const sessionId = String(req.query.session_id || '');
      if (allowPreview && sessionId === 'cs_test_preview') {
        return res.json(previewOrder());
      }
      if (!stripe) throw httpError(503, 'Checkout is not configured yet.');
      if (!sessionId.startsWith('cs_')) throw httpError(400, 'Missing order.');
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      res.set('Cache-Control', 'no-store');
      res.json(publicSession(session));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/checkout/abandon', async (req, res, next) => {
    try {
      const sessionId = req.body && req.body.sessionId;
      if (!sessionId || typeof sessionId !== 'string') throw httpError(400, 'Missing session.');
      if (!stripe) throw httpError(503, 'Checkout is not configured yet.');
      await abandonSession(sessionId);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/checkout', async (req, res, next) => {
    try {
      if (!stripe) throw httpError(503, 'Checkout is not configured yet. Set STRIPE_SECRET_KEY on the shop server.');
      const body = req.body || {};
      const fulfillment = body.fulfillment === 'pickup' ? 'pickup' : body.fulfillment === 'ship' ? 'ship' : null;
      if (!fulfillment) throw httpError(400, 'Choose shipping or cafe pickup.');
      const cartToken = body.cartToken;
      if (!CART_TOKEN_RE.test(cartToken || '')) throw httpError(400, 'Missing cart token.');
      const items = normalizeItems(body.items);
      const quote = shippingQuote(fulfillment, items.reduce((sum, item) => sum + item.qty, 0));
      const result = await withCartToken(cartToken, () => startCheckout({
        cartToken,
        items,
        fulfillment,
        quote,
        replaceSessionId: typeof body.replaceSessionId === 'string' ? body.replaceSessionId : '',
      }));
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  if (serveStatic) {
    const root = path.join(__dirname, '..');
    const notFoundHtml = '<!doctype html><meta charset="utf-8"><title>Not found | Domo Cafe shop</title><p>That page is not on the shop. <a href="/shop/">Back to the shop</a> or <a href="' + cafeSiteUrl + '/">the cafe</a>.</p>';

    function sendNotFound(res) {
      res.status(404).type('html').send(notFoundHtml);
    }

    function sendRewrittenHtml(req, res, file) {
      if (req.method === 'HEAD') return res.type('html').end();
      fs.readFile(file, 'utf8', (error, text) => {
        if (error) return sendNotFound(res);
        res.type('html').send(rewriteShopHtml(text, { cafeSiteUrl, publicSiteUrl }));
      });
    }

    app.use((req, res, next) => {
      if (req.path.startsWith('/shop-server') || req.path.includes('.env')) return res.status(404).end();
      next();
    });

    // Shop subdomain only. Other hosts keep today's static site, including
    // the cafe homepage at /. Unknown shop-host paths 404 instead of that page.
    app.use((req, res, next) => {
      if (requestHostname(req) !== shopHost) return next();
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (req.path === '/' || req.path === '/index.html') return res.redirect(302, '/shop/');

      const found = classifyStatic(root, req.path);
      if (found.kind === 'invalid') return sendNotFound(res);
      if (isShopPagePath(req.path)) {
        if (found.kind !== 'html') return next();
        if (found.directory && !req.path.endsWith('/')) return res.redirect(302, req.path + '/');
        return sendRewrittenHtml(req, res, found.file);
      }
      if (found.kind === 'html') return sendNotFound(res);
      next();
    });

    app.use(express.static(root));

    app.use((req, res, next) => {
      if (requestHostname(req) !== shopHost) return next();
      if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' });
      sendNotFound(res);
    });
  }

  app.use((error, req, res, next) => {
    const status = error.status || 500;
    const tell = error.public || (error.status && error.status < 500);
    const payload = { error: tell ? error.message : 'Something went wrong.' };
    if (error.stock) payload.stock = error.stock;
    if (status >= 500 && !error.public) console.error(error);
    res.status(status).json(payload);
  });

  async function startCheckout({ cartToken, items, fulfillment, quote, replaceSessionId }) {
    const existing = inventory.findByCartToken(cartToken);
    if (existing && existing.sessionId && sameItems(existing, items, quote.location)) {
      const reused = await reuseOpenSession(existing);
      if (reused) return reused;
    } else if (existing && existing.sessionId) {
      await abandonSession(existing.sessionId);
    } else if (existing) {
      await inventory.release(existing.id, 'replaced');
    }
    if (replaceSessionId && (!existing || existing.sessionId !== replaceSessionId)) {
      await abandonSession(replaceSessionId);
    }

    let reservation;
    try {
      reservation = await inventory.reserve({ items, location: quote.location, cartToken });
    } catch (error) {
      if (error.status === 409) {
        error.message = stockMessage(error);
        error.public = true;
      }
      throw error;
    }

    try {
      // Pickup: the sale happens at the cafe, so the cafe is the tax location.
      // A Customer whose shipping address is the cafe makes Stripe Tax use it,
      // and Checkout then skips the shipping-address form.
      const pickupCustomer = fulfillment === 'pickup'
        ? await stripe.customers.create({
          name: 'Cafe pickup',
          description: 'Domo Cafe merch pickup ' + reservation.id,
          shipping: { name: 'Domo Cafe pickup', address: CAFE_TAX_ADDRESS },
          metadata: { reservation_id: reservation.id, purpose: 'merch-pickup-tax-location' },
        })
        : null;
      const session = await stripe.checkout.sessions.create(sessionParams({
        reservation,
        items,
        fulfillment,
        quote,
        pickupCustomer,
      }));
      await inventory.attachSession(reservation.id, session.id, session.url);
      return { url: session.url, sessionId: session.id };
    } catch (error) {
      await inventory.release(reservation.id, 'stripe-create-failed');
      throw httpError(502, publicStripeMessage(error));
    }
  }

  function sessionParams({ reservation, items, fulfillment, quote, pickupCustomer }) {
    const imagesOk = publicSiteUrl.startsWith('https://');
    const pickup = fulfillment === 'pickup';
    const params = {
      mode: 'payment',
      // PUBLIC_SITE_URL is the shop origin (https://shop.domokuncafe.com on the subdomain).
      success_url: publicSiteUrl + '/shop/success/?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: publicSiteUrl + '/shop/cancel/?session_id={CHECKOUT_SESSION_ID}',
      expires_at: Math.floor(Date.now() / 1000) + 35 * 60,
      client_reference_id: reservation.id,
      phone_number_collection: { enabled: true },
      billing_address_collection: pickup ? 'required' : 'auto',
      automatic_tax: { enabled: automaticTax },
      custom_text: pickup
        ? {
          submit: { message: 'Free cafe pickup at ' + PICKUP_ADDRESS + '. Sales tax is figured at the cafe address. Guest checkout for Domo Cafe merch. This is not a food order.' },
        }
        : {
          shipping_address: {
            message: 'USPS Ground Advantage to the 50 US states. Ships within 2 business days. $4.95 for one set, free on two or more sets, counted together.',
          },
          submit: { message: 'Guest checkout for Domo Cafe merch. This is not a food order.' },
        },
      shipping_options: [{
        shipping_rate_data: {
          type: 'fixed_amount',
          fixed_amount: { amount: quote.cents, currency: 'usd' },
          display_name: quote.label,
          tax_behavior: 'exclusive',
          tax_code: SHIPPING_TAX_CODE,
          delivery_estimate: {
            minimum: { unit: 'business_day', value: quote.estimate.minimum },
            maximum: { unit: 'business_day', value: quote.estimate.maximum },
          },
        },
      }],
      line_items: items.map((item) => {
        const variant = VARIANTS[item.variantId];
        const productData = {
          name: variant.productName + ' — ' + variant.name,
          description: variant.description,
          tax_code: PRODUCT_TAX_CODE,
        };
        if (imagesOk) productData.images = [publicSiteUrl + variant.image];
        return {
          quantity: item.qty,
          price_data: {
            currency: 'usd',
            unit_amount: PRICE_CENTS,
            tax_behavior: 'exclusive',
            product_data: productData,
          },
        };
      }),
      metadata: {
        reservation_id: reservation.id,
        fulfillment,
        location: quote.location,
        items: JSON.stringify(items),
      },
      payment_intent_data: {
        description: 'Domo Cafe Keycap Keychains',
        metadata: {
          reservation_id: reservation.id,
          fulfillment,
          location: quote.location,
        },
      },
    };
    if (pickup && pickupCustomer) {
      params.customer = pickupCustomer.id;
    } else {
      params.shipping_address_collection = { allowed_countries: ['US'] };
    }
    return params;
  }

  async function reuseOpenSession(reservation) {
    const session = await stripe.checkout.sessions.retrieve(reservation.sessionId);
    if (session.payment_status === 'paid') {
      await inventory.fulfill(reservation.id, reservation.sessionId);
      throw httpError(409, 'That checkout was already paid.');
    }
    if (session.status === 'open' && session.url) {
      return { url: session.url, sessionId: session.id };
    }
    await inventory.release(reservation.id, 'session-' + (session.status || 'closed'));
    return null;
  }

  async function abandonSession(sessionId) {
    if (!sessionId || !stripe) return;
    const reservation = inventory.findBySession(sessionId);
    let session = null;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId);
    } catch (error) {
      if (reservation && reservation.status === 'held') await inventory.release(reservation.id, 'abandon-missing-session');
      return;
    }
    if (session.payment_status === 'paid') {
      const id = (session.metadata && session.metadata.reservation_id) || (reservation && reservation.id);
      if (id) await inventory.fulfill(id, sessionId);
      return;
    }
    if (session.status === 'open') {
      try {
        await stripe.checkout.sessions.expire(sessionId);
      } catch (error) {
        const again = await stripe.checkout.sessions.retrieve(sessionId);
        if (again.payment_status === 'paid') {
          const id = (again.metadata && again.metadata.reservation_id) || (reservation && reservation.id);
          if (id) await inventory.fulfill(id, sessionId);
          return;
        }
      }
    }
    const id = (session.metadata && session.metadata.reservation_id) || (reservation && reservation.id);
    if (id) {
      const result = await inventory.release(id, 'abandoned');
      if (result.missing) return;
    }
  }

  async function handleStripeEvent(event) {
    const object = event.data && event.data.object;
    if (!object) return;
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      if (object.payment_status !== 'paid' && object.payment_status !== 'no_payment_required') return;
      const reservationId = object.metadata && object.metadata.reservation_id;
      const result = await inventory.fulfill(reservationId, object.id, event.id);
      if (result.missing) throw new Error('Reservation missing for ' + event.type);
      // Order details are a convenience copy. Never fail the webhook over them.
      try {
        await inventory.setOrder(reservationId, snapshotFromSession(object));
        await refreshOrder(reservationId);
      } catch (error) {
        console.error('Order snapshot failed', reservationId, error.message);
      }
      const emailable = result.fulfilled || result.duplicate || (result.noop && result.status === 'fulfilled');
      if (emailable) await notifyPaidOrder(reservationId, object);
      return;
    }
    if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
      const id = object.metadata && object.metadata.reservation_id;
      if (!id) return;
      await inventory.release(id, event.type, event.id);
      return;
    }
    if (event.type === 'charge.refunded') {
      const reservationId = await reservationIdFromCharge(object);
      if (!reservationId) return;
      try {
        await refreshOrder(reservationId, { force: true });
      } catch (error) {
        console.error('Refund refresh failed', reservationId, error.message);
      }
      const result = await inventory.restoreRefund(reservationId, {
        chargeId: object.id,
        amount: object.amount,
        amountRefunded: object.amount_refunded,
        eventId: event.id,
      });
      if (result.missing) throw new Error('Reservation missing for refund');
    }
  }

  async function notifyPaidOrder(reservationId, session) {
    const canSend = Boolean(options.sendOrderMail) || Boolean(resendApiKey);
    if (!canSend) {
      console.error('Order email skipped: set RESEND_API_KEY on the shop server.');
      return;
    }
    let claim;
    try {
      claim = await inventory.claimOrderEmail(reservationId, session && session.id);
    } catch (error) {
      console.error('Order email claim failed', reservationId, error.message);
      return;
    }
    if (!claim || !claim.claimed) return;
    try {
      const reservation = reservationWithSession(inventory.get(reservationId), session);
      if (!reservation) return;
      const messages = buildOrderMessages(reservation, {
        adminUrl: publicSiteUrl + '/shop/admin/',
        alertTo: orderAlertTo,
      });
      await sendOrderMail({
        sessionId: claim.sessionId,
        customer: messages.customer,
        alert: messages.alert,
      });
    } catch (error) {
      console.error('Order email failed', reservationId, error.message);
    }
  }

  async function reservationIdFromCharge(charge) {
    if (charge.metadata && charge.metadata.reservation_id) return charge.metadata.reservation_id;
    if (!charge.payment_intent || !stripe.paymentIntents) return null;
    const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent.id;
    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
    return paymentIntent.metadata && paymentIntent.metadata.reservation_id;
  }

  /**
   * Fill in missing order details from Stripe: the session snapshot (for orders
   * paid before snapshots existed) and the fee/net balance transaction, which
   * can lag the webhook. Returns the reservation.
   */
  async function refreshOrder(reservationId, { force } = {}) {
    let reservation = inventory.get(reservationId);
    if (!reservation || reservation.status !== 'fulfilled' || !stripe) return reservation;
    const order = reservation.order || {};
    if (!order.sessionId && reservation.sessionId) {
      const session = await stripe.checkout.sessions.retrieve(reservation.sessionId);
      reservation = await inventory.setOrder(reservationId, snapshotFromSession(session));
    }
    const current = reservation.order || {};
    if (current.paymentIntentId && (force || !current.financials)) {
      const financials = await financialsFromPaymentIntent(stripe, current.paymentIntentId);
      if (financials) reservation = await inventory.setOrder(reservationId, { financials, financialsAt: Date.now() });
    }
    return reservation;
  }

  async function sweep(now) {
    if (!stripe) return;
    const held = inventory.listHeld();
    for (const reservation of held) {
      const age = (now || Date.now()) - (reservation.createdAt || 0);
      if (!reservation.sessionId) {
        if (age > HOLD_WITHOUT_SESSION_MS) await inventory.release(reservation.id, 'abandoned-before-session');
        continue;
      }
      if (age < SWEEP_AFTER_MS) continue;
      try {
        const session = await stripe.checkout.sessions.retrieve(reservation.sessionId);
        if (session.payment_status === 'paid') {
          await inventory.fulfill(reservation.id, session.id);
        } else if (session.status === 'expired' || age > STALE_HOLD_MS) {
          await inventory.release(reservation.id, session.status === 'expired' ? 'expired' : 'stale');
        }
      } catch (error) {
        console.error('Sweep failed', reservation.id, error.message);
      }
    }
  }

  return { app, inventory, notify, sweep, handleStripeEvent, refreshOrder, publicSiteUrl, shopHost, cafeSiteUrl };
}

function publicSession(session) {
  let items = [];
  try {
    items = JSON.parse((session.metadata && session.metadata.items) || '[]');
  } catch (error) {
    items = [];
  }
  return {
    id: session.id,
    paymentStatus: session.payment_status,
    email: session.customer_details && session.customer_details.email || session.customer_email || '',
    phone: session.customer_details && session.customer_details.phone || '',
    fulfillment: session.metadata && session.metadata.fulfillment || '',
    items: items.map((item) => ({
      variantId: item.variantId,
      name: variantName(item.variantId),
      qty: item.qty,
    })),
    amountSubtotal: session.amount_subtotal || 0,
    amountShipping: session.total_details ? session.total_details.amount_shipping || 0 : 0,
    amountTax: session.total_details ? session.total_details.amount_tax || 0 : 0,
    amountTotal: session.amount_total || 0,
    currency: session.currency || 'usd',
    preview: false,
  };
}

function previewOrder() {
  return {
    id: 'cs_test_preview',
    paymentStatus: 'paid',
    email: 'preview@domokuncafe.com',
    phone: '',
    fulfillment: 'ship',
    items: [
      { variantId: 'pink-classic', name: 'Pink Classic', qty: 1 },
      { variantId: 'white-chef', name: 'White Chef', qty: 1 },
    ],
    amountSubtotal: 2598,
    amountShipping: 0,
    amountTax: 0,
    amountTotal: 2598,
    currency: 'usd',
    preview: true,
  };
}

function warnShopHostConfig() {
  if (process.env.SERVE_STATIC !== 'true') return;
  const shopHost = cleanHost(process.env.SHOP_HOST);
  let configured = '';
  try {
    configured = new URL(process.env.PUBLIC_SITE_URL || '').hostname.toLowerCase();
  } catch (error) {
    configured = '';
  }
  const local = !configured || configured === 'localhost' || configured === '127.0.0.1';
  if (!local && configured !== shopHost) {
    console.warn('PUBLIC_SITE_URL host (' + configured + ') does not match SHOP_HOST (' + shopHost + '). Stripe success and cancel URLs follow PUBLIC_SITE_URL.');
  }
}

function main() {
  loadEnvFile();
  assertTestKey(process.env.STRIPE_SECRET_KEY || '');
  warnShopHostConfig();
  const port = Number(process.env.PORT || 3710);
  const { app, sweep } = createApp();
  app.listen(port, () => {
    console.log('Domo Cafe shop server on port ' + port);
  });
  setInterval(() => {
    sweep().catch((error) => console.error('Sweep failed', error.message));
  }, 5 * 60 * 1000).unref();
}

if (require.main === module) main();

module.exports = {
  createApp,
  loadEnvFile,
  assertTestKey,
  publicSession,
  previewOrder,
  rewriteShopHtml,
  requestHostname,
  cleanHost,
  cleanOrigin,
};
