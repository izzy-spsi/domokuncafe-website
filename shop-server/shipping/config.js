/**
 * Shipping-label config. Secrets stay in the environment. The Shippo token is
 * never returned to the browser, written to inventory, or copied into logs.
 */

const LABEL_FILE_TYPES = new Set([
  'PNG', 'PNG_2.3x7.5', 'PDF', 'PDF_2.3x7.5', 'PDF_4x6', 'PDF_4x8',
  'PDF_A4', 'PDF_A5', 'PDF_A6', 'ZPLII',
]);

const DEFAULT_ORIGIN = Object.freeze({
  name: 'Domo Cafe',
  street1: '8340 La Palma Ave',
  street2: 'Unit R',
  city: 'Buena Park',
  state: 'CA',
  zip: '90620',
  country: 'US',
  phone: '',
  email: '',
});

/**
 * Each keycap set weighs 1.5 oz. Default parcel weight is 1.5 × set count.
 * Mailer dimensions stay grouped by size; there is no extra packaging tare.
 */
const SET_WEIGHT_OZ = 1.5;

function formatOz(n) {
  return String(Math.round(Number(n) * 1000) / 1000);
}

function weightForSetCount(qty) {
  const n = Number(qty);
  const sets = Number.isFinite(n) && n > 0 ? n : 1;
  return formatOz(sets * SET_WEIGHT_OZ);
}

function mailerPreset(id, label, qty, length, width, height) {
  return {
    id,
    label,
    minQty: qty,
    maxQty: qty,
    weight: weightForSetCount(qty),
    mass_unit: 'oz',
    length,
    width,
    height,
    distance_unit: 'in',
  };
}

/** Sensible mailer presets for current Domo Shop keycap sets. Staff can edit. */
const PARCEL_PRESETS = Object.freeze([
  mailerPreset('mailer-1', '1 set — small mailer', 1, '6', '4', '1'),
  mailerPreset('mailer-2', '2 sets — medium mailer', 2, '8', '6', '1'),
  mailerPreset('mailer-3', '3 sets — medium mailer', 3, '8', '6', '1'),
  mailerPreset('mailer-4', '4 sets — large mailer', 4, '9', '6', '2'),
  mailerPreset('mailer-5', '5 sets — large mailer', 5, '9', '6', '2'),
]);

function envString(env, key, fallback) {
  const value = env[key];
  if (value == null || String(value).trim() === '') return fallback;
  return String(value).trim();
}

function originFromEnv(env) {
  return {
    name: envString(env, 'SHIPPO_FROM_NAME', DEFAULT_ORIGIN.name),
    street1: envString(env, 'SHIPPO_FROM_STREET1', DEFAULT_ORIGIN.street1),
    street2: envString(env, 'SHIPPO_FROM_STREET2', DEFAULT_ORIGIN.street2),
    city: envString(env, 'SHIPPO_FROM_CITY', DEFAULT_ORIGIN.city),
    state: envString(env, 'SHIPPO_FROM_STATE', DEFAULT_ORIGIN.state),
    zip: envString(env, 'SHIPPO_FROM_ZIP', DEFAULT_ORIGIN.zip),
    country: envString(env, 'SHIPPO_FROM_COUNTRY', DEFAULT_ORIGIN.country),
    phone: envString(env, 'SHIPPO_FROM_PHONE', DEFAULT_ORIGIN.phone),
    email: envString(env, 'SHIPPO_FROM_EMAIL', DEFAULT_ORIGIN.email),
  };
}

function tokenMode(token) {
  const value = String(token || '');
  if (value.startsWith('shippo_live_')) return 'live';
  if (value.startsWith('shippo_test_')) return 'test';
  return null;
}

function parsePositiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return n;
}

function loadShippingConfig(options = {}) {
  const env = options.env || process.env;
  const token = options.token != null ? String(options.token) : String(env.SHIPPO_API_TOKEN || '');
  const labelFileType = String(options.labelFileType || env.SHIPPO_LABEL_FILE_TYPE || 'PDF_4x6').trim() || 'PDF_4x6';
  const rateTtlMinutes = options.rateTtlMinutes != null
    ? parsePositiveInt(options.rateTtlMinutes, 60)
    : parsePositiveInt(env.SHIPPO_RATE_TTL_MINUTES, 60);
  const timeoutMs = options.timeoutMs != null
    ? parsePositiveInt(options.timeoutMs, 20000)
    : parsePositiveInt(env.SHIPPO_TIMEOUT_MS, 20000);
  return {
    provider: options.provider || env.SHIPPING_PROVIDER || 'shippo',
    token,
    configured: token.length > 0,
    mode: tokenMode(token),
    origin: options.origin || originFromEnv(env),
    labelFileType: LABEL_FILE_TYPES.has(labelFileType) ? labelFileType : 'PDF_4x6',
    rateTtlMs: rateTtlMinutes * 60 * 1000,
    rateTtlMinutes,
    timeoutMs,
    presets: PARCEL_PRESETS,
  };
}

function presetForQty(qty) {
  const n = Number(qty) || 1;
  const preset = PARCEL_PRESETS.find((item) => n >= item.minQty && n <= item.maxQty)
    || (n > 5 ? PARCEL_PRESETS[PARCEL_PRESETS.length - 1] : PARCEL_PRESETS[0]);
  return Object.assign({}, preset, { weight: weightForSetCount(n) });
}

function publicShippingConfig(config) {
  return {
    configured: Boolean(config && config.configured),
    provider: (config && config.provider) || 'shippo',
    mode: (config && config.mode) || null,
    labelFileType: (config && config.labelFileType) || 'PDF_4x6',
    rateTtlMinutes: (config && config.rateTtlMinutes) || 60,
    presets: (config && config.presets) || PARCEL_PRESETS,
    origin: config && config.origin ? {
      name: config.origin.name,
      street1: config.origin.street1,
      street2: config.origin.street2,
      city: config.origin.city,
      state: config.origin.state,
      zip: config.origin.zip,
      country: config.origin.country,
    } : null,
  };
}

module.exports = {
  LABEL_FILE_TYPES,
  DEFAULT_ORIGIN,
  SET_WEIGHT_OZ,
  PARCEL_PRESETS,
  loadShippingConfig,
  originFromEnv,
  tokenMode,
  weightForSetCount,
  formatOz,
  presetForQty,
  publicShippingConfig,
};
