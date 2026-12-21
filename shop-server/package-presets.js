/**
 * Editable package presets for mailers and boxes. Defaults match the current
 * keycap-set quantities. Saved overrides live next to the inventory file.
 */

const fs = require('fs');
const path = require('path');
const { PARCEL_PRESETS } = require('./shipping/config');

const DEFAULT_PRESETS = Object.freeze(PARCEL_PRESETS.concat([{
  id: 'custom',
  label: 'Custom',
  minQty: 1,
  maxQty: 99,
  weight: '1.5',
  mass_unit: 'oz',
  length: '6',
  width: '4',
  height: '1',
  distance_unit: 'in',
}]));

function clone(list) {
  return JSON.parse(JSON.stringify(list));
}

/** Old catalog used 4 oz / 8 oz / 12 oz grouped mailers. Upgrade only that untouched default. */
function isLegacyDefaultCatalog(presets) {
  if (!Array.isArray(presets) || !presets.length) return false;
  const byId = {};
  presets.forEach((preset) => { if (preset && preset.id) byId[preset.id] = preset; });
  return Boolean(
    byId['mailer-1'] && String(byId['mailer-1'].weight) === '4'
    && byId['mailer-2-3'] && String(byId['mailer-2-3'].weight) === '8'
    && byId['mailer-4-5'] && String(byId['mailer-4-5'].weight) === '12'
  );
}

function cleanPreset(raw, fallbackId) {
  const src = raw || {};
  const id = String(src.id || fallbackId || '').trim().slice(0, 40);
  if (!id) {
    const error = new Error('Each preset needs an id.');
    error.status = 400;
    throw error;
  }
  return {
    id,
    label: String(src.label || id).trim().slice(0, 80),
    minQty: Number.isInteger(src.minQty) ? src.minQty : 1,
    maxQty: Number.isInteger(src.maxQty) ? src.maxQty : 99,
    weight: String(src.weight || '1.5'),
    mass_unit: String(src.mass_unit || src.massUnit || 'oz'),
    length: String(src.length || '6'),
    width: String(src.width || '4'),
    height: String(src.height || '1'),
    distance_unit: String(src.distance_unit || src.distanceUnit || 'in'),
  };
}

class PackagePresets {
  constructor(filePath) {
    this.filePath = filePath;
  }

  read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!data || !Array.isArray(data.presets) || !data.presets.length) return clone(DEFAULT_PRESETS);
      const cleaned = data.presets.map((preset, index) => cleanPreset(preset, 'preset-' + index));
      if (isLegacyDefaultCatalog(cleaned)) return clone(DEFAULT_PRESETS);
      return cleaned;
    } catch (error) {
      if (error.code === 'ENOENT') return clone(DEFAULT_PRESETS);
      throw error;
    }
  }

  write(presets) {
    const cleaned = (presets || []).map((preset, index) => cleanPreset(preset, 'preset-' + index));
    if (!cleaned.length) {
      const error = new Error('Keep at least one package preset.');
      error.status = 400;
      throw error;
    }
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.filePath + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ presets: cleaned, updatedAt: Date.now() }, null, 2));
    fs.renameSync(tmp, this.filePath);
    return cleaned;
  }

  list() {
    return this.read();
  }

  forQty(qty) {
    const n = Number(qty) || 1;
    const presets = this.read();
    const match = presets.find((preset) => preset.id !== 'custom' && n >= preset.minQty && n <= preset.maxQty)
      || presets.find((preset) => preset.id !== 'custom')
      || presets[0];
    return match;
  }
}

module.exports = { PackagePresets, DEFAULT_PRESETS, cleanPreset, isLegacyDefaultCatalog };
