/**
 * Domo Cafe merch checkout.
 *
 * Static pages live in /shop and can ship on GitHub Pages. This process is the
 * piece Pages cannot run: Stripe Checkout Sessions, the webhook, and inventory.
 *
 * Secrets come from the environment only. Never commit them.
 *   STRIPE_SECRET_KEY       sk_test_... (live keys are refused unless STRIPE_ALLOW_LIVE=true)
 *   STRIPE_WEBHOOK_SECRET   whsec_...
 *   PUBLIC_SITE_URL         origin of the shop pages, no path (success and cancel URLs)
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const { Inventory } = require('./inventory');
const { NotifyList } = require('./notify');
const { buildOrderMessages, buildFulfillmentMessages, reservationWithSession, sendViaResend } = require('./order-email');
const { snapshotFromSession, financialsFromPaymentIntent, exportRow } = require('./orders');
const { createAdminRouter } = require('./admin');
const { fulfillmentEmailKind } = require('./fulfillment');
const { Users } = require('./users');
const { createReadonlyAccess } = require('./readonly-api');
const { loadShippingConfig, publicShippingConfig } = require('./shipping/config');
const { createShippingProvider } = require('./shipping/provider');
const { createShippingService } = require('./shipping/service');
const { PackagePresets } = require('./package-presets');
const { Catalog } = require('./catalog-store');
const {
  PRICE_CENTS,
  VARIANTS,
  PICKUP_ADDRESS,
  checkoutImageUrl,
  shippingQuote,
  normalizeItems,
  sameItems,
  guestStockState,
} = require('./catalog');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CART_TOKEN_RE = /^[A-Za-z0-9_-]{8,80}$/;
const HOLD_WITHOUT_SESSION_MS = 15 * 60 * 1000;
const SWEEP_AFTER_MS = 40 * 60 * 1000;
const STALE_HOLD_MS = 26 * 60 * 60 * 1000;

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

function originAllowed(origin, publicSiteUrl) {
  if (!origin) return false;
  const fixed = [
    publicSiteUrl,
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

function variantName(id, catalog) {
  const sku = catalog && catalog.get(id);
  if (sku && sku.name) return sku.name;
  return (VARIANTS[id] && VARIANTS[id].name) || 'Keychain';
}

function stockMessage(error) {
  const name = variantName(error.variantId);
  if (error.shared) return 'Not enough ' + name + ' sets left.';
  const where = error.location === 'cafe' ? 'for cafe pickup' : 'to ship';
  return 'Not enough ' + name + ' sets ' + where + '.';
}

function createApp(options = {}) {
  const publicSiteUrl = String(options.publicSiteUrl || process.env.PUBLIC_SITE_URL || 'http://127.0.0.1:3710').replace(/\/$/, '');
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
  const requireConfirmed = options.requireConfirmedInventory != null
    ? Boolean(options.requireConfirmedInventory)
    : process.env.INVENTORY_REQUIRE_CONFIRMED === 'true';
  const inventory = options.inventory || new Inventory(
    process.env.INVENTORY_PATH || path.join(__dirname, 'data', 'inventory.json'),
    { requireConfirmed },
  );
  if (requireConfirmed) inventory.requireConfirmed = true;
  const guardOn = Boolean(inventory.requireConfirmed);
  const salesPaused = options.salesPaused != null
    ? Boolean(options.salesPaused)
    : process.env.SHOP_SALES_PAUSED === 'true';
  if (salesPaused) inventory.salesPaused = true;
  const confirmedAfter = options.confirmedAfter !== undefined
    ? options.confirmedAfter
    : (process.env.INVENTORY_CONFIRMED_AFTER || null);
  if (confirmedAfter) inventory.setConfirmedAfter(confirmedAfter);
  // Opt-in (SHOP_SHARED_STOCK=true): one count per design for pickup and ship.
  const sharedStock = options.sharedStock != null
    ? Boolean(options.sharedStock)
    : process.env.SHOP_SHARED_STOCK === 'true';
  if (sharedStock) inventory.sharedStock = true;
  const dataDir = path.dirname(inventory.filePath || path.join(__dirname, 'data', 'inventory.json'));
  const catalog = options.catalog || new Catalog(
    options.catalogPath
    || process.env.CATALOG_PATH
    || path.join(dataDir, 'catalog.json'),
    { imagesDir: options.catalogImagesDir || process.env.CATALOG_IMAGES_DIR || path.join(dataDir, 'catalog-images') },
  );
  inventory.setKnownIds((opts) => catalog.ids(opts));
  const notify = options.notify || new NotifyList(process.env.NOTIFY_PATH || path.join(__dirname, 'data', 'notify.json'));
  const stripe = options.stripe !== undefined
    ? options.stripe
    : (process.env.STRIPE_SECRET_KEY ? require('stripe')(process.env.STRIPE_SECRET_KEY) : null);
  const adminToken = options.adminToken != null ? options.adminToken : (process.env.ADMIN_TOKEN || '');
  const readonlyApiKey = options.readonlyApiKey != null
    ? options.readonlyApiKey
    : (process.env.SHOP_READONLY_API_KEY || '');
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
    fetchImpl: options.fetchImpl,
  }, payload)));
  const shippingConfig = loadShippingConfig(Object.assign({}, options.shipping || {}, {
    token: options.shipping && options.shipping.token != null
      ? options.shipping.token
      : (options.shippoToken != null ? options.shippoToken : undefined),
  }));
  let shipping = null;
  try {
    const shippingProvider = createShippingProvider(shippingConfig, {
      provider: options.shippingProvider,
      fetch: options.shippingFetch || (options.shipping && options.shipping.fetch),
      baseUrl: options.shipping && options.shipping.baseUrl,
    });
    shipping = createShippingService({
      inventory,
      config: shippingConfig,
      provider: shippingProvider,
      catalog,
      options: {
        now: options.shippingNow || (options.shipping && options.shipping.now),
        fetchLabel: options.shippingFetch || (options.shipping && options.shipping.fetch),
      },
    });
  } catch (error) {
    shipping = null;
  }

  const cartChains = new Map();
  const app = express();
  app.set('trust proxy', 1);
  const users = options.users || new Users(
    options.usersPath
    || process.env.USERS_PATH
    || path.join(path.dirname(inventory.filePath || path.join(__dirname, 'data', 'inventory.json')), 'users.json'),
  );

  function withCartToken(token, fn) {
    const prev = cartChains.get(token) || Promise.resolve();
    const run = prev.then(() => fn(), () => fn());
    cartChains.set(token, run.then(() => undefined, () => undefined));
    return run;
  }

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && originAllowed(origin, publicSiteUrl)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version');
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // inventory: 'ok' (file present and readable), 'seed' (no file yet, so the
  // 50/50 defaults are in use; expected only before the first stock write, and
  // after a redeploy it means /data is not persistent), 'error' (unreadable).
  function inventoryState() {
    if (!inventory.filePath) return 'ok';
    // Shared stock never seeds. A missing file is empty, not the 50/50 defaults.
    if (!fs.existsSync(inventory.filePath)) return inventory.sharedStock ? 'empty' : 'seed';
    try {
      inventory.read();
      return 'ok';
    } catch (error) {
      return 'error';
    }
  }

  // Guard on: nothing guest-facing can sell, list, or sign up until stock is confirmed.
  function sellableOr503(res) {
    if (inventory.salesPaused) {
      res.set('Cache-Control', 'no-store');
      res.status(503).json({ error: 'The shop is not taking orders right now.' });
      return false;
    }
    if (!guardOn) return true;
    const readiness = inventory.readiness();
    if (readiness.sellable) return true;
    res.set('Cache-Control', 'no-store');
    res.status(503).json({ error: 'The shop is not taking orders right now.' });
    return false;
  }

  app.get('/api/health', (req, res) => {
    // The pause fields appear only when set, so health is unchanged without them.
    const pauseFields = {};
    if (inventory.salesPaused) pauseFields.salesPaused = true;
    if (inventory.sharedStock) {
      pauseFields.stockMode = 'shared';
      pauseFields.otherPoolHolds = inventory.otherPoolHolds();
    }
    if (inventory.confirmedAfterInfo && inventory.confirmedAfterInfo()) pauseFields.confirmedAfter = inventory.confirmedAfterInfo();
    if (guardOn) {
      const readiness = inventory.readiness();
      return res.status(readiness.state === 'error' ? 503 : 200).json(Object.assign({
        ok: readiness.state !== 'error',
        inventory: readiness.state,
        inventoryGuard: true,
        sellable: readiness.sellable,
        unconfirmed: readiness.unconfirmed,
        stripe: Boolean(stripe),
        automaticTax,
        publicSiteUrl,
        admin: adminToken.length >= 24,
        shipping: publicShippingConfig(shippingConfig),
      }, pauseFields));
    }
    const inventoryStatus = inventoryState();
    const body = {
      ok: inventoryStatus !== 'error',
      inventory: inventoryStatus,
      stripe: Boolean(stripe),
      automaticTax,
      publicSiteUrl,
      admin: adminToken.length >= 24,
      shipping: publicShippingConfig(shippingConfig),
    };
    if (inventory.salesPaused) Object.assign(body, { sellable: false }, pauseFields);
    else if (inventory.sharedStock) Object.assign(body, pauseFields);
    res.status(inventoryStatus === 'error' ? 503 : 200).json(body);
  });

  app.get('/api/stock', (req, res) => {
    if (!sellableOr503(res)) return;
    res.set('Cache-Control', 'no-store');
    res.json(inventory.publicStock());
  });

  app.get('/api/catalog', (req, res) => {
    if (!sellableOr503(res)) return;
    res.set('Cache-Control', 'no-store');
    const stock = inventory.publicStock();
    const products = catalog.groupedPublic().map((group) => ({
      productId: group.productId,
      productName: group.productName,
      sortOrder: group.sortOrder,
      variants: group.variants.map((sku) => {
        const row = (stock.variants && stock.variants[sku.id]) || { cafe: 0, home: 0, total: 0 };
        return {
          id: sku.id,
          productId: sku.productId,
          productName: sku.productName,
          name: sku.name,
          priceCents: sku.priceCents,
          limitedRun: Boolean(sku.limitedRun),
          badgeText: sku.limitedRun ? (sku.badgeText || 'Limited Run') : (sku.badgeText || ''),
          summary: sku.summary,
          description: sku.description,
          image: sku.image,
          sortOrder: sku.sortOrder,
          stock: row,
          guest: guestStockState(row.total),
        };
      }),
    }));
    res.json({
      currency: 'usd',
      products,
      items: products.flatMap((group) => group.variants),
    });
  });

  app.get('/api/catalog/images/:filename', (req, res) => {
    const file = catalog.imageFile(req.params.filename);
    if (!file) return res.status(404).json({ error: 'Image not found.' });
    res.set('Content-Type', file.contentType);
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(file.path).pipe(res);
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

  app.use((req, res, next) => {
    if (req.method === 'POST' && /^\/api\/admin\/catalog\/[a-z0-9-]+\/image\/?$/.test(req.path)) return next();
    return express.json({ limit: '32kb' })(req, res, next);
  });

  const readonly = createReadonlyAccess({
    apiKey: readonlyApiKey,
    inventory,
    publicSiteUrl,
    catalog,
    rateLimit: options.readonlyRateLimit,
  });
  app.use('/api/ro', readonly.restRouter);
  app.use('/mcp', readonly.mcpRouter);

  const presets = options.presets || new PackagePresets(
    options.presetsPath
    || process.env.PACKAGE_PRESETS_PATH
    || path.join(path.dirname(inventory.filePath || path.join(__dirname, 'data', 'inventory.json')), 'package-presets.json'),
  );

  app.use('/api/admin', createAdminRouter({
    adminToken,
    inventory,
    stripe,
    refreshOrder,
    exportRow: (reservation, env) => exportRow(reservation, env, catalog),
    users,
    notifyFulfillment,
    shipping,
    presets,
    catalog,
  }));

  app.post('/api/notify', async (req, res, next) => {
    if (!sellableOr503(res)) return;
    try {
      const email = String((req.body && req.body.email) || '').trim();
      const variantId = req.body && req.body.variantId;
      if (!EMAIL_RE.test(email) || email.length > 200) throw httpError(400, 'Enter a valid email.');
      if (!catalog.isSellable(variantId)) throw httpError(400, 'Unknown item.');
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
      res.json(publicSession(session, catalog));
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
    if (!sellableOr503(res)) return;
    try {
      if (!stripe) throw httpError(503, 'Checkout is not configured yet. Set STRIPE_SECRET_KEY on the shop server.');
      const body = req.body || {};
      const fulfillment = body.fulfillment === 'pickup' ? 'pickup' : body.fulfillment === 'ship' ? 'ship' : null;
      if (!fulfillment) throw httpError(400, 'Choose shipping or cafe pickup.');
      const cartToken = body.cartToken;
      if (!CART_TOKEN_RE.test(cartToken || '')) throw httpError(400, 'Missing cart token.');
      const items = normalizeItems(body.items, catalog.map());
      const totalQty = items.reduce((sum, item) => sum + item.qty, 0);
      const subtotalCents = items.reduce((sum, item) => sum + catalog.priceCentsFor(item.variantId) * item.qty, 0);
      const quote = shippingQuote(fulfillment, totalQty, { subtotalCents });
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
    app.use((req, res, next) => {
      if (req.path.startsWith('/shop-server') || req.path.includes('.env')) return res.status(404).end();
      next();
    });
    app.use(express.static(root));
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
      const session = await stripe.checkout.sessions.create(sessionParams({
        reservation,
        items,
        fulfillment,
        quote,
      }));
      await inventory.attachSession(reservation.id, session.id, session.url);
      return { url: session.url, sessionId: session.id };
    } catch (error) {
      await inventory.release(reservation.id, 'stripe-create-failed');
      throw httpError(502, publicStripeMessage(error));
    }
  }

  function sessionParams({ reservation, items, fulfillment, quote }) {
    return {
      mode: 'payment',
      success_url: publicSiteUrl + '/shop/success/?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: publicSiteUrl + '/shop/cancel/?session_id={CHECKOUT_SESSION_ID}',
      expires_at: Math.floor(Date.now() / 1000) + 35 * 60,
      client_reference_id: reservation.id,
      phone_number_collection: { enabled: true },
      billing_address_collection: 'auto',
      shipping_address_collection: { allowed_countries: ['US'] },
      automatic_tax: { enabled: automaticTax },
      custom_text: {
        shipping_address: {
          message: fulfillment === 'pickup'
            ? 'Pickup is free at ' + PICKUP_ADDRESS + '. A US address is still required for the receipt.'
            : 'USPS Ground Advantage to the 50 US states. Ships within 2 business days. $4.95 for one set, free on 2 to 5 sets. Up to 5 sets per shipped order.',
        },
        submit: { message: 'Guest checkout for Domo Cafe merch. This is not a food order.' },
      },
      shipping_options: [{
        shipping_rate_data: {
          type: 'fixed_amount',
          fixed_amount: { amount: quote.cents, currency: 'usd' },
          display_name: quote.label,
          tax_behavior: 'exclusive',
          delivery_estimate: {
            minimum: { unit: 'business_day', value: quote.estimate.minimum },
            maximum: { unit: 'business_day', value: quote.estimate.maximum },
          },
        },
      }],
      line_items: items.map((item) => {
        const variant = catalog.get(item.variantId) || VARIANTS[item.variantId];
        const productData = {
          name: variant.productName + ' — ' + variant.name,
          description: variant.description,
          tax_code: 'txcd_99999999',
        };
        const imageUrl = checkoutImageUrl(publicSiteUrl, variant.image);
        if (imageUrl) productData.images = [imageUrl];
        return {
          quantity: item.qty,
          price_data: {
            currency: 'usd',
            unit_amount: catalog.priceCentsFor(item.variantId),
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
        description: items.every((item) => ((catalog.get(item.variantId) || {}).productId || 'keycap-keychains') === 'keycap-keychains')
          ? 'Domo Cafe Keycap Keychains'
          : 'Domo Cafe merch',
        metadata: {
          reservation_id: reservation.id,
          fulfillment,
          location: quote.location,
        },
      },
    };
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
      let result = await inventory.fulfill(reservationId, object.id, event.id);
      if (result.missing && guardOn) result = await recoverMissing(reservationId, object, event.id);
      if (result.missing) throw new Error('Reservation missing for ' + event.type);
      if (result.recovered) {
        console.error('Paid order recovered without a reservation (restore?):', reservationId, '- reconcile stock by recount; sending the order email.');
        try {
          await inventory.setOrder(reservationId, snapshotFromSession(object));
          await refreshOrder(reservationId);
        } catch (error) {
          console.error('Order snapshot failed', reservationId, error.message);
        }
        // Izzy decided (Dec 16, 2026): recovered paid orders send the order email.
        // notifyPaidOrder claims by Checkout Session id, so retries do not resend
        // while the claim exists. Stock is still left to the recount.
        await notifyPaidOrder(reservationId, object);
        return;
      }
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
      const result = await inventory.restoreRefund(reservationId, {
        chargeId: object.id,
        amount: object.amount,
        amountRefunded: object.amount_refunded,
        eventId: event.id,
      });
      if (result.missing) throw new Error('Reservation missing for refund');
    }
  }

  async function recoverMissing(reservationId, session, eventId) {
    const metadata = session.metadata || {};
    const location = metadata.location;
    let items;
    try {
      items = normalizeItems(JSON.parse(metadata.items || '[]'), catalog.map(), { allowUnavailable: true });
    } catch (error) {
      return { missing: true };
    }
    const result = await inventory.recoverPaidOrder(reservationId, { sessionId: session.id, location, items, eventId });
    if (result.exists) return inventory.fulfill(reservationId, session.id, eventId);
    return result;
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
        catalog,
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

  // Status is already saved. This never throws: a missing key or a Resend
  // error is logged, and the claim blocks a second copy of the same transition.
  async function notifyFulfillment(reservationId) {
    try {
      const current = inventory.get(reservationId);
      const status = fulfillmentEmailKind(current);
      if (!status) return;
      const canSend = Boolean(options.sendOrderMail) || Boolean(resendApiKey);
      if (!canSend) {
        console.error('Fulfillment email skipped: set RESEND_API_KEY on the shop server.', reservationId);
        return;
      }
      let claim;
      try {
        claim = await inventory.claimFulfillmentEmail(reservationId, status);
      } catch (error) {
        console.error('Fulfillment email claim failed', reservationId, error.message);
        return;
      }
      if (!claim || !claim.claimed) return;
      const reservation = inventory.get(reservationId);
      if (!reservation) return;
      const messages = buildFulfillmentMessages(reservation, {
        status,
        alertTo: orderAlertTo,
        catalog,
      });
      await sendOrderMail({
        sessionId: reservationId + '-' + status + '-' + claim.index + '-' + claim.at,
        from: orderEmailFrom,
        customer: messages.customer,
        alert: messages.alert,
      });
    } catch (error) {
      console.error('Fulfillment email failed', reservationId, error.message);
    }
  }

  async function reservationIdFromCharge(charge) {
    if (charge.metadata && charge.metadata.reservation_id) return charge.metadata.reservation_id;
    if (!charge.payment_intent || !stripe.paymentIntents) return null;
    const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent.id;
    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
    return paymentIntent.metadata && paymentIntent.metadata.reservation_id;
  }


function cleanAddressText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

/** A ship-to is complete only as one snapshot: name, line 1, city, state, and postal code. */
function snapshotShipToComplete(snapshot) {
  const address = snapshot && snapshot.shippingAddress;
  if (!address) return false;
  const hasName = Boolean(cleanAddressText(address.name) || cleanAddressText(snapshot.customerName));
  return hasName
    && Boolean(cleanAddressText(address.line1))
    && Boolean(cleanAddressText(address.city))
    && Boolean(cleanAddressText(address.state))
    && Boolean(cleanAddressText(address.postalCode));
}

  /**
   * Copy order details from Stripe. rereadSession re-reads the Checkout session
   * even when a snapshot is stored, so a partial ship-to snapshot can be fixed.
   * Only the staff POST /api/admin/orders/:id/refresh passes it.
   */
  async function refreshOrder(reservationId, { force, rereadSession } = {}) {
    let reservation = inventory.get(reservationId);
    if (!reservation || reservation.status !== 'fulfilled' || !stripe) return reservation;
    const order = reservation.order || {};
    // Staff refresh may only have the Checkout Session ID on the order snapshot.
    const sessionId = reservation.sessionId || order.sessionId;
    let addressRefreshRejected = false;
    if (sessionId && (!order.sessionId || rereadSession)) {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      const snapshot = snapshotFromSession(session);
      const ship = reservation.location !== 'cafe';
      // setOrder assigns shippingAddress as a whole. A null or partial Stripe
      // ship-to must not replace the stored address, and must not be filled in
      // from stored fields.
      if (ship && rereadSession && !snapshotShipToComplete(snapshot)) {
        const stored = reservation.order || {};
        snapshot.shippingAddress = Object.prototype.hasOwnProperty.call(stored, 'shippingAddress')
          ? stored.shippingAddress
          : null;
        // Restore the stored name even when it was never stored, so a Stripe
        // customer name cannot complete an otherwise nameless ship-to.
        snapshot.customerName = Object.prototype.hasOwnProperty.call(stored, 'customerName')
          ? stored.customerName
          : undefined;
        addressRefreshRejected = true;
      }
      reservation = await inventory.setOrder(reservationId, snapshot);
    }
    const current = reservation.order || {};
    if (current.paymentIntentId && (force || !current.financials)) {
      const financials = await financialsFromPaymentIntent(stripe, current.paymentIntentId);
      if (financials) reservation = await inventory.setOrder(reservationId, { financials, financialsAt: Date.now() });
    }
    if (addressRefreshRejected) {
      reservation = Object.assign({}, reservation, { addressRefreshRejected: true });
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

  return { app, inventory, notify, sweep, handleStripeEvent, publicSiteUrl, notifyFulfillment, shipping, catalog };
}

function publicSession(session, catalog) {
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
      name: variantName(item.variantId, catalog),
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
      { variantId: 'pink-classic', name: 'Pink classic', qty: 1 },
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

function main() {
  loadEnvFile();
  assertTestKey(process.env.STRIPE_SECRET_KEY || '');
  if (process.env.INVENTORY_REQUIRE_CONFIRMED === 'true') {
    console.log('Inventory guard on: no default stock; orders wait until every count is confirmed.');
  }
  if (process.env.SHOP_SHARED_STOCK === 'true') {
    console.log('Shared stock (SHOP_SHARED_STOCK=true): one count per design for pickup and ship.');
  }
  if (process.env.SHOP_SALES_PAUSED === 'true') {
    console.log('Sales paused (SHOP_SALES_PAUSED=true): no new checkouts; webhooks, sweep, and admin still run.');
  }
  if (process.env.INVENTORY_CONFIRMED_AFTER) {
    const valid = !Number.isNaN(Date.parse(process.env.INVENTORY_CONFIRMED_AFTER));
    console.log('Recount cutoff INVENTORY_CONFIRMED_AFTER is ' + (valid ? 'set' : 'INVALID (nothing counts as confirmed)') + '.');
  }
  if (!String(process.env.SHOP_READONLY_API_KEY || '').trim()) {
    console.log('Read-only shop API is off: set SHOP_READONLY_API_KEY to enable /api/ro and /mcp.');
  }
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

module.exports = { createApp, loadEnvFile, assertTestKey, publicSession, previewOrder };
