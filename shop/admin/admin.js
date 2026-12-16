/* Staff merch admin. Talks to shop-server /api/admin/* with a bearer token.
 * Customer data is only ever inserted with textContent (never innerHTML). */
(function () {
  'use strict';

  var TOKEN_KEY = 'domoShopAdminToken';
  var state = { orders: [], filter: 'open', selected: {} };
  /* Avery 5163. Same inches as shop-server/mailing-label.js AVERY_5163. */
  var SHEET = {
    width: 8.5,
    height: 11,
    labelWidth: 4,
    labelHeight: 2,
    columns: 2,
    rows: 5,
    top: 0.5,
    side: 0.15625,
    pitchX: 4.1875,
    pitchY: 2
  };
  var $ = function (sel) { return document.querySelector(sel); };

  function apiBase() { return String(window.DOMO_SHOP_API_BASE || '').replace(/\/$/, ''); }
  function token() { return sessionStorage.getItem(TOKEN_KEY) || ''; }

  function api(path, options) {
    options = options || {};
    var headers = { Authorization: 'Bearer ' + token() };
    if (options.body) headers['Content-Type'] = 'application/json';
    return fetch(apiBase() + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (res.status === 401) { signOut(); throw new Error(json.error || 'Signed out.'); }
        if (!res.ok) throw new Error(json.error || ('Request failed (' + res.status + ')'));
        return json;
      });
    });
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (key) {
      if (key === 'text') node.textContent = attrs[key];
      else if (key === 'class') node.className = attrs[key];
      else if (key.indexOf('on') === 0) node.addEventListener(key.slice(2), attrs[key]);
      else node.setAttribute(key, attrs[key]);
    });
    (children || []).forEach(function (child) { if (child) node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child); });
    return node;
  }

  function money(cents) { return cents == null ? '—' : '$' + (cents / 100).toFixed(2); }
  function when(iso) { var d = new Date(iso); return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
  function shortId(id) { return String(id).replace(/^res_/, '').slice(0, 8).toUpperCase(); }
  function label(status) { return { paid: 'Paid', packed: 'Packed', shipped: 'Shipped', picked_up: 'Picked up' }[status] || status; }

  // ---- sign-in ----
  function signOut() {
    sessionStorage.removeItem(TOKEN_KEY);
    $('[data-app]').hidden = true;
    $('[data-login]').hidden = false;
    $('[data-logout]').hidden = true;
  }

  function signedIn() {
    $('[data-login]').hidden = true;
    $('[data-app]').hidden = false;
    $('[data-logout]').hidden = false;
    loadOrders();
  }

  $('[data-login-form]').addEventListener('submit', function (event) {
    event.preventDefault();
    var value = event.target.token.value.trim();
    sessionStorage.setItem(TOKEN_KEY, value);
    $('[data-login-error]').textContent = '';
    api('/api/admin/inventory').then(signedIn).catch(function (error) {
      sessionStorage.removeItem(TOKEN_KEY);
      $('[data-login-error]').textContent = error.message;
    });
  });
  $('[data-logout]').addEventListener('click', signOut);

  fetch(apiBase() + '/api/health').then(function (r) { return r.json(); }).then(function (h) {
    var mode = $('[data-mode]');
    mode.textContent = (h.automaticTax ? 'Stripe Tax on' : 'Stripe Tax OFF') + (h.admin ? '' : ' · admin not configured');
  }).catch(function () {});

  // ---- tabs ----
  Array.prototype.forEach.call(document.querySelectorAll('[data-tab]'), function (button) {
    button.addEventListener('click', function () {
      document.querySelectorAll('[data-tab]').forEach(function (b) { b.classList.toggle('on', b === button); });
      document.querySelectorAll('[data-panel]').forEach(function (p) { p.hidden = p.getAttribute('data-panel') !== button.getAttribute('data-tab'); });
      if (button.getAttribute('data-tab') === 'stock') loadStock();
    });
  });

  // ---- orders ----
  function loadOrders() {
    return api('/api/admin/orders').then(function (json) {
      state.orders = json.orders || [];
      var keep = {};
      state.orders.forEach(function (order) {
        if (order.fulfillmentType === 'ship' && state.selected[order.id]) keep[order.id] = true;
      });
      state.selected = keep;
      renderOrders();
    }).catch(function (error) { alert(error.message); });
  }

  function visible() {
    return state.orders.filter(function (o) {
      if (state.filter === 'all') return true;
      if (state.filter === 'open') return o.fulfillmentStatus === 'paid' || o.fulfillmentStatus === 'packed';
      return o.fulfillmentStatus === state.filter;
    });
  }

  function setStatus(order, status, extra) {
    var body = Object.assign({ status: status }, extra || {});
    return api('/api/admin/orders/' + encodeURIComponent(order.id) + '/status', { method: 'POST', body: body })
      .then(loadOrders)
      .catch(function (error) { alert(error.message); });
  }

  function actionsFor(order) {
    var box = el('div', { class: 'actions' });
    var s = order.fulfillmentStatus;
    box.appendChild(el('button', { type: 'button', class: 'ghost', text: 'Packing slip', onclick: function () { printSlips([order]); } }));
    if (order.fulfillmentType === 'ship') {
      box.appendChild(el('button', { type: 'button', class: 'ghost', text: 'Mailing label', onclick: function () { printMailingLabels([order]); } }));
    }
    if (s === 'paid') box.appendChild(el('button', { type: 'button', text: 'Mark packed', onclick: function () { setStatus(order, 'packed'); } }));
    if (s === 'packed' && order.fulfillmentType === 'ship') {
      var input = el('input', { type: 'text', placeholder: 'USPS tracking number', 'aria-label': 'Tracking number' });
      box.appendChild(input);
      box.appendChild(el('button', { type: 'button', text: 'Mark shipped', onclick: function () { setStatus(order, 'shipped', { trackingNumber: input.value, carrier: 'USPS' }); } }));
    }
    if (s === 'packed' && order.fulfillmentType === 'pickup') {
      box.appendChild(el('button', { type: 'button', text: 'Mark picked up', onclick: function () {
        if (confirm('Hand to ' + (order.customerName || 'the customer') + '? Check the name on the order.')) setStatus(order, 'picked_up');
      } }));
    }
    var back = { packed: 'paid', shipped: 'packed', picked_up: 'packed' }[s];
    if (back) box.appendChild(el('button', { type: 'button', class: 'ghost', text: 'Back', onclick: function () {
      if (confirm('Move this order back to ' + label(back) + '?')) setStatus(order, back);
    } }));
    return box;
  }

  function shipSelected() {
    return state.orders.filter(function (order) {
      return state.selected[order.id] && order.fulfillmentType === 'ship';
    });
  }

  function updateSelectedButton() {
    var button = $('[data-print-labels]');
    var n = shipSelected().length;
    button.textContent = n ? ('Print labels for selected (' + n + ')') : 'Print labels for selected';
    var head = $('[data-select-ship]');
    var ships = visible().filter(function (order) { return order.fulfillmentType === 'ship'; });
    var chosen = ships.filter(function (order) { return state.selected[order.id]; }).length;
    head.checked = ships.length > 0 && chosen === ships.length;
    head.indeterminate = chosen > 0 && chosen < ships.length;
    head.disabled = ships.length === 0;
  }

  function selectBox(order) {
    if (order.fulfillmentType !== 'ship') {
      return el('input', {
        type: 'checkbox',
        disabled: 'disabled',
        title: 'Cafe pickup orders do not get a mailing label',
        'aria-label': 'Cafe pickup orders do not get a mailing label',
      });
    }
    var box = el('input', {
      type: 'checkbox',
      'data-order-id': order.id,
      'aria-label': 'Select ' + shortId(order.id) + ' for a mailing label',
    });
    box.checked = Boolean(state.selected[order.id]);
    box.addEventListener('change', function () {
      if (box.checked) state.selected[order.id] = true;
      else delete state.selected[order.id];
      updateSelectedButton();
    });
    return box;
  }

  function renderOrders() {
    var body = $('[data-orders]');
    body.textContent = '';
    var list = visible();
    $('[data-orders-empty]').hidden = list.length > 0;
    list.forEach(function (order) {
      var items = order.lines.map(function (l) { return l.qty + ' × ' + l.product.split(' — ').pop(); }).join(', ');
      var tracking = order.trackingNumber ? el('div', { class: 'small', text: 'Tracking ' + order.trackingNumber }) : null;
      body.appendChild(el('tr', {}, [
        el('td', {}, [selectBox(order)]),
        el('td', {}, [el('strong', { text: shortId(order.id) }), el('div', { class: 'small', text: order.id })]),
        el('td', { text: when(order.date) }),
        el('td', {}, [el('div', { text: order.customerName || '—' }), el('div', { class: 'small', text: order.email || '' })]),
        el('td', { text: items }),
        el('td', { text: order.fulfillmentType === 'pickup' ? 'Cafe pickup' : 'Ship' }),
        el('td', {}, [el('div', { text: money(order.gross) }), el('div', { class: 'small', text: 'tax ' + money(order.tax) }), order.refunded ? el('div', { class: 'small', text: 'REFUNDED ' + money(order.refunded) }) : null, order.livemode ? null : el('div', { class: 'small', text: 'test mode' })]),
        el('td', {}, [el('span', { class: 'pill ' + order.fulfillmentStatus, text: label(order.fulfillmentStatus) }), tracking]),
        el('td', {}, [actionsFor(order)]),
      ]));
    });
    updateSelectedButton();
  }

  $('[data-filter]').addEventListener('change', function (event) { state.filter = event.target.value; renderOrders(); });
  $('[data-refresh]').addEventListener('click', loadOrders);
  $('[data-print-paid]').addEventListener('click', function () {
    var paid = state.orders.filter(function (o) { return o.fulfillmentStatus === 'paid'; });
    if (!paid.length) return alert('No paid orders waiting.');
    printSlips(paid);
  });
  $('[data-select-ship]').addEventListener('change', function (event) {
    visible().forEach(function (order) {
      if (order.fulfillmentType !== 'ship') return;
      if (event.target.checked) state.selected[order.id] = true;
      else delete state.selected[order.id];
    });
    renderOrders();
  });
  $('[data-print-labels]').addEventListener('click', function () {
    var chosen = shipSelected();
    if (!chosen.length) return alert('Select ship orders to print. Cafe pickup orders do not get a mailing label.');
    printMailingLabels(chosen);
  });

  // ---- packing slips ----
  function addressLines(a) {
    if (!a) return [];
    return [a.name, a.line1, a.line2, [a.city, a.state].filter(Boolean).join(', ') + ' ' + (a.postalCode || ''), a.country === 'US' ? '' : a.country]
      .filter(function (line) { return line && String(line).trim(); });
  }

  function slip(order) {
    var pickup = order.fulfillmentType === 'pickup';
    var to = pickup
      ? [order.customerName || '(name on order)', order.phone || '', 'CAFE PICKUP — hold at counter']
      : addressLines(order.shippingAddress);
    var rows = order.lines.map(function (l) {
      return el('tr', {}, [el('td', { class: 'check', text: '☐' }), el('td', { text: l.product }), el('td', { text: l.sku }), el('td', { text: String(l.qty) })]);
    });
    var units = order.lines.reduce(function (sum, l) { return sum + l.qty; }, 0);
    return el('section', { class: 'slip' }, [
      el('header', {}, [
        el('div', {}, [el('img', { src: '/domo-cafe-logo-transparent.png', alt: 'Domo Cafe' }), el('h1', { text: 'Packing slip' })]),
        el('div', {}, [
          el('div', { class: 'big', text: (pickup ? 'PICKUP ' : 'SHIP ') + shortId(order.id) }),
          el('div', { text: 'Order ' + order.id }),
          el('div', { text: 'Paid ' + when(order.date) }),
        ]),
      ]),
      el('div', { class: 'cols' }, [
        el('div', {}, [el('h2', { text: pickup ? 'Pickup for' : 'Ship to' })].concat(to.map(function (line) { return el('div', { text: line }); }))),
        el('div', {}, [
          el('h2', { text: 'Contact' }), el('div', { text: order.email || '' }), el('div', { text: order.phone || '' }),
          el('h2', { text: pickup ? 'Pickup at' : 'Ship from', style: 'margin-top:.6rem' }),
          el('div', { text: 'Domo Cafe, 8340 La Palma Ave, Unit R' }), el('div', { text: 'Buena Park, CA 90620' }),
        ]),
      ]),
      el('table', {}, [
        el('thead', {}, [el('tr', {}, [el('th', { text: '' }), el('th', { text: 'Item' }), el('th', { text: 'SKU' }), el('th', { text: 'Qty' })])]),
        el('tbody', {}, rows),
      ]),
      el('p', { text: units + ' set' + (units === 1 ? '' : 's') + ' total. ' + (pickup ? 'Check the name before handing over.' : 'Service: USPS Ground Advantage.') }),
      el('footer', { text: 'Thank you for supporting Domo Cafe! Questions: info@domokuncafe.com · Damaged item? See domokuncafe.com/shop/returns/. Domo©NHK-TYO1998-2026.' }),
    ]);
  }

  function labelOverflows(node) {
    return node.scrollHeight > node.clientHeight + 1;
  }

  /* Shrink the ship-to text down to 8pt. Returns true when it still does not fit. */
  function fitLabel(node) {
    var to = node.querySelector('.to');
    if (!to || !node.clientHeight) return true;
    var size = 11;
    to.style.fontSize = size + 'pt';
    while (labelOverflows(node) && size > 8) {
      size -= 0.5;
      to.style.fontSize = size + 'pt';
    }
    return labelOverflows(node);
  }

  function skippedLabelText(node) {
    var nameEl = node.querySelector('.to .name');
    var metaEl = node.querySelector('.meta');
    var name = nameEl ? nameEl.textContent : 'This order';
    var meta = metaEl ? metaEl.textContent : '';
    var order = meta.indexOf('Order ') === -1 ? '' : meta.slice(meta.indexOf('Order '));
    return name + (order ? ', ' + order : '');
  }

  function showLabelWarning(skipped) {
    var warning = $('[data-label-warning]');
    if (!warning) return;
    if (!skipped.length) {
      warning.hidden = true;
      warning.textContent = '';
      return;
    }
    warning.hidden = false;
    warning.textContent = 'Not printed. The address does not fit on a 4×2 inch label, so it was left off the sheet: '
      + skipped.map(skippedLabelText).join('; ')
      + '. Ask the customer for a shorter address before you mail that order.';
  }

  function withholdOverflowingLabels(box) {
    document.body.classList.add('measuring-labels');
    var skipped = [];
    Array.prototype.forEach.call(box.querySelectorAll('.mail-label'), function (node) {
      if (fitLabel(node)) skipped.push(node);
    });
    document.body.classList.remove('measuring-labels');
    skipped.forEach(function (node) {
      var sheet = node.parentNode;
      node.remove();
      if (sheet && !sheet.querySelector('.mail-label')) sheet.remove();
    });
    return skipped;
  }

  function openPrint(nodes) {
    var box = $('[data-slips]');
    box.textContent = '';
    nodes.forEach(function (node) { box.appendChild(node); });
    if (box.querySelector('.label-sheet')) {
      var skipped = withholdOverflowingLabels(box);
      showLabelWarning(skipped);
      if (!box.querySelector('.mail-label')) return;
    }
    document.body.classList.add('printing');
    var done = function () { document.body.classList.remove('printing'); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    window.print();
  }

  function printSlips(orders) {
    openPrint(orders.map(slip));
  }

  function addressBlock(title, lines) {
    return el('div', { class: title === 'From' ? 'from' : 'to' }, [
      el('h2', { text: title }),
    ].concat(lines.map(function (line, index) {
      return el('div', { class: index === 0 ? 'name' : '', text: line });
    })));
  }

  function mailingLabelNode(label) {
    return el('section', { class: 'mail-label' }, [
      addressBlock('From', label.from.lines),
      addressBlock('Ship to', label.to.lines),
      el('div', { class: 'meta', text: 'Postage not included · Order ' + (label.reference || shortId(label.orderId)) }),
    ]);
  }

  function labelSheets(labels) {
    var per = SHEET.columns * SHEET.rows;
    var pages = [];
    for (var i = 0; i < labels.length; i += per) pages.push(labels.slice(i, i + per));
    return pages.map(function (pageLabels) {
      var page = el('section', { class: 'label-sheet' });
      pageLabels.forEach(function (label, slot) {
        var node = mailingLabelNode(label);
        var col = slot % SHEET.columns;
        var row = Math.floor(slot / SHEET.columns);
        node.style.left = (SHEET.side + col * SHEET.pitchX) + 'in';
        node.style.top = (SHEET.top + row * SHEET.pitchY) + 'in';
        page.appendChild(node);
      });
      return page;
    });
  }

  function printMailingLabels(orders) {
    var ship = orders.filter(function (order) { return order.fulfillmentType === 'ship'; });
    if (!ship.length) return alert('Cafe pickup orders do not get a mailing label.');
    Promise.all(ship.map(function (order) {
      return api('/api/admin/orders/' + encodeURIComponent(order.id) + '/mailing-label');
    })).then(function (labels) {
      openPrint(labelSheets(labels));
    }).catch(function (error) { alert(error.message); });
  }

  // ---- stock ----
  function loadStock() {
    api('/api/admin/inventory').then(function (json) {
      var body = $('[data-stock]');
      var select = $('[data-variant-select]');
      body.textContent = '';
      select.textContent = '';
      json.variants.forEach(function (v) {
        body.appendChild(el('tr', {}, [
          el('td', { text: v.name }), el('td', { text: v.sku }),
          el('td', { text: String(v.cafeAvailable) }), el('td', { text: String(v.homeAvailable) }),
          el('td', { text: String(v.cafeHeldInCheckout) }), el('td', { text: String(v.homeHeldInCheckout) }),
        ]));
        select.appendChild(el('option', { value: v.variantId, text: v.name }));
      });
      var log = $('[data-adjustments]');
      log.textContent = '';
      json.adjustments.forEach(function (a) {
        log.appendChild(el('li', { text: when(new Date(a.at).toISOString()) + ' · ' + a.variantId + ' ' + a.location + ': ' + a.before + ' → ' + a.after + ' (' + a.reason + ')' }));
      });
    }).catch(function (error) { alert(error.message); });
  }

  $('[data-stock-form]').addEventListener('submit', function (event) {
    event.preventDefault();
    var f = event.target;
    $('[data-stock-error]').textContent = '';
    api('/api/admin/inventory', { method: 'POST', body: {
      variantId: f.variantId.value, location: f.location.value, count: Number(f.count.value), reason: f.reason.value,
    } }).then(function () { f.count.value = ''; f.reason.value = ''; loadStock(); })
      .catch(function (error) { $('[data-stock-error]').textContent = error.message; });
  });

  // ---- export ----
  $('[data-export]').addEventListener('click', function () {
    var since = $('[data-since]').value;
    api('/api/admin/export/orders' + (since ? '?since=' + encodeURIComponent(since) : '')).then(function (json) {
      var blob = new Blob([JSON.stringify(json, null, 2)], { type: 'application/json' });
      var a = el('a', { href: URL.createObjectURL(blob), download: 'domo-merch-orders-' + new Date().toISOString().slice(0, 10) + '.json' });
      document.body.appendChild(a); a.click(); a.remove();
    }).catch(function (error) { alert(error.message); });
  });

  if (token()) signedIn(); else signOut();
})();
