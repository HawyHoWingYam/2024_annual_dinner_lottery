import crypto from 'node:crypto';

const damm = [
  [0,3,1,7,5,9,8,6,4,2],
  [7,0,9,2,1,5,4,8,6,3],
  [4,2,0,6,8,7,1,3,5,9],
  [1,7,5,0,9,8,3,4,2,6],
  [6,1,2,3,0,4,5,9,7,8],
  [3,6,7,4,2,0,9,5,8,1],
  [5,8,6,9,7,2,0,1,3,4],
  [8,9,4,5,3,6,2,0,1,7],
  [9,4,3,8,6,1,7,2,0,5],
  [2,5,8,1,4,3,6,7,9,0],
];

export function computeDammDigit(digits) {
  if (typeof digits !== 'string' || !/^[0-9]+$/.test(digits)) {
    throw new TypeError('Expected a non-empty ASCII digit string');
  }
  let state = 0;
  for (let i = 0; i < digits.length; i++) state = damm[state][digits.charCodeAt(i) - 48];
  return String(state);
}

export function normalizeGameCode(raw, opts = {}) {
  const { stripSpaces = true } = opts ?? {};
  let input;
  try {
    input = String(raw ?? '');
  } catch {
    return { raw, normalized: '', valid: false, reason: 'NON_DIGITS' };
  }
  // Remove grouping spaces before NFKC so other Unicode spaces cannot disappear.
  const normalized = (stripSpaces ? input.replace(/[ 　]/g, '') : input).normalize('NFKC');
  let reason = 'OK';
  if (!normalized) reason = 'EMPTY';
  else if (/[^0-9]/.test(normalized)) reason = 'NON_DIGITS';
  else if (normalized.length !== 6) reason = 'BAD_LENGTH';
  else if (normalized[0] === '0') reason = 'LEADING_ZERO';
  else if (computeDammDigit(normalized) !== '0') reason = 'BAD_CHECK_DIGIT';
  return { raw, normalized, valid: reason === 'OK', reason };
}

export function isValidDammCode(raw, opts) {
  return normalizeGameCode(raw, opts).valid;
}

export function formatGroupedCode(code) {
  const { normalized, valid, reason } = normalizeGameCode(code);
  if (!valid) throw new RangeError('Invalid game code: ' + reason);
  return normalized.slice(0, 3) + ' ' + normalized.slice(3);
}

export function generateUniqueCodes(count, opts = {}) {
  const { existingCodes = new Set(), randomInt = crypto.randomInt } = opts ?? {};
  if (!Number.isSafeInteger(count) || count < 0 || count > 90000) {
    throw new RangeError('count must be an integer from 0 to 90000');
  }
  const used = new Set();
  for (const raw of existingCodes) {
    const { valid, normalized } = normalizeGameCode(raw);
    if (valid) used.add(Number(normalized.slice(0, 5)));
  }
  if (used.size + count > 90000) throw new RangeError('Request exceeds 90000 unique game codes');

  const pool = [];
  for (let n = 10000; n <= 99999; n++) {
    if (!used.has(n)) pool.push(n);
  }
  const codes = [];
  for (let i = 0; i < count; i++) {
    const remaining = pool.length - i;
    const offset = randomInt(0, remaining);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= remaining) {
      throw new RangeError('randomInt must return an integer in [0, remaining)');
    }
    const j = i + offset;
    [pool[i], pool[j]] = [pool[j], pool[i]];
    const payload = String(pool[i]);
    codes.push(payload + computeDammDigit(payload));
  }
  return codes;
}
