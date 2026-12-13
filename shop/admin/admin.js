/* Staff merch admin. Talks to shop-server /api/admin/* with a session token
 * (or the break-glass admin token). Customer and staff fields are only ever
 * inserted with textContent (never innerHTML). */
(function () {
  'use strict';

  var TOKEN_KEY = 'domoShopAdminToken';
  var state = { orders: [], filter: 'open', me: null, users: [] };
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
    var existing = token();
    sessionStorage.removeItem(TOKEN_KEY);
    state.me = null;
    if (existing) {
      fetch(apiBase() + '/api/admin/logout', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + existing },
      }).catch(function () {});
    }
    $('[data-app]').hidden = true;
    $('[data-login]').hidden = false;
    $('[data-logout]').hidden = true;
    $('[data-who]').hidden = true;
  }

  function applyMe(me) {
    state.me = me;
    var who = $('[data-who]');
    who.hidden = false;
    who.textContent = me.bootstrap ? 'Admin token' : (me.name + ' · ' + (me.role === 'admin' ? 'Admin' : 'Staff'));
    $('[data-tab="users"]').hidden = me.role !== 'admin';
    $('[data-account-bootstrap]').hidden = !me.bootstrap;
    $('[data-password-form]').hidden = !!me.bootstrap;
    if (me.role !== 'admin' && !$('[data-panel="users"]').hidden) showTab('orders');
  }

  function signedIn() {
    return api('/api/admin/me').then(function (me) {
      applyMe(me);
      $('[data-login]').hidden = true;
      $('[data-app]').hidden = false;
      $('[data-logout]').hidden = false;
      return loadOrders();
    });
  }

  document.addEventListener('click', function (event) {
    var button = event.target.closest ? event.target.closest('[data-toggle-secret]') : null;
    if (!button) return;
    var input = button.parentNode.querySelector('input');
    if (!input) return;
    var show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.textContent = show ? 'Hide' : 'Show';
    button.setAttribute('aria-pressed', show ? 'true' : 'false');
  });

  function resetSecret(input) {
    if (!input) return;
    input.type = 'password';
    var button = input.parentNode.querySelector('[data-toggle-secret]');
    if (button) {
      button.textContent = 'Show';
      button.setAttribute('aria-pressed', 'false');
    }
  }

  $('[data-login-form]').addEventListener('submit', function (event) {
    event.preventDefault();
    var form = event.target;
    var button = form.querySelector('button[type="submit"]');
    $('[data-login-error]').textContent = '';
    button.disabled = true;
    fetch(apiBase() + '/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: form.email.value.trim(), password: form.password.value }),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (!res.ok || !json.token) throw new Error(json.error || 'Sign-in failed.');
        sessionStorage.setItem(TOKEN_KEY, json.token);
        form.password.value = '';
        resetSecret(form.password);
        return signedIn();
      });
    }).catch(function (error) {
      sessionStorage.removeItem(TOKEN_KEY);
      $('[data-login-error]').textContent = error.message;
    }).then(function () { button.disabled = false; });
  });

  $('[data-show-token]').addEventListener('click', function () {
    var form = $('[data-token-form]');
    form.hidden = !form.hidden;
  });

  $('[data-token-form]').addEventListener('submit', function (event) {
    event.preventDefault();
    var form = event.target;
    sessionStorage.setItem(TOKEN_KEY, form.token.value.trim());
    $('[data-login-error]').textContent = '';
    signedIn().then(function () {
      form.token.value = '';
      resetSecret(form.token);
    }).catch(function (error) {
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
  function showTab(name) {
    document.querySelectorAll('[data-tab]').forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-tab') === name);
    });
    document.querySelectorAll('[data-panel]').forEach(function (p) {
      p.hidden = p.getAttribute('data-panel') !== name;
    });
    if (name === 'stock') loadStock();
    if (name === 'users') loadUsers();
  }

  Array.prototype.forEach.call(document.querySelectorAll('[data-tab]'), function (button) {
    button.addEventListener('click', function () {
      showTab(button.getAttribute('data-tab'));
    });
  });

  // ---- orders ----
  function loadOrders() {
    return api('/api/admin/orders').then(function (json) {
      state.orders = json.orders || [];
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

  function renderOrders() {
    var body = $('[data-orders]');
    body.textContent = '';
    var list = visible();
    $('[data-orders-empty]').hidden = list.length > 0;
    list.forEach(function (order) {
      var items = order.lines.map(function (l) { return l.qty + ' × ' + l.product.split(' — ').pop(); }).join(', ');
      var tracking = order.trackingNumber ? el('div', { class: 'small', text: 'Tracking ' + order.trackingNumber }) : null;
      body.appendChild(el('tr', {}, [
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
  }

  $('[data-filter]').addEventListener('change', function (event) { state.filter = event.target.value; renderOrders(); });
  $('[data-refresh]').addEventListener('click', loadOrders);
  $('[data-print-paid]').addEventListener('click', function () {
    var paid = state.orders.filter(function (o) { return o.fulfillmentStatus === 'paid'; });
    if (!paid.length) return alert('No paid orders waiting.');
    printSlips(paid);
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
          el('div', { text: 'Domo Cafe, 8340 La Palma Ave Ste R' }), el('div', { text: 'Buena Park, CA 90620' }),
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

  function printSlips(orders) {
    var box = $('[data-slips]');
    box.textContent = '';
    orders.forEach(function (o) { box.appendChild(slip(o)); });
    document.body.classList.add('printing');
    var done = function () { document.body.classList.remove('printing'); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    window.print();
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

  // ---- users (admins) and own password ----
  function resetUserForm() {
    var form = $('[data-user-form]');
    form.reset();
    form.id.value = '';
    form.active.checked = true;
    form.password.required = true;
    form.password.minLength = 10;
    resetSecret(form.password);
    $('[data-user-form-title]').textContent = 'Add a user';
    $('[data-password-label]').textContent = 'Password';
    $('[data-password-hint]').textContent = 'At least 10 characters. Use Show so you can read it to them.';
    $('[data-user-save]').textContent = 'Add user';
    $('[data-user-cancel]').hidden = true;
    $('[data-user-delete]').hidden = true;
    $('[data-user-error]').textContent = '';
  }

  function loadUsers() {
    if (!state.me || state.me.role !== 'admin') return;
    api('/api/admin/users').then(function (json) {
      state.users = json.users || [];
      renderUsers();
    }).catch(function (error) { $('[data-user-error]').textContent = error.message; });
  }

  function renderUsers() {
    var body = $('[data-users]');
    body.textContent = '';
    $('[data-users-empty]').hidden = state.users.length > 0;
    state.users.forEach(function (user) {
      body.appendChild(el('tr', {}, [
        el('td', { 'data-label': 'Name', text: user.name }),
        el('td', { 'data-label': 'Email', text: user.email }),
        el('td', { 'data-label': 'Role', text: user.role === 'admin' ? 'Admin' : 'Staff' }),
        el('td', { 'data-label': 'Status' }, [el('span', { class: user.active ? 'pill' : 'pill off', text: user.active ? 'Active' : 'Off' })]),
        el('td', {}, [el('button', { type: 'button', class: 'ghost', text: 'Edit', onclick: function () { editUser(user); } })]),
      ]));
    });
  }

  function editUser(user) {
    var form = $('[data-user-form]');
    form.id.value = user.id;
    form.name.value = user.name;
    form.email.value = user.email;
    form.role.value = user.role;
    form.active.checked = !!user.active;
    form.password.value = '';
    form.password.required = false;
    form.password.removeAttribute('minlength');
    resetSecret(form.password);
    $('[data-user-form-title]').textContent = 'Edit user';
    $('[data-password-label]').textContent = 'New password';
    $('[data-password-hint]').textContent = 'Leave blank to keep the current password. A new password signs them out of other browsers.';
    $('[data-user-save]').textContent = 'Save';
    $('[data-user-cancel]').hidden = false;
    $('[data-user-delete]').hidden = false;
    $('[data-user-error]').textContent = '';
    form.scrollIntoView({ block: 'nearest' });
  }

  $('[data-user-cancel]').addEventListener('click', resetUserForm);

  $('[data-user-delete]').addEventListener('click', function () {
    var form = $('[data-user-form]');
    var id = form.id.value;
    if (!id) return;
    if (!confirm('Delete ' + form.name.value + '? They will be signed out.')) return;
    api('/api/admin/users/' + encodeURIComponent(id), { method: 'DELETE' }).then(function () {
      resetUserForm();
      loadUsers();
    }).catch(function (error) { $('[data-user-error]').textContent = error.message; });
  });

  $('[data-user-form]').addEventListener('submit', function (event) {
    event.preventDefault();
    var form = event.target;
    var id = form.id.value;
    var body = {
      name: form.name.value,
      email: form.email.value.trim(),
      role: form.role.value,
      active: form.active.checked,
    };
    if (form.password.value) body.password = form.password.value;
    else if (!id) {
      $('[data-user-error]').textContent = 'Enter a password of at least 10 characters.';
      return;
    }
    $('[data-user-error]').textContent = '';
    var path = id ? '/api/admin/users/' + encodeURIComponent(id) : '/api/admin/users';
    api(path, { method: id ? 'PATCH' : 'POST', body: body }).then(function () {
      resetUserForm();
      loadUsers();
    }).catch(function (error) { $('[data-user-error]').textContent = error.message; });
  });

  $('[data-password-form]').addEventListener('submit', function (event) {
    event.preventDefault();
    var form = event.target;
    var error = $('[data-password-error]');
    var ok = $('[data-password-ok]');
    error.textContent = '';
    ok.textContent = '';
    if (form.newPassword.value !== form.confirmPassword.value) {
      error.textContent = 'New password and confirmation do not match.';
      return;
    }
    api('/api/admin/me/password', { method: 'POST', body: {
      currentPassword: form.currentPassword.value,
      newPassword: form.newPassword.value,
    } }).then(function () {
      form.reset();
      resetSecret(form.currentPassword);
      resetSecret(form.newPassword);
      resetSecret(form.confirmPassword);
      ok.textContent = 'Password updated.';
    }).catch(function (err) { error.textContent = err.message; });
  });

  if (token()) {
    signedIn().catch(function (error) {
      $('[data-login-error]').textContent = error.message;
    });
  } else signOut();
})();
