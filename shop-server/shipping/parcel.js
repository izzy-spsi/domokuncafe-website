const { scaleToParcelMass } = require('../scale');

const MASS_UNITS = new Set(['oz', 'lb', 'g', 'kg']);
const DISTANCE_UNITS = new Set(['in', 'cm', 'mm', 'm', 'yd', 'ft']);

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function positiveNumber(value) {
  const n = typeof value === 'number' ? value : Number(String(value || '').trim());
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function parseParcel(input, fallback) {
  const src = Object.assign({}, fallback || {}, input || {});
  if (src.scale || src.unit === 'lb_oz' || src.unit === 'lb+oz' || src.lb != null || src.grams != null) {
    const mass = scaleToParcelMass(src.scale || src);
    src.weight = mass.weight;
    src.mass_unit = mass.mass_unit;
  }
  const weight = positiveNumber(src.weight);
  const length = positiveNumber(src.length);
  const width = positiveNumber(src.width);
  const height = positiveNumber(src.height);
  const massUnit = clean(src.mass_unit || src.massUnit).toLowerCase();
  const distanceUnit = clean(src.distance_unit || src.distanceUnit).toLowerCase();
  if (!weight) {
    const error = new Error('Enter a parcel weight greater than 0.');
    error.status = 400;
    throw error;
  }
  if (!MASS_UNITS.has(massUnit)) {
    const error = new Error('mass_unit must be oz, lb, g, or kg.');
    error.status = 400;
    throw error;
  }
  if (!length || !width || !height) {
    const error = new Error('Enter parcel length, width, and height greater than 0.');
    error.status = 400;
    throw error;
  }
  if (!DISTANCE_UNITS.has(distanceUnit)) {
    const error = new Error('distance_unit must be in, cm, mm, m, yd, or ft.');
    error.status = 400;
    throw error;
  }
  return {
    weight: String(weight),
    mass_unit: massUnit,
    length: String(length),
    width: String(width),
    height: String(height),
    distance_unit: distanceUnit,
  };
}

module.exports = { parseParcel, MASS_UNITS, DISTANCE_UNITS };
