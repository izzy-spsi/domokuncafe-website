/**
 * Staff accounts for the merch admin.
 *
 * Users and sessions live in one JSON file next to inventory (the /data volume
 * on Railway). Passwords are scrypt hashes. Session tokens are random; only
 * their SHA-256 is stored. Nothing here writes a password or a session token
 * to the log.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SESSION_MS = 12 * 60 * 60 * 1000;
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 200;
const COOKIE_NAME = 'domo_shop_session';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLES = new Set(['admin', 'staff']);

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function scryptKey(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('base64url');
  const key = await scryptKey(String(password), salt);
  return 'scrypt$' + salt + '$' + key.toString('base64url');
}

async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  if (parts[1].length < 8 || parts[1].length > 64) return false;
  let expected;
  try {
    expected = Buffer.from(parts[2], 'base64url');
  } catch (error) {
    return false;
  }
  if (expected.length !== 32) return false;
  let key;
  try {
    key = await scryptKey(String(password), parts[1]);
  } catch (error) {
    return false;
  }
  return crypto.timingSafeEqual(key, expected);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    active: user.active !== false,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function isActiveAdmin(user) {
  return Boolean(user && user.role === 'admin' && user.active !== false);
}

function assertKeepsAnAdmin(users, before, after) {
  if (!isActiveAdmin(before)) return;
  if (after && isActiveAdmin(after)) return;
  const others = users.filter((user) => user.id !== before.id && isActiveAdmin(user));
  if (others.length === 0) {
    throw fail(409, 'This is the last admin. Add another admin before deleting, demoting, or turning this one off.');
  }
}

function cleanName(value) {
  const name = String(value || '').replace(/[\r\n\t]/g, ' ').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 80) throw fail(400, 'Enter a name (80 characters or fewer).');
  return name;
}

function cleanEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 200) throw fail(400, 'Enter a valid email.');
  return email;
}

function cleanRole(value) {
  const role = String(value || '').trim();
  if (!ROLES.has(role)) throw fail(400, 'Role must be admin or staff.');
  return role;
}

function assertPassword(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw fail(400, 'Password must be 10 to 200 characters.');
  }
}

function emptyFile() {
  return { users: [], sessions: [] };
}

class StaffDirectory {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.sessionMs = options.sessionMs || SESSION_MS;
    this.maxLoginFailures = options.maxLoginFailures || 20;
    this.loginWindowMs = options.loginWindowMs || 15 * 60 * 1000;
    this.failures = new Map();
    this.dummy = null;
    this.queue = Promise.resolve();
  }

  lock(fn) {
    const run = this.queue.then(() => fn());
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!data || typeof data !== 'object') throw new Error('Staff file is not an object.');
      data.users = Array.isArray(data.users) ? data.users : [];
      data.sessions = Array.isArray(data.sessions) ? data.sessions : [];
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return emptyFile();
      throw error;
    }
  }

  write(data) {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.filePath + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  hasAnyUser() {
    return this.read().users.length > 0;
  }

  async dummyHash() {
    if (!this.dummy) this.dummy = await hashPassword(crypto.randomBytes(24).toString('hex'));
    return this.dummy;
  }

  lockedOut(email) {
    const now = Date.now();
    const stamps = (this.failures.get(email) || []).filter((at) => now - at < this.loginWindowMs);
    this.failures.set(email, stamps);
    return stamps.length >= this.maxLoginFailures;
  }

  noteFailure(email) {
    const stamps = this.failures.get(email) || [];
    stamps.push(Date.now());
    this.failures.set(email, stamps);
  }

  clearFailures(email) {
    this.failures.delete(email);
  }

  async authenticate(email, password) {
    const key = String(email || '').trim().toLowerCase();
    if (this.lockedOut(key)) throw fail(429, 'Too many sign-in attempts. Try again in a few minutes.');
    const data = this.read();
    const user = data.users.find((row) => row.email === key);
    const hash = user ? user.passwordHash : await this.dummyHash();
    const ok = await verifyPassword(password, hash);
    if (!user || !ok || user.active === false) {
      this.noteFailure(key);
      return null;
    }
    this.clearFailures(key);
    return publicUser(user);
  }

  createSession(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const now = Date.now();
    const expiresAt = now + this.sessionMs;
    return this.lock(() => {
      const data = this.read();
      const user = data.users.find((row) => row.id === userId && row.active !== false);
      if (!user) throw fail(401, 'Wrong email or password.');
      data.sessions = data.sessions.filter((session) => session && session.expiresAt > now);
      data.sessions.push({ tokenHash, userId, createdAt: now, expiresAt });
      this.write(data);
      return { token, expiresAt };
    });
  }

  userForToken(token) {
    const tokenHash = hashToken(token);
    return this.lock(() => {
      const now = Date.now();
      const data = this.read();
      const session = data.sessions.find((row) => row && row.tokenHash === tokenHash && row.expiresAt > now);
      if (!session) return null;
      const user = data.users.find((row) => row.id === session.userId);
      if (!user || user.active === false) return null;
      return publicUser(user);
    });
  }

  revokeToken(token) {
    const tokenHash = hashToken(token);
    return this.lock(() => {
      const data = this.read();
      const next = data.sessions.filter((session) => session && session.tokenHash !== tokenHash);
      if (next.length === data.sessions.length) return;
      data.sessions = next;
      this.write(data);
    });
  }

  listUsers() {
    return this.read().users
      .map(publicUser)
      .sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
  }

  async createUser(input) {
    const name = cleanName(input.name);
    const email = cleanEmail(input.email);
    const role = cleanRole(input.role);
    const active = input.active !== false;
    assertPassword(input.password);
    const passwordHash = await hashPassword(input.password);
    const now = new Date().toISOString();
    return this.lock(() => {
      const data = this.read();
      if (data.users.some((user) => user.email === email)) throw fail(409, 'A user with that email already exists.');
      const user = {
        id: 'usr_' + crypto.randomBytes(9).toString('hex'),
        name,
        email,
        role,
        active,
        passwordHash,
        createdAt: now,
        updatedAt: now,
      };
      data.users.push(user);
      this.write(data);
      return publicUser(user);
    });
  }

  async updateUser(id, input, options = {}) {
    if (!input || typeof input !== 'object') throw fail(400, 'Missing user.');
    const patch = {};
    if (Object.prototype.hasOwnProperty.call(input, 'name')) patch.name = cleanName(input.name);
    if (Object.prototype.hasOwnProperty.call(input, 'email')) patch.email = cleanEmail(input.email);
    if (Object.prototype.hasOwnProperty.call(input, 'role')) patch.role = cleanRole(input.role);
    if (Object.prototype.hasOwnProperty.call(input, 'active')) {
      if (typeof input.active !== 'boolean') throw fail(400, 'active must be true or false.');
      patch.active = input.active;
    }
    const fields = Object.keys(patch);
    const settingPassword = Object.prototype.hasOwnProperty.call(input, 'password') && input.password !== '';
    if (!fields.length && !settingPassword) throw fail(400, 'Nothing to change.');
    let passwordHash = null;
    if (settingPassword) {
      assertPassword(input.password);
      passwordHash = await hashPassword(input.password);
    }
    const keepHash = options.keepToken ? hashToken(options.keepToken) : '';
    return this.lock(() => {
      const data = this.read();
      const index = data.users.findIndex((user) => user.id === id);
      if (index === -1) throw fail(404, 'User not found.');
      const user = data.users[index];
      const next = Object.assign({}, user, patch, { updatedAt: new Date().toISOString() });
      if (passwordHash) next.passwordHash = passwordHash;
      if (data.users.some((row) => row.id !== id && row.email === next.email)) {
        throw fail(409, 'A user with that email already exists.');
      }
      assertKeepsAnAdmin(data.users, user, next);
      data.users[index] = next;
      if (next.active === false) {
        data.sessions = data.sessions.filter((session) => session.userId !== id);
      } else if (passwordHash) {
        data.sessions = data.sessions.filter((session) => session.userId !== id || session.tokenHash === keepHash);
      }
      this.write(data);
      return publicUser(next);
    });
  }

  deleteUser(id) {
    return this.lock(() => {
      const data = this.read();
      const user = data.users.find((row) => row.id === id);
      if (!user) throw fail(404, 'User not found.');
      assertKeepsAnAdmin(data.users, user, null);
      data.users = data.users.filter((row) => row.id !== id);
      data.sessions = data.sessions.filter((session) => session.userId !== id);
      this.write(data);
      return { ok: true };
    });
  }

  async changePassword(userId, currentPassword, newPassword, keepToken) {
    assertPassword(newPassword);
    const passwordHash = await hashPassword(newPassword);
    const keepHash = keepToken ? hashToken(keepToken) : '';
    return this.lock(async () => {
      const data = this.read();
      const user = data.users.find((row) => row.id === userId && row.active !== false);
      const hash = user ? user.passwordHash : await this.dummyHash();
      const ok = await verifyPassword(currentPassword, hash);
      if (!user || !ok) throw fail(400, 'That password is not right.');
      user.passwordHash = passwordHash;
      user.updatedAt = new Date().toISOString();
      data.sessions = data.sessions.filter((session) => session.userId !== userId || session.tokenHash === keepHash);
      this.write(data);
      return { ok: true };
    });
  }
}

function readCookie(req, name) {
  const header = String((req.headers && req.headers.cookie) || '');
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch (error) {
      return '';
    }
  }
  return '';
}

function cookieSecure(req) {
  return Boolean(req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
}

function sessionCookie(req, token, expiresAt) {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  const bits = [
    COOKIE_NAME + '=' + encodeURIComponent(token),
    'HttpOnly',
    'Path=/',
    'Max-Age=' + maxAge,
    'SameSite=Lax',
  ];
  if (cookieSecure(req)) bits.push('Secure');
  return bits.join('; ');
}

function clearSessionCookie(req) {
  const bits = [COOKIE_NAME + '=', 'HttpOnly', 'Path=/', 'Max-Age=0', 'SameSite=Lax'];
  if (cookieSecure(req)) bits.push('Secure');
  return bits.join('; ');
}

module.exports = {
  StaffDirectory,
  COOKIE_NAME,
  SESSION_MS,
  hashPassword,
  verifyPassword,
  readCookie,
  sessionCookie,
  clearSessionCookie,
};
