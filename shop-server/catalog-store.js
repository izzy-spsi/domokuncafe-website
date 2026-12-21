/**
 * Persistent per-SKU merch catalog. Lives next to inventory.json.
 * First read seeds only the two live keycap SKUs so the storefront stays
 * unchanged. New items default to visible: false (internal / hidden).
 */

const fs = require('fs');
const path = require('path');
const {
  PRICE_CENTS,
  VARIANTS,
  DEFAULT_ROYALTY_RATE,
} = require('./catalog');

const ID_RE = /^[a-z0-9-]+$/;
const IMAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DEFAULT_WEIGHT_OZ = 1.5;
const FALLBACK_BADGE = 'Limited Run';

const SEED_SUMMARIES = {
  'pink-classic': '4 classic Domo keycaps on a white strip, pink caps.',
  'white-chef': '3 chef-hat Domo keycaps and 1 Domo Cafe logo keycap.',
};

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  error.public = true;
  return error;
}

function nowIso() {
  return new Date().toISOString();
}

function slugOk(value) {
  return typeof value === 'string' && ID_RE.test(value) && value.length <= 80;
}

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanMultiline(value, max) {
  return String(value == null ? '' : value).replace(/\r\n/g, '\n').trim().slice(0, max);
}

function positiveInt(value, label) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, label + ' must be a positive whole number.');
  return n;
}

function positiveNumber(value, label) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) throw httpError(400, label + ' must be a positive number.');
  return Math.round(n * 1000) / 1000;
}

function royaltyValue(value) {
  if (value == null || value === '') return DEFAULT_ROYALTY_RATE;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw httpError(400, 'Royalty rate must be between 0 and 1.');
  return n;
}

function boolValue(value, fallback) {
  if (value == null || value === '') return fallback;
  if (value === true || value === 'true' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 0 || value === '0') return false;
  throw httpError(400, 'Expected a true or false value.');
}

function stockCount(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 10000) throw httpError(400, 'Starting stock must be a whole number from 0 to 10000.');
  return n;
}

function imagePathOk(value) {
  const image = String(value || '').trim();
  if (!image) return '';
  if (image.includes('..') || image.includes('\\') || image.includes('\0')) {
    throw httpError(400, 'Image path is not allowed.');
  }
  if (image.startsWith('/shop/img/') || image.startsWith('/api/catalog/images/')) return image.slice(0, 240);
  throw httpError(400, 'Image must be a /shop/img/ or /api/catalog/images/ path.');
}

function seedSku(id, sortOrder) {
  const variant = VARIANTS[id];
  const at = nowIso();
  return {
    id,
    productId: 'keycap-keychains',
    productName: variant.productName,
    name: variant.name,
    visible: true,
    archived: false,
    limitedRun: false,
    badgeText: '',
    priceCents: PRICE_CENTS,
    weightOz: DEFAULT_WEIGHT_OZ,
    royaltyRate: DEFAULT_ROYALTY_RATE,
    summary: SEED_SUMMARIES[id] || '',
    description: variant.description,
    image: variant.image,
    sortOrder,
    createdAt: at,
    updatedAt: at,
  };
}

