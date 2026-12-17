/**
 * Shop admin accounts. Passwords and PINs are scrypt hashes only.
 * The file never contains the secret, and nothing here logs it.
 *
 * Default path is next to the inventory file (USERS_PATH, or
 * /data/users.json when INVENTORY_PATH is /data/inventory.json).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const STAFF_TTL_MS = 12 * 60 * 60 * 1000;
const ADMIN_TTL_MS = 8 * 60 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const MAX_FAILS = 5;
const SCRYPT_N = 16384;
const KEY_LEN = 32;
const ADMIN_EMAIL = /^[^\s@]+@domokuncafe\.com$/i;
const STAFF_USERNAME = /^[a-z][a-z0-9]{1,31}$/;
const PIN_RE = /^[0-9]{4,6}$/;

const DUMMY_HASH = hashSecret('not-a-real-secret');

function hashSecret(secret, salt) {
  const used = salt || crypto.randomBytes(16);
  const key = crypto.scryptSync(String(secret), used, KEY_LEN, { N: SCRYPT_N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return { salt: used.toString('hex'), hash: key.toString('hex'), n: SCRYPT_N };
}

function verifySecret(secret, record) {
  if (!record || !record.salt || !record.hash) return false;
  const salt = Buffer.from(record.salt, 'hex');
  const expected = Buffer.from(record.hash, 'hex');
  const key = crypto.scryptSync(String(secret), salt, expected.length, {
    N: record.n || SCRYPT_N,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  if (key.length !== expected.length) return false;
  return crypto.timingSafeEqual(key, expected);
}

function emptyStore() {
  return { users: [], sessions: [], ipLockouts: {}, audit: [] };
}

function publicUser(user) {
  return {
    id: user.id,
    role: user.role,
    name: user.name || '',
    email: user.email || '',
    username: user.username || '',
    disabled: Boolean(user.disabled),
    createdAt: user.createdAt || null,
  };
}

class Users {
  constructor(filePath) {
    this.filePath = filePath;
    this.queue = Promise.resolve();
  }

  lock(fn) {
    const run = this.queue.then(() => fn(), () => fn());
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!data || !Array.isArray(data.users)) return emptyStore();
      data.sessions = Array.isArray(data.sessions) ? data.sessions : [];
      data.ipLockouts = data.ipLockouts && typeof data.ipLockouts === 'object' ? data.ipLockouts : {};
      data.audit = Array.isArray(data.audit) ? data.audit : [];
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return emptyStore();
      throw error;
    }
  }

  write(data) {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.filePath + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  audit(entry) {
    return this.lock(() => {
      const data = this.read();
      data.audit.push(Object.assign({ at: Date.now() }, entry));
      if (data.audit.length > 500) data.audit = data.audit.slice(-500);
      this.write(data);
      return data.audit[data.audit.length - 1];
    });
  }

  listAudit() {
    return this.read().audit.slice().reverse();
  }

  listUsers() {
    return this.read().users.map(publicUser);
  }

  admins(data) {
    return (data || this.read()).users.filter((user) => user.role === 'admin' && !user.disabled);
  }

  findById(data, id) {
    return data.users.find((user) => user.id === id) || null;
  }

  sessionForToken(token) {
    if (!token) return null;
    const data = this.read();
    const id = crypto.createHash('sha256').update(String(token)).digest('hex');
    const now = Date.now();
    const session = data.sessions.find((row) => row && row.id === id && row.expiresAt > now);
    if (!session) return null;
    const user = this.findById(data, session.userId);
    if (!user || user.disabled) return null;
    return { session, user: publicUser(user) };
  }

  dropSessions(data, userId) {
    data.sessions = data.sessions.filter((row) => row && row.userId !== userId);
  }

  login({ role, email, username, secret, ip, now }) {
    return this.lock(() => {
      const data = this.read();
      const at = now || Date.now();
      const ipKey = String(ip || 'unknown').slice(0, 80);
      const ipRow = data.ipLockouts[ipKey] || { failedAttempts: 0, lockedUntil: 0 };
      if (ipRow.lockedUntil > at) {
        const error = new Error('Too many attempts. Try again in 15 minutes.');
        error.status = 429;
        throw error;
      }
      const wantedRole = role === 'staff' ? 'staff' : 'admin';
      let user = null;
      if (wantedRole === 'admin') {
        const normalized = String(email || '').trim().toLowerCase();
        user = data.users.find((row) => row.role === 'admin' && row.email === normalized) || null;
      } else {
        const normalized = String(username || '').trim().toLowerCase();
        user = data.users.find((row) => row.role === 'staff' && row.username === normalized) || null;
      }
      if (user && user.lockedUntil > at) {
        const error = new Error('Too many attempts. Try again in 15 minutes.');
        error.status = 429;
        throw error;
      }
      const ok = user ? verifySecret(secret, user.password) : verifySecret(secret, DUMMY_HASH);
      if (!user || !ok) {
        if (user) {
          user.failedAttempts = (user.failedAttempts || 0) + 1;
          if (user.failedAttempts >= MAX_FAILS) user.lockedUntil = at + LOCK_MS;
        }
        ipRow.failedAttempts = (ipRow.failedAttempts || 0) + 1;
        if (ipRow.failedAttempts >= MAX_FAILS) ipRow.lockedUntil = at + LOCK_MS;
        data.ipLockouts[ipKey] = ipRow;
        this.write(data);
        const error = new Error(wantedRole === 'admin' ? 'Wrong email or password.' : 'Wrong username or passcode.');
        error.status = user && user.lockedUntil > at ? 429 : 401;
        if (error.status === 429) error.message = 'Too many attempts. Try again in 15 minutes.';
        throw error;
      }
      if (user.disabled) {
        const error = new Error('This account is disabled.');
        error.status = 403;
        throw error;
      }
      user.failedAttempts = 0;
      user.lockedUntil = 0;
      ipRow.failedAttempts = 0;
      ipRow.lockedUntil = 0;
      data.ipLockouts[ipKey] = ipRow;
      const token = crypto.randomBytes(32).toString('base64url');
      const ttl = user.role === 'admin' ? ADMIN_TTL_MS : STAFF_TTL_MS;
      data.sessions.push({
        id: crypto.createHash('sha256').update(token).digest('hex'),
        userId: user.id,
        role: user.role,
        createdAt: at,
        expiresAt: at + ttl,
      });
      data.sessions = data.sessions.filter((row) => row && row.expiresAt > at).slice(-400);
      this.write(data);
      return { token, expiresAt: at + ttl, user: publicUser(user) };
    });
  }

  logout(token) {
    return this.lock(() => {
      if (!token) return;
      const data = this.read();
      const id = crypto.createHash('sha256').update(String(token)).digest('hex');
      data.sessions = data.sessions.filter((row) => row && row.id !== id);
      this.write(data);
    });
  }

  bootstrapAdmin({ email, password, name }) {
    return this.lock(() => {
      const normalized = String(email || '').trim().toLowerCase();
      const secret = String(password || '');
      if (!ADMIN_EMAIL.test(normalized)) {
        const error = new Error('Admin email must be a domokuncafe.com address.');
        error.status = 400;
        throw error;
      }
      if (secret.length < 12 || secret.length > 200) {
        const error = new Error('Password must be 12 to 200 characters.');
        error.status = 400;
        throw error;
      }
      const data = this.read();
      const existing = data.users.find((row) => row.role === 'admin' && row.email === normalized);
      const others = data.users.filter((row) => row.role === 'admin' && row.email !== normalized);
      if (!existing && others.length) {
        const error = new Error('An admin already exists. Sign in to add another, or bootstrap again with that admin email to reset the password.');
        error.status = 409;
        throw error;
      }
      const passwordHash = hashSecret(secret);
      if (existing) {
        existing.password = passwordHash;
        existing.disabled = false;
        existing.failedAttempts = 0;
        existing.lockedUntil = 0;
        if (name) existing.name = String(name).trim().slice(0, 80);
        this.dropSessions(data, existing.id);
        data.audit.push({ at: Date.now(), userId: 'break-glass', role: 'admin', action: 'admin.password.reset', target: existing.id });
        this.write(data);
        return { user: publicUser(existing), reset: true };
      }
      const user = {
        id: 'usr_' + crypto.randomBytes(9).toString('hex'),
        role: 'admin',
        email: normalized,
        username: '',
        name: String(name || '').trim().slice(0, 80),
        password: passwordHash,
        disabled: false,
        failedAttempts: 0,
        lockedUntil: 0,
        createdAt: Date.now(),
      };
      data.users.push(user);
      data.audit.push({ at: Date.now(), userId: 'break-glass', role: 'admin', action: 'admin.bootstrap', target: user.id });
      this.write(data);
      return { user: publicUser(user), reset: false };
    });
  }

  addUser({ role, email, username, name, secret, actor }) {
    return this.lock(() => {
      const data = this.read();
      const display = String(name || '').trim().slice(0, 80);
      let user;
      if (role === 'admin') {
        const normalized = String(email || '').trim().toLowerCase();
        const password = String(secret || '');
        if (!ADMIN_EMAIL.test(normalized)) {
          const error = new Error('Admin email must be a domokuncafe.com address.');
          error.status = 400;
          throw error;
        }
        if (password.length < 12 || password.length > 200) {
          const error = new Error('Password must be 12 to 200 characters.');
          error.status = 400;
          throw error;
        }
        if (data.users.some((row) => row.email === normalized)) {
          const error = new Error('That email already has an account.');
          error.status = 409;
          throw error;
        }
        user = {
          id: 'usr_' + crypto.randomBytes(9).toString('hex'),
          role: 'admin',
          email: normalized,
          username: '',
          name: display,
          password: hashSecret(password),
          disabled: false,
          failedAttempts: 0,
          lockedUntil: 0,
          createdAt: Date.now(),
        };
      } else if (role === 'staff') {
        const normalized = String(username || '').trim().toLowerCase();
        const pin = String(secret || '');
        if (!display) {
          const error = new Error('Enter the staff member’s name.');
          error.status = 400;
          throw error;
        }
        if (!STAFF_USERNAME.test(normalized)) {
          const error = new Error('Username is the first initial plus last name, letters and digits only, such as jsmith.');
          error.status = 400;
          throw error;
        }
        if (!PIN_RE.test(pin)) {
          const error = new Error('Passcode must be 4 to 6 digits.');
          error.status = 400;
          throw error;
        }
        if (data.users.some((row) => row.username === normalized)) {
          const error = new Error('That username is already in use.');
          error.status = 409;
          throw error;
        }
        user = {
          id: 'usr_' + crypto.randomBytes(9).toString('hex'),
          role: 'staff',
          email: '',
          username: normalized,
          name: display,
          password: hashSecret(pin),
          disabled: false,
          failedAttempts: 0,
          lockedUntil: 0,
          createdAt: Date.now(),
        };
      } else {
        const error = new Error('Role must be admin or staff.');
        error.status = 400;
        throw error;
      }
      data.users.push(user);
      data.audit.push({
        at: Date.now(),
        userId: actor && actor.id,
        role: actor && actor.role,
        action: 'user.add',
        target: user.id,
        detail: user.role,
      });
      this.write(data);
      return publicUser(user);
    });
  }

  resetPin({ userId, pin, actor }) {
    return this.lock(() => {
      const data = this.read();
      const user = this.findById(data, userId);
      if (!user || user.role !== 'staff') {
        const error = new Error('Staff account not found.');
        error.status = 404;
        throw error;
      }
      if (!PIN_RE.test(String(pin || ''))) {
        const error = new Error('Passcode must be 4 to 6 digits.');
        error.status = 400;
        throw error;
      }
      user.password = hashSecret(String(pin));
      user.failedAttempts = 0;
      user.lockedUntil = 0;
      this.dropSessions(data, user.id);
      data.audit.push({ at: Date.now(), userId: actor && actor.id, role: actor && actor.role, action: 'staff.pin.reset', target: user.id });
      this.write(data);
      return publicUser(user);
    });
  }

  setDisabled({ userId, disabled, actor }) {
    return this.lock(() => {
      const data = this.read();
      const user = this.findById(data, userId);
      if (!user) {
        const error = new Error('Account not found.');
        error.status = 404;
        throw error;
      }
      if (user.role === 'admin' && disabled && this.admins(data).filter((row) => row.id !== user.id).length === 0) {
        const error = new Error('Keep at least one admin.');
        error.status = 400;
        throw error;
      }
      user.disabled = Boolean(disabled);
      if (user.disabled) this.dropSessions(data, user.id);
      data.audit.push({
        at: Date.now(),
        userId: actor && actor.id,
        role: actor && actor.role,
        action: user.disabled ? 'user.disable' : 'user.enable',
        target: user.id,
      });
      this.write(data);
      return publicUser(user);
    });
  }

  removeUser({ userId, actor }) {
    return this.lock(() => {
      const data = this.read();
      const user = this.findById(data, userId);
      if (!user) {
        const error = new Error('Account not found.');
        error.status = 404;
        throw error;
      }
      if (user.role === 'admin' && this.admins(data).filter((row) => row.id !== user.id).length === 0) {
        const error = new Error('Keep at least one admin.');
        error.status = 400;
        throw error;
      }
      data.users = data.users.filter((row) => row.id !== user.id);
      this.dropSessions(data, user.id);
      data.audit.push({ at: Date.now(), userId: actor && actor.id, role: actor && actor.role, action: 'user.remove', target: user.id });
      this.write(data);
      return { ok: true };
    });
  }

  changePassword({ userId, currentPassword, nextPassword }) {
    return this.lock(() => {
      const data = this.read();
      const user = this.findById(data, userId);
      if (!user || user.role !== 'admin') {
        const error = new Error('Admin account not found.');
        error.status = 404;
        throw error;
      }
      if (!verifySecret(currentPassword, user.password)) {
        const error = new Error('Current password is wrong.');
        error.status = 401;
        throw error;
      }
      const next = String(nextPassword || '');
      if (next.length < 12 || next.length > 200) {
        const error = new Error('Password must be 12 to 200 characters.');
        error.status = 400;
        throw error;
      }
      user.password = hashSecret(next);
      this.dropSessions(data, user.id);
      data.audit.push({ at: Date.now(), userId: user.id, role: 'admin', action: 'admin.password.change', target: user.id });
      this.write(data);
      return publicUser(user);
    });
  }
}

module.exports = {
  Users,
  hashSecret,
  verifySecret,
  STAFF_TTL_MS,
  ADMIN_TTL_MS,
  LOCK_MS,
  MAX_FAILS,
};
