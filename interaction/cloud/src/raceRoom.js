import { TEAM_IDS } from './hmac.js';
import { RaceCore } from './raceCore.js';

const commands = ['round', 'countdown', 'publish', 'abort', 'reset', 'revoke'];
const WS_BUCKET_CAPACITY = 12;
const WS_REFILL_PER_MS = 2 / 1000;
const WS_MAX_RATE_VIOLATIONS = 3;
const WS_MAX_INVALID_FRAMES = 5;
const json = (body, status = 200) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store' },
});
const error = (code, status) => json({ ok: false, code }, status);

function close(ws, code, reason) {
  try { ws.close(code, reason); } catch { /* Already disconnected. */ }
}

function send(ws, text) {
  try { ws.send(text); } catch { close(ws, 1011, 'SEND_FAILED'); }
}

// Classic module Durable Object. All identity-bearing requests come from the
// Worker binding. No constructor I/O or per-socket listeners on hibernation.
export class RaceRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.core = null;
    this.lobbyReconciled = false;
    this.socketLimits = new WeakMap();
  }

  ensureLoaded() {
    if (this.core) return;
    const sql = this.ctx.storage.sql;
    // Store rows in their primary-key B-tree. A separate rowid B-tree doubles
    // the metered writes for these TEXT keys, even without secondary indexes.
    sql.exec('CREATE TABLE IF NOT EXISTS kv_checkpoint (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID');
    sql.exec('CREATE TABLE IF NOT EXISTS revocations (seat_nonce TEXT PRIMARY KEY, min_ver INTEGER NOT NULL, op_id TEXT NOT NULL, updated_at INTEGER NOT NULL) WITHOUT ROWID');
    sql.exec('CREATE TABLE IF NOT EXISTS admin_ops (op_id TEXT PRIMARY KEY, response_json TEXT NOT NULL, created_at INTEGER NOT NULL) WITHOUT ROWID');
    const [row] = sql.exec("SELECT v FROM kv_checkpoint WHERE k = 'state'").toArray();
    // Revocation floors are included in the same commit as their audit rows.
    this.core = row ? RaceCore.fromCheckpointJson(row.v) : new RaceCore();
    const core = this.core;
    this.resumed = !!row && core.active;
    this.lobbyReconciled = false;
    if (core.active && core.startAt !== null) {
      // A crash may have lost the last sub-second of RAM writes. Require replay
      // of every eligible batch through the interruption before publishing.
      const eligible = Math.floor((Date.now() - core.startAt + 500) / core.batchIntervalMs);
      core.recoveryThrough = Math.max(core.recoveryThrough, Math.min(core.batchCount, eligible));
    }
  }

  write(sql, ...args) {
    const cursor = this.ctx.storage.sql.exec(sql, ...args);
    this.core.telemetry.sqliteWrites += cursor.rowsWritten;
  }

  checkpoint() {
    // Include this write in the persisted counter. Read the actual SQL cursor
    // as well, so a change to the schema's write cost shows up in telemetry.
    const { telemetry } = this.core;
    telemetry.sqliteWrites++;
    const result = this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO kv_checkpoint (k, v) VALUES ('state', ?)", this.core.toCheckpointJson());
    telemetry.sqliteWrites += result.rowsWritten - 1;
  }

  async broadcastToTeams(messageObj) {
    const text = JSON.stringify(messageObj);
    const terminal = ['PUBLISHED', 'ABORTED'].includes(messageObj.state);
    const checkLock = messageObj.state === 'COUNTDOWN';
    for (const teamId of TEAM_IDS) {
      for (const ws of this.ctx.getWebSockets('team:' + teamId)) {
        if (ws.readyState !== 1) continue;
        if (checkLock && !this.core.lockedSeats.has(ws.deserializeAttachment().seatNonce)) {
          close(ws, 4004, 'LATE_JOIN_SPECTATE');
          continue;
        }
        send(ws, text);
        if (terminal) close(ws, 1000, 'ROUND_ENDED');
      }
      await Promise.resolve();
    }
  }

  announce(now) {
    return this.broadcastToTeams({ type: 'state', ...this.core.getPublicSnapshot(now) });
  }

  // Any event can be the first one at the cutoff. Commit the entire seal
  // synchronously before a snapshot, ACK or broadcast can expose it.
  async advance(now, alarm = false) {
    const core = this.core;
    const before = core.state;
    if (!core.active) return;
    if (core.state === 'LOBBY') this.reconcileLobbySeats(now);
    if (alarm) core.telemetry.alarmInvocations++;
    core.advanceClock(now);
    if (alarm || !core.active) {
      const schedule = core.active;
      if (schedule || !alarm) core.telemetry.alarmWrites++;
      try {
        this.ctx.storage.transactionSync(() => this.checkpoint());
      } catch (err) {
        this.core = null;
        throw err;
      }
      if (schedule) {
        const boundary = { COUNTDOWN: core.startAt, RUNNING: core.endAt, SETTLING: core.sealAt }[core.state];
        await this.ctx.storage.setAlarm(Math.min(now + 1000, boundary ?? Infinity));
      } else if (!alarm) {
        await this.ctx.storage.deleteAlarm();
      }
    }
    if (core.state !== before) await this.announce(now);
  }

  alarm() {
    this.ensureLoaded();
    return this.advance(Date.now(), true);
  }

  async fetch(request) {
    this.ensureLoaded();
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path.startsWith('/admin/')) {
      const name = path.slice(7);
      if (!commands.includes(name)) return error('NOT_FOUND', 404);
      let body;
      try { body = await request.json(); } catch { return error('INVALID_JSON', 400); }
      if (typeof body?.opId !== 'string' || !/^[\w.:-]{1,128}$/.test(body.opId)) return error('INVALID_OP', 400);
      const now = Date.now();
      await this.advance(now);
      return this.admin(name, body, now);
    }
    if (request.method !== 'GET') return error('METHOD_NOT_ALLOWED', 405);
    const now = Date.now();
    await this.advance(now);
    if (path === '/public/state') {
      if (this.core.state === 'LOBBY') this.reconcileLobbySeats(now);
      return json(this.core.getPublicSnapshot(now));
    }
    if (path === '/admin/snapshot') {
      if (this.core.state === 'LOBBY') this.reconcileLobbySeats(now);
      this.core.telemetry.connectedSockets = this.ctx.getWebSockets('player').filter(ws => ws.readyState === 1).length;
      return json(this.core.getAdminSnapshot(now));
    }
    if (path === '/ws/player') return this.upgrade(request, now);
    return error('NOT_FOUND', 404);
  }

  command(name, body, now) {
    const core = this.core;
    if (name !== 'round' && body.roundId !== undefined && body.roundId !== core.roundId) {
      return { ok: false, code: 'ROUND_MISMATCH' };
    }
    switch (name) {
      case 'round': return core.createRound(body);
      case 'countdown':
        this.reconcileLobbySeats(now);
        return core.startCountdown(now);
      case 'publish': return core.publish();
      case 'abort': return core.abort();
      case 'reset': return core.reset();
      case 'revoke': return core.applyRevocation(body, now);
    }
  }

  async admin(name, body, now) {
    const { storage } = this.ctx;
    const { opId, seatNonce } = body;
    const requestKey = name + JSON.stringify(body, Object.keys(body).sort());
    const [saved] = storage.sql.exec('SELECT response_json FROM admin_ops WHERE op_id = ?', opId).toArray();
    if (saved) {
      const replay = JSON.parse(saved.response_json);
      if (replay.requestKey !== requestKey) return error('OP_ID_REUSED', 409);
      if (name === 'revoke' && replay.result.ok) this.closeRevoked(seatNonce, replay.result.minVer);
      return json(replay.result, replay.status);
    }

    const core = this.core;
    const wasActive = core.active;
    const before = core.toCheckpointJson();
    const result = { ...this.command(name, body, now), opId, ...core.clock(now) };
    const status = result.ok ? 200 : 409;
    const start = result.ok && name === 'round';
    const stop = result.ok && name === 'abort' && wasActive;
    if (start || stop) core.telemetry.alarmWrites++;
    try {
      storage.transactionSync(() => {
        if (name === 'revoke' && result.ok) {
          this.write('INSERT OR REPLACE INTO revocations (seat_nonce, min_ver, op_id, updated_at) VALUES (?, ?, ?, ?)',
            seatNonce, result.minVer, opId, now);
        }
        this.write('INSERT INTO admin_ops (op_id, response_json, created_at) VALUES (?, ?, ?)',
          opId, JSON.stringify({ requestKey, result, status }), now);
        this.checkpoint();
      });
    } catch (err) {
      this.core = RaceCore.fromCheckpointJson(before);
      throw err;
    }
    if (start) await storage.setAlarm(now + 1000);
    if (stop) await storage.deleteAlarm();
    if (name === 'revoke' && result.ok) this.closeRevoked(seatNonce, result.minVer);
    if (result.ok && name !== 'revoke') await this.announce(now);
    return json(result, status);
  }

  closeRevoked(seatNonce, minVer) {
    for (const ws of this.ctx.getWebSockets('seat:' + seatNonce)) {
      if (ws.deserializeAttachment().ver < minVer) close(ws, 4003, 'TOKEN_REVOKED');
    }
  }

  // A hibernated attachment can be newer than the last 1s checkpoint.
  // Reconcile only this seat, without enumerating the room on wake-up.
  restoreClaim(identity, now) {
    if (!this.resumed || identity.roundId !== this.core.roundId || !this.core.active) return;
    const { teamId, seatNonce, connEpoch, ver, connectedAt } = identity;
    if (connEpoch <= (this.core.seats.get(seatNonce)?.connEpoch ?? 0)) return;
    const seenAt = Number.isSafeInteger(connectedAt) ? connectedAt : now;
    const claim = this.core.claimSeat(seatNonce, teamId, ver, seenAt);
    if (claim.ok) this.core.seats.get(seatNonce).connEpoch = connEpoch;
  }

  reconcileLobbySeats(now) {
    if (!this.resumed || this.core.state !== 'LOBBY' || this.lobbyReconciled) return;
    this.lobbyReconciled = true;
    for (const ws of this.ctx.getWebSockets('player')) {
      if (ws.readyState !== 1) continue;
      const identity = ws.deserializeAttachment();
      if (!identity || identity.roundId !== this.core.roundId) continue;
      this.restoreClaim(identity, now);
    }
  }

  upgrade(request, now) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return error('UPGRADE_REQUIRED', 426);
    const { teamId, seatNonce, ver } = JSON.parse(request.headers.get('X-Seat'));
    const peers = this.ctx.getWebSockets('seat:' + seatNonce);
    if (this.resumed) {
      for (const peer of peers) this.restoreClaim(peer.deserializeAttachment(), now);
    }
    const claim = this.core.claimSeat(seatNonce, teamId, ver, now);
    const [client, server] = Object.values(new WebSocketPair());
    if (!claim.ok) {
      this.ctx.acceptWebSocket(server);
      close(server, claim.code === 'TOKEN_REVOKED' ? 4003 : 4004, claim.code);
    } else {
      const { connEpoch } = claim;
      this.ctx.acceptWebSocket(server, ['player', 'team:' + teamId, 'seat:' + seatNonce]);
      server.serializeAttachment({ teamId, seatNonce, ver, connEpoch, roundId: this.core.roundId, connectedAt: now });
      this.core.telemetry.wsAccepted++;
      for (const peer of peers) {
        const att = peer.deserializeAttachment();
        if (!att || att.roundId !== this.core.roundId) close(peer, 4004, 'ROUND_CLOSED');
        else if (att.connEpoch < connEpoch) close(peer, 4009, 'SESSION_TAKEN_OVER');
      }
      send(server, JSON.stringify({ type: 'hello', ...claim, ...this.core.clock(now) }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    this.ensureLoaded();
    const now = Date.now();
    const core = this.core;
    core.telemetry.wsMessagesIn++;
    await this.advance(now);
    const seat = ws.deserializeAttachment();
    if (!seat || seat.roundId !== core.roundId) return close(ws, 4004, 'ROUND_CLOSED');
    const { seatNonce, connEpoch, ver } = seat;
    if (ver < (core.revokedMinVer.get(seatNonce) ?? 1)) return close(ws, 4003, 'TOKEN_REVOKED');
    let limit = this.socketLimits.get(ws);
    if (!limit) {
      limit = { tokens: WS_BUCKET_CAPACITY, lastAt: now, rateViolations: 0, invalidFrames: 0 };
      this.socketLimits.set(ws, limit);
    }
    const elapsed = Math.max(0, now - limit.lastAt);
    limit.tokens = Math.min(WS_BUCKET_CAPACITY, limit.tokens + elapsed * WS_REFILL_PER_MS);
    limit.lastAt = now;
    if (limit.tokens < 1) {
      limit.rateViolations++;
      if (limit.rateViolations >= WS_MAX_RATE_VIOLATIONS) return close(ws, 1008, 'RATE_LIMITED');
      return send(ws, JSON.stringify({
        type: 'ack', roundId: core.roundId, serverNow: now, ok: false, code: 'RATE_LIMITED',
      }));
    }
    limit.tokens -= 1;
    this.restoreClaim(seat, now);
    let msg;
    if (typeof message === 'string' && message.length <= 8192) {
      try { msg = JSON.parse(message); } catch { /* Respond below. */ }
    }
    let result;
    if (msg?.type === 'batch') {
      // Never accept an identity or epoch supplied in a frame.
      result = core.submitBatch({ ...msg, seatNonce, connEpoch }, now);
    } else if (msg?.type === 'heartbeat') {
      result = core.heartbeat(seatNonce, connEpoch, now);
    } else if (msg?.type === 'ping') {
      result = { ok: true };
    } else {
      result = { ok: false, code: 'INVALID_MESSAGE' };
    }
    send(ws, JSON.stringify({
      type: msg?.type === 'ping' ? 'pong' : 'ack', roundId: core.roundId,
      serverNow: now, seq: msg?.seq, ...result,
    }));
    if (result.code === 'INVALID_MESSAGE') {
      limit.invalidFrames++;
      if (limit.invalidFrames >= WS_MAX_INVALID_FRAMES) close(ws, 1008, 'TOO_MANY_INVALID_FRAMES');
    }
  }

  webSocketClose(ws, code, reason) {
    this.ensureLoaded();
    if (code === 1006) return;
    if ([1004, 1005, 1015].includes(code)) close(ws);
    else close(ws, code, reason);
  }

  webSocketError(ws) {
    this.ensureLoaded();
    close(ws, 1011, 'SOCKET_ERROR');
  }
}
