function normalizeLanguageCode(value, fallback = '') {
  const normalized = String(value || '').trim().toLowerCase();
  if (/^[a-z]{2}(-[a-z]{2})?$/.test(normalized)) {
    return normalized;
  }
  return fallback;
}

function parseBooleanLike(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value > 0;

  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return Boolean(fallback);
  if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) return false;
  return Boolean(fallback);
}

function normalizeIpAddress(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const first = raw.split(',')[0].trim();
  if (!first) return '';
  if (first.startsWith('::ffff:')) {
    return first.slice(7);
  }
  if (first === '::1') return '127.0.0.1';
  return first;
}

function normalizeGenreToken(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

module.exports = {
  normalizeLanguageCode,
  parseBooleanLike,
  normalizeIpAddress,
  normalizeGenreToken
};
