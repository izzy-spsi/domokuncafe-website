/**
 * Scale weight entry for packing. Accepts oz, lb+oz, or grams and converts
 * into a Shippo parcel mass (oz or g).
 */

function positive(value) {
  const n = typeof value === 'number' ? value : Number(String(value == null ? '' : value).trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function roundWeight(n) {
  return String(Math.round(n * 1000) / 1000);
}

/**
 * @param {object} input
 * @param {string} [input.unit] oz | lb | lb_oz | g | grams
 * @param {string|number} [input.weight]
 * @param {string|number} [input.oz]
 * @param {string|number} [input.lb]
 * @param {string|number} [input.grams]
 * @returns {{ weight: string, mass_unit: string, source: object }}
 */
function scaleToParcelMass(input) {
  const src = input || {};
  const unit = clean(src.unit || src.mass_unit || src.massUnit || 'oz');
  if (unit === 'g' || unit === 'gram' || unit === 'grams') {
    const grams = positive(src.grams != null ? src.grams : src.weight);
    if (grams == null || grams <= 0) {
      const error = new Error('Enter a scale weight in grams greater than 0.');
      error.status = 400;
      throw error;
    }
    return {
      weight: roundWeight(grams),
      mass_unit: 'g',
      source: { unit: 'g', grams },
    };
  }
  if (unit === 'lb' || unit === 'lb_oz' || unit === 'lb+oz' || src.lb != null) {
    const pounds = positive(src.lb != null ? src.lb : (unit === 'lb' && src.oz == null ? src.weight : 0)) || 0;
    const ounces = positive(src.oz != null ? src.oz : (unit === 'lb' && src.lb == null && src.weight != null ? 0 : src.weight)) || 0;
    const totalOz = pounds * 16 + ounces;
    if (totalOz <= 0) {
      const error = new Error('Enter a scale weight in pounds and ounces greater than 0.');
      error.status = 400;
      throw error;
    }
    return {
      weight: roundWeight(totalOz),
      mass_unit: 'oz',
      source: { unit: 'lb_oz', lb: pounds, oz: ounces, totalOz },
    };
  }
  if (unit === 'oz' || unit === 'ounce' || unit === 'ounces' || !unit) {
    const ounces = positive(src.oz != null ? src.oz : src.weight);
    if (ounces == null || ounces <= 0) {
      const error = new Error('Enter a scale weight in ounces greater than 0.');
      error.status = 400;
      throw error;
    }
    return {
      weight: roundWeight(ounces),
      mass_unit: 'oz',
      source: { unit: 'oz', oz: ounces },
    };
  }
  const error = new Error('Scale unit must be oz, lb+oz, or g.');
  error.status = 400;
  throw error;
}

module.exports = { scaleToParcelMass };
