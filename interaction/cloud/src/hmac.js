export const TEAMS = Object.freeze({
  red:    { name: '紅隊', mascot: '三文魚飯糰' },
  orange: { name: '橙隊', mascot: '明太子飯糰' },
  yellow: { name: '黃隊', mascot: '玉子飯糰' },
  green:  { name: '綠隊', mascot: '紫菜飯糰' },
  blue:   { name: '藍隊', mascot: '吞拿魚飯糰' },
  purple: { name: '紫隊', mascot: '梅子飯糰' },
});
export const TEAM_IDS = Object.freeze(Object.keys(TEAMS));
const encoder = new TextEncoder();

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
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
  return typeof seatNonce === 'string' && /^[a-z0-9_-]{6,32}$/i.test(seatNonce)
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

export async function signSeatToken({ teamId, seatNonce, ver = 1 }, secret) {
  if (!TEAM_IDS.includes(teamId) || !validSeat(seatNonce, ver)) throw new TypeError('Invalid seat');
  if (typeof secret !== 'string' || !secret.length) throw new TypeError('Missing HMAC secret');
  const payload = [teamId, seatNonce, ver].join('.');
  return payload + '.' + await mac(payload, secret);
}

export async function verifySeatToken(token, secret) {
  if (typeof token !== 'string' || token.length > 80 || typeof secret !== 'string' || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [teamId, seatNonce, version, signature] = parts;
  const ver = Number(version);
  if (!TEAM_IDS.includes(teamId) || !validSeat(seatNonce, ver) || String(ver) !== version
      || !/^[\w-]{16}$/.test(signature)) return null;
  const expected = await mac(token.slice(0, -17), secret);
  return timingSafeEqualStr(signature, expected) ? { teamId, seatNonce, ver } : null;
}
