/*
 * Domo Community Tuesday — applications, admin booking, group codes, QR flyers.
 *
 * Storage: JSON file + uploaded W-9s under DATA_DIR/community (DATA_DIR defaults to
 * <repo>/.data, which express.static never serves because it is a dot-folder).
 * NOTE: Railway's disk is wiped on every deploy unless a volume is mounted at DATA_DIR.
 *
 * Env:
 *   DATA_DIR             where applications + W-9s are stored
 *   ADMIN_PASSWORD       enables /community/admin (HTTP Basic auth, any username). Unset = admin off.
 *   COMMUNITY_API_TOKEN  optional bearer token for GET /api/community/groups (data pipeline)
 *   PUBLIC_SITE_URL      optional absolute origin baked into flyer QR codes (default: request host)
 *   CORS_ORIGINS         optional comma list of origins allowed to call the public community API
 */
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const express = require('express');
const multer = require('multer');
const QRCode = require('qrcode');

const TZ = 'America/Los_Angeles';
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const MAGIC = {
  'application/pdf': (b) => b.slice(0, 4).toString('latin1') === '%PDF',
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
};
const EXT = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png' };

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function laToday() {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date()).forEach((x) => { p[x.type] = x.value; });
  return p.year + '-' + p.month + '-' + p.day;
}
function isDate(v) { return /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !isNaN(Date.parse(v + 'T00:00:00Z')); }
function utc(date) { const [y, m, d] = date.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }
function isTuesday(date) { return isDate(date) && utc(date).getUTCDay() === 2; }
function addDays(date, n) { const d = utc(date); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function longDate(date) {
  return utc(date).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function createCommunity(options) {
  const root = options.root;
  const env = options.env || process.env;
  const dataDir = path.resolve(env.DATA_DIR || path.join(root, '.data'));
  const communityDir = path.join(dataDir, 'community');
  const w9Dir = path.join(communityDir, 'w9');
  const storeFile = path.join(communityDir, 'applications.json');
  const adminPassword = env.ADMIN_PASSWORD || '';
  const apiToken = env.COMMUNITY_API_TOKEN || '';
  const corsOrigins = String(env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const router = express.Router();

  console.log('Community: data in ' + communityDir + (adminPassword ? '; admin enabled' : '; admin disabled (no ADMIN_PASSWORD)'));

  /* ---------- settings + static holds ---------- */
  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
  }
  function settings() { return readJson(path.join(root, 'community-settings.json'), {}); }
  function staticHolds() {
    const data = readJson(path.join(root, 'community-dates.json'), { dates: [] });
    return (data.dates || []).filter((d) => d && isDate(d.date) && !d.example && d.status !== 'example');
  }

  /* ---------- store (serialised writes, atomic rename) ---------- */
  let queue = Promise.resolve();
  async function load() {
    try { return JSON.parse(await fsp.readFile(storeFile, 'utf8')); } catch (e) {
      if (e.code === 'ENOENT') return { applications: [] };
      throw e;
    }
  }
  function mutate(fn) {
    const run = queue.then(async () => {
      await fsp.mkdir(communityDir, { recursive: true });
      const db = await load();
      const result = await fn(db);
      const tmp = storeFile + '.' + process.pid + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
      await fsp.rename(tmp, storeFile);
      return result;
    });
    queue = run.catch(() => {});
    return run;
  }

  function bookedDates(db) {
    const out = {};
    staticHolds().forEach((h) => { out[h.date] = { date: h.date, organization: h.organization || 'Reserved', source: 'calendar' }; });
    (db.applications || []).forEach((a) => {
      if (a.status === 'booked' && a.bookedDate) out[a.bookedDate] = { date: a.bookedDate, organization: a.groupName, source: 'booking', id: a.id };
    });
    return out;
  }

  function newCode(db) {
    const prefix = settings().codePrefix || 'DOMO-TUE-';
    const used = new Set((db.applications || []).map((a) => a.code).filter(Boolean));
    for (;;) {
      let s = '';
      for (let i = 0; i < 5; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      if (!used.has(prefix + s)) return prefix + s;
    }
  }

  /* ---------- auth ---------- */
  function safeEqual(a, b) {
    const x = crypto.createHash('sha256').update(String(a)).digest();
    const y = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(x, y);
  }
  function basicOk(req) {
    const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
    if (!m) return false;
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const pass = decoded.slice(decoded.indexOf(':') + 1);
    return safeEqual(pass, adminPassword);
  }
  function requireAdmin(allowToken) {
    return (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      res.set('X-Robots-Tag', 'noindex, nofollow');
      if (allowToken && apiToken) {
        const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
        if (m && safeEqual(m[1].trim(), apiToken)) return next();
      }
      if (!adminPassword) return res.status(404).type('text/plain').send('Community admin is disabled. Set ADMIN_PASSWORD to turn it on.');
      if (basicOk(req)) return next();
      res.set('WWW-Authenticate', 'Basic realm="Domo Community admin", charset="UTF-8"');
      return res.status(401).type('text/plain').send('Password required.');
    };
  }
  // Basic auth is sent automatically by browsers, so admin POSTs must come from this site.
  function sameOrigin(req, res, next) {
    const src = req.headers.origin || req.headers.referer || '';
    let host = '';
    try { host = new URL(src).host; } catch (e) { /* missing */ }
    if (host && host === req.headers.host) return next();
    return res.status(403).type('text/plain').send('Cross-site request blocked.');
  }

  function cors(req, res, next) {
    const origin = req.headers.origin;
    if (origin && corsOrigins.includes(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
      res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  }

  /* ---------- public API ---------- */
  router.options('/api/community/*', cors);

  router.get('/api/community/dates', cors, async (req, res) => {
    try {
      const db = await load();
      const today = laToday();
      const dates = Object.values(bookedDates(db))
        .filter((d) => d.date >= today)
        .sort((a, b) => a.date.localeCompare(b.date))
        .map((d) => ({ date: d.date, organization: d.organization }));
      res.set('Cache-Control', 'no-store');
      res.json({ timezone: TZ, today, dates });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'Could not load dates.' });
    }
  });

  const hits = new Map();
  function rateLimited(ip) {
    const now = Date.now();
    const list = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
    list.push(now);
    hits.set(ip, list);
    if (hits.size > 5000) hits.clear();
    return list.length > 10;
  }

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: (settings().upload || {}).maxBytes || 5 * 1024 * 1024, files: 1, fields: 30, fieldSize: 10000 }
  }).single('w9');

  router.post('/api/community/applications', cors, (req, res) => {
    upload(req, res, async (err) => {
      if (err) {
        const msg = err.code === 'LIMIT_FILE_SIZE' ? 'The W-9 file is too large (5 MB max).' : 'The upload could not be read. Please try again.';
        return res.status(400).json({ error: msg, field: 'w9' });
      }
      try {
        if (rateLimited(req.ip)) return res.status(429).json({ error: 'Too many requests. Please try again later.' });
        const result = await createApplication(req.body || {}, req.file);
        if (result.error) return res.status(result.status || 400).json(result);
        res.status(201).json(result);
      } catch (e) {
        console.error('Community application failed:', e);
        res.status(500).json({ error: 'Something went wrong saving your application. Please try again.' });
      }
    });
  });

  function clean(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max); }

  async function createApplication(body, file) {
    const cfg = settings();
    const booking = cfg.booking || {};
    const uploadCfg = cfg.upload || {};
    if (clean(body.website, 200)) return { ok: true, id: 'thanks' }; // honeypot: quietly drop bots

    const app = {
      groupName: clean(body.groupName, 120),
      contactName: clean(body.contactName, 120),
      email: clean(body.email, 200).toLowerCase(),
      phone: clean(body.phone, 40),
      dateRequested: clean(body.dateRequested, 10),
      expectedGuests: clean(body.expectedGuests, 6),
      ein: clean(body.ein, 20),
      notes: String(body.notes == null ? '' : body.notes).trim().slice(0, 2000)
    };
    const errors = {};
    if (app.groupName.length < 2) errors.groupName = 'Enter your group name.';
    if (app.contactName.length < 2) errors.contactName = 'Enter a contact name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(app.email)) errors.email = 'Enter a valid email.';
    const phoneDigits = app.phone.replace(/\D/g, '');
    if (phoneDigits.length < 10 || phoneDigits.length > 15) errors.phone = 'Enter a phone number with area code.';
    const guests = Number(app.expectedGuests);
    if (!Number.isInteger(guests) || guests < 1 || guests > (booking.maxGuests || 500)) errors.expectedGuests = 'Enter an expected number of guests.';
    else app.expectedGuests = guests;
    if (app.ein) {
      const d = app.ein.replace(/\D/g, '');
      if (d.length !== 9) errors.ein = 'An EIN has 9 digits, like 12-3456789.';
      else app.ein = d.slice(0, 2) + '-' + d.slice(2);
    }
    if (body.agree !== 'yes') errors.agree = 'Please agree to the program terms.';

    let w9 = null;
    if (file && file.size) {
      const types = uploadCfg.types || Object.keys(MAGIC);
      const check = MAGIC[file.mimetype];
      if (!types.includes(file.mimetype) || !check || !check(file.buffer)) errors.w9 = 'Upload the W-9 as a PDF, JPG or PNG.';
      else w9 = file;
    }
    if (booking.taxInfoRequired === 'ein-or-w9' && !app.ein && !w9 && !errors.ein && !errors.w9) {
      errors.ein = 'Add your EIN or upload a W-9.';
    }

    const today = laToday();
    if (!isTuesday(app.dateRequested)) errors.dateRequested = 'Pick a Tuesday.';
    else if (app.dateRequested < addDays(today, booking.minLeadDays || 0)) errors.dateRequested = 'Pick a Tuesday at least ' + (booking.minLeadDays || 0) + ' days away.';
    else if (app.dateRequested > addDays(today, (booking.weeksAhead || 16) * 7)) errors.dateRequested = 'That Tuesday is too far out to book yet.';

    if (Object.keys(errors).length) return { error: 'Please fix the highlighted fields.', fields: errors, status: 400 };

    return mutate(async (db) => {
      db.applications = db.applications || [];
      if (bookedDates(db)[app.dateRequested]) {
        return { error: 'That Tuesday was just booked. Please pick another.', fields: { dateRequested: 'Already booked.' }, status: 409 };
      }
      const id = crypto.randomBytes(6).toString('hex');
      const record = Object.assign({ id, createdAt: new Date().toISOString(), status: 'new' }, app, { w9: null, bookedDate: null, code: null });
      if (w9) {
        await fsp.mkdir(w9Dir, { recursive: true });
        const name = id + EXT[w9.mimetype];
        await fsp.writeFile(path.join(w9Dir, name), w9.buffer, { mode: 0o600 });
        record.w9 = { file: name, originalName: clean(w9.originalname, 120), type: w9.mimetype, size: w9.size };
      }
      db.applications.push(record);
      return { ok: true, id };
    });
  }

  /* ---------- admin ---------- */
  const admin = requireAdmin(false);

  router.get('/api/community/applications', admin, async (req, res) => {
    const db = await load();
    res.json({ applications: db.applications || [] });
  });

  // Booked groups + codes for the Toast/data pipeline. Codes here are the single source of truth.
  router.get('/api/community/groups', requireAdmin(true), async (req, res) => {
    const db = await load();
    const base = siteOrigin(req);
    const groups = (db.applications || [])
      .filter((a) => a.status === 'booked' && a.code)
      .sort((a, b) => String(a.bookedDate).localeCompare(String(b.bookedDate)))
      .map((a) => ({ id: a.id, code: a.code, groupName: a.groupName, date: a.bookedDate, bookedAt: a.bookedAt, expectedGuests: a.expectedGuests, flyerUrl: base + '/community/g/' + a.code }));
    res.json({ generatedAt: new Date().toISOString(), timezone: TZ, groups });
  });

  router.get(['/community/admin', '/community/admin/'], admin, async (req, res) => {
    const db = await load();
    res.type('html').send(adminPage(db, req.query));
  });

  router.get('/community/admin/applications/:id/w9', admin, async (req, res) => {
    const db = await load();
    const a = (db.applications || []).find((x) => x.id === req.params.id);
    if (!a || !a.w9) return res.status(404).send('Not found');
    res.set('Content-Type', a.w9.type);
    res.set('Content-Disposition', 'attachment; filename="w9-' + a.id + EXT[a.w9.type] + '"');
    res.sendFile(path.join(w9Dir, path.basename(a.w9.file)));
  });

  router.post('/community/admin/applications/:id', admin, sameOrigin, express.urlencoded({ extended: false, limit: '10kb' }), async (req, res) => {
    const action = String(req.body.action || '');
    const date = String(req.body.date || '').trim();
    const result = await mutate(async (db) => {
      const a = (db.applications || []).find((x) => x.id === req.params.id);
      if (!a) return { error: 'Application not found.' };
      if (action === 'book') {
        if (!isTuesday(date)) return { error: 'Booking date must be a Tuesday.' };
        const taken = bookedDates(db)[date];
        if (taken && taken.id !== a.id) return { error: longDate(date) + ' is already booked (' + taken.organization + '). One group per Tuesday.' };
        a.status = 'booked';
        a.bookedDate = date;
        a.bookedAt = new Date().toISOString();
        if (!a.code) a.code = newCode(db);
        return { ok: 'Booked ' + a.groupName + ' for ' + longDate(date) + '. Code ' + a.code + '.' };
      }
      if (action === 'unbook' || action === 'decline' || action === 'reopen') {
        a.status = action === 'decline' ? 'declined' : 'new';
        a.bookedDate = null; // the code is kept so a re-booked group keeps its flyer
        return { ok: 'Updated ' + a.groupName + '.' };
      }
      return { error: 'Unknown action.' };
    });
    const q = result.error ? 'err=' + encodeURIComponent(result.error) : 'ok=' + encodeURIComponent(result.ok);
    res.redirect(303, '/community/admin?' + q);
  });

  function adminPage(db, query) {
    const apps = (db.applications || []).slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const holds = staticHolds();
    const rows = apps.map((a) => {
      const flyer = a.code && a.status === 'booked' ? '<a href="/community/g/' + esc(a.code) + '" target="_blank">Flyer / QR</a>' : '';
      return '<tr class="st-' + esc(a.status) + '">' +
        '<td><strong>' + esc(a.groupName) + '</strong><br><small>' + esc(a.createdAt.slice(0, 10)) + ' · ' + esc(a.id) + '</small></td>' +
        '<td>' + esc(a.contactName) + '<br><a href="mailto:' + esc(a.email) + '">' + esc(a.email) + '</a><br>' + esc(a.phone) + '</td>' +
        '<td>' + esc(a.dateRequested) + '<br><small>' + esc(a.expectedGuests) + ' guests</small></td>' +
        '<td>' + (a.ein ? 'EIN ' + esc(a.ein) : '—') + '<br>' + (a.w9 ? '<a href="/community/admin/applications/' + esc(a.id) + '/w9">W-9 (' + Math.round(a.w9.size / 1024) + ' KB)</a>' : 'No W-9') + '</td>' +
        '<td>' + esc(a.notes) + '</td>' +
        '<td><span class="pill">' + esc(a.status) + '</span>' + (a.bookedDate ? '<br>' + esc(a.bookedDate) : '') + (a.code ? '<br><code>' + esc(a.code) + '</code>' : '') + '<br>' + flyer + '</td>' +
        '<td><form method="post" action="/community/admin/applications/' + esc(a.id) + '">' +
          '<input type="date" name="date" value="' + esc(a.bookedDate || a.dateRequested) + '" required> ' +
          '<button name="action" value="book">' + (a.status === 'booked' ? 'Move' : 'Mark booked') + '</button></form>' +
          '<form method="post" action="/community/admin/applications/' + esc(a.id) + '">' +
          (a.status === 'booked' ? '<button name="action" value="unbook">Unbook</button>' : '') +
          (a.status !== 'declined' ? '<button name="action" value="decline">Decline</button>' : '<button name="action" value="reopen">Reopen</button>') +
          '</form></td></tr>';
    }).join('');
    const flash = query.ok ? '<p class="ok">' + esc(query.ok) + '</p>' : query.err ? '<p class="err">' + esc(query.err) + '</p>' : '';
    return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">' +
      '<title>Community Tuesday admin | Domo Cafe</title><style>' +
      'body{background:#FDF8F4;color:#1A0800;font:15px/1.5 "DM Sans",system-ui,sans-serif;margin:0;padding:1.5rem}h1{color:#CC2222;margin:.2rem 0}' +
      'table{background:#fff;border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #D4A574;padding:.6rem;text-align:left;vertical-align:top}th{background:#F5EDD8;font-size:.8rem;text-transform:uppercase;letter-spacing:.06em}' +
      'code{font-family:"JetBrains Mono",ui-monospace,monospace;background:#F5EDD8;padding:.1rem .3rem;border-radius:4px}.pill{background:#F5EDD8;border-radius:99px;font-weight:700;padding:.1rem .5rem}' +
      '.st-booked .pill{background:#CC2222;color:#fff}.st-declined{opacity:.55}form{margin:.2rem 0}button{background:#8B4513;border:0;border-radius:99px;color:#fff;cursor:pointer;font:inherit;font-size:.8rem;margin:.1rem;padding:.3rem .7rem}' +
      '.ok{background:#e6f4e6;padding:.6rem 1rem}.err{background:#fde3e3;color:#8E1616;padding:.6rem 1rem}.warn{background:#FFF3C4;border:1px dashed #8B4513;padding:.6rem 1rem}a{color:#CC2222}</style></head><body>' +
      '<p><a href="/community">← /community</a> · <a href="/api/community/groups">Booked groups JSON</a> · <a href="/api/community/applications">All applications JSON</a></p>' +
      '<h1>Community Tuesday applications</h1>' + flash +
      '<p class="warn">Data folder: <code>' + esc(communityDir) + '</code>. On Railway this is wiped on each deploy unless a volume is mounted there.</p>' +
      '<p>Calendar holds from community-dates.json (also block dates): ' + (holds.length ? holds.map((h) => esc(h.date + ' ' + (h.organization || ''))).join(' · ') : 'none') + '</p>' +
      '<table><thead><tr><th>Group</th><th>Contact</th><th>Requested</th><th>Tax info</th><th>Notes</th><th>Status / code</th><th>Actions</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="7">No applications yet.</td></tr>') + '</tbody></table></body></html>';
  }

  /* ---------- public group page + printable flyer ---------- */
  function siteOrigin(req) {
    if (env.PUBLIC_SITE_URL) return String(env.PUBLIC_SITE_URL).replace(/\/+$/, '');
    return req.protocol + '://' + req.get('host');
  }
  async function findGroup(code) {
    const db = await load();
    return (db.applications || []).find((a) => a.status === 'booked' && a.code && a.code.toUpperCase() === String(code).toUpperCase());
  }

  router.get('/community/g/:code/qr.svg', async (req, res) => {
    const g = await findGroup(req.params.code);
    if (!g) return res.status(404).send('Not found');
    const svg = await QRCode.toString(siteOrigin(req) + '/community/g/' + g.code, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#1A0800', light: '#FFFFFF' } });
    res.type('image/svg+xml').send(svg);
  });

  router.get(['/community/g/:code', '/community/g/:code/'], async (req, res) => {
    const g = await findGroup(req.params.code);
    if (!g) return res.status(404).type('html').send('<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Not found</title><p style="font-family:sans-serif;padding:2rem">We could not find that Community Tuesday code. <a href="/community">Domo Community Tuesday</a></p>');
    const cfg = settings();
    const prog = cfg.program || {};
    const flags = cfg.showPlaceholderFlags !== false;
    const val = (item, fallback) => {
      if (!item || typeof item !== 'object') return esc(fallback);
      return esc(item.display || item.value || fallback) + (flags && item.placeholder ? ' <span class="tbd">TBD</span>' : '');
    };
    const qr = await QRCode.toString(siteOrigin(req) + '/community/g/' + g.code, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#1A0800', light: '#FFFFFF' } });
    res.set('X-Robots-Tag', 'noindex');
    res.type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">' +
      '<title>' + esc(g.groupName) + ' · Community Tuesday | Domo Cafe</title><link rel="icon" type="image/png" href="/domo-cafe-logo-transparent.png">' +
      '<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Outfit:wght@600;800&family=DM+Sans:wght@400;700&family=JetBrains+Mono:wght@700&display=swap" rel="stylesheet">' +
      '<style>@page{size:letter;margin:.5in}*{box-sizing:border-box}body{background:#F5EDD8;color:#1A0800;font:16px/1.5 "DM Sans",system-ui,sans-serif;margin:0}' +
      '.flyer{background:#FDF8F4;border:6px solid #CC2222;border-radius:24px;margin:1.5rem auto;max-width:7.5in;padding:2rem 2.2rem;text-align:center}' +
      '.logo{height:84px;margin:0 auto .4rem}.kicker{color:#8B4513;font:800 .85rem Outfit,sans-serif;letter-spacing:.18em;text-transform:uppercase;margin:0}' +
      'h1{color:#CC2222;font:800 clamp(2rem,6vw,3rem)/1.05 Outfit,sans-serif;margin:.4rem 0}.date{font:600 1.35rem Outfit,sans-serif;margin:0 0 1rem}' +
      '.lead{font-size:1.1rem;margin:0 auto 1.2rem;max-width:34rem}.codebox{background:#1A0800;border-radius:18px;color:#FDF8F4;display:inline-block;padding:1rem 1.6rem}' +
      '.codebox small{color:#D4A574;display:block;font:700 .75rem Outfit,sans-serif;letter-spacing:.16em;text-transform:uppercase}.code{font:700 clamp(1.6rem,5vw,2.3rem) "JetBrains Mono",monospace;letter-spacing:.06em}' +
      '.qr{margin:1.2rem auto .4rem;width:190px}.qr svg{display:block;height:auto;width:100%}.fine{border-top:2px dashed #D4A574;color:#5b3a22;font-size:.85rem;margin-top:1.2rem;padding-top:1rem;text-align:left}' +
      '.fine li{margin:.2rem 0}.tbd{background:#FFE600;border:1px dashed #1A0800;border-radius:4px;color:#1A0800;font:700 .65rem system-ui;padding:0 .3rem;vertical-align:middle}' +
      '.addr{color:#8B4513;font-weight:700;margin:.8rem 0 0}.bar{text-align:center;margin:1rem}.bar button{background:#CC2222;border:0;border-radius:99px;color:#fff;cursor:pointer;font:700 1rem "DM Sans",sans-serif;padding:.7rem 1.4rem}' +
      '@media print{body{background:#fff}.bar{display:none}.flyer{margin:0 auto;border-width:4px}}</style></head><body>' +
      '<div class="bar"><button type="button" onclick="window.print()">Print this flyer</button></div>' +
      '<main class="flyer"><img class="logo" src="/domo-cafe-logo-transparent.png" alt="Domo Cafe">' +
      '<p class="kicker">' + esc(prog.name || 'Domo Community Tuesday') + '</p>' +
      '<h1>Support ' + esc(g.groupName) + '</h1>' +
      '<p class="date">' + esc(longDate(g.bookedDate)) + ' · ' + val(prog.hours, 'Hours to be announced') + '</p>' +
      '<p class="lead">Eat at Domo Cafe and Domo Cafe donates ' + val(prog.donationPercent, 'a portion') + ' of qualifying food &amp; drink sales to ' + esc(g.groupName) + '. You pay the regular menu price.</p>' +
      '<div class="codebox"><small>Give this code when you order</small><span class="code">' + esc(g.code) + '</span></div>' +
      '<div class="qr" role="img" aria-label="QR code for ' + esc(g.code) + '">' + qr + '</div>' +
      '<p>Show this page or flyer at the counter.</p>' +
      '<ul class="fine"><li><strong>No code, no credit.</strong> The code must be on your check for it to count.</li>' +
      '<li>Qualifying sales: ' + val(prog.qualifyingSales, 'food and drink') + '.</li>' +
      (prog.cap ? '<li>Donation cap: ' + val(prog.cap, 'TBD') + '.</li>' : '') +
      '<li>One group per Tuesday. Domo Cafe pays the group within ' + esc(prog.payoutDays || 14) + ' days.</li></ul>' +
      '<p class="addr">Domo Cafe · 8340 La Palma Ave, Unit R, Buena Park, CA 90620</p></main></body></html>');
  });

  return { router, dataDir: communityDir };
}

module.exports = { createCommunity };
