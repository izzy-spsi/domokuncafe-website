const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Inventory } = require('../inventory');
const { NotifyList } = require('../notify');
const { createApp } = require('../server');

const TOKEN = 'test-admin-token-0123456789abcdef';
const ADMIN_PASSWORD = 'admin-pass-1';
const STAFF_PASSWORD = 'staff-pass-1';

function stores() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domo-shop-staff-'));
  return {
    inventory: new Inventory(path.join(dir, 'inventory.json')),
    notify: new NotifyList(path.join(dir, 'notify.json')),
  };
}

function call(server, method, urlPath, body, token, extraHeaders) {
  const payload = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const headers = Object.assign({
      'Content-Type': 'application/json',
      'Content-Length': payload ? Buffer.byteLength(payload) : 0,
    }, extraHeaders || {});
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (error) { json = null; }
        resolve({ status: res.statusCode, json, headers: res.headers, raw });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function cookiePair(setCookie) {
  const header = Array.isArray(setCookie) ? setCookie[0] : String(setCookie || '');
  return header.split(';')[0];
}

async function login(server, email, password) {
  return call(server, 'POST', '/api/admin/login', { email, password });
}

test('email login, cookie, logout, and the admin token still opens orders', async () => {
  const s = stores();
  const { app, staff } = createApp({ inventory: s.inventory, notify: s.notify, stripe: null, adminToken: TOKEN, serveStatic: false });
  const server = await listen(app);
  try {
    const created = await call(server, 'POST', '/api/admin/users', {
      name: 'Izzy Admin',
      email: 'Admin@Example.com',
      role: 'admin',
      password: ADMIN_PASSWORD,
    }, TOKEN);
    assert.equal(created.status, 201);
    assert.equal(created.json.role, 'admin');
    assert.equal(created.json.email, 'admin@example.com');
    assert.equal(created.json.passwordHash, undefined);
    assert.equal(JSON.stringify(created.json).includes(ADMIN_PASSWORD), false);

    const bad = await login(server, 'admin@example.com', 'nope-nope-nope');
    assert.equal(bad.status, 401);
    assert.equal(JSON.stringify(bad.json).includes('nope-nope-nope'), false);

    const session = await login(server, 'admin@example.com', ADMIN_PASSWORD);
    assert.equal(session.status, 200);
    assert.equal(typeof session.json.token, 'string');
    assert.notEqual(session.json.token, ADMIN_PASSWORD);
    assert.equal(session.json.user.bootstrap, undefined);
    const setCookie = Array.isArray(session.headers['set-cookie']) ? session.headers['set-cookie'].join(';') : String(session.headers['set-cookie']);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.equal(setCookie.includes(ADMIN_PASSWORD), false);

    const me = await call(server, 'GET', '/api/admin/me', null, session.json.token);
    assert.equal(me.json.email, 'admin@example.com');
    assert.equal(me.json.role, 'admin');

    const viaCookie = await call(server, 'GET', '/api/admin/orders', null, null, { Cookie: cookiePair(session.headers['set-cookie']) });
    assert.equal(viaCookie.status, 200);

    const stillToken = await call(server, 'GET', '/api/admin/orders', null, TOKEN);
    assert.equal(stillToken.status, 200);
    assert.equal(stillToken.json.orders.length, 0);

    const file = fs.readFileSync(staff.filePath, 'utf8');
    assert.equal(file.includes(ADMIN_PASSWORD), false);
    assert.equal(file.includes('scrypt$'), true);
    assert.equal(file.includes(session.json.token), false);

    const out = await call(server, 'POST', '/api/admin/logout', null, session.json.token);
    assert.equal(out.status, 200);
    assert.equal((await call(server, 'GET', '/api/admin/me', null, session.json.token)).status, 401);
    assert.equal((await call(server, 'GET', '/api/admin/orders', null, TOKEN)).status, 200);
  } finally {
    server.close();
  }
});

test('staff can count stock but cannot manage users', async () => {
  const s = stores();
  const { app } = createApp({ inventory: s.inventory, notify: s.notify, stripe: null, adminToken: TOKEN, serveStatic: false });
  const server = await listen(app);
  try {
    await call(server, 'POST', '/api/admin/users', {
      name: 'Ada Admin', email: 'ada@example.com', role: 'admin', password: ADMIN_PASSWORD,
    }, TOKEN);
    const staffUser = await call(server, 'POST', '/api/admin/users', {
      name: 'Sam Staff', email: 'sam@example.com', role: 'staff', password: STAFF_PASSWORD, active: true,
    }, TOKEN);
    assert.equal(staffUser.status, 201);
    const session = await login(server, 'sam@example.com', STAFF_PASSWORD);
    const token = session.json.token;
    assert.equal((await call(server, 'GET', '/api/admin/inventory', null, token)).status, 200);
    assert.equal((await call(server, 'GET', '/api/admin/users', null, token)).status, 403);
    assert.equal((await call(server, 'POST', '/api/admin/users', {
      name: 'Other', email: 'other@example.com', role: 'staff', password: STAFF_PASSWORD,
    }, token)).status, 403);
    assert.equal((await call(server, 'DELETE', '/api/admin/users/' + staffUser.json.id, null, token)).status, 403);
    const me = await call(server, 'GET', '/api/admin/me', null, token);
    assert.equal(me.json.role, 'staff');
    assert.equal(me.json.name, 'Sam Staff');
  } finally {
    server.close();
  }
});

test('users can be listed, edited, and a duplicate email is refused', async () => {
  const s = stores();
  const { app } = createApp({ inventory: s.inventory, notify: s.notify, stripe: null, adminToken: TOKEN, serveStatic: false });
  const server = await listen(app);
  try {
    const admin = await call(server, 'POST', '/api/admin/users', {
      name: 'Ada Admin', email: 'ada@example.com', role: 'admin', password: ADMIN_PASSWORD,
    }, TOKEN);
    const session = await login(server, 'ada@example.com', ADMIN_PASSWORD);
    const token = session.json.token;
    const made = await call(server, 'POST', '/api/admin/users', {
      name: 'Sam Staff', email: 'sam@example.com', role: 'staff', password: STAFF_PASSWORD,
    }, token);
    assert.equal((await call(server, 'POST', '/api/admin/users', {
      name: 'Sam Again', email: 'SAM@example.com', role: 'staff', password: STAFF_PASSWORD,
    }, token)).status, 409);
    assert.equal((await call(server, 'POST', '/api/admin/users', {
      name: 'Short', email: 'short@example.com', role: 'staff', password: 'short',
    }, token)).status, 400);

    const edited = await call(server, 'PATCH', '/api/admin/users/' + made.json.id, {
      name: 'Sam Packer', role: 'staff', active: false,
    }, token);
    assert.equal(edited.status, 200);
    assert.equal(edited.json.name, 'Sam Packer');
    assert.equal(edited.json.active, false);
    assert.equal(edited.json.passwordHash, undefined);
    assert.equal((await login(server, 'sam@example.com', STAFF_PASSWORD)).status, 401);

    const list = await call(server, 'GET', '/api/admin/users', null, token);
    assert.equal(list.json.users.length, 2);
    assert.equal(JSON.stringify(list.json).includes('passwordHash'), false);
    assert.equal(JSON.stringify(list.json).includes(STAFF_PASSWORD), false);
    assert.equal(list.json.users.find((user) => user.id === admin.json.id).role, 'admin');

    const back = await call(server, 'PATCH', '/api/admin/users/' + made.json.id, { active: true }, token);
    assert.equal(back.json.active, true);
    assert.equal((await login(server, 'sam@example.com', STAFF_PASSWORD)).status, 200);
  } finally {
    server.close();
  }
});

test('the last admin cannot be deleted, demoted, or turned off', async () => {
  const s = stores();
  const { app } = createApp({ inventory: s.inventory, notify: s.notify, stripe: null, adminToken: TOKEN, serveStatic: false });
  const server = await listen(app);
  try {
    const only = await call(server, 'POST', '/api/admin/users', {
      name: 'Ada Admin', email: 'ada@example.com', role: 'admin', password: ADMIN_PASSWORD,
    }, TOKEN);
    const id = only.json.id;
    assert.equal((await call(server, 'DELETE', '/api/admin/users/' + id, null, TOKEN)).status, 409);
    assert.equal((await call(server, 'PATCH', '/api/admin/users/' + id, { role: 'staff' }, TOKEN)).status, 409);
    assert.equal((await call(server, 'PATCH', '/api/admin/users/' + id, { active: false }, TOKEN)).status, 409);
    const still = await call(server, 'GET', '/api/admin/users', null, TOKEN);
    assert.equal(still.json.users.length, 1);
    assert.equal(still.json.users[0].role, 'admin');
    assert.equal(still.json.users[0].active, true);

    const second = await call(server, 'POST', '/api/admin/users', {
      name: 'Bo Admin', email: 'bo@example.com', role: 'admin', password: ADMIN_PASSWORD,
    }, TOKEN);
    assert.equal((await call(server, 'DELETE', '/api/admin/users/' + id, null, TOKEN)).status, 200);
    const left = await call(server, 'GET', '/api/admin/users', null, TOKEN);
    assert.equal(left.json.users.length, 1);
    assert.equal(left.json.users[0].id, second.json.id);
    assert.equal((await call(server, 'PATCH', '/api/admin/users/' + second.json.id, { role: 'staff' }, TOKEN)).status, 409);
  } finally {
    server.close();
  }
});

test('an admin can set a password, and a user can change their own', async () => {
  const s = stores();
  const { app } = createApp({ inventory: s.inventory, notify: s.notify, stripe: null, adminToken: TOKEN, serveStatic: false });
  const server = await listen(app);
  try {
    await call(server, 'POST', '/api/admin/users', {
      name: 'Ada Admin', email: 'ada@example.com', role: 'admin', password: ADMIN_PASSWORD,
    }, TOKEN);
    const staffUser = await call(server, 'POST', '/api/admin/users', {
      name: 'Sam Staff', email: 'sam@example.com', role: 'staff', password: STAFF_PASSWORD,
    }, TOKEN);
    const staffSession = await login(server, 'sam@example.com', STAFF_PASSWORD);
    const reset = await call(server, 'PATCH', '/api/admin/users/' + staffUser.json.id, { password: 'temp-pass-99' }, TOKEN);
    assert.equal(reset.status, 200);
    assert.equal(JSON.stringify(reset.json).includes('temp-pass-99'), false);
    assert.equal((await call(server, 'GET', '/api/admin/me', null, staffSession.json.token)).status, 401);
    assert.equal((await login(server, 'sam@example.com', STAFF_PASSWORD)).status, 401);
    const next = await login(server, 'sam@example.com', 'temp-pass-99');
    assert.equal(next.status, 200);

    assert.equal((await call(server, 'POST', '/api/admin/me/password', {
      currentPassword: 'wrong-pass-1', newPassword: 'next-pass-22',
    }, next.json.token)).status, 400);
    const changed = await call(server, 'POST', '/api/admin/me/password', {
      currentPassword: 'temp-pass-99', newPassword: 'next-pass-22',
    }, next.json.token);
    assert.equal(changed.status, 200);
    assert.equal((await call(server, 'GET', '/api/admin/me', null, next.json.token)).status, 200);
    assert.equal((await login(server, 'sam@example.com', 'temp-pass-99')).status, 401);
    assert.equal((await login(server, 'sam@example.com', 'next-pass-22')).status, 200);

    const tokenMe = await call(server, 'POST', '/api/admin/me/password', {
      currentPassword: ADMIN_PASSWORD, newPassword: 'next-pass-22',
    }, TOKEN);
    assert.equal(tokenMe.status, 400);
  } finally {
    server.close();
  }
});

test('a session expires, and repeated bad passwords are throttled', async () => {
  const s = stores();
  const { app, staff } = createApp({
    inventory: s.inventory,
    notify: s.notify,
    stripe: null,
    adminToken: TOKEN,
    serveStatic: false,
    staffOptions: { maxLoginFailures: 2 },
  });
  const server = await listen(app);
  try {
    await call(server, 'POST', '/api/admin/users', {
      name: 'Ada Admin', email: 'ada@example.com', role: 'admin', password: ADMIN_PASSWORD,
    }, TOKEN);
    const session = await login(server, 'ada@example.com', ADMIN_PASSWORD);
    const data = staff.read();
    data.sessions.forEach((row) => { row.expiresAt = Date.now() - 1000; });
    staff.write(data);
    assert.equal((await call(server, 'GET', '/api/admin/me', null, session.json.token)).status, 401);

    assert.equal((await login(server, 'ada@example.com', 'nope-nope-nope')).status, 401);
    assert.equal((await login(server, 'ada@example.com', 'nope-nope-nope')).status, 401);
    const limited = await login(server, 'ada@example.com', ADMIN_PASSWORD);
    assert.equal(limited.status, 429);
    assert.equal(JSON.stringify(limited.json).includes(ADMIN_PASSWORD), false);
  } finally {
    server.close();
  }
});

test('password login works with no admin token once a user exists', async () => {
  const s = stores();
  const off = createApp({ inventory: s.inventory, notify: s.notify, stripe: null, adminToken: '', serveStatic: false });
  const closed = await listen(off.app);
  try {
    assert.equal((await call(closed, 'POST', '/api/admin/login', { email: 'ada@example.com', password: ADMIN_PASSWORD })).status, 503);
    assert.equal((await call(closed, 'GET', '/api/health')).json.admin, false);
  } finally {
    closed.close();
  }

  const { app, staff } = createApp({ inventory: s.inventory, notify: s.notify, stripe: null, adminToken: '', serveStatic: false });
  await staff.createUser({ name: 'Ada Admin', email: 'ada@example.com', role: 'admin', password: ADMIN_PASSWORD });
  const server = await listen(app);
  try {
    assert.equal((await call(server, 'GET', '/api/health')).json.admin, true);
    assert.equal((await call(server, 'GET', '/api/admin/orders')).status, 401);
    const session = await login(server, 'ada@example.com', ADMIN_PASSWORD);
    assert.equal(session.status, 200);
    assert.equal((await call(server, 'GET', '/api/admin/orders', null, session.json.token)).status, 200);
    assert.equal((await call(server, 'GET', '/api/admin/orders', null, TOKEN)).status, 401);
  } finally {
    server.close();
  }
});
