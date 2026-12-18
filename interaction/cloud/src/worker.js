import { timingSafeEqualStr, verifySeatToken } from './hmac.js';
import { MAX_ADMIN_BODY_BYTES, readBoundedBody } from './raceRoom.js';
export { RaceRoom } from './raceRoom.js';

const error = (code, status) => Response.json({ ok: false, code }, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

function withNoSniff(response) {
  if (response.status === 101 || response.webSocket) return response;
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function forward(env, path, init) {
  const id = env.RACE_ROOM.idFromName(env.ROOM_NAME ?? 'annual-dinner');
  const response = await env.RACE_ROOM.get(id).fetch(new Request('https://room' + path, init));
  return withNoSniff(response);
}

function isLoopbackHost(hostname) {
  return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname);
}

function parseCanonicalOrigin(value) {
  if (typeof value !== 'string' || !value || value === 'null' || value.trim() !== value
      || value.endsWith('/')) return null;
  // URL parsing can erase dot segments, empty queries and fragment delimiters.
  if (!/^https?:\/\/[^/\\?#@\s]+$/i.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (parsed.origin === 'null' || !['https:', 'http:'].includes(parsed.protocol)
        || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isAllowedWsOrigin(originHeader, requestUrl, env) {
  if (originHeader === null) {
    const requireOrigin = [true, '1', 'true'].includes(env.REQUIRE_WS_ORIGIN);
    return !requireOrigin;
  }
  const origin = parseCanonicalOrigin(originHeader);
  if (!origin) return false;
  const allowed = env.ALLOWED_WS_ORIGINS;
  if (typeof allowed === 'string' && allowed.trim()) {
    return allowed.split(',').some(entry => parseCanonicalOrigin(entry.trim()) === origin);
  }
  const requestAllowed = requestUrl.protocol === 'https:'
    || (requestUrl.protocol === 'http:' && isLoopbackHost(requestUrl.hostname));
  return requestAllowed && origin === requestUrl.origin;
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const { pathname, searchParams } = url;
      if (pathname === '/ws/player' && request.method === 'GET') {
        if (!env.PLAYER_HMAC_SECRET) return error('NOT_CONFIGURED', 503);
        if (!isAllowedWsOrigin(request.headers.get('Origin'), url, env)) return error('FORBIDDEN_ORIGIN', 403);
        const seat = await verifySeatToken(searchParams.get('token'), env.PLAYER_HMAC_SECRET);
        if (!seat) return error('UNAUTHORIZED', 401);
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return error('UPGRADE_REQUIRED', 426);
        // Construct the identity here. Never forward the query, cookies or supplied identity headers.
        return await forward(env, pathname, { headers: { Upgrade: 'websocket', 'X-Seat': JSON.stringify(seat) } });
      }

      if (pathname.startsWith('/api/admin/')) {
        if (!env.ADMIN_BEARER_SECRET) return error('NOT_CONFIGURED', 503);
        if (!timingSafeEqualStr(request.headers.get('Authorization'), 'Bearer ' + env.ADMIN_BEARER_SECRET)) {
          return error('UNAUTHORIZED', 401);
        }
        if (request.method === 'GET' || request.method === 'HEAD') {
          return await forward(env, pathname.slice(4), { method: request.method });
        }
        let read;
        try {
          read = await readBoundedBody(request, MAX_ADMIN_BODY_BYTES);
        } catch {
          return error('INVALID_JSON', 400);
        }
        if (!read.ok) return error(read.code, read.status);
        return await forward(env, pathname.slice(4), { method: request.method, body: read.bytes });
      }
      if (pathname === '/api/public/state' && request.method === 'GET') {
        const response = await forward(env, '/public/state');
        return new Response(response.body, { status: response.status, headers: {
          'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        } });
      }
      if (pathname.startsWith('/api/') || pathname.startsWith('/ws/')) return error('NOT_FOUND', 404);
      return await env.ASSETS.fetch(request);
    } catch {
      return error('INTERNAL_ERROR', 500);
    }
  },
};
