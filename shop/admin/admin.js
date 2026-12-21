/* Staff merch admin. Talks to shop-server /api/admin/* with a bearer token.
 * Customer data is only ever inserted with textContent (never innerHTML). */
(function () {
  'use strict';

  var TOKEN_KEY = 'domoShopAdminToken';
  var state = { orders: [], filter: 'open', queue: '', queueDate: '', counts: {}, selected: {}, hiddenConsent: null, actor: null, workId: null };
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
    var body;
    if (options.form) {
      body = options.form;
    } else if (options.body) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    return fetch(apiBase() + path, {
      method: options.method || 'GET',
      headers: headers,
      body: body,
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
  function label(status) {
    return {
      paid: 'Paid', packed: 'Packed', shipped: 'Shipped', picked_up: 'Picked up',
      unfulfilled: 'Unfulfilled', picking: 'Picking', label_created: 'Label created',
      handed_off: 'Handed off', in_transit: 'In transit', delivered: 'Delivered', exception: 'Exception',
    }[status] || status;
  }
  function stateOf(order) { return order.fulfillmentState || order.fulfillmentStatus; }

  // ---- sign-in ----
  function isStaff() { return state.actor && state.actor.role === 'staff'; }

  function applyRole() {
    var staff = isStaff();
    document.querySelectorAll('[data-admin-only]').forEach(function (node) {
      if (node.hasAttribute('data-panel')) {
        if (staff) node.hidden = true;
        return;
      }
      node.hidden = staff;
    });
    var who = $('[data-who]');
    if (who) {
      who.hidden = !state.actor;
      who.textContent = state.actor ? ((state.actor.name || state.actor.email || state.actor.username || state.actor.id) + ' · ' + state.actor.role) : '';
    }
  }

  function signOut() {
    var current = token();
    sessionStorage.removeItem(TOKEN_KEY);
    state.actor = null;
    $('[data-app]').hidden = true;
    $('[data-login]').hidden = false;
    $('[data-logout]').hidden = true;
    applyRole();
    if (!current) return;
    fetch(apiBase() + '/api/admin/logout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + current },
    }).catch(function () {});
  }

  function signedIn() {
    return api('/api/admin/session').then(function (json) {
      state.actor = json.user;
      $('[data-login]').hidden = true;
      $('[data-app]').hidden = false;
      $('[data-logout]').hidden = false;
      applyRole();
      loadOrders();
    });
  }

  function startSession(tokenValue) {
    sessionStorage.setItem(TOKEN_KEY, tokenValue);
    $('[data-login-error]').textContent = '';
    return signedIn().catch(function (error) {
      sessionStorage.removeItem(TOKEN_KEY);
      state.actor = null;
      $('[data-login-error]').textContent = error.message;
    });
  }

  Array.prototype.forEach.call(document.querySelectorAll('[data-login-mode]'), function (button) {
    button.addEventListener('click', function () {
      var mode = button.getAttribute('data-login-mode');
      document.querySelectorAll('[data-login-mode]').forEach(function (b) { b.classList.toggle('on', b === button); });
      $('[data-staff-login]').hidden = mode !== 'staff';
      $('[data-admin-login]').hidden = mode !== 'admin';
    });
  });

  function loginWith(body) {
    return fetch(apiBase() + '/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (!res.ok) throw new Error(json.error || 'Could not sign in.');
        return startSession(json.token);
      });
    });
  }

  $('[data-staff-login]').addEventListener('submit', function (event) {
    event.preventDefault();
    loginWith({ role: 'staff', username: event.target.username.value, pin: event.target.pin.value }).catch(function (error) {
      $('[data-login-error]').textContent = error.message;
    });
  });
  $('[data-admin-login]').addEventListener('submit', function (event) {
    event.preventDefault();
    loginWith({ role: 'admin', email: event.target.email.value, password: event.target.password.value }).catch(function (error) {
      $('[data-login-error]').textContent = error.message;
    });
  });
  $('[data-login-form]').addEventListener('submit', function (event) {
    event.preventDefault();
    startSession(event.target.token.value.trim());
  });
  $('[data-logout]').addEventListener('click', signOut);

  fetch(apiBase() + '/api/health').then(function (r) { return r.json(); }).then(function (h) {
    var mode = $('[data-mode]');
    mode.textContent = (h.automaticTax ? 'Stripe Tax on' : 'Stripe Tax OFF') + (h.admin ? '' : ' · admin not configured');
  }).catch(function () {});

  // ---- tabs ----
  Array.prototype.forEach.call(document.querySelectorAll('[data-tab]'), function (button) {
    button.addEventListener('click', function () {
      if (isStaff() && button.hasAttribute('data-admin-only')) return;
      document.querySelectorAll('[data-tab]').forEach(function (b) { b.classList.toggle('on', b === button); });
      document.querySelectorAll('[data-panel]').forEach(function (p) {
        var show = p.getAttribute('data-panel') === button.getAttribute('data-tab');
        if (show && isStaff() && p.hasAttribute('data-admin-only')) show = false;
        p.hidden = !show;
      });
      if (button.getAttribute('data-tab') === 'stock') loadStock();
      if (button.getAttribute('data-tab') === 'catalog') loadCatalog();
      if (button.getAttribute('data-tab') === 'users') loadUsers();
    });
  });

  // ---- orders ----
  function loadOrders() {
    var query = [];
    if (state.queue) query.push('queue=' + encodeURIComponent(state.queue));
    if (state.queueDate) query.push('date=' + encodeURIComponent(state.queueDate));
    var path = '/api/admin/queues' + (query.length ? '?' + query.join('&') : '');
    return Promise.all([api('/api/admin/orders'), api(path)]).then(function (pair) {
      var listed = pair[0];
      var json = pair[1];
      state.orders = (state.queue || state.queueDate) ? (json.orders || []) : (listed.orders || []);
      if (json.counts) state.counts = json.counts;
      var keep = {};
      state.orders.forEach(function (order) {
        if (order.fulfillmentType === 'ship' && state.selected[order.id]) keep[order.id] = true;
      });
      state.selected = keep;
      renderQueueCounts();
      renderOrders();
      if (state.workId) openWork(state.orders.find(function (order) { return order.id === state.workId; }) || { id: state.workId });
    }).catch(function (error) { alert(error.message); });
  }

  function renderQueueCounts() {
    Object.keys(state.counts || {}).forEach(function (key) {
      var node = document.querySelector('[data-count="' + key + '"]');
      if (node) node.textContent = String(state.counts[key] || 0);
    });
  }

  function visible() {
    return state.orders.filter(function (o) {
      if (state.queueDate && String(o.date || '').slice(0, 10) !== state.queueDate && !state.queue) {
        /* queues API already filters by date when a queue is selected */
      }
      if (state.filter === 'all') return true;
      if (state.filter === 'open') {
        return o.fulfillmentStatus === 'paid' || o.fulfillmentStatus === 'packed'
          || o.fulfillmentState === 'unfulfilled' || o.fulfillmentState === 'picking'
          || o.fulfillmentState === 'packed' || o.fulfillmentState === 'label_created';
      }
      if (state.filter === 'paid') return o.fulfillmentStatus === 'paid' || o.fulfillmentState === 'unfulfilled';
      if (state.filter === 'packed') return o.fulfillmentStatus === 'packed' || o.fulfillmentState === 'packed';
      if (state.filter === 'shipped') return o.fulfillmentStatus === 'shipped' || o.fulfillmentState === 'in_transit' || o.fulfillmentState === 'handed_off';
      if (state.filter === 'picked_up') return o.fulfillmentStatus === 'picked_up' || (o.fulfillmentType === 'pickup' && o.fulfillmentState === 'delivered');
      return o.fulfillmentStatus === state.filter;
    });
  }

  function refreshStoredOrder(order) {
    var ok = window.confirm('Refresh order ' + shortId(order.id) + ' from Stripe?\n\n'
      + ((order.stripeRefresh && order.stripeRefresh.explanation) || 'Retrieves this one order from Stripe and stores its details on this shop. It does not send email and does not change fulfillment status.'));
    if (!ok) return Promise.resolve();
    return api('/api/admin/orders/' + encodeURIComponent(order.id) + '/refresh', { method: 'POST', body: {} })
      .then(loadOrders)
      .catch(function (error) { alert(error.message); });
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
    box.appendChild(el('button', { type: 'button', text: 'Work order', onclick: function () { openWork(order); } }));
    box.appendChild(el('button', { type: 'button', class: 'ghost', text: 'Packing slip', onclick: function () { printPackingSlip(order.id); } }));
    if (order.fulfillmentType === 'ship') {
      box.appendChild(el('button', { type: 'button', class: 'ghost', text: 'Postage', onclick: function () { openPostageFor(order.id); } }));
    }
    if (!order.detailsLoaded) {
      box.appendChild(el('p', { class: 'small', 'data-missing-details': order.id, text: order.missingMessage || 'Customer details are not stored on this order yet.' }));
    }
    if (order.stripeRefresh && order.stripeRefresh.available) {
      box.appendChild(el('button', {
        type: 'button',
        class: 'ghost',
        text: 'Refresh from Stripe',
        'data-stripe-refresh': order.id,
        title: order.stripeRefresh.explanation,
        onclick: function () { refreshStoredOrder(order); },
      }));
      box.appendChild(el('p', { class: 'small', text: order.stripeRefresh.explanation }));
    }
    if (s === 'paid') box.appendChild(el('button', { type: 'button', text: 'Mark packed', onclick: function () { setStatus(order, 'packed'); } }));
    if (s === 'packed' && order.fulfillmentType === 'ship') {
      var boughtTracking = order.postage && order.postage.trackingNumber;
      var input = el('input', { type: 'text', placeholder: 'USPS tracking number', 'aria-label': 'Tracking number', value: boughtTracking || '' });
      box.appendChild(input);
      box.appendChild(el('button', { type: 'button', text: 'Mark shipped', onclick: function () { setStatus(order, 'shipped', { trackingNumber: input.value, carrier: (order.postage && order.postage.carrier) || 'USPS' }); } }));
    }
    if (s === 'packed' && order.fulfillmentType === 'pickup') {
      box.appendChild(el('button', { type: 'button', text: 'Mark picked up', onclick: function () {
        if (confirm('Hand to ' + (order.customerName || 'the customer') + '? Check the name on the order.')) setStatus(order, 'picked_up');
      } }));
    }
    var back = { packed: 'paid', shipped: 'packed', picked_up: 'packed' }[s];
    var staff = state.actor && state.actor.role === 'staff';
    if (back && !(staff && back === 'paid')) box.appendChild(el('button', { type: 'button', class: 'ghost', text: 'Back', onclick: function () {
      if (confirm('Move this order back to ' + label(back) + '?')) setStatus(order, back);
    } }));
    return box;
  }

  function shipSelected() {
    return state.orders.filter(function (order) {
      return state.selected[order.id] && order.fulfillmentType === 'ship';
    });
  }

  function visibleShipSelected() {
    var shown = {};
    visible().forEach(function (order) { shown[order.id] = true; });
    return shipSelected().filter(function (order) { return shown[order.id]; });
  }

  function hiddenShipSelected() {
    var shown = {};
    visible().forEach(function (order) { shown[order.id] = true; });
    return shipSelected().filter(function (order) { return !shown[order.id]; });
  }

  function includeHiddenChecked() {
    var box = $('[data-include-hidden]');
    var label = $('[data-include-hidden-label]');
    return Boolean(box && label && !label.hidden && box.checked);
  }

  /* Consent (Include hidden orders) belongs to the exact set of hidden selected
   * ship-order IDs it was given for. Any change to that set's members resets it. */
  function hiddenSetKey(hidden) {
    return hidden.map(function (order) { return String(order.id); }).sort().join('\n');
  }

  function resetHiddenConsent() {
    state.hiddenConsent = null;
    var include = $('[data-include-hidden]');
    if (include) include.checked = false;
  }

  function renderHiddenSelection() {
    var hidden = hiddenShipSelected();
    var note = $('[data-hidden-selection]');
    var includeLabel = $('[data-include-hidden-label]');
    var include = $('[data-include-hidden]');
    if (!hidden.length) {
      note.hidden = true;
      note.textContent = '';
      includeLabel.hidden = true;
      include.checked = false;
      state.hiddenConsent = null;
      return;
    }
    if (include.checked && state.hiddenConsent !== hiddenSetKey(hidden)) {
      include.checked = false;
      state.hiddenConsent = null;
    }
    note.hidden = false;
    includeLabel.hidden = false;
    var lines = hidden.map(function (order) {
      return shortId(order.id) + ' ' + (order.customerName || 'customer') + ' (' + label(order.fulfillmentStatus) + ')';
    });
    note.textContent = hidden.length + ' selected ' + (hidden.length === 1 ? 'order is' : 'orders are')
      + ' hidden by this filter: ' + lines.join('; ')
      + '. They are not printed unless Include hidden orders is checked.';
  }

  function updateSelectedButton() {
    renderHiddenSelection();
    var button = $('[data-print-labels]');
    var shown = visibleShipSelected();
    var hidden = hiddenShipSelected();
    var include = includeHiddenChecked();
    var clear = $('[data-clear-selection]');
    clear.disabled = shipSelected().length === 0;
    if (!shipSelected().length) button.textContent = 'Print labels for selected';
    else if (hidden.length && include) button.textContent = 'Print labels for selected (' + (shown.length + hidden.length) + ', including ' + hidden.length + ' hidden)';
    else if (hidden.length) button.textContent = 'Print labels for selected (' + shown.length + ' shown)';
    else button.textContent = 'Print labels for selected (' + shown.length + ')';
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

  function actorLine(order) {
    var history = order.history || [];
    var last = null;
    history.forEach(function (row) { if (row && row.by && row.status !== 'paid') last = row; });
    if (!last) return null;
    return el('div', { class: 'small', text: 'by ' + last.by });
  }

  function renderOrders() {
    var body = $('[data-orders]');
    body.textContent = '';
    var list = visible();
    $('[data-orders-empty]').hidden = list.length > 0;
    list.forEach(function (order) {
      var items = order.lines.map(function (l) { return l.qty + ' × ' + l.product.split(' — ').pop(); }).join(', ');
      var tracking = order.trackingNumber ? el('div', { class: 'small', text: 'Tracking ' + order.trackingNumber }) : null;
      var postage = order.postage && order.postage.status
        ? el('div', { class: 'small', text: 'Label ' + order.postage.status
          + (order.postage.actualLabelCostCents != null ? ' · cost ' + money(order.postage.actualLabelCostCents) : '')
          + (order.postage.customerShippingCents != null ? ' · customer paid ' + money(order.postage.customerShippingCents) : '')
          + (order.postage.mode === 'test' ? ' · test' : '') })
        : (order.fulfillmentType === 'ship' && order.postage && order.postage.customerShippingCents != null
          ? el('div', { class: 'small', text: 'Customer shipping ' + money(order.postage.customerShippingCents) })
          : null);
      body.appendChild(el('tr', {}, [
        el('td', { class: 'select-col', hidden: 'hidden' }, [selectBox(order)]),
        el('td', {}, [el('strong', { text: shortId(order.id) }), el('div', { class: 'small', text: order.id })]),
        el('td', { text: when(order.date) }),
        el('td', {}, [el('div', { text: order.customerName || '—' }), el('div', { class: 'small', text: order.email || '' })]),
        el('td', { text: items }),
        el('td', { text: order.fulfillmentType === 'pickup' ? 'Cafe pickup' : 'Ship' }),
        el('td', {}, [el('div', { text: money(order.gross) }), el('div', { class: 'small', text: 'tax ' + money(order.tax) }), order.refunded ? el('div', { class: 'small', text: 'REFUNDED ' + money(order.refunded) }) : null, order.livemode ? null : el('div', { class: 'small', text: 'test mode' })]),
        el('td', {}, [el('span', { class: 'pill ' + (order.fulfillmentState || order.fulfillmentStatus), text: label(order.fulfillmentState || order.fulfillmentStatus) }), tracking, postage, actorLine(order)]),
        el('td', {}, [actionsFor(order)]),
      ]));
    });
    updateSelectedButton();
  }

  $('[data-filter]').addEventListener('change', function (event) {
    state.filter = event.target.value;
    resetHiddenConsent();
    renderOrders();
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-queue]'), function (button) {
    button.addEventListener('click', function () {
      state.queue = button.getAttribute('data-queue') || '';
      if (state.queue) state.filter = 'all';
      document.querySelectorAll('[data-queue]').forEach(function (node) { node.classList.toggle('on', node === button); });
      if (state.queue) $('[data-filter]').value = 'all';
      loadOrders();
    });
  });
  $('[data-queue-date]').addEventListener('change', function (event) {
    state.queueDate = event.target.value;
    loadOrders();
  });
  $('[data-batch-handoff]').addEventListener('click', function () {
    var note = window.prompt('Acceptance scan note for today’s labeled orders (optional):', '') || '';
    api('/api/admin/handoff/batch', { method: 'POST', body: { date: state.queueDate || undefined, method: 'USPS drop-off', acceptanceNote: note } })
      .then(function (json) { alert('Handed off ' + json.handedOff + ' order' + (json.handedOff === 1 ? '' : 's') + '.'); return loadOrders(); })
      .catch(function (error) { alert(error.message); });
  });
  $('[data-refresh]').addEventListener('click', loadOrders);
  $('[data-print-paid]').addEventListener('click', function () {
    var paid = state.orders.filter(function (o) { return o.fulfillmentStatus === 'paid'; });
    if (!paid.length) return alert('No paid orders waiting.');
    Promise.all(paid.map(function (order) {
      return api('/api/admin/orders/' + encodeURIComponent(order.id) + '/packing-slip').then(function (data) {
        return {
          id: data.orderId,
          date: data.date,
          lines: data.lines,
          fulfillmentType: data.fulfillmentType,
          customerName: data.customerName,
          email: order.email || '',
          phone: order.phone || '',
          shipTo: data.shipTo || [],
          shippingAddress: order.shippingAddress || null,
        };
      });
    })).then(function (slips) {
      if (!slips.length) return;
      showSlipPreview(slips);
    }).catch(function (error) { alert(error.message); });
  });
  $('[data-select-ship]').addEventListener('change', function (event) {
    visible().forEach(function (order) {
      if (order.fulfillmentType !== 'ship') return;
      if (event.target.checked) state.selected[order.id] = true;
      else delete state.selected[order.id];
    });
    renderOrders();
  });
  $('[data-include-hidden]').addEventListener('change', function (event) {
    state.hiddenConsent = event.target.checked ? hiddenSetKey(hiddenShipSelected()) : null;
    updateSelectedButton();
  });
  $('[data-clear-selection]').addEventListener('click', function () {
    state.selected = {};
    resetHiddenConsent();
    renderOrders();
  });
  $('[data-print-labels]').addEventListener('click', function () {
    var hidden = hiddenShipSelected();
    var chosen = includeHiddenChecked() ? shipSelected() : visibleShipSelected();
    if (!chosen.length) {
      if (hidden.length) return alert('The selected orders are hidden by this filter. Check Include hidden orders, or show them and print.');
      return alert('Select ship orders to print. Cafe pickup orders do not get a mailing label.');
    }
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
    var to = Array.isArray(order.shipTo) && order.shipTo.length
      ? order.shipTo
      : (pickup
        ? [order.customerName || '(name on order)', order.phone || '', 'CAFE PICKUP — hold at counter']
        : addressLines(order.shippingAddress));
    if (!to.length) to = [pickup ? 'Pickup name is not stored on this order.' : 'Ship-to address is not stored on this order.'];
    var rows = (order.lines || []).map(function (l) {
      return el('tr', {}, [el('td', { class: 'check', text: '☐' }), el('td', { text: l.product }), el('td', { text: l.sku }), el('td', { text: String(l.qty) })]);
    });
    var units = (order.lines || []).reduce(function (sum, l) { return sum + l.qty; }, 0);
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
      el('footer', { text: 'Thank you for supporting Domo Cafe! Questions: info@domokuncafe.com · Damaged item? See shop.domokuncafe.com/shop/returns/. Domo©NHK-TYO1998-2026.' }),
    ]);
  }

  function labelOverflows(node) {
    return node.scrollHeight > node.clientHeight + 1;
  }

  /* 11pt is the smallest Arial size whose shortest lowercase letter is at least 0.080 inch. Returns true when the address still does not fit. */
  function fitLabel(node) {
    var to = node.querySelector('.to');
    if (!to || !node.clientHeight) return true;
    var minPt = 11;
    var size = 11;
    to.style.fontSize = size + 'pt';
    while (labelOverflows(node) && size > minPt) {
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
    warning.textContent = 'Not printed. This whole selection was stopped, and nothing was sent to the printer. The address does not fit on a 4×2 inch label: '
      + skipped.join('; ')
      + '. This page cannot change a ship-to address.';
  }

  function labelsThatOverflow(box) {
    document.body.classList.add('measuring-labels');
    var skipped = [];
    Array.prototype.forEach.call(box.querySelectorAll('.mail-label'), function (node) {
      if (fitLabel(node)) skipped.push(skippedLabelText(node));
    });
    document.body.classList.remove('measuring-labels');
    return skipped;
  }

  var armedSlipOrders = [];

  function clearSlipPrintMode() {
    armedSlipOrders = [];
    document.body.classList.remove('printing');
    var box = $('[data-slips]');
    if (!box) return;
    box.classList.remove('print-ready');
    box.textContent = '';
  }

  function armPackingSlipPrint(orders) {
    armedSlipOrders = (orders || []).slice();
    var box = $('[data-slips]');
    if (!box) return;
    closeLabelPreview();
    box.textContent = '';
    armedSlipOrders.forEach(function (order) { box.appendChild(slip(order)); });
    if (!armedSlipOrders.length) {
      clearSlipPrintMode();
      return;
    }
    /* Keep the print-only layout armed while slips are loaded. These
       classes only affect @media print, and iPhone Safari can fire
       afterprint or matchMedia('print') false while the AirPrint sheet
       is still rebuilding the preview. */
    document.body.classList.add('printing');
    box.classList.add('print-ready');
  }

  function openPrint(nodes) {
    armedSlipOrders = [];
    var box = $('[data-slips]');
    box.textContent = '';
    nodes.forEach(function (node) { box.appendChild(node); });
    if (box.querySelector('.label-sheet')) {
      var skipped = labelsThatOverflow(box);
      if (skipped.length) {
        box.textContent = '';
        showLabelWarning(skipped);
        return;
      }
      showLabelWarning([]);
    }
    closeLabelPreview();
    document.body.classList.add('printing');
    box.classList.add('print-ready');
    window.print();
  }

  function printSlips(orders) {
    armPackingSlipPrint(orders);
    window.print();
  }

  window.addEventListener('beforeprint', function () {
    if (armedSlipOrders.length) armPackingSlipPrint(armedSlipOrders);
    else if (armedLabelPrint) armLabelPrint();
  });

  function packingSlipOrder(data, listed) {
    listed = listed || {};
    return {
      id: data.orderId,
      date: data.date,
      lines: data.lines,
      fulfillmentType: data.fulfillmentType,
      customerName: data.customerName,
      email: listed.email || '',
      phone: listed.phone || '',
      shipTo: data.shipTo || [],
      shippingAddress: listed.shippingAddress || null,
    };
  }

  function showSlipPreview(orders) {
    var preview = $('[data-slip-preview]');
    if (!preview) return;
    closeLabelPreview();
    orders = Array.isArray(orders) ? orders : [orders];
    preview.hidden = false;
    preview.textContent = '';
    preview.appendChild(el('p', { class: 'hint', text: 'Packing slip preview. Printing does not buy postage.' }));
    preview.appendChild(el('button', {
      type: 'button',
      text: 'Open print dialog',
      onclick: function () { printSlips(orders); },
    }));
    orders.forEach(function (order) { preview.appendChild(slip(order)); });
    armPackingSlipPrint(orders);
    setWorkOpen(true);
    focusPanel(preview);
  }

  function printPackingSlip(orderId) {
    return api('/api/admin/orders/' + encodeURIComponent(orderId) + '/packing-slip').then(function (data) {
      var listed = state.orders.find(function (row) { return row.id === orderId; }) || {};
      showSlipPreview(packingSlipOrder(data, listed));
    }).catch(function (error) {
      if (state.workId === orderId) workError(error.message);
      else alert(error.message);
    });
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
      var shared = json.stockMode === 'shared';
      body.textContent = '';
      select.textContent = '';
      $('[data-stock-separate-hint]').hidden = shared;
      $('[data-stock-shared-hint]').hidden = !shared;
      $('[data-stock-head]').textContent = '';
      (shared ? ['Set', 'SKU', 'On hand (pickup or ship)', 'Held pickup', 'Held ship']
        : ['Set', 'SKU', 'Cafe (pickup)', 'Home (ship)', 'Held cafe', 'Held home']).forEach(function (t) {
        $('[data-stock-head]').appendChild(el('th', { text: t }));
      });
      var loc = $('[data-stock-form]').location;
      loc.textContent = '';
      (shared ? [['shared', 'On hand (pickup or ship)']] : [['cafe', 'Cafe (pickup)'], ['home', 'Home (ship)']]).forEach(function (o) {
        loc.appendChild(el('option', { value: o[0], text: o[1] }));
      });
      json.variants.forEach(function (v) {
        body.appendChild(el('tr', {}, shared ? [
          el('td', { text: v.name }), el('td', { text: v.sku }),
          el('td', { text: String(v.sharedAvailable) }),
          el('td', { text: String(v.cafeHeldInCheckout) }), el('td', { text: String(v.homeHeldInCheckout) }),
        ] : [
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

  function loadUsers() {
    api('/api/admin/users').then(function (json) {
      var body = $('[data-users]');
      body.textContent = '';
      (json.users || []).forEach(function (user) {
        var actions = el('div', { class: 'actions' });
        if (user.role === 'staff') {
          var pin = el('input', { type: 'password', inputmode: 'numeric', placeholder: 'New passcode', 'aria-label': 'New passcode for ' + (user.username || user.name) });
          actions.appendChild(pin);
          actions.appendChild(el('button', { type: 'button', class: 'ghost', text: 'Reset passcode', onclick: function () {
            api('/api/admin/users/' + encodeURIComponent(user.id) + '/pin', { method: 'POST', body: { pin: pin.value } })
              .then(loadUsers).catch(function (error) { alert(error.message); });
          } }));
        }
        if (!user.disabled) {
          actions.appendChild(el('button', { type: 'button', class: 'ghost', text: 'Disable', onclick: function () {
            api('/api/admin/users/' + encodeURIComponent(user.id) + '/disable', { method: 'POST', body: {} })
              .then(loadUsers).catch(function (error) { alert(error.message); });
          } }));
        } else {
          actions.appendChild(el('button', { type: 'button', class: 'ghost', text: 'Enable', onclick: function () {
            api('/api/admin/users/' + encodeURIComponent(user.id) + '/enable', { method: 'POST', body: {} })
              .then(loadUsers).catch(function (error) { alert(error.message); });
          } }));
        }
        if (user.id !== (state.actor && state.actor.id)) {
          actions.appendChild(el('button', { type: 'button', class: 'ghost', text: 'Remove', onclick: function () {
            if (!confirm('Remove ' + (user.name || user.email || user.username) + '?')) return;
            api('/api/admin/users/' + encodeURIComponent(user.id) + '/remove', { method: 'POST', body: {} })
              .then(loadUsers).catch(function (error) { alert(error.message); });
          } }));
        }
        body.appendChild(el('tr', {}, [
          el('td', { text: user.name || '—' }),
          el('td', { text: user.role === 'admin' ? user.email : user.username }),
          el('td', { text: user.role + (user.disabled ? ' (disabled)' : '') }),
          el('td', {}, [actions]),
        ]));
      });
    }).catch(function (error) { alert(error.message); });
  }

  $('[data-staff-form]').addEventListener('submit', function (event) {
    event.preventDefault();
    var form = event.target;
    api('/api/admin/users', { method: 'POST', body: {
      role: 'staff', name: form.name.value, username: form.username.value, pin: form.pin.value,
    } }).then(function () {
      form.reset();
      $('[data-staff-error]').textContent = '';
      loadUsers();
    }).catch(function (error) { $('[data-staff-error]').textContent = error.message; });
  });
  $('[data-admin-form]').addEventListener('submit', function (event) {
    event.preventDefault();
    var form = event.target;
    api('/api/admin/users', { method: 'POST', body: {
      role: 'admin', name: form.name.value, email: form.email.value, password: form.password.value,
    } }).then(function () {
      form.reset();
      $('[data-admin-error]').textContent = '';
      loadUsers();
    }).catch(function (error) { $('[data-admin-error]').textContent = error.message; });
  });
  $('[data-password-form]').addEventListener('submit', function (event) {
    event.preventDefault();
    var form = event.target;
    api('/api/admin/users/me/password', { method: 'POST', body: {
      currentPassword: form.currentPassword.value, newPassword: form.newPassword.value,
    } }).then(function () { signOut(); }).catch(function (error) {
      $('[data-password-error]').textContent = error.message;
    });
  });

  // ---- shipping labels (carrier postage; separate from customer-paid shipping) ----
  var shippingOrderId = null;

  function shippingPanel() { return $('[data-shipping-panel]'); }

  function shippingError(message) {
    var node = $('[data-shipping-error]');
    if (node) node.textContent = message || '';
  }

  function destinationBody() {
    return {
      address: {
        name: $('[data-ship-name]').value,
        line1: $('[data-ship-line1]').value,
        line2: $('[data-ship-line2]').value,
        city: $('[data-ship-city]').value,
        state: $('[data-ship-state]').value,
        postalCode: $('[data-ship-zip]').value,
        country: 'US',
      },
    };
  }

  function parcelBody() {
    var parcel = {
      weight: $('[data-ship-weight]').value,
      mass_unit: $('[data-ship-mass]').value,
      length: $('[data-ship-length]').value,
      width: $('[data-ship-width]').value,
      height: $('[data-ship-height]').value,
      distance_unit: $('[data-ship-distance]').value,
    };
    if ($('[data-ship-lb]').value || $('[data-ship-lb-oz]').value) {
      parcel.scale = { unit: 'lb_oz', lb: $('[data-ship-lb]').value || 0, oz: $('[data-ship-lb-oz]').value || 0 };
    }
    return { parcel: parcel };
  }

  function fillParcel(parcel) {
    if (!parcel) return;
    $('[data-ship-weight]').value = parcel.weight || '';
    $('[data-ship-mass]').value = parcel.mass_unit || 'oz';
    $('[data-ship-length]').value = parcel.length || '';
    $('[data-ship-width]').value = parcel.width || '';
    $('[data-ship-height]').value = parcel.height || '';
    $('[data-ship-distance]').value = parcel.distance_unit || 'in';
  }

  function selectPresetOption(select, presetId) {
    if (!select || !presetId) return;
    var match = Array.prototype.some.call(select.options, function (option) { return option.value === presetId; });
    if (match) select.value = presetId;
  }

  function presetIdForQty(presets, qty) {
    var n = Number(qty) || 1;
    var match = (presets || []).find(function (preset) {
      return preset.id !== 'custom' && n >= Number(preset.minQty) && n <= Number(preset.maxQty);
    });
    return match ? match.id : '';
  }

  function orderSetCount(order) {
    return ((order && order.lines) || []).reduce(function (sum, line) {
      return sum + (Number(line.qty) || 0);
    }, 0) || 1;
  }

  function defaultOzForQty(qty) {
    var n = Number(qty) || 1;
    return String(Math.round(n * 1.5 * 1000) / 1000);
  }

  function savedPackage(order) {
    return order && order.fulfillment && order.fulfillment.package ? order.fulfillment.package : null;
  }

  function fillWorkScale(order, presets) {
    var saved = savedPackage(order);
    var qty = orderSetCount(order);
    var presetId = (saved && saved.presetId) || presetIdForQty(presets, qty);
    var preset = (presets || []).find(function (item) { return item.id === presetId; }) || null;
    var parcel = saved && saved.parcel ? saved.parcel : null;
    var scale = saved && saved.scale ? saved.scale : null;
    selectPresetOption($('[data-work-preset]'), presetId);
    $('[data-work-lb]').value = '';
    $('[data-work-g]').value = '';
    if (scale && (scale.unit === 'g' || scale.unit === 'grams')) {
      $('[data-work-scale-unit]').value = 'g';
      $('[data-work-g]').value = scale.grams != null ? String(scale.grams) : (parcel && parcel.weight) || '';
      $('[data-work-oz]').value = '';
      return;
    }
    if (scale && (scale.unit === 'lb_oz' || scale.unit === 'lb+oz')) {
      $('[data-work-scale-unit]').value = 'lb_oz';
      $('[data-work-lb]').value = scale.lb != null ? String(scale.lb) : '';
      $('[data-work-oz]').value = scale.oz != null ? String(scale.oz) : '';
      return;
    }
    $('[data-work-scale-unit]').value = 'oz';
    if (parcel && parcel.weight && (!parcel.mass_unit || parcel.mass_unit === 'oz')) {
      $('[data-work-oz]').value = String(parcel.weight);
      return;
    }
    if (scale && scale.weight) {
      $('[data-work-oz]').value = String(scale.weight);
      return;
    }
    $('[data-work-oz]').value = (preset && preset.weight) || defaultOzForQty(qty);
  }

  function ratesByPrice(rates) {
    return (rates || []).map(function (rate, index) {
      return { rate: rate, index: index };
    }).sort(function (left, right) {
      var leftAmount = Number(left.rate && left.rate.amount_cents);
      var rightAmount = Number(right.rate && right.rate.amount_cents);
      if (!isFinite(leftAmount)) leftAmount = Number.POSITIVE_INFINITY;
      if (!isFinite(rightAmount)) rightAmount = Number.POSITIVE_INFINITY;
      if (leftAmount !== rightAmount) return leftAmount - rightAmount;
      return left.index - right.index;
    }).map(function (row) { return row.rate; });
  }

  function rateIsPurchasable(rate) {
    if (!rate) return false;
    if (String(rate.provider || '').trim().toUpperCase() === 'UPS') return false;
    if (rate.purchasable === false) return false;
    return true;
  }

  function rateDisabledReason(rate) {
    return (rate && rate.disabledReason) || 'UPS disabled for now';
  }

  function renderShipping(view) {
    var shipment = view.shipment || {};
    $('[data-shipping-costs]').textContent = 'Customer shipping paid: ' + money(view.customerShippingCents)
      + ' · Actual label cost: ' + money(view.actualLabelCostCents)
      + (shipment.mode ? ' · ' + shipment.mode + ' mode' : '');
    $('[data-shipping-status]').textContent = shipment.status
      ? ('Status: ' + shipment.status
        + (shipment.carrier ? ' · ' + shipment.carrier : '')
        + (shipment.service ? ' ' + shipment.service : '')
        + (shipment.tracking_number ? ' · ' + shipment.tracking_number : '')
        + (shipment.error ? ' · ' + shipment.error : ''))
      : 'No carrier label on this order yet.';
    var dest = shipment.address_to || {};
    if (dest.street1) {
      $('[data-ship-name]').value = dest.name || $('[data-ship-name]').value;
      $('[data-ship-line1]').value = dest.street1 || '';
      $('[data-ship-line2]').value = dest.street2 || '';
      $('[data-ship-city]').value = dest.city || '';
      $('[data-ship-state]').value = dest.state || '';
      $('[data-ship-zip]').value = dest.zip || '';
    }
    if (shipment.parcel) fillParcel(shipment.parcel);
    var validation = shipment.address_to_validation;
    $('[data-shipping-address-result]').textContent = validation
      ? ((validation.valid ? 'Destination valid' : 'Destination invalid')
        + (validation.normalized && validation.normalized.street1 ? ' · ' + [validation.normalized.street1, validation.normalized.city, validation.normalized.state, validation.normalized.zip].filter(Boolean).join(', ') : '')
        + ((validation.messages || []).map(function (item) { return item.text; }).filter(Boolean).join(' ')))
      : '';
    var presets = $('[data-ship-preset]');
    if (view.config && view.config.presets && !presets.options.length) {
      view.config.presets.forEach(function (preset) {
        presets.appendChild(el('option', { value: preset.id, text: preset.label }));
      });
    }
    var list = $('[data-ship-rates-list]');
    list.textContent = '';
    ratesByPrice(shipment.rates || []).forEach(function (rate) {
      var purchasable = rateIsPurchasable(rate);
      var reason = rateDisabledReason(rate);
      var details = [
        el('strong', { text: (rate.provider || '') + ' ' + (rate.service || '') }),
        el('span', { class: 'small', text: money(rate.amount_cents) + (rate.estimated_days != null ? ' · ' + rate.estimated_days + ' day' + (rate.estimated_days === 1 ? '' : 's') : '') + (rate.duration_terms ? ' · ' + rate.duration_terms : '') }),
      ];
      if (!purchasable) details.push(el('span', { class: 'small rate-disabled-note', text: reason }));
      var buttonAttrs = {
        type: 'button',
        text: purchasable ? 'Buy this rate' : 'Buy disabled',
        'data-rate-id': rate.object_id || '',
      };
      if (purchasable) {
        buttonAttrs.onclick = function () { buyRate(rate.object_id); };
      } else {
        buttonAttrs.disabled = 'disabled';
        buttonAttrs.title = reason;
        buttonAttrs['aria-label'] = reason;
      }
      var row = el('div', {
        class: purchasable ? 'rate-row' : 'rate-row rate-disabled',
        'data-rate-id': rate.object_id || '',
        'data-purchasable': purchasable ? 'true' : 'false',
      }, [
        el('div', {}, details),
        el('button', buttonAttrs),
      ]);
      list.appendChild(row);
    });
    $('[data-ship-label-actions]').hidden = !(shipment.status === 'purchased' || shipment.status === 'uncertain' || shipment.status === 'refund_queued' || shipment.status === 'purchasing' || shipment.label_url);
    if (view.config && view.config.configured === false) {
      $('[data-shipping-status]').textContent = 'Shipping labels are not configured on this shop server. No rates were requested.';
    }
  }

  function focusPanel(panel) {
    if (!panel) return;
    panel.hidden = false;
    if (typeof panel.scrollIntoView === 'function') panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    try { panel.focus({ preventScroll: true }); } catch (error) { panel.focus(); }
  }

  function openShipping(order) {
    shippingOrderId = order.id;
    shippingError('');
    $('[data-shipping-order]').textContent = shortId(order.id);
    var address = order.shippingAddress || {};
    $('[data-ship-name]').value = address.name || order.customerName || '';
    $('[data-ship-line1]').value = address.line1 || '';
    $('[data-ship-line2]').value = address.line2 || '';
    $('[data-ship-city]').value = address.city || '';
    $('[data-ship-state]').value = address.state || '';
    $('[data-ship-zip]').value = address.postalCode || '';
    shippingPanel().hidden = false;
    setWorkOpen(true);
    focusPanel(shippingPanel());
    api('/api/admin/orders/' + encodeURIComponent(order.id) + '/shipping').then(function (view) {
      var parcel = (view.shipment && view.shipment.parcel) || view.savedParcel || view.defaultParcel;
      fillParcel(parcel);
      renderShipping(view);
      var presetId = view.savedPresetId
        || (view.defaultParcel && view.defaultParcel.id)
        || presetIdForQty(view.config && view.config.presets, orderSetCount(order));
      selectPresetOption($('[data-ship-preset]'), presetId);
    }).catch(function (error) { shippingError(error.message); workError(error.message); });
  }

  function openPostageFor(orderId) {
    workError('');
    var status = $('[data-work-postage-status]');
    if (status) status.textContent = 'Opening the postage panel. No quote has been requested yet.';
    return api('/api/admin/orders/' + encodeURIComponent(orderId)).then(function (order) {
      openShipping(order);
      if (status) status.textContent = 'Postage panel is open. No quote has been obtained. Use Get rates after checking the address and weight. This does not buy postage.';
    }).catch(function (error) {
      workError(error.message);
      if (status) status.textContent = error.message;
    });
  }

  function shippingPost(path, body) {
    shippingError('');
    return api('/api/admin/orders/' + encodeURIComponent(shippingOrderId) + path, { method: 'POST', body: body || {} })
      .then(function (view) {
        renderShipping(view);
        return loadOrders().then(function () { return view; });
      })
      .catch(function (error) {
        shippingError(error.message);
        return api('/api/admin/orders/' + encodeURIComponent(shippingOrderId) + '/shipping').then(renderShipping).catch(function () {});
      });
  }

  function buyRate(rateId) {
    var rows = document.querySelectorAll('[data-ship-rates-list] .rate-row');
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute('data-rate-id') === String(rateId || '') && rows[i].getAttribute('data-purchasable') === 'false') {
        shippingError('UPS disabled for now. Choose a USPS rate.');
        return;
      }
    }
    if (!confirm('Buy this shipping label? This charges the Shippo account. Customer-paid shipping is not changed.')) return;
    shippingPost('/shipping/purchase', { rateId: rateId });
  }

  $('[data-ship-close]').addEventListener('click', function () {
    shippingPanel().hidden = true;
    shippingOrderId = null;
  });
  $('[data-ship-validate]').addEventListener('click', function () {
    shippingPost('/shipping/validate', destinationBody());
  });
  $('[data-ship-rates]').addEventListener('click', function () {
    shippingPost('/shipping/rates', Object.assign(destinationBody(), parcelBody()));
  });
  $('[data-ship-preset]').addEventListener('change', function (event) {
    api('/api/admin/orders/' + encodeURIComponent(shippingOrderId) + '/shipping').then(function (view) {
      var preset = ((view.config && view.config.presets) || []).find(function (item) { return item.id === event.target.value; });
      if (preset) fillParcel(preset);
    }).catch(function (error) { shippingError(error.message); });
  });
  var armedLabelPrint = false;
  var labelPdfUrl = null;
  var labelImageUrl = null;
  var pdfjsLoader = null;
  var LABEL_DPI = 300;

  function revokeLabelUrls() {
    if (labelPdfUrl) URL.revokeObjectURL(labelPdfUrl);
    if (labelImageUrl) URL.revokeObjectURL(labelImageUrl);
    labelPdfUrl = null;
    labelImageUrl = null;
  }

  function closeLabelPreview() {
    armedLabelPrint = false;
    document.body.classList.remove('printing-label');
    var panel = $('[data-label-print]');
    if (panel) panel.hidden = true;
    var root = $('[data-label-print-root]');
    if (root) root.classList.remove('print-ready');
    var previewImg = $('[data-label-image]');
    if (previewImg) previewImg.removeAttribute('src');
    var printImg = $('[data-label-print-image]');
    if (printImg) printImg.removeAttribute('src');
    var raw = $('[data-label-raw-pdf]');
    if (raw) raw.setAttribute('href', '#');
    revokeLabelUrls();
  }

  function armLabelPrint() {
    if (!armedLabelPrint || !labelImageUrl) return;
    clearSlipPrintMode();
    var slipPreview = $('[data-slip-preview]');
    if (slipPreview) slipPreview.hidden = true;
    document.body.classList.remove('printing');
    /* Keep the 4×6 print layout armed while the label preview is open.
       These classes only affect @media print, and iPhone Safari can fire
       afterprint or matchMedia('print') false while the AirPrint sheet
       is still rebuilding the preview for the Rollo. */
    document.body.classList.add('printing-label');
    var root = $('[data-label-print-root]');
    if (root) root.classList.add('print-ready');
    var printImg = $('[data-label-print-image]');
    if (printImg) printImg.src = labelImageUrl;
  }

  function loadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (!pdfjsLoader) {
      pdfjsLoader = import('/shop/admin/vendor/pdf.min.js').then(function (mod) {
        var lib = mod && (mod.GlobalWorkerOptions ? mod : mod.default);
        if (!lib || !lib.getDocument) throw new Error('Could not load the label renderer.');
        lib.GlobalWorkerOptions.workerSrc = '/shop/admin/vendor/pdf.worker.min.js';
        window.pdfjsLib = lib;
        return lib;
      });
    }
    return pdfjsLoader;
  }

  function blobLooksLikePng(buffer) {
    var bytes = new Uint8Array(buffer);
    return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  }

  function canvasToPngBlob(canvas) {
    return new Promise(function (resolve, reject) {
      if (canvas.toBlob) {
        canvas.toBlob(function (png) {
          if (png) resolve(png);
          else reject(new Error('Could not draw the 4×6 label image.'));
        }, 'image/png');
        return;
      }
      try {
        var data = canvas.toDataURL('image/png');
        fetch(data).then(function (res) { return res.blob(); }).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    });
  }

  function renderPdfLabel(buffer) {
    return loadPdfJs().then(function (pdfjsLib) {
      return pdfjsLib.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false }).promise;
    }).then(function (pdf) {
      return pdf.getPage(1);
    }).then(function (page) {
      var viewport = page.getViewport({ scale: LABEL_DPI / 72 });
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      var ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return page.render({ canvasContext: ctx, viewport: viewport }).promise.then(function () {
        return canvasToPngBlob(canvas);
      });
    });
  }

  function renderLabelImage(blob) {
    return blob.arrayBuffer().then(function (buffer) {
      var type = String(blob.type || '');
      if (blobLooksLikePng(buffer) || /^image\/png/i.test(type)) {
        return new Blob([buffer], { type: 'image/png' });
      }
      return renderPdfLabel(buffer);
    });
  }

  function showLabelPreview(pdfBlob, imageBlob) {
    closeLabelPreview();
    clearSlipPrintMode();
    var slipPreview = $('[data-slip-preview]');
    if (slipPreview) slipPreview.hidden = true;
    labelPdfUrl = URL.createObjectURL(pdfBlob);
    labelImageUrl = URL.createObjectURL(imageBlob);
    var previewImg = $('[data-label-image]');
    var panel = $('[data-label-print]');
    var raw = $('[data-label-raw-pdf]');
    if (previewImg) previewImg.src = labelImageUrl;
    if (raw) raw.href = labelPdfUrl;
    if (panel) {
      panel.hidden = false;
      panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    armedLabelPrint = true;
    armLabelPrint();
    setWorkOpen(true);
    if (panel) focusPanel(panel);
  }

  function printNativeLabel(orderId) {
    return api('/api/admin/orders/' + encodeURIComponent(orderId) + '/shipping/reprint', { method: 'POST', body: {} }).then(function () {
      return fetch(apiBase() + '/api/admin/orders/' + encodeURIComponent(orderId) + '/shipping/label-file', {
        headers: { Authorization: 'Bearer ' + token() },
      });
    }).then(function (res) {
      if (!res.ok) return res.json().then(function (json) { throw new Error(json.error || 'Could not open the 4×6 label.'); });
      return res.blob();
    }).then(function (blob) {
      return renderLabelImage(blob).then(function (imageBlob) {
        showLabelPreview(blob, imageBlob);
      });
    });
  }

  function openLabelPrintDialog() {
    if (!armedLabelPrint || !labelImageUrl) return;
    armLabelPrint();
    window.print();
  }

  $('[data-ship-print]').addEventListener('click', function () {
    printNativeLabel(shippingOrderId).catch(function (error) { shippingError(error.message); });
  });
  $('[data-ship-reprint]').addEventListener('click', function () {
    printNativeLabel(shippingOrderId).catch(function (error) { shippingError(error.message); });
  });
  $('[data-label-print-go]').addEventListener('click', function () {
    openLabelPrintDialog();
  });
  $('[data-label-print-close]').addEventListener('click', function () {
    closeLabelPreview();
  });
  $('[data-ship-refresh-label]').addEventListener('click', function () { shippingPost('/shipping/label', {}); });
  $('[data-ship-reconcile]').addEventListener('click', function () { shippingPost('/shipping/reconcile', {}); });
  $('[data-ship-refund]').addEventListener('click', function () {
    if (!confirm('Void or refund this unused label? Shippo no longer auto-refunds unused USPS labels.')) return;
    shippingPost('/shipping/refund', {});
  });
  $('[data-ship-refund-refresh]').addEventListener('click', function () { shippingPost('/shipping/refund/refresh', {}); });

  function workError(message) {
    var node = $('[data-work-error]');
    if (node) node.textContent = message || '';
  }

  function workPost(path, body) {
    workError('');
    return api('/api/admin/orders/' + encodeURIComponent(state.workId) + path, { method: 'POST', body: body || {} })
      .then(function (order) { renderWork(order); return loadOrders().then(function () { return order; }); })
      .catch(function (error) { workError(error.message); });
  }

  function setWorkOpen(open) {
    var layout = $('[data-fulfillment-layout]');
    var screen = document.querySelector('.screen');
    if (layout) layout.classList.toggle('work-open', Boolean(open));
    if (screen) screen.classList.toggle('work-open', Boolean(open));
  }

  function recordedStates(order) {
    var seen = {};
    var history = order.history || [];
    history.forEach(function (row) {
      var status = row && row.status;
      if (!status) return;
      if (status === 'paid') seen.unfulfilled = true;
      else if (status === 'shipped') seen.in_transit = true;
      else if (status === 'picked_up') seen.delivered = true;
      else seen[status] = true;
    });
    ((order.fulfillment && order.fulfillment.auditLog) || []).forEach(function (row) {
      if (row && row.to) {
        if (row.to === 'picked_up') seen.delivered = true;
        else seen[row.to] = true;
      }
    });
    var current = stateOf(order);
    if (current === 'picked_up') current = 'delivered';
    if (current) seen[current] = true;
    return seen;
  }

  function workflowStages(order) {
    var pickup = order.fulfillmentType === 'pickup';
    var path = pickup
      ? [
        { id: 'unfulfilled', label: 'Unfulfilled' },
        { id: 'picking', label: 'Picking' },
        { id: 'packed', label: 'Packed' },
        { id: 'delivered', label: 'Picked up' },
      ]
      : [
        { id: 'unfulfilled', label: 'Unfulfilled' },
        { id: 'picking', label: 'Picking' },
        { id: 'packed', label: 'Packed' },
        { id: 'label_created', label: 'Label created' },
        { id: 'handed_off', label: 'Handed off' },
        { id: 'in_transit', label: 'In transit' },
        { id: 'delivered', label: 'Delivered' },
      ];
    var current = stateOf(order);
    if (current === 'picked_up') current = 'delivered';
    var seen = recordedStates(order);
    var currentIndex = path.findIndex(function (stage) { return stage.id === current; });
    return path.map(function (stage, index) {
      var status = 'upcoming';
      if (current === 'exception') {
        status = seen[stage.id] ? 'done' : 'upcoming';
      } else if (stage.id === current) status = 'current';
      else if (seen[stage.id] && (currentIndex === -1 || index < currentIndex)) status = 'done';
      else if (currentIndex !== -1 && index < currentIndex && !seen[stage.id]) status = 'skipped';
      return { id: stage.id, label: stage.label, status: status };
    }).concat(current === 'exception' ? [{ id: 'exception', label: 'Exception', status: 'exception' }] : []);
  }

  function nextActionText(order) {
    var pickup = order.fulfillmentType === 'pickup';
    var current = stateOf(order);
    var verified = order.fulfillment && order.fulfillment.verification && order.fulfillment.verification.complete;
    if (current === 'exception') return 'This order is flagged as an exception. An admin can resolve it. Staff can still read the history.';
    if (current === 'delivered' || current === 'picked_up') {
      return pickup ? 'This cafe pickup is complete.' : 'This shipment is marked delivered.';
    }
    if (pickup) {
      if (current === 'unfulfilled' || current === 'picking' || current === 'paid') {
        return verified
          ? 'Items are confirmed. Mark packed when they are ready at the counter.'
          : 'Count each item, confirm the quantity, then mark packed when the order is ready at the counter.';
      }
      if (current === 'packed') return 'Check the customer name, then mark picked up when they collect the order.';
      return 'Cafe pickup: mark packed after checking items, then mark picked up.';
    }
    if (current === 'unfulfilled' || current === 'paid') {
      return verified
        ? 'Items are confirmed. Put them in the mailer, then mark packed.'
        : 'Count each item and confirm the quantity. Then put the items in the mailer and mark packed.';
    }
    if (current === 'picking') {
      return verified
        ? 'Items are confirmed. Put them in the mailer, then mark packed.'
        : 'Finish counting and confirming each item, then mark packed.';
    }
    if (current === 'packed') return 'Save the package and scale weight, then open Postage / rates. Opening that panel does not get a quote or buy postage.';
    if (current === 'label_created') return 'Print the purchased 4×6 carrier label, then record handoff after the carrier accepts the parcel.';
    if (current === 'handed_off') return 'Mark in transit after the carrier has the parcel.';
    if (current === 'in_transit' || current === 'shipped') return 'Mark delivered when the shipment arrives.';
    return 'Open the next unfinished step for this order.';
  }

  function auditText(row) {
    var action = {
      transition: 'Status change',
      'transition.override': 'Admin status override',
      verify: 'Confirmed item count',
      'verify.override': 'Admin verification override',
      package: 'Saved package and scale',
      'acceptance.note': 'Saved acceptance note',
      handoff: 'Recorded handoff',
    }[row.action] || row.action;
    var move = row.from || row.to ? (' · ' + label(row.from) + ' → ' + label(row.to)) : '';
    return when(new Date(row.at).toISOString()) + ' · ' + (row.by || '') + ' · ' + action + move + (row.note ? ' · ' + row.note : '');
  }

  function markNextButtons(order) {
    document.querySelectorAll('.next-primary').forEach(function (node) { node.classList.remove('next-primary'); });
    var current = stateOf(order);
    var pickup = order.fulfillmentType === 'pickup';
    var verified = order.fulfillment && order.fulfillment.verification && order.fulfillment.verification.complete;
    var target = null;
    if (current === 'unfulfilled' || current === 'picking' || current === 'paid') target = verified ? $('[data-work-pack]') : null;
    else if (pickup && current === 'packed') target = $('[data-work-picked-up]');
    else if (!pickup && current === 'packed') target = $('[data-work-postage]');
    else if (current === 'label_created') target = $('[data-work-print-label]');
    else if (current === 'handed_off') target = $('[data-work-transit]');
    else if (current === 'in_transit' || current === 'shipped') target = $('[data-work-delivered]');
    if (target) target.classList.add('next-primary');
    $('[data-work-start]').hidden = !(current === 'unfulfilled' || current === 'paid');
    $('[data-work-pack]').hidden = !(current === 'unfulfilled' || current === 'picking' || current === 'paid');
    $('[data-work-save-package]').hidden = pickup || !(current === 'packed' || current === 'picking' || current === 'unfulfilled');
    $('[data-work-postage]').hidden = pickup;
    $('[data-work-print-label]').hidden = pickup || !(current === 'label_created' || current === 'handed_off' || current === 'in_transit' || current === 'packed');
    $('[data-work-reprint]').hidden = pickup;
    $('[data-work-label-created]').hidden = pickup || current !== 'packed';
    $('[data-work-handoff]').hidden = pickup || current !== 'label_created';
    $('[data-work-note]').hidden = pickup;
    var handoffBlock = $('[data-work-handoff-block]');
    if (handoffBlock) handoffBlock.hidden = pickup || !(current === 'label_created' || current === 'handed_off' || current === 'in_transit' || current === 'shipped');
    $('[data-work-transit]').hidden = pickup || !(current === 'handed_off' || current === 'label_created');
    $('[data-work-delivered]').hidden = pickup || !(current === 'in_transit' || current === 'handed_off' || current === 'shipped');
    $('[data-work-picked-up]').hidden = !pickup || current !== 'packed';
    $('[data-work-verify-block]').hidden = current === 'delivered' || current === 'picked_up';
    $('[data-work-ship-block]').hidden = pickup || current === 'unfulfilled' || current === 'picking' || current === 'paid';
    $('[data-work-pickup-block]').hidden = !pickup;
  }

  function renderWork(order) {
    if (!order) return;
    $('[data-work-panel]').hidden = false;
    setWorkOpen(true);
    $('[data-work-order]').textContent = shortId(order.id);
    $('[data-work-state]').textContent = 'State: ' + label(stateOf(order))
      + (order.fulfillmentType === 'pickup' ? ' · cafe pickup' : ' · ship');
    var path = $('[data-work-path]');
    path.textContent = '';
    workflowStages(order).forEach(function (stage) {
      path.appendChild(el('li', {
        class: stage.status,
        text: stage.label + (stage.status === 'current' ? ' · current' : stage.status === 'done' ? ' · done' : stage.status === 'skipped' ? ' · not recorded' : ''),
      }));
    });
    $('[data-work-path-label]').textContent = order.fulfillmentType === 'pickup' ? 'Cafe pickup path' : 'Shipping path';
    var address = order.shippingAddress;
    $('[data-work-address]').textContent = order.fulfillmentType === 'pickup'
      ? ('Pickup for ' + (order.customerName || 'the customer'))
      : (addressLines(address).join(' · ') || 'Ship-to address is not stored on this order.');
    $('[data-work-next-text]').textContent = nextActionText(order);
    var box = $('[data-work-verify]');
    box.textContent = '';
    var lines = (order.fulfillment && order.fulfillment.verification && order.fulfillment.verification.lines) || order.lines || [];
    (order.lines || []).forEach(function (line) {
      var verified = lines.find(function (row) { return row.variantId === line.variantId; }) || {};
      var qty = el('input', { type: 'number', min: '0', value: verified.verifiedQty != null ? String(verified.verifiedQty) : '', 'aria-label': 'Counted quantity for ' + line.sku });
      box.appendChild(el('div', { class: 'verify-row' }, [
        el('strong', { text: line.qty + ' × ' + (line.sku || line.variantId) }),
        el('span', { class: 'small', text: line.product }),
        qty,
        el('button', { type: 'button', text: verified.matched ? 'Verified' : 'Confirm count', onclick: function () {
          workPost('/fulfillment/verify', { lines: [{ variantId: line.variantId, verifiedQty: Number(qty.value) }] });
        } }),
      ]));
    });
    var progress = order.fulfillment && order.fulfillment.verification;
    $('[data-work-progress]').textContent = progress
      ? ('Verified ' + progress.verified + ' of ' + progress.total + (progress.complete ? ' · ready to pack' : ' · count and confirm each line'))
      : '';
    var audit = $('[data-work-audit]');
    audit.textContent = '';
    ((order.fulfillment && order.fulfillment.auditLog) || []).slice().reverse().forEach(function (row) {
      audit.appendChild(el('li', { text: auditText(row) }));
    });
    markNextButtons(order);
    applyRole();
    fillWorkScale(order, []);
    api('/api/admin/package-presets').then(function (json) {
      var select = $('[data-work-preset]');
      select.textContent = '';
      (json.presets || []).forEach(function (preset) {
        select.appendChild(el('option', { value: preset.id, text: preset.label }));
      });
      fillWorkScale(order, json.presets || []);
    }).catch(function () {});
  }

  function openWork(order) {
    if (!order || !order.id) return;
    var firstOpen = state.workId !== order.id || $('[data-work-panel]').hidden;
    state.workId = order.id;
    workError('');
    var preview = $('[data-slip-preview]');
    if (preview) preview.hidden = true;
    clearSlipPrintMode();
    closeLabelPreview();
    api('/api/admin/orders/' + encodeURIComponent(order.id)).then(function (full) {
      renderWork(full);
      if (firstOpen) focusPanel($('[data-work-panel]'));
    }).catch(function (error) { workError(error.message); });
  }

  $('[data-work-close]').addEventListener('click', function () {
    $('[data-work-panel]').hidden = true;
    shippingPanel().hidden = true;
    if ($('[data-slip-preview]')) $('[data-slip-preview]').hidden = true;
    clearSlipPrintMode();
    closeLabelPreview();
    state.workId = null;
    setWorkOpen(false);
  });
  $('[data-work-start]').addEventListener('click', function () { workPost('/fulfillment/transition', { status: 'picking' }); });
  $('[data-work-pack]').addEventListener('click', function () { workPost('/fulfillment/transition', { status: 'packed' }); });
  $('[data-work-label-created]').addEventListener('click', function () { workPost('/fulfillment/transition', { status: 'label_created' }); });
  $('[data-work-transit]').addEventListener('click', function () { workPost('/fulfillment/transition', { status: 'in_transit' }); });
  $('[data-work-delivered]').addEventListener('click', function () { workPost('/fulfillment/transition', { status: 'delivered' }); });
  $('[data-work-exception]').addEventListener('click', function () {
    var note = window.prompt('Exception reason:');
    if (note) workPost('/fulfillment/transition', { status: 'exception', note: note });
  });
  $('[data-work-override]').addEventListener('click', function () {
    var reason = window.prompt('Why override SKU verification?');
    if (reason) workPost('/fulfillment/override-verify', { reason: reason });
  });
  $('[data-work-slip]').addEventListener('click', function () {
    printPackingSlip(state.workId);
  });
  $('[data-work-preset]').addEventListener('change', function (event) {
    api('/api/admin/package-presets').then(function (json) {
      var preset = (json.presets || []).find(function (item) { return item.id === event.target.value; });
      if (!preset) return;
      $('[data-work-scale-unit]').value = 'oz';
      $('[data-work-oz]').value = preset.weight || '';
      $('[data-work-lb]').value = '';
      $('[data-work-g]').value = '';
    }).catch(function (error) { workError(error.message); });
  });
  $('[data-work-save-package]').addEventListener('click', function () {
    var unit = $('[data-work-scale-unit]').value;
    var scale = unit === 'g' ? { unit: 'g', grams: $('[data-work-g]').value }
      : unit === 'lb_oz' ? { unit: 'lb_oz', lb: $('[data-work-lb]').value || 0, oz: $('[data-work-oz]').value || 0 }
        : { unit: 'oz', weight: $('[data-work-oz]').value };
    workPost('/fulfillment/package', { presetId: $('[data-work-preset]').value, scale: scale });
  });
  $('[data-work-postage]').addEventListener('click', function () {
    openPostageFor(state.workId);
  });
  $('[data-work-picked-up]').addEventListener('click', function () {
    workPost('/fulfillment/transition', { status: 'picked_up' });
  });
  $('[data-work-print-label]').addEventListener('click', function () {
    printNativeLabel(state.workId).catch(function (error) { workError(error.message); });
  });
  $('[data-work-reprint]').addEventListener('click', function () {
    printNativeLabel(state.workId).catch(function (error) { workError(error.message); });
  });
  $('[data-work-handoff]').addEventListener('click', function () {
    workPost('/fulfillment/handoff', {
      method: $('[data-work-handoff-method]').value,
      acceptanceNote: $('[data-work-handoff-note]').value,
    });
  });
  $('[data-work-note]').addEventListener('click', function () {
    workPost('/fulfillment/note', { note: $('[data-work-handoff-note]').value });
  });

  // ---- catalog ----
  var catalogState = { items: [], filter: 'all', editingId: null };

  function catalogField(form, name) { return form.querySelector('[name="' + name + '"]'); }
  function moneyDollars(cents) { return (Number(cents) / 100).toFixed(2); }
  function slugify(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  }
  function catalogFilterMatch(item) {
    if (catalogState.filter === 'archived') return Boolean(item.archived);
    if (item.archived) return false;
    if (catalogState.filter === 'internal') return item.visible !== true;
    if (catalogState.filter === 'live') return item.visible === true;
    return true;
  }
  function catalogStatus(item) {
    if (item.archived) return { className: 'archived', text: 'Archived' };
    if (item.visible) return { className: 'live', text: 'Live on shop' };
    return { className: 'internal', text: 'Internal only' };
  }

  function fillCatalogGroups(items) {
    var list = $('[data-catalog-groups]');
    var pick = $('[data-catalog-group-pick]');
    if (!list || !pick) return;
    list.textContent = '';
    pick.textContent = '';
    pick.appendChild(el('option', { value: '', text: 'New product group' }));
    var seen = {};
    items.forEach(function (item) {
      if (seen[item.productId]) return;
      seen[item.productId] = true;
      list.appendChild(el('option', { value: item.productId }));
      pick.appendChild(el('option', { value: item.productId, text: item.productName + ' (' + item.productId + ')' }));
    });
  }

  function renderCatalog() {
    var root = $('[data-catalog-list]');
    var empty = $('[data-catalog-empty]');
    if (!root) return;
    root.textContent = '';
    var shown = catalogState.items.filter(catalogFilterMatch);
    empty.hidden = shown.length > 0;
    shown.forEach(function (item) {
      var status = catalogStatus(item);
      var img = el('img', { alt: '' });
      if (item.image) img.src = item.image.indexOf('http') === 0 ? item.image : (apiBase() + item.image);
      var pills = el('div', { class: 'catalog-pills' }, [
        el('span', { class: 'pill ' + status.className, text: status.text }),
        item.limitedRun ? el('span', { class: 'pill limited', text: item.badgeText || 'Limited Run' }) : null,
      ]);
      var publishLabel = item.visible ? 'Hide (Internal)' : 'Publish to shop';
      root.appendChild(el('article', { class: 'catalog-card' }, [
        img,
        el('div', {}, [
          el('h2', { text: item.productName + ' — ' + item.name }),
          pills,
          el('p', { class: 'catalog-meta', text: item.id + ' · ' + money(item.priceCents) + ' · ' + item.weightOz + ' oz' }),
          el('p', { class: 'catalog-meta', text: 'Stock home ' + item.homeStock + ' / cafe ' + item.cafeStock }),
          el('div', { class: 'actions' }, [
            el('button', { type: 'button', text: 'Edit', onclick: function () { openCatalogForm(item); } }),
            item.archived ? null : el('button', {
              type: 'button',
              class: 'ghost',
              text: publishLabel,
              onclick: function () { toggleCatalogVisible(item); },
            }),
          ]),
        ]),
      ]));
    });
  }

  function loadCatalog() {
    $('[data-catalog-error]').textContent = '';
    return api('/api/admin/catalog').then(function (json) {
      catalogState.items = json.items || [];
      fillCatalogGroups(catalogState.items);
      renderCatalog();
    }).catch(function (error) { $('[data-catalog-error]').textContent = error.message; });
  }

  function toggleCatalogVisible(item) {
    var next = !item.visible;
    var prompt = next
      ? 'Publish ' + item.productName + ' — ' + item.name + ' to the public shop?'
      : 'Hide ' + item.productName + ' — ' + item.name + ' from the shop (Internal only)?';
    if (!window.confirm(prompt)) return;
    api('/api/admin/catalog/' + encodeURIComponent(item.id), { method: 'PATCH', body: { visible: next } })
      .then(loadCatalog)
      .catch(function (error) { $('[data-catalog-error]').textContent = error.message; });
  }

  function openCatalogForm(item) {
    var form = $('[data-catalog-form]');
    form.hidden = false;
    catalogState.editingId = item ? item.id : null;
    $('[data-catalog-form-title]').textContent = item ? 'Edit item' : 'Add item';
    $('[data-catalog-internal-note]').hidden = Boolean(item);
    $('[data-catalog-visible-row]').hidden = !item;
    $('[data-catalog-archived-row]').hidden = !item;
    catalogField(form, 'productName').value = item ? item.productName : '';
    catalogField(form, 'productId').value = item ? item.productId : '';
    catalogField(form, 'name').value = item ? item.name : '';
    catalogField(form, 'id').value = item ? item.id : '';
    catalogField(form, 'id').readOnly = Boolean(item);
    catalogField(form, 'price').value = item ? moneyDollars(item.priceCents) : '';
    catalogField(form, 'weightOz').value = item ? String(item.weightOz) : '1.5';
    catalogField(form, 'royalty').value = item ? String(Math.round((item.royaltyRate || 0.08) * 1000) / 10) : '8';
    catalogField(form, 'sortOrder').value = item ? String(item.sortOrder) : '100';
    catalogField(form, 'limitedRun').checked = Boolean(item && item.limitedRun);
    catalogField(form, 'badgeText').value = item ? (item.badgeText || '') : '';
    catalogField(form, 'summary').value = item ? (item.summary || '') : '';
    catalogField(form, 'description').value = item ? (item.description || '') : '';
    catalogField(form, 'homeStock').value = item ? String(item.homeStock || 0) : '0';
    catalogField(form, 'cafeStock').value = item ? String(item.cafeStock || 0) : '0';
    catalogField(form, 'homeStock').disabled = Boolean(item);
    catalogField(form, 'cafeStock').disabled = Boolean(item);
    catalogField(form, 'visible').checked = Boolean(item && item.visible);
    catalogField(form, 'archived').checked = Boolean(item && item.archived);
    catalogField(form, 'photo').value = '';
    var preview = $('[data-catalog-preview]');
    if (item && item.image) {
      preview.hidden = false;
      preview.src = item.image.indexOf('http') === 0 ? item.image : (apiBase() + item.image);
    } else {
      preview.hidden = true;
      preview.removeAttribute('src');
    }
    Array.prototype.forEach.call(form.querySelectorAll('[data-size]'), function (box) { box.checked = false; });
    $('[data-catalog-form-error]').textContent = '';
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function selectedSizes(form) {
    return Array.prototype.map.call(form.querySelectorAll('[data-size]:checked'), function (box) {
      return box.getAttribute('data-size');
    });
  }

  function catalogPayloadFromForm(form) {
    var price = Math.round(Number(catalogField(form, 'price').value) * 100);
    var royalty = Number(catalogField(form, 'royalty').value);
    return {
      productName: catalogField(form, 'productName').value.trim(),
      productId: catalogField(form, 'productId').value.trim(),
      name: catalogField(form, 'name').value.trim() || 'Standard',
      id: catalogField(form, 'id').value.trim(),
      priceCents: price,
      weightOz: Number(catalogField(form, 'weightOz').value),
      royaltyRate: Number.isFinite(royalty) ? royalty / 100 : 0.08,
      sortOrder: Number(catalogField(form, 'sortOrder').value) || 100,
      limitedRun: catalogField(form, 'limitedRun').checked,
      badgeText: catalogField(form, 'badgeText').value.trim(),
      summary: catalogField(form, 'summary').value.trim(),
      description: catalogField(form, 'description').value.trim(),
      homeStock: Number(catalogField(form, 'homeStock').value) || 0,
      cafeStock: Number(catalogField(form, 'cafeStock').value) || 0,
      visible: catalogField(form, 'visible').checked,
      archived: catalogField(form, 'archived').checked,
    };
  }

  function uploadCatalogPhoto(id, file) {
    if (!file) return Promise.resolve(null);
    var form = new FormData();
    form.append('image', file);
    return api('/api/admin/catalog/' + encodeURIComponent(id) + '/image', { method: 'POST', form: form });
  }

  if ($('[data-catalog-filters]')) {
    Array.prototype.forEach.call(document.querySelectorAll('[data-catalog-filter]'), function (button) {
      button.addEventListener('click', function () {
        catalogState.filter = button.getAttribute('data-catalog-filter');
        Array.prototype.forEach.call(document.querySelectorAll('[data-catalog-filter]'), function (other) {
          other.classList.toggle('on', other === button);
        });
        renderCatalog();
      });
    });
  }
  if ($('[data-catalog-add]')) $('[data-catalog-add]').addEventListener('click', function () { openCatalogForm(null); });
  if ($('[data-catalog-refresh]')) $('[data-catalog-refresh]').addEventListener('click', loadCatalog);
  if ($('[data-catalog-cancel]')) $('[data-catalog-cancel]').addEventListener('click', function () { $('[data-catalog-form]').hidden = true; });
  if ($('[data-catalog-group-pick]')) {
    $('[data-catalog-group-pick]').addEventListener('change', function () {
      var form = $('[data-catalog-form]');
      var id = this.value;
      if (!id) return;
      var match = catalogState.items.find(function (item) { return item.productId === id; });
      catalogField(form, 'productId').value = id;
      if (match) catalogField(form, 'productName').value = match.productName;
      if (!catalogField(form, 'id').value) {
        catalogField(form, 'id').value = slugify(id + '-' + (catalogField(form, 'name').value || 'standard'));
      }
    });
  }
  if ($('[data-catalog-form]')) {
    var catalogForm = $('[data-catalog-form]');
    catalogField(catalogForm, 'productName').addEventListener('input', function () {
      if (catalogState.editingId) return;
      if (!catalogField(catalogForm, 'productId').value) {
        catalogField(catalogForm, 'productId').value = slugify(catalogField(catalogForm, 'productName').value);
      }
    });
    catalogField(catalogForm, 'name').addEventListener('input', function () {
      if (catalogState.editingId) return;
      catalogField(catalogForm, 'id').value = slugify(
        (catalogField(catalogForm, 'productId').value || catalogField(catalogForm, 'productName').value)
        + '-' + (catalogField(catalogForm, 'name').value || 'standard')
      );
    });
    catalogField(catalogForm, 'photo').addEventListener('change', function () {
      var photo = catalogField(catalogForm, 'photo');
      var file = photo.files && photo.files[0];
      var preview = $('[data-catalog-preview]');
      if (!file) return;
      preview.hidden = false;
      preview.src = URL.createObjectURL(file);
    });
    catalogForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var form = event.target;
      var errorNode = $('[data-catalog-form-error]');
      errorNode.textContent = '';
      var payload = catalogPayloadFromForm(form);
      var photoInput = catalogField(form, 'photo');
      var photo = photoInput.files && photoInput.files[0];
      var work;
      if (catalogState.editingId) {
        work = api('/api/admin/catalog/' + encodeURIComponent(catalogState.editingId), {
          method: 'PATCH',
          body: {
            productName: payload.productName,
            productId: payload.productId,
            name: payload.name,
            priceCents: payload.priceCents,
            weightOz: payload.weightOz,
            royaltyRate: payload.royaltyRate,
            sortOrder: payload.sortOrder,
            limitedRun: payload.limitedRun,
            badgeText: payload.badgeText,
            summary: payload.summary,
            description: payload.description,
            visible: payload.visible,
            archived: payload.archived,
          },
        }).then(function () { return uploadCatalogPhoto(catalogState.editingId, photo); });
      } else {
        var sizes = selectedSizes(form);
        var body = payload;
        if (sizes.length) {
          body = {
            productId: payload.productId,
            productName: payload.productName,
            priceCents: payload.priceCents,
            weightOz: payload.weightOz,
            royaltyRate: payload.royaltyRate,
            sortOrder: payload.sortOrder,
            limitedRun: payload.limitedRun,
            badgeText: payload.badgeText,
            summary: payload.summary,
            description: payload.description,
            variants: sizes.map(function (size) {
              var label = size === '2xl' ? '2XL' : size.toUpperCase();
              return {
                id: slugify(payload.productId + '-' + size),
                name: label,
                homeStock: payload.homeStock,
                cafeStock: payload.cafeStock,
              };
            }),
          };
        } else if (!body.id) {
          body.id = slugify((payload.productId || payload.productName) + '-' + (payload.name || 'standard'));
        }
        work = api('/api/admin/catalog', { method: 'POST', body: body }).then(function (json) {
          var created = json.created || [];
          if (!photo || !created.length) return json;
          return created.reduce(function (chain, sku) {
            return chain.then(function () { return uploadCatalogPhoto(sku.id, photo); });
          }, Promise.resolve());
        });
      }
      work.then(function () {
        form.hidden = true;
        return loadCatalog();
      }).catch(function (error) { errorNode.textContent = error.message; });
    });
  }

  if (token()) signedIn(); else signOut();
})();
