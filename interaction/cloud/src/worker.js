import { timingSafeEqualStr, verifySeatToken } from './hmac.js';
export { RaceRoom } from './raceRoom.js';

const error = (code, status) => Response.json({ ok: false, code }, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

function forward(env, path, init) {
  const id = env.RACE_ROOM.idFromName(env.ROOM_NAME ?? 'annual-dinner');
  return env.RACE_ROOM.get(id).fetch(new Request('https://room' + path, init));
}

export default {
  async fetch(request, env) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/ws/player' && request.method === 'GET') {
      if (!env.PLAYER_HMAC_SECRET) return error('NOT_CONFIGURED', 503);
      const seat = await verifySeatToken(searchParams.get('token'), env.PLAYER_HMAC_SECRET);
      if (!seat) return error('UNAUTHORIZED', 401);
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return error('UPGRADE_REQUIRED', 426);
      // Construct the identity here. Never forward the query, cookies or supplied identity headers.
      return forward(env, pathname, { headers: { Upgrade: 'websocket', 'X-Seat': JSON.stringify(seat) } });
    }

    if (pathname.startsWith('/api/admin/')) {
      if (!env.ADMIN_BEARER_SECRET) return error('NOT_CONFIGURED', 503);
      if (!timingSafeEqualStr(request.headers.get('Authorization'), 'Bearer ' + env.ADMIN_BEARER_SECRET)) {
        return error('UNAUTHORIZED', 401);
      }
      return forward(env, pathname.slice(4), { method: request.method, body: request.body, duplex: 'half' });
    }
    if (pathname === '/api/public/state' && request.method === 'GET') {
      const response = await forward(env, '/public/state');
      return new Response(response.body, { status: response.status, headers: {
        'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      } });
    }
    if (pathname.startsWith('/api/') || pathname.startsWith('/ws/')) return error('NOT_FOUND', 404);
    return env.ASSETS.fetch(request);
  },
};
