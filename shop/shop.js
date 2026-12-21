(function () {
  var catalog = window.DOMO_CATALOG || {
    priceCents: 1200,
    shipFlatCents: 495,
    shipFreeMinQty: 2,
    shipMaxQty: 5,
    lowStockThreshold: 20,
    product: { name: 'Domo Cafe Keycap Keychains' },
    variants: {},
  };
  var CART_KEY = 'domo-shop-cart-v1';
  var TOKEN_KEY = 'domo-shop-cart-token';
  var OPEN_KEY = 'domo-shop-open-session';
  var PURCHASE_KEY = 'domo-shop-purchase-tracked';
  var stockState = null;
  var SHIP_LIMIT = 'Shipped orders are limited to 5 sets. For more, choose cafe pickup or email us.';

  function shipMax() {
    return catalog.shipMaxQty || 5;
  }

  function capShipItems(items) {
    var left = shipMax();
    var changed = false;
    items.forEach(function (item) {
      if (item.qty > left) {
        item.qty = left;
        changed = true;
      }
      left -= item.qty;
      if (left < 0) left = 0;
    });
    return changed;
  }

  function apiBase() {
    return String(window.DOMO_SHOP_API_BASE || '').replace(/\/$/, '');
  }

  function api(path, options) {
    return fetch(apiBase() + path, options).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) {
          var error = new Error(body.error || 'Something went wrong.');
          error.status = res.status;
          error.stock = body.stock || null;
          throw error;
        }
        return body;
      });
    });
  }

  function money(cents) {
    return '$' + (cents / 100).toFixed(2);
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }

  function variant(id) {
    return catalog.variants[id] || null;
  }

  function unitPriceCents(id) {
    var item = variant(id);
    if (item && Number.isInteger(item.priceCents)) return item.priceCents;
    return catalog.priceCents || 1200;
  }

  function applyLiveCatalog(payload) {
    if (!payload || !Array.isArray(payload.items)) return;
    var next = {};
    payload.items.forEach(function (item) {
      var existing = catalog.variants[item.id] || {};
      next[item.id] = {
        id: item.id,
        name: item.name,
        productId: item.productId,
        productName: item.productName,
        href: existing.href || '/shop/',
        image: item.image || existing.image,
        full: existing.full || item.image,
        summary: item.summary || existing.summary || '',
        detail: item.description || existing.detail || '',
        priceCents: item.priceCents,
        limitedRun: Boolean(item.limitedRun),
        badgeText: item.badgeText || '',
        stock: item.stock || null,
        guest: item.guest || null,
      };
    });
    catalog.variants = next;
    catalog.products = payload.products || [];
    catalog.live = true;
  }

  function fetchCatalog() {
    return api('/api/catalog').then(function (payload) {
      applyLiveCatalog(payload);
      return payload;
    }).catch(function () {
      return null;
    });
  }

  function track(name, params) {
    if (typeof window.gtag === 'function') window.gtag('event', name, params);
  }

  function pixel(name, params, extra) {
    if (typeof window.fbq !== 'function') return;
    if (extra) window.fbq('track', name, params, extra);
    else window.fbq('track', name, params);
  }

  function gaItem(id, qty) {
    var item = variant(id);
    return {
      item_id: id,
      item_name: catalog.product.name,
      item_variant: item ? item.name : id,
      price: unitPriceCents(id) / 100,
      quantity: qty,
    };
  }

  function unitPrice(id) {
    return unitPriceCents(id) / 100;
  }

  function pixelContents(items) {
    return items.map(function (item) {
      return {
        id: item.variantId,
        quantity: item.qty,
        item_price: unitPrice(item.variantId),
      };
    });
  }

  function pixelCartParams(items, value) {
    var contents = pixelContents(items);
    var num = contents.reduce(function (sum, row) { return sum + row.quantity; }, 0);
    return {
      content_type: 'product',
      content_ids: contents.map(function (row) { return row.id; }),
      contents: contents,
      currency: 'USD',
      value: value,
      num_items: num,
    };
  }

  function trackViewContent() {
    var page = document.body.getAttribute('data-shop-page');
    var ids;
    var name;
    if (page === 'product') {
      var id = document.body.getAttribute('data-variant') || selectedVariant();
      ids = [id];
      name = (variant(id) && variant(id).name) || catalog.product.name;
    } else if (page === 'catalog') {
      ids = Object.keys(catalog.variants);
      name = catalog.product.name;
    } else {
      return;
    }
    var value = unitPrice();
    track('view_item', {
      currency: 'USD',
      value: value,
      items: ids.map(function (variantId) { return gaItem(variantId, 1); }),
    });
    pixel('ViewContent', {
      content_type: 'product',
      content_ids: ids,
      content_name: name,
      currency: 'USD',
      value: value,
    });
  }

  function loadCart() {
    try {
      var raw = JSON.parse(localStorage.getItem(CART_KEY) || '');
      var items = Array.isArray(raw.items) ? raw.items : [];
      var clean = [];
      items.forEach(function (item) {
        if (!variant(item.variantId)) return;
        if (catalog.live && !catalog.variants[item.variantId]) return;
        var qty = Number(item.qty);
        if (!Number.isInteger(qty) || qty < 1) return;
        clean.push({ variantId: item.variantId, qty: Math.min(qty, 50) });
      });
      var fulfillment = raw.fulfillment === 'pickup' ? 'pickup' : 'ship';
      var shipCapped = false;
      if (fulfillment !== 'pickup') {
        shipCapped = capShipItems(clean);
        clean = clean.filter(function (item) { return item.qty > 0; });
      }
      return {
        fulfillment: fulfillment,
        items: clean,
        shipCapped: shipCapped,
      };
    } catch (error) {
      return { fulfillment: 'ship', items: [], shipCapped: false };
    }
  }

  function saveCart(cart) {
    localStorage.setItem(CART_KEY, JSON.stringify(cart));
    paintCount();
  }

  function clearCart() {
    localStorage.removeItem(CART_KEY);
    paintCount();
  }

  function totalQty(cart) {
    return cart.items.reduce(function (sum, item) { return sum + item.qty; }, 0);
  }

  function shippingCents(cart) {
    var qty = totalQty(cart);
    if (!qty || cart.fulfillment === 'pickup' || qty >= catalog.shipFreeMinQty) return 0;
    var subtotal = cart.items.reduce(function (sum, item) { return sum + item.qty * unitPriceCents(item.variantId); }, 0);
    if (subtotal >= 2400) return 0;
    return catalog.shipFlatCents;
  }

  function cartToken() {
    var existing = sessionStorage.getItem(TOKEN_KEY);
    if (existing) return existing;
    var token = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('cart' + Date.now());
    sessionStorage.setItem(TOKEN_KEY, token);
    return token;
  }

  function paintCount() {
    var count = totalQty(loadCart());
    document.querySelectorAll('[data-cart-count]').forEach(function (node) {
      node.textContent = String(count);
    });
  }

  function bindNav() {
    var toggle = document.querySelector('.nav-toggle');
    var nav = document.querySelector('.site-nav');
    if (!toggle || !nav || toggle.dataset.bound) return;
    toggle.dataset.bound = '1';
    toggle.addEventListener('click', function () {
      var open = nav.classList.toggle('is-open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    });
  }

  function fetchStock() {
    return api('/api/stock').then(function (data) {
      stockState = data;
      return data;
    });
  }

  function stockFor(id) {
    if (!stockState || !stockState.variants || !stockState.variants[id]) return null;
    return stockState.variants[id];
  }

  function lowStockThreshold() {
    return catalog.lowStockThreshold || 20;
  }

  // Matches shop-server guestStockState. total is the remaining available count:
  // shared stock is one pool, and holds are already subtracted by GET /api/stock.
  function stockFlags(row) {
    if (!row || typeof row.total !== 'number') return { known: false, almost: false, soldOut: false };
    if (row.total <= 0) return { known: true, almost: false, soldOut: true };
    if (row.total <= lowStockThreshold()) return { known: true, almost: true, soldOut: false };
    return { known: true, almost: false, soldOut: false };
  }

  function applyStock(scope, row) {
    var flags = stockFlags(row);
    var low = scope.querySelector('[data-badge-low]');
    var sold = scope.querySelector('[data-badge-sold]');
    var overlay = scope.querySelector('[data-sold-overlay]');
    if (low) {
      low.hidden = !flags.almost;
      if (flags.almost) low.textContent = 'Almost Sold Out';
    }
    if (sold) {
      sold.hidden = !flags.soldOut;
      if (flags.soldOut) sold.textContent = 'Sold Out';
    }
    if (overlay) overlay.hidden = !flags.soldOut;
    if (scope.classList) scope.classList.toggle('is-sold-out', flags.soldOut);
    return flags;
  }

  function paintCatalog() {
    document.querySelectorAll('.product-card[data-variant]').forEach(function (card) {
      var id = card.getAttribute('data-variant');
      if (catalog.live && !catalog.variants[id]) {
        card.hidden = true;
        return;
      }
      card.hidden = false;
      applyStock(card, stockFor(id));
    });
    renderLiveProducts();
  }

  function productHref(item) {
    if (item.id === 'pink-classic') return '/shop/pink-classic/';
    if (item.id === 'white-chef') return '/shop/white-chef/';
    return '/shop/';
  }

  function photoHtml(src, alt) {
    if (src) return '<img src="' + esc(src) + '" alt="' + esc(alt || '') + '">';
    return '<div class="photo-placeholder" role="img" aria-label="' + esc(alt || 'Product photo coming soon') + '"></div>';
  }

  function lineTitle(entry) {
    if (!entry) return '';
    if (entry.productId === 'keycap-keychains' || !entry.productName) return entry.name;
    if (!entry.name || entry.name === 'Standard') return entry.productName;
    return entry.productName + ' — ' + entry.name;
  }

  function renderLiveProducts() {
    var grid = document.querySelector('[data-catalog-grid]');
    if (!grid || !catalog.live) return;
    grid.querySelectorAll('[data-live-product]').forEach(function (node) { node.remove(); });
    (catalog.products || []).forEach(function (group) {
      if (group.productId === 'keycap-keychains') {
        (group.variants || []).forEach(function (sku) {
          var card = grid.querySelector('.product-card[data-variant="' + sku.id + '"]');
          if (!card) return;
          var price = card.querySelector('.price');
          if (price) price.textContent = money(sku.priceCents);
        });
        return;
      }
      var variants = group.variants || [];
      if (!variants.length) return;
      var selected = variants[0];
      var article = document.createElement('article');
      article.className = 'product-card';
      article.setAttribute('data-live-product', group.productId);
      article.setAttribute('data-variant', selected.id);
      article.innerHTML =
        '<div class="product-card__photos"><figure>' +
        photoHtml(selected.image, group.productName) +
        '<p class="sold-out-overlay" data-sold-overlay hidden>Sold Out</p>' +
        '</figure></div>' +
        '<div class="product-card__body">' +
        '<p class="badge-row">' +
        (selected.limitedRun ? '<span class="badge badge--run">' + esc(selected.badgeText || 'Limited Run') + '</span>' : '') +
        '<span class="badge badge--low" data-badge-low hidden>Almost Sold Out</span>' +
        '</p>' +
        '<h2>' + esc(group.productName) + '</h2>' +
        '<p class="price">' + money(selected.priceCents) + '</p>' +
        '<p data-live-summary>' + esc(selected.summary || selected.description || '') + '</p>' +
        (variants.length > 1
          ? '<div class="variant-picks">' + variants.map(function (sku, index) {
            return '<button type="button" data-pick="' + esc(sku.id) + '"' + (index === 0 ? ' class="on"' : '') + '>' + esc(sku.name) + '</button>';
          }).join('') + '</div>'
          : '') +
        '<p class="add-row"><button class="button" type="button" data-live-add="' + esc(selected.id) + '">Add to Cart</button></p>' +
        '</div>';
      grid.appendChild(article);
      applyStock(article, stockFor(selected.id));
      article.querySelectorAll('[data-pick]').forEach(function (button) {
        button.addEventListener('click', function () {
          var id = button.getAttribute('data-pick');
          var sku = variants.find(function (row) { return row.id === id; }) || selected;
          selected = sku;
          article.setAttribute('data-variant', sku.id);
          article.querySelectorAll('[data-pick]').forEach(function (other) { other.classList.toggle('on', other === button); });
          var photo = article.querySelector('.product-card__photos figure');
          if (photo) {
            var overlay = photo.querySelector('[data-sold-overlay]');
            photo.innerHTML = photoHtml(sku.image, group.productName) + (overlay ? overlay.outerHTML : '<p class="sold-out-overlay" data-sold-overlay hidden>Sold Out</p>');
          }
          var price = article.querySelector('.price');
          if (price) price.textContent = money(sku.priceCents);
          var summary = article.querySelector('[data-live-summary]');
          if (summary) summary.textContent = sku.summary || sku.description || '';
          var add = article.querySelector('[data-live-add]');
          if (add) add.setAttribute('data-live-add', sku.id);
          applyStock(article, stockFor(sku.id));
        });
      });
      var add = article.querySelector('[data-live-add]');
      if (add) {
        add.addEventListener('click', function () {
          var id = add.getAttribute('data-live-add');
          addLiveItem(id);
        });
      }
    });
  }

  function addLiveItem(id) {
    var item = variant(id);
    var row = stockFor(id);
    if (!item) return;
    if (!row) return;
    var cart = loadCart();
    var room = addRoom(id);
    if (room < 1) return;
    var line = cart.items.find(function (entry) { return entry.variantId === id; });
    if (line) line.qty = Math.min(50, line.qty + 1);
    else cart.items.push({ variantId: id, qty: 1 });
    if (cart.fulfillment !== 'pickup') capShipItems(cart.items);
    saveCart(cart);
  }

  function selectedVariant() {
    var input = document.querySelector('input[name="variant"]:checked');
    if (input) return input.value;
    return document.body.getAttribute('data-variant') || 'pink-classic';
  }

  function paintProduct() {
    var id = selectedVariant();
    var row = stockFor(id);
    var flags = applyStock(document, row);
    var add = document.getElementById('add-to-cart');
    var qty = document.getElementById('qty');
    var qtyDec = document.getElementById('qty-dec');
    var qtyInc = document.getElementById('qty-inc');
    var notify = document.getElementById('notify');
    var soldOut = flags.soldOut;
    if (notify) notify.hidden = !soldOut;
    if (add) add.disabled = !row || soldOut;
    if (qtyDec) qtyDec.disabled = soldOut;
    if (qtyInc) qtyInc.disabled = soldOut;
    if (qty) {
      qty.disabled = soldOut;
      if (row && !soldOut) {
        var room = addRoom(id);
        var cap = room > 0 ? room : 1;
        qty.max = String(Math.min(50, cap));
        if (room > 0 && Number(qty.value) > room) qty.value = String(room);
      }
    }
  }

  function showGalleryPhoto(button) {
    var photo = document.getElementById('product-photo');
    var source = document.getElementById('product-photo-webp');
    if (!photo || !button) return;
    var full = button.getAttribute('data-full');
    var card = button.getAttribute('data-card');
    var fullWebp = button.getAttribute('data-full-webp');
    var cardWebp = button.getAttribute('data-card-webp');
    photo.src = full;
    photo.alt = button.getAttribute('data-alt') || '';
    var frameW = button.getAttribute('data-width');
    var frameH = button.getAttribute('data-height');
    if (frameW && frameH) {
      photo.setAttribute('width', frameW);
      photo.setAttribute('height', frameH);
      if (photo.parentElement) photo.parentElement.style.aspectRatio = frameW + ' / ' + frameH;
    }
    if (card && full) photo.srcset = card + ' 800w, ' + full + ' 1600w';
    if (source && cardWebp && fullWebp) source.srcset = cardWebp + ' 800w, ' + fullWebp + ' 1600w';
    document.querySelectorAll('.product-gallery__btn').forEach(function (btn) {
      btn.setAttribute('aria-pressed', btn === button ? 'true' : 'false');
    });
  }

  function bindGallery() {
    document.querySelectorAll('.product-gallery__btn').forEach(function (button) {
      button.addEventListener('click', function () { showGalleryPhoto(button); });
    });
  }

  function bindProduct() {
    bindGallery();
    document.querySelectorAll('input[name="variant"]').forEach(function (input) {
      input.addEventListener('change', paintProduct);
    });
    function setProductQty(next) {
      var input = document.getElementById('qty');
      if (!input) return;
      var room = addRoom(selectedVariant());
      var cap = room > 0 ? room : 1;
      var qty = Number(next);
      if (!Number.isInteger(qty) || qty < 1) qty = 1;
      if (qty > cap) {
        qty = cap;
        if (loadCart().fulfillment !== 'pickup') {
          var status = document.getElementById('add-status');
          if (status) status.textContent = SHIP_LIMIT;
        }
      }
      input.value = String(qty);
    }
    var qtyInput = document.getElementById('qty');
    var qtyDec = document.getElementById('qty-dec');
    var qtyInc = document.getElementById('qty-inc');
    if (qtyDec) qtyDec.addEventListener('click', function () { setProductQty(Number(qtyInput.value) - 1); });
    if (qtyInc) qtyInc.addEventListener('click', function () { setProductQty(Number(qtyInput.value) + 1); });
    if (qtyInput) qtyInput.addEventListener('change', function () { setProductQty(Number(qtyInput.value)); });
    var add = document.getElementById('add-to-cart');
    if (add) {
      add.addEventListener('click', function () {
        var id = selectedVariant();
        var item = variant(id);
        var row = stockFor(id);
        var qtyInput = document.getElementById('qty');
        var requested = Number(qtyInput && qtyInput.value);
        var qty = requested;
        var status = document.getElementById('add-status');
        if (!row) {
          status.textContent = 'Still checking stock. Try again in a moment.';
          return;
        }
        var cart = loadCart();
        var room = addRoom(id);
        if (cart.fulfillment !== 'pickup' && room < 1) {
          status.textContent = SHIP_LIMIT;
          return;
        }
        if (!Number.isInteger(qty) || qty < 1) qty = 1;
        if (room < 1) {
          status.textContent = item.name + ' is sold out.';
          paintProduct();
          return;
        }
        if (qty > room) qty = room;
        var limited = cart.fulfillment !== 'pickup' && qty < requested;
        var line = cart.items.find(function (entry) { return entry.variantId === id; });
        if (line) line.qty = Math.min(50, line.qty + qty);
        else cart.items.push({ variantId: id, qty: qty });
        if (cart.fulfillment !== 'pickup') capShipItems(cart.items);
        saveCart(cart);
        track('add_to_cart', {
          currency: 'USD',
          value: (qty * unitPriceCents(id)) / 100,
          items: [gaItem(id, qty)],
        });
        pixel('AddToCart', pixelCartParams([{ variantId: id, qty: qty }], (qty * unitPriceCents(id)) / 100));
        status.innerHTML = 'Added ' + esc(item.name) + ' × ' + qty + '. <a href="/shop/cart/">View cart</a>' + (limited ? ' ' + esc(SHIP_LIMIT) : '');
      });
    }
    var notify = document.getElementById('notify');
    if (notify) {
      notify.addEventListener('submit', function (event) {
        event.preventDefault();
        var id = selectedVariant();
        var email = notify.querySelector('input[type="email"]').value.trim();
        var status = document.getElementById('notify-status');
        var button = notify.querySelector('button');
        button.disabled = true;
        api('/api/notify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: email, variantId: id }),
        }).then(function () {
          status.textContent = 'Saved. We will email you if this set comes back.';
          notify.reset();
        }).catch(function (error) {
          status.textContent = error.message;
        }).finally(function () {
          button.disabled = false;
        });
      });
    }
  }

  function addRoom(id) {
    var cart = loadCart();
    var row = stockFor(id);
    var stockCap = row ? Math.max(row.home, row.cafe, 0) : 50;
    if (cart.fulfillment === 'pickup') return Math.min(50, stockCap);
    return Math.max(0, Math.min(shipMax() - totalQty(cart), 50, stockCap));
  }

  function lineCap(row, fulfillment) {
    if (!row) return 0;
    return fulfillment === 'pickup' ? row.cafe : row.home;
  }

  function renderCart() {
    var root = document.getElementById('cart-root');
    if (!root) return;
    var cart = loadCart();
    if (!stockState) {
      root.innerHTML = '<p class="cart-error">Stock did not load, so checkout is paused. <button class="text-button" type="button" id="retry-stock">Try again</button></p>';
      document.getElementById('retry-stock').addEventListener('click', boot);
      return;
    }
    var notes = [];
    if (cart.shipCapped) notes.push(SHIP_LIMIT);
    cart.items = cart.items.map(function (item) {
      var row = stockFor(item.variantId);
      var cap = lineCap(row, cart.fulfillment);
      if (item.qty > cap) {
        var name = variant(item.variantId).name;
        if (cap < 1) notes.push(name + ' is sold out for ' + (cart.fulfillment === 'pickup' ? 'cafe pickup' : 'shipping') + '.');
        else notes.push(name + ' only has ' + cap + ' left for ' + (cart.fulfillment === 'pickup' ? 'cafe pickup' : 'shipping') + '.');
        item.qty = cap;
      }
      return item;
    }).filter(function (item) { return item.qty > 0; });
    if (cart.fulfillment !== 'pickup' && capShipItems(cart.items)) {
      if (notes.indexOf(SHIP_LIMIT) === -1) notes.push(SHIP_LIMIT);
    }
    cart.items = cart.items.filter(function (item) { return item.qty > 0; });
    saveCart(cart);

    if (!cart.items.length) {
      root.innerHTML = '<div class="empty"><p>Your cart is empty.</p><a class="button" href="/shop/">See the keychains</a></div>';
      return;
    }

    var subtotal = cart.items.reduce(function (sum, item) { return sum + item.qty * unitPriceCents(item.variantId); }, 0);
    var shipping = shippingCents(cart);
    var lines = cart.items.map(function (item) {
      var entry = variant(item.variantId);
      var stockCap = lineCap(stockFor(item.variantId), cart.fulfillment);
      var lineMax = stockCap;
      if (cart.fulfillment !== 'pickup') {
        var other = totalQty(cart) - item.qty;
        lineMax = Math.min(stockCap, Math.max(item.qty, shipMax() - other));
      }
      lineMax = Math.min(50, Math.max(lineMax, 1));
      return '<article class="cart-line">' +
        photoHtml(entry.image, lineTitle(entry)) +
        '<div><h2>' + esc(lineTitle(entry)) + '</h2><p>' + esc(entry.summary) + '</p>' +
        '<div class="line-actions"><div class="stepper"><button type="button" data-dec="' + esc(item.variantId) + '" aria-label="Decrease ' + esc(lineTitle(entry)) + ' quantity">−</button>' +
        '<input type="number" min="1" max="' + lineMax + '" value="' + item.qty + '" data-qty="' + esc(item.variantId) + '" aria-label="' + esc(lineTitle(entry)) + ' quantity">' +
        '<button type="button" data-inc="' + esc(item.variantId) + '" aria-label="Increase ' + esc(lineTitle(entry)) + ' quantity">+</button></div>' +
        '<button class="text-button" type="button" data-remove="' + esc(item.variantId) + '">Remove</button></div></div>' +
        '<p class="line-total">' + money(item.qty * unitPriceCents(item.variantId)) + '</p></article>';
    }).join('');

    var shipLabel = cart.fulfillment === 'pickup'
      ? 'Free'
      : (shipping === 0 ? 'Free' : money(shipping));
    var fulfill = '<fieldset class="fulfill"><legend>How should we hand these off?</legend>' +
      '<label><input type="radio" name="fulfillment" value="ship"' + (cart.fulfillment === 'ship' ? ' checked' : '') + '>' +
      '<strong>Ship it</strong><small>USPS Ground Advantage, US only. $4.95 for one item under $24, free on 2 to 5 items or orders of $24.00 or more. Up to 5 items per shipped order. Ships within 2 business days.</small></label>' +
      '<label><input type="radio" name="fulfillment" value="pickup"' + (cart.fulfillment === 'pickup' ? ' checked' : '') + '>' +
      '<strong>Cafe pickup — free</strong><small>8340 La Palma Ave, Unit R, Buena Park, CA 90620.</small></label></fieldset>';
    var shipNote = cart.fulfillment === 'ship' ? '<p class="fine">Up to 5 items per shipped order.</p>' : '';
    root.innerHTML =
      '<div class="cart-layout"><div class="cart-lines"><h2>Items</h2>' + lines +
      (notes.length ? '<p class="cart-error">' + esc(notes.join(' ')) + '</p>' : '') +
      '</div><aside class="summary"><h2>Summary</h2>' + fulfill + shipNote + '<ul class="totals">' +
      '<li><span>Subtotal</span><span>' + money(subtotal) + '</span></li>' +
      '<li><span>' + (cart.fulfillment === 'pickup' ? 'Pickup' : 'Shipping') + '</span><span>' + shipLabel + '</span></li>' +
      '<li><span>Total</span><span>' + money(subtotal + shipping) + '</span></li></ul>' +
      '<button class="button" type="button" id="checkout">Checkout</button>' +
      '<p class="fine" id="checkout-status" role="status">Tax is added at checkout when Stripe Tax is on. Guest checkout — no account. US addresses only.</p>' +
      '<p class="shop-links"><a href="/shop/shipping/">Shipping</a><a href="/shop/returns/">Returns</a><a href="/shop/privacy/">Privacy</a></p></aside></div>';

    function setLineQty(variantId, qty) {
      var next = loadCart();
      var amount = Number(qty);
      next.items.forEach(function (item) {
        if (item.variantId === variantId) {
          item.qty = Number.isInteger(amount) && amount > 0 ? Math.min(50, amount) : 1;
        }
      });
      saveCart(next);
      renderCart();
    }
    root.querySelectorAll('[data-qty]').forEach(function (input) {
      input.addEventListener('change', function () {
        setLineQty(input.getAttribute('data-qty'), Number(input.value));
      });
    });
    root.querySelectorAll('[data-dec]').forEach(function (button) {
      button.addEventListener('click', function () {
        var id = button.getAttribute('data-dec');
        var current = loadCart().items.find(function (item) { return item.variantId === id; });
        setLineQty(id, (current ? current.qty : 1) - 1);
      });
    });
    root.querySelectorAll('[data-inc]').forEach(function (button) {
      button.addEventListener('click', function () {
        var id = button.getAttribute('data-inc');
        var current = loadCart().items.find(function (item) { return item.variantId === id; });
        setLineQty(id, (current ? current.qty : 1) + 1);
      });
    });
    root.querySelectorAll('[data-remove]').forEach(function (button) {
      button.addEventListener('click', function () {
        var next = loadCart();
        next.items = next.items.filter(function (item) { return item.variantId !== button.getAttribute('data-remove'); });
        saveCart(next);
        renderCart();
      });
    });
    root.querySelectorAll('input[name="fulfillment"]').forEach(function (input) {
      input.addEventListener('change', function () {
        var next = loadCart();
        next.fulfillment = input.value === 'pickup' ? 'pickup' : 'ship';
        saveCart(next);
        renderCart();
      });
    });
    document.getElementById('checkout').addEventListener('click', startCheckout);
  }

  function startCheckout() {
    var cart = loadCart();
    var button = document.getElementById('checkout');
    var status = document.getElementById('checkout-status');
    if (!cart.items.length) return;
    button.disabled = true;
    status.textContent = 'Starting checkout…';
    var subtotal = cart.items.reduce(function (sum, item) { return sum + item.qty * unitPriceCents(item.variantId); }, 0);
    var shipping = shippingCents(cart);
    track('begin_checkout', {
      currency: 'USD',
      value: (subtotal + shipping) / 100,
      items: cart.items.map(function (item) { return gaItem(item.variantId, item.qty); }),
    });
    pixel('InitiateCheckout', pixelCartParams(cart.items, (subtotal + shipping) / 100));
    api('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fulfillment: cart.fulfillment,
        items: cart.items,
        cartToken: cartToken(),
        replaceSessionId: sessionStorage.getItem(OPEN_KEY) || '',
      }),
    }).then(function (data) {
      if (!data.url) throw new Error('Checkout did not return a payment link.');
      sessionStorage.setItem(OPEN_KEY, data.sessionId || '');
      window.location.href = data.url;
    }).catch(function (error) {
      button.disabled = false;
      status.textContent = error.message;
      if (error.stock) {
        stockState = error.stock;
        renderCart();
        var again = document.getElementById('checkout-status');
        if (again) again.textContent = error.message;
      }
    });
  }

  function renderSuccess() {
    var root = document.getElementById('order-root');
    if (!root) return;
    var params = new URLSearchParams(window.location.search);
    var sessionId = params.get('session_id');
    if (!sessionId) {
      root.innerHTML = '<p>This page opens after Stripe Checkout. If you were charged, the receipt is in your email.</p>';
      return;
    }
    api('/api/checkout/session?session_id=' + encodeURIComponent(sessionId)).then(function (order) {
      var paid = order.paymentStatus === 'paid' || order.paymentStatus === 'no_payment_required';
      if (paid && !order.preview) {
        clearCart();
        sessionStorage.removeItem(OPEN_KEY);
        var seen = sessionStorage.getItem(PURCHASE_KEY) || '';
        if (seen.indexOf(order.id) === -1) {
          sessionStorage.setItem(PURCHASE_KEY, seen + ' ' + order.id);
          track('purchase', {
            transaction_id: order.id,
            currency: (order.currency || 'usd').toUpperCase(),
            value: (order.amountTotal || 0) / 100,
            shipping: (order.amountShipping || 0) / 100,
            tax: (order.amountTax || 0) / 100,
            items: (order.items || []).map(function (item) { return gaItem(item.variantId, item.qty); }),
          });
          pixel('Purchase', {
            content_type: 'product',
            content_ids: (order.items || []).map(function (item) { return item.variantId; }),
            contents: pixelContents(order.items || []),
            currency: (order.currency || 'usd').toUpperCase(),
            value: (order.amountTotal || 0) / 100,
            num_items: (order.items || []).reduce(function (sum, item) { return sum + (item.qty || 0); }, 0),
          }, { eventID: order.id });
        }
      }
      var lines = (order.items || []).map(function (item) {
        return '<li><span>' + esc(item.name) + ' × ' + esc(item.qty) + '</span><span>' + money(item.qty * unitPriceCents(item.variantId)) + '</span></li>';
      }).join('');
      var handoff = order.fulfillment === 'pickup'
        ? 'Cafe pickup at 8340 La Palma Ave, Unit R, Buena Park, CA 90620. We will have it ready at the counter.'
        : 'Ships within 2 business days via USPS Ground Advantage.';
      root.innerHTML =
        (order.preview ? '<p class="draft-banner confirm-banner">Sample order for layout review. No payment was taken.</p>' : '') +
        '<p>' + (paid ? 'Payment received.' : 'Payment is still processing. This page updates when Stripe marks it paid.') + '</p>' +
        (order.email ? '<p>Receipt email: <strong>' + esc(order.email) + '</strong></p>' : '') +
        '<ul class="order-lines">' + lines + '</ul>' +
        '<ul class="totals"><li><span>Subtotal</span><span>' + money(order.amountSubtotal || 0) + '</span></li>' +
        '<li><span>Shipping</span><span>' + money(order.amountShipping || 0) + '</span></li>' +
        '<li><span>Tax</span><span>' + money(order.amountTax || 0) + '</span></li>' +
        '<li><span>Total</span><span>' + money(order.amountTotal || 0) + '</span></li></ul>' +
        '<p>' + esc(handoff) + '</p>' +
        '<p class="fine">Order reference ' + esc(order.id) + '</p>';
    }).catch(function (error) {
      root.innerHTML = '<p class="cart-error">' + esc(error.message) + '</p>';
    });
  }

  function renderCancel() {
    var params = new URLSearchParams(window.location.search);
    var sessionId = params.get('session_id') || sessionStorage.getItem(OPEN_KEY);
    if (!sessionId) return;
    api('/api/checkout/abandon', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sessionId }),
    }).catch(function () {}).finally(function () {
      sessionStorage.removeItem(OPEN_KEY);
    });
  }

  function bindViewer() {
    var dialog = document.getElementById('keycap-3d-dialog');
    var frame = document.getElementById('keycap-3d-frame');
    if (!dialog || !frame || dialog.dataset.bound) return;
    dialog.dataset.bound = '1';
    var src = frame.getAttribute('data-src') || '/shop/keycap-3d.html';
    var status = document.getElementById('keycap-3d-status');

    function ensureSrc() {
      if (frame.getAttribute('src')) return;
      if (status) status.hidden = false;
      frame.setAttribute('src', src);
    }

    function openEmbed() {
      ensureSrc();
      if (typeof dialog.showModal === 'function') {
        if (!dialog.open) dialog.showModal();
        return;
      }
      window.location.href = src;
    }

    document.querySelectorAll('[data-viewer-open]').forEach(function (button) {
      button.addEventListener('click', openEmbed);
    });

    document.querySelectorAll('[data-viewer-fullscreen]').forEach(function (link) {
      link.addEventListener('click', function (event) {
        var request = frame.requestFullscreen || frame.webkitRequestFullscreen;
        if (!request) return;
        event.preventDefault();
        ensureSrc();
        if (typeof dialog.showModal === 'function' && !dialog.open) dialog.showModal();
        try {
          Promise.resolve(request.call(frame)).catch(function () {
            window.location.href = link.href;
          });
        } catch (error) {
          window.location.href = link.href;
        }
      });
    });

    var closeButton = dialog.querySelector('[data-viewer-close]');
    if (closeButton) {
      closeButton.addEventListener('click', function () {
        if (typeof dialog.close === 'function') dialog.close();
      });
    }

    dialog.addEventListener('click', function (event) {
      if (event.target === dialog && typeof dialog.close === 'function') dialog.close();
    });

    dialog.addEventListener('close', function () {
      if (document.fullscreenElement === frame && document.exitFullscreen) {
        document.exitFullscreen().catch(function () {});
      }
    });

    frame.addEventListener('load', function () {
      if (!frame.getAttribute('src')) return;
      if (status) status.hidden = true;
    });
  }

  function boot() {
    bindNav();
    bindViewer();
    paintCount();
    var page = document.body.getAttribute('data-shop-page');
    trackViewContent();
    if (page === 'catalog') {
      fetchCatalog().then(function () {
        return fetchStock();
      }).then(paintCatalog).catch(function () {});
    } else if (page === 'product') {
      bindProduct();
      fetchCatalog().then(function () {
        return fetchStock();
      }).then(paintProduct).catch(function () {
        var status = document.getElementById('add-status');
        if (status) status.textContent = 'Stock did not load. Refresh to try again. Checkout stays closed until we can see what is left.';
        var add = document.getElementById('add-to-cart');
        if (add) add.disabled = true;
      });
    } else if (page === 'cart') {
      fetchCatalog().then(function () {
        return fetchStock();
      }).then(renderCart).catch(function () {
        stockState = null;
        renderCart();
      });
    } else if (page === 'success') {
      renderSuccess();
    } else if (page === 'cancel') {
      renderCancel();
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
