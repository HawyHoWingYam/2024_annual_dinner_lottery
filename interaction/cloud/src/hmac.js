export const TEAMS = Object.freeze({
  red:    Object.freeze({ name: '紅隊', mascot: '三文魚飯糰' }),
  orange: Object.freeze({ name: '橙隊', mascot: '明太子飯糰' }),
  yellow: Object.freeze({ name: '黃隊', mascot: '玉子飯糰' }),
  green:  Object.freeze({ name: '綠隊', mascot: '紫菜飯糰' }),
  blue:   Object.freeze({ name: '藍隊', mascot: '吞拿魚飯糰' }),
  purple: Object.freeze({ name: '紫隊', mascot: '梅子飯糰' }),
});
export const TEAM_IDS = Object.freeze(Object.keys(TEAMS));
const encoder = new TextEncoder();
const SEAT_NONCE_RE = /^[A-Za-z0-9_-]{6,32}$/;
const VERSION_RE = /^[1-9]\d{0,15}$/;
const BASE64URL_SIG_RE = /^[A-Za-z0-9_-]{16}$/;
const DEFAULT_SKEW_MS = 30000;

// TextEncoder replaces unpaired surrogates with U+FFFD.
const isWellFormedStr = value => typeof value === 'string' &&
  (typeof value.isWellFormed === 'function' ? value.isWellFormed() : !/[\uD800-\uDFFF]/u.test(value));

export function timingSafeEqualStr(a, b) {
  if (!isWellFormedStr(a) || !isWellFormedStr(b)) return false;
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  const subtle = globalThis.crypto?.subtle;
  if (typeof subtle?.timingSafeEqual === 'function') {
    if (left.byteLength === right.byteLength) {
      if (!left.byteLength) return true;
      return Boolean(subtle.timingSafeEqual(left, right));
    }
    // The native primitive requires equal byte lengths.
    if (right.byteLength) subtle.timingSafeEqual(right, right);
    return false;
  }
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export function validSeat(seatNonce, ver) {
  return typeof seatNonce === 'string' && SEAT_NONCE_RE.test(seatNonce)
    && Number.isSafeInteger(ver) && ver >= 1;
}

async function mac(payload, secret) {
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey('raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await subtle.sign('HMAC', key, encoder.encode(payload));
  // Exactly 96 bits, hence 16 unpadded base64url characters.
  return btoa(String.fromCharCode(...new Uint8Array(signature, 0, 12)))
    .replaceAll('+', '-').replaceAll('/', '_');
}

export async function signSeatToken(claims, secret) {
  if (!claims || typeof claims !== 'object') throw new TypeError('Invalid seat');
  const { teamId, seatNonce, ver = 1 } = claims;
  if (!TEAM_IDS.includes(teamId) || !validSeat(seatNonce, ver)) throw new TypeError('Invalid seat');
  if (typeof secret !== 'string' || !secret.length) throw new TypeError('Missing HMAC secret');
  if (!isWellFormedStr(secret)) throw new TypeError('Invalid HMAC secret');
  const payload = [teamId, seatNonce, ver].join('.');
  return payload + '.' + await mac(payload, secret);
}

export function isWithinClockSkew(timestampMs, nowMs, maxSkewMs = DEFAULT_SKEW_MS) {
  return Number.isFinite(timestampMs) && Number.isFinite(nowMs)
    && Number.isFinite(maxSkewMs) && maxSkewMs >= 0
    && Math.abs(timestampMs - nowMs) <= maxSkewMs;
}

// Bounds come from the caller. Printed cards carry no timestamps.
function validWindow(options) {
  if (typeof options !== 'object') return false;
  const { notBeforeMs, expiresAtMs } = options;
  if (notBeforeMs === undefined && expiresAtMs === undefined) return true;
  const { nowMs = Date.now(), maxSkewMs = DEFAULT_SKEW_MS } = options;
  if (!Number.isFinite(nowMs) || !Number.isFinite(maxSkewMs) || maxSkewMs < 0) return false;
  return (notBeforeMs === undefined || (Number.isFinite(notBeforeMs) && nowMs + maxSkewMs >= notBeforeMs))
    && (expiresAtMs === undefined || (Number.isFinite(expiresAtMs) && nowMs - maxSkewMs <= expiresAtMs));
}

export async function verifySeatToken(token, secret, options = null) {
  if (typeof token !== 'string' || token.length > 80 || !isWellFormedStr(token)
      || !isWellFormedStr(secret) || !secret.length) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [teamId, seatNonce, version, signature] = parts;
  if (!TEAM_IDS.includes(teamId) || !VERSION_RE.test(version)) return null;
  const ver = Number(version);
  if (!validSeat(seatNonce, ver) || String(ver) !== version || !BASE64URL_SIG_RE.test(signature)) return null;
  if (options != null && !validWindow(options)) return null;
  const expected = await mac(`${teamId}.${seatNonce}.${version}`, secret);
  return timingSafeEqualStr(signature, expected) ? { teamId, seatNonce, ver } : null;
}