function seedCatalog() {
  return {
    skus: {
      'pink-classic': seedSku('pink-classic', 10),
      'white-chef': seedSku('white-chef', 20),
    },
    updatedAt: nowIso(),
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function mimeForFilename(filename) {
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'application/octet-stream';
}

function safeImageFilename(filename) {
  const name = String(filename || '');
  if (!IMAGE_NAME_RE.test(name) || name.includes('..')) return null;
  if (!/\.(jpe?g|png|webp)$/i.test(name)) return null;
  return name;
}

function parseMultipartFile(buffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  if (!match) throw httpError(400, 'Upload is missing a multipart boundary.');
  const boundary = match[1] || match[2];
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  const sep = Buffer.from('--' + boundary);
  let start = raw.indexOf(sep);
  while (start !== -1) {
    const next = raw.indexOf(sep, start + sep.length);
    if (next === -1) break;
    let part = raw.slice(start + sep.length, next);
    if (part.slice(0, 2).toString() === '\r\n') part = part.slice(2);
    if (part.slice(-2).toString() === '\r\n') part = part.slice(0, -2);
    const split = part.indexOf('\r\n\r\n');
    if (split !== -1) {
      const headers = part.slice(0, split).toString('utf8');
      const body = part.slice(split + 4);
      if (/content-disposition:[^\n]*filename=/i.test(headers) || /name="(?:image|file|photo)"/i.test(headers)) {
        return body;
      }
    }
    start = next;
  }
  throw httpError(400, 'Choose a JPEG, PNG, or WebP photo.');
}

class Catalog {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.imagesDir = options.imagesDir || path.join(path.dirname(filePath), 'catalog-images');
    this.queue = Promise.resolve();
    this.memorySeed = null;
  }

  lock(fn) {
    const run = this.queue.then(() => fn());
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  write(data) {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.filePath + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, this.filePath);
    this.memorySeed = null;
  }

  read() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || !data.skus || typeof data.skus !== 'object') {
        throw new Error('Catalog file is not an object.');
      }
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') {
        // Seed in memory so GET routes stay read-only. The file is written on
        // the first catalog mutation (create, edit, or image upload).
        if (!this.memorySeed) this.memorySeed = seedCatalog();
        return clone(this.memorySeed);
      }
      throw error;
    }
  }

  list() {
    return Object.values(this.read().skus).map((sku) => clone(sku));
  }

  ids(options = {}) {
    return this.list()
      .filter((sku) => options.includeArchived || !sku.archived)
      .map((sku) => sku.id);
  }

  get(id) {
    const sku = this.read().skus[id];
    return sku ? clone(sku) : null;
  }

  map() {
    return clone(this.read().skus);
  }

  isSellable(id) {
    const sku = this.get(id);
    return Boolean(sku && sku.visible === true && sku.archived !== true);
  }

  publicItems() {
    return this.list()
      .filter((sku) => sku.visible === true && sku.archived !== true)
      .sort((a, b) => (a.sortOrder - b.sortOrder) || a.id.localeCompare(b.id));
  }

  groupedPublic() {
    const groups = [];
    const byProduct = new Map();
    for (const sku of this.publicItems()) {
      let group = byProduct.get(sku.productId);
      if (!group) {
        group = {
          productId: sku.productId,
          productName: sku.productName,
          sortOrder: sku.sortOrder,
          variants: [],
        };
        byProduct.set(sku.productId, group);
        groups.push(group);
      }
      group.variants.push(sku);
      if (sku.sortOrder < group.sortOrder) group.sortOrder = sku.sortOrder;
    }
    groups.sort((a, b) => (a.sortOrder - b.sortOrder) || a.productId.localeCompare(b.productId));
    return groups;
  }

  weightOzFor(id) {
    const sku = this.get(id);
    if (sku && typeof sku.weightOz === 'number' && sku.weightOz > 0) return sku.weightOz;
    return DEFAULT_WEIGHT_OZ;
  }

  priceCentsFor(id) {
    const sku = this.get(id);
    if (sku && Number.isInteger(sku.priceCents) && sku.priceCents > 0) return sku.priceCents;
    return PRICE_CENTS;
  }

  royaltyRateFor(id, envRate) {
    const sku = this.get(id);
    if (sku && typeof sku.royaltyRate === 'number' && sku.royaltyRate >= 0 && sku.royaltyRate <= 1) {
      return sku.royaltyRate;
    }
    return typeof envRate === 'number' ? envRate : DEFAULT_ROYALTY_RATE;
  }

  normalizeCreate(raw, defaults) {
    const src = Object.assign({}, defaults || {}, raw || {});
    const id = String(src.id || '').trim();
    if (!slugOk(id)) throw httpError(400, 'SKU id must use lowercase letters, numbers, and hyphens.');
    const productId = String(src.productId || '').trim();
    if (!slugOk(productId)) throw httpError(400, 'Product group id must use lowercase letters, numbers, and hyphens.');
    const productName = cleanText(src.productName, 120);
    const name = cleanText(src.name, 80);
    if (!productName) throw httpError(400, 'Enter a product name.');
    if (!name) throw httpError(400, 'Enter a variant name.');
    const limitedRun = boolValue(src.limitedRun, false);
    const badgeText = limitedRun ? (cleanText(src.badgeText, 40) || FALLBACK_BADGE) : cleanText(src.badgeText, 40);
    const at = nowIso();
    return {
      sku: {
        id,
        productId,
        productName,
        name,
        visible: false,
        archived: false,
        limitedRun,
        badgeText,
        priceCents: positiveInt(src.priceCents, 'Price'),
        weightOz: positiveNumber(src.weightOz, 'Weight'),
        royaltyRate: royaltyValue(src.royaltyRate),
        summary: cleanText(src.summary, 240),
        description: cleanMultiline(src.description, 2000),
        image: imagePathOk(src.image),
        sortOrder: Number.isInteger(src.sortOrder) ? src.sortOrder : (Number.isInteger(Number(src.sortOrder)) ? Number(src.sortOrder) : 100),
        createdAt: at,
        updatedAt: at,
      },
      homeStock: stockCount(src.homeStock, 0),
      cafeStock: stockCount(src.cafeStock, 0),
    };
  }

  createMany(payload) {
    return this.lock(() => {
      const data = this.read();
      const body = payload || {};
      const rows = Array.isArray(body.variants) && body.variants.length
        ? body.variants.map((variant) => this.normalizeCreate(variant, body))
        : [this.normalizeCreate(body)];
      const created = [];
      for (const row of rows) {
        if (data.skus[row.sku.id]) throw httpError(409, 'That SKU id already exists.');
        data.skus[row.sku.id] = row.sku;
        created.push(row);
      }
      data.updatedAt = nowIso();
      this.write(data);
      return created;
    });
  }

  update(id, patch) {
    return this.lock(() => {
      if (!slugOk(id)) throw httpError(400, 'Unknown item.');
      const data = this.read();
      const current = data.skus[id];
      if (!current) throw httpError(404, 'Unknown item.');
      const src = patch || {};
      if (src.id != null && String(src.id) !== id) throw httpError(400, 'SKU id cannot be changed.');
      const next = clone(current);
      if (src.productId != null) {
        const productId = String(src.productId).trim();
        if (!slugOk(productId)) throw httpError(400, 'Product group id must use lowercase letters, numbers, and hyphens.');
        next.productId = productId;
      }
      if (src.productName != null) {
        next.productName = cleanText(src.productName, 120);
        if (!next.productName) throw httpError(400, 'Enter a product name.');
      }
      if (src.name != null) {
        next.name = cleanText(src.name, 80);
        if (!next.name) throw httpError(400, 'Enter a variant name.');
      }
      if (src.priceCents != null) next.priceCents = positiveInt(src.priceCents, 'Price');
      if (src.weightOz != null) next.weightOz = positiveNumber(src.weightOz, 'Weight');
      if (src.royaltyRate != null) next.royaltyRate = royaltyValue(src.royaltyRate);
      if (src.limitedRun != null) next.limitedRun = boolValue(src.limitedRun, false);
      if (src.badgeText != null) next.badgeText = cleanText(src.badgeText, 40);
      if (next.limitedRun && !next.badgeText) next.badgeText = FALLBACK_BADGE;
      if (!next.limitedRun && src.limitedRun === false && src.badgeText == null) next.badgeText = next.badgeText || '';
      if (src.summary != null) next.summary = cleanText(src.summary, 240);
      if (src.description != null) next.description = cleanMultiline(src.description, 2000);
      if (src.image != null) next.image = imagePathOk(src.image);
      if (src.sortOrder != null) {
        const sortOrder = Number(src.sortOrder);
        if (!Number.isInteger(sortOrder)) throw httpError(400, 'Sort order must be a whole number.');
        next.sortOrder = sortOrder;
      }
      if (src.visible != null) next.visible = boolValue(src.visible, next.visible);
      if (src.archived != null) next.archived = boolValue(src.archived, next.archived);
      next.updatedAt = nowIso();
      data.skus[id] = next;
      data.updatedAt = next.updatedAt;
      this.write(data);
      return clone(next);
    });
  }

  saveImage(id, buffer, contentType) {
    return this.lock(() => {
      if (!slugOk(id)) throw httpError(400, 'Unknown item.');
      const data = this.read();
      if (!data.skus[id]) throw httpError(404, 'Unknown item.');
      let bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
      if (String(contentType || '').toLowerCase().includes('multipart/form-data')) {
        bytes = parseMultipartFile(bytes, contentType);
      }
      if (!bytes.length) throw httpError(400, 'Choose a JPEG, PNG, or WebP photo.');
      if (bytes.length > MAX_IMAGE_BYTES) throw httpError(400, 'Photo must be 5 MB or smaller.');
      const kind = detectImageType(bytes);
      if (!kind) throw httpError(400, 'Photo must be a JPEG, PNG, or WebP image.');
      fs.mkdirSync(this.imagesDir, { recursive: true });
      const filename = id + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '.' + kind.ext;
      const dest = path.join(this.imagesDir, filename);
      const tmp = dest + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, dest);
      const sku = data.skus[id];
      sku.image = '/api/catalog/images/' + filename;
      sku.updatedAt = nowIso();
      data.updatedAt = sku.updatedAt;
      this.write(data);
      return { sku: clone(sku), url: sku.image, filename, contentType: kind.mime };
    });
  }

  imageFile(filename) {
    const safe = safeImageFilename(filename);
    if (!safe) return null;
    const dest = path.join(this.imagesDir, safe);
    const resolved = path.resolve(dest);
    if (!resolved.startsWith(path.resolve(this.imagesDir) + path.sep) && resolved !== path.resolve(this.imagesDir)) {
      return null;
    }
    if (!fs.existsSync(resolved)) return null;
    return { path: resolved, contentType: mimeForFilename(safe) };
  }
}

function parcelWeightOz(items, catalog) {
  let total = 0;
  for (const item of items || []) {
    const qty = Number(item && item.qty) || 0;
    const unit = catalog ? catalog.weightOzFor(item.variantId) : DEFAULT_WEIGHT_OZ;
    total += qty * unit;
  }
  if (total <= 0) return DEFAULT_WEIGHT_OZ;
  return Math.round(total * 1000) / 1000;
}

module.exports = {
  Catalog,
  seedCatalog,
  detectImageType,
  safeImageFilename,
  parseMultipartFile,
  parcelWeightOz,
  MAX_IMAGE_BYTES,
  DEFAULT_WEIGHT_OZ,
  ID_RE,
};
