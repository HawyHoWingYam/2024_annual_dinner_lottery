import { TEAM_IDS } from './hmac.js';
import { RaceCore } from './raceCore.js';

const commands = ['round', 'countdown', 'publish', 'abort', 'reset', 'revoke'];
export const ADMIN_OPS_MAX_ROWS = 500;
export const RECOVERY_CLOCK_SKEW_MS = 2_000;
export const MAX_ADMIN_BODY_BYTES = 65_536;
export const WS_BUCKET_CAPACITY = 12;
export const WS_REFILL_PER_MS = 2 / 1000;
export const WS_MAX_RATE_VIOLATIONS = 3;
export const WS_MAX_INVALID_FRAMES = 5;
export const SEAT_LIMIT_WINDOW_MS = 60_000;
export const SEAT_LIMIT_MAX_ENTRIES = 2048;
export const WS_RECONNECT_WINDOW_MS = 30_000;
export const WS_RECONNECT_MAX_PER_WINDOW = 10;
export const WS_PENALTY_COOLDOWN_MS = 10_000;
const json = (body, status = 200) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});
const error = (code, status) => json({ ok: false, code }, status);

export async function readBoundedBody(request, maxBytes = MAX_ADMIN_BODY_BYTES) {
  const length = request.headers.get('Content-Length')?.trim();
  if (length && /^\d+$/.test(length) && Number(length) > maxBytes) {
    await request.body?.cancel?.().catch(() => {});
    return { ok: false, code: 'PAYLOAD_TOO_LARGE', status: 413 };
  }
  if (!request.body) return { ok: true, bytes: new Uint8Array(0) };

  const chunks = [];
  let total = 0;
  const reader = request.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      if (total + chunk.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, code: 'PAYLOAD_TOO_LARGE', status: 413 };
      }
      if (chunk.byteLength) chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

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
    this.maxSeenBatch = 0;
    this.lastWallMs = null;
    this.lobbyReconciled = false;
    this.seatLimits = new Map();
    this.alarmScheduled = false;
    this.checkpointDirty = false;
    this.adminOpsCount = null;
    this.lastAdminOpAt = null;
  }

  restoreRecoveryProgress() {
    const { roundId, recoveryWatermark, lastCheckpointAt, seats } = this.core;
    const sameRound = roundId && (recoveryWatermark == null || recoveryWatermark.roundId === roundId);
    const wm = sameRound ? recoveryWatermark : null;
    const wmWall = Number.isSafeInteger(wm?.lastWallMs) ? wm.lastWallMs : null;
    const coreWall = sameRound && Number.isSafeInteger(lastCheckpointAt) ? lastCheckpointAt : null;
    this.maxSeenBatch = wm?.maxSeenBatch ?? 0;
    this.lastWallMs = wmWall !== null && coreWall !== null ? Math.max(wmWall, coreWall) : (wmWall ?? coreWall);
    for (const seat of seats.values()) {
      for (const seq of seat.acceptedBatches.keys()) {
        this.maxSeenBatch = Math.max(this.maxSeenBatch, seq);
      }
    }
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
    this.checkpointDirty = false;
    this.adminOpsCount = null;
    this.lastAdminOpAt = null;
    const core = this.core;
    core.telemetry.alarmSkips ??= 0;
    this.resumed = !!row && core.active;
    this.lobbyReconciled = false;
    this.restoreRecoveryProgress();
    if (row && core.active && core.startAt !== null) {
      const now = Date.now();
      const { lastWallMs, maxSeenBatch } = this;
      if (lastWallMs !== null && now < lastWallMs) {
        // A backwards step makes the elapsed time since the checkpoint unknowable.
        core.recoveryThrough = core.batchCount;
      } else {
        // Cover one alarm interval of unflushed batches even on a fast reload.
        const refNow = lastWallMs !== null ? Math.max(now, lastWallMs + 1000) : now;
        const skewMarginMs = Math.min(RECOVERY_CLOCK_SKEW_MS,
          Math.max(0, Math.floor((core.batchIntervalMs - 1000) / 2)));
        const eligible = Math.floor((refNow - core.startAt + 500 + skewMarginMs) / core.batchIntervalMs);
        const floorBatch = Math.max(eligible, maxSeenBatch);
        core.recoveryThrough = Math.max(core.recoveryThrough, Math.min(core.batchCount, floorBatch));
      }
    }
  }

  write(sql, ...args) {
    const cursor = this.ctx.storage.sql.exec(sql, ...args);
    this.core.telemetry.sqliteWrites += cursor.rowsWritten;
  }

  checkpoint(now = Date.now()) {
    // Include this write in the persisted counter. Read the actual SQL cursor
    // as well, so a change to the schema's write cost shows up in telemetry.
    const { telemetry } = this.core;
    telemetry.sqliteWrites++;
    const { roundId } = this.core;
    this.lastWallMs = roundId ? Math.max(this.lastWallMs ?? -Infinity, now) : null;
    this.core.lastCheckpointAt = this.lastWallMs;
    this.core.recoveryWatermark = roundId
      ? { roundId, maxSeenBatch: this.maxSeenBatch, lastWallMs: this.lastWallMs }
      : null;
    const result = this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO kv_checkpoint (k, v) VALUES ('state', ?)", this.core.toCheckpointJson());
    telemetry.sqliteWrites += result.rowsWritten - 1;
    this.checkpointDirty = false;
  }

  async scheduleAlarm(time) {
    this.alarmScheduled = true;
    await this.ctx.storage.setAlarm(time);
  }

  async clearAlarm() {
    this.alarmScheduled = false;
    await this.ctx.storage.deleteAlarm();
  }

  async wakeLobbyAlarm(now) {
    if (this.core.state === 'LOBBY' && !this.alarmScheduled) {
      this.core.telemetry.alarmWrites++;
      await this.scheduleAlarm(now + 1000);
    }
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
    if (alarm) this.alarmScheduled = false;
    if (!core.active) return;
    if (core.state === 'LOBBY') this.reconcileLobbySeats(now);
    core.advanceClock(now);
    if (alarm || !core.active) {
      // Park clean lobbies even with open sockets. Flush disconnected seats once.
      const lobby = core.state === 'LOBBY';
      if (lobby && !this.checkpointDirty) {
        if (alarm) core.telemetry.alarmSkips = (core.telemetry.alarmSkips ?? 0) + 1;
        return;
      }
      if (alarm) core.telemetry.alarmInvocations++;
      const schedule = lobby ? this.ctx.getWebSockets('player').some(ws => ws.readyState === 1) : core.active;
      if (schedule || !alarm) core.telemetry.alarmWrites++;
      try {
        this.ctx.storage.transactionSync(() => this.checkpoint(now));
      } catch (err) {
        this.core = null;
        throw err;
      }
      if (schedule) {
        const boundary = { COUNTDOWN: core.startAt, RUNNING: core.endAt, SETTLING: core.sealAt }[core.state];
        await this.scheduleAlarm(Math.min(now + 1000, boundary ?? Infinity));
      } else if (!alarm) {
        await this.clearAlarm();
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
      try {
        const read = await readBoundedBody(request, MAX_ADMIN_BODY_BYTES);
        if (!read.ok) return error(read.code, read.status);
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(read.bytes));
      } catch {
        return error('INVALID_JSON', 400);
      }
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

  maxAdminOps() {
    const cap = Number(this.env?.ADMIN_OPS_MAX_ROWS);
    return Number.isSafeInteger(cap) && cap > 0 ? cap : ADMIN_OPS_MAX_ROWS;
  }

  async admin(name, body, now) {
    const { storage } = this.ctx;
    const { opId, seatNonce } = body;
    const requestKey = name + JSON.stringify(body, Object.keys(body).sort());
    const [saved] = storage.sql.exec('SELECT response_json FROM admin_ops WHERE op_id = ?', opId).toArray();
    const core = this.core;
    const records = core.revocationOpRecords;
    if (saved || (records && Object.hasOwn(records, opId))) {
      const replay = saved ? JSON.parse(saved.response_json) : records[opId];
      if (replay.requestKey !== requestKey) return error('OP_ID_REUSED', 409);
      if (name === 'revoke' && replay.result.ok) this.closeRevoked(seatNonce, replay.result.minVer);
      return json(replay.result, replay.status);
    }

    // Legacy checkpoints retain the result but cannot prove the original request.
    if (core.revocationOps.has(opId)) return error('OP_ID_REUSED', 409);
    const wasActive = core.active;
    const wasDirty = this.checkpointDirty;
    const before = core.toCheckpointJson();
    const result = { ...this.command(name, body, now), opId, ...core.clock(now) };
    const status = result.ok ? 200 : 409;
    const startRound = result.ok && name === 'round';
    const startCountdown = result.ok && name === 'countdown';
    const stop = result.ok && name === 'abort' && wasActive;
    if (startRound || startCountdown || stop) core.telemetry.alarmWrites++;
    try {
      storage.transactionSync(() => {
        if (startRound || (result.ok && name === 'reset')) {
          this.maxSeenBatch = 0;
          this.lastWallMs = null;
          this.core.lastCheckpointAt = null;
        }
        if (name === 'revoke' && result.ok) {
          // JSON parsing restores Object.prototype. Define even "__proto__" as data.
          core.revocationOpRecords ??= Object.create(null);
          Object.defineProperty(core.revocationOpRecords, opId, {
            value: { requestKey, result, status }, enumerable: true,
          });
          this.write('INSERT OR REPLACE INTO revocations (seat_nonce, min_ver, op_id, updated_at) VALUES (?, ?, ?, ?)',
            seatNonce, result.minVer, opId, now);
        }
        if (this.adminOpsCount === null) {
          const [meta] = storage.sql.exec('SELECT COUNT(*) AS n, COALESCE(MAX(created_at), 0) AS max_at FROM admin_ops').toArray();
          this.adminOpsCount = meta?.n ?? 0;
          this.lastAdminOpAt = meta?.max_at ?? 0;
        }
        // Keep insertion order even when commands share a millisecond.
        const opCreatedAt = Math.max(now, this.lastAdminOpAt + 1);
        this.write('INSERT INTO admin_ops (op_id, response_json, created_at) VALUES (?, ?, ?)',
          opId, JSON.stringify({ requestKey, result, status }), opCreatedAt);
        this.adminOpsCount++;
        this.lastAdminOpAt = opCreatedAt;
        const cap = this.maxAdminOps();
        if (this.adminOpsCount > cap) {
          this.write('DELETE FROM admin_ops WHERE op_id NOT IN (SELECT op_id FROM admin_ops ORDER BY created_at DESC, op_id DESC LIMIT ?)', cap);
          this.adminOpsCount = cap;
        }
        this.checkpoint(now);
      });
    } catch (err) {
      this.core = RaceCore.fromCheckpointJson(before);
      this.restoreRecoveryProgress();
      this.checkpointDirty = wasDirty;
      this.adminOpsCount = null;
      this.lastAdminOpAt = null;
      throw err;
    }
    if (startRound) await this.scheduleAlarm(now + 1000);
    else if (startCountdown) await this.scheduleAlarm(Math.min(now + 1000, core.startAt ?? Infinity));
    if (stop) await this.clearAlarm();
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
    if (!this.resumed || identity.roundId !== this.core.roundId || !this.core.active) return false;
    const { teamId, seatNonce, connEpoch, ver, connectedAt } = identity;
    if (connEpoch <= (this.core.seats.get(seatNonce)?.connEpoch ?? 0)) return false;
    const seenAt = Number.isSafeInteger(connectedAt) ? connectedAt : now;
    const claim = this.core.claimSeat(seatNonce, teamId, ver, seenAt);
    if (!claim.ok) return false;
    this.core.seats.get(seatNonce).connEpoch = connEpoch;
    this.checkpointDirty = true;
    return true;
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

  getSeatLimit(seatNonce, now) {
    const limits = this.seatLimits;
    let entry = limits.get(seatNonce);
    if (entry) {
      limits.delete(seatNonce);
      entry.tokens = Math.min(WS_BUCKET_CAPACITY, entry.tokens + Math.max(0, now - entry.lastAt) * WS_REFILL_PER_MS);
      entry.lastAt = now;
      entry.connectTimes = entry.connectTimes.filter(ts => now - ts < WS_RECONNECT_WINDOW_MS);
      if (entry.lastViolationAt > 0 && now - entry.lastViolationAt >= SEAT_LIMIT_WINDOW_MS) {
        entry.rateViolations = entry.invalidFrames = entry.lastViolationAt = 0;
      }
      if (entry.blockedUntil > 0 && now >= entry.blockedUntil) {
        entry.blockedUntil = 0;
        entry.blockReason = null;
      }
    } else {
      if (limits.size >= SEAT_LIMIT_MAX_ENTRIES) {
        for (const [key, e] of limits) {
          if (now - e.lastAt >= SEAT_LIMIT_WINDOW_MS && now >= e.blockedUntil
              && e.connectTimes.every(ts => now - ts >= WS_RECONNECT_WINDOW_MS)) limits.delete(key);
        }
        while (limits.size >= SEAT_LIMIT_MAX_ENTRIES) limits.delete(limits.keys().next().value);
      }
      entry = {
        tokens: WS_BUCKET_CAPACITY, lastAt: now, rateViolations: 0, invalidFrames: 0,
        lastViolationAt: 0, connectTimes: [], blockedUntil: 0, blockReason: null,
      };
    }
    limits.set(seatNonce, entry);
    return entry;
  }

  async upgrade(request, now) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return error('UPGRADE_REQUIRED', 426);
    const { teamId, seatNonce, ver } = JSON.parse(request.headers.get('X-Seat'));
    const limit = this.getSeatLimit(seatNonce, now);
    const [client, server] = Object.values(new WebSocketPair());
    if (limit.connectTimes.length >= WS_RECONNECT_MAX_PER_WINDOW) {
      limit.blockedUntil = Math.max(limit.blockedUntil, now + WS_PENALTY_COOLDOWN_MS);
      limit.blockReason ??= 'RATE_LIMITED';
    }
    if (now < limit.blockedUntil) {
      this.ctx.acceptWebSocket(server);
      close(server, 1008, limit.blockReason || 'RATE_LIMITED');
      return new Response(null, { status: 101, webSocket: client });
    }
    limit.connectTimes.push(now);
    const peers = this.ctx.getWebSockets('seat:' + seatNonce);
    if (this.resumed) {
      for (const peer of peers) this.restoreClaim(peer.deserializeAttachment(), now);
    }
    const claim = this.core.claimSeat(seatNonce, teamId, ver, now);
    if (!claim.ok) {
      this.ctx.acceptWebSocket(server);
      close(server, claim.code === 'TOKEN_REVOKED' ? 4003 : 4004, claim.code);
    } else {
      const { connEpoch } = claim;
      this.ctx.acceptWebSocket(server, ['player', 'team:' + teamId, 'seat:' + seatNonce]);
      server.serializeAttachment({ teamId, seatNonce, ver, connEpoch, roundId: this.core.roundId, connectedAt: now });
      this.core.telemetry.wsAccepted++;
      this.checkpointDirty = true;
      await this.wakeLobbyAlarm(now);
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
    const limit = this.getSeatLimit(seatNonce, now);
    if (limit.tokens < 1) {
      limit.rateViolations++;
      limit.lastViolationAt = now;
      if (limit.rateViolations >= WS_MAX_RATE_VIOLATIONS) {
        limit.blockedUntil = now + WS_PENALTY_COOLDOWN_MS;
        limit.blockReason = 'RATE_LIMITED';
        return close(ws, 1008, limit.blockReason);
      }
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
      if (result.ok) {
        for (const seq of result.ackedSeqs) this.maxSeenBatch = Math.max(this.maxSeenBatch, seq);
        this.checkpointDirty = true;
      }
    } else if (msg?.type === 'heartbeat') {
      result = core.heartbeat(seatNonce, connEpoch, now);
      if (result.ok) {
        this.checkpointDirty = true;
        await this.wakeLobbyAlarm(now);
      }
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
      limit.lastViolationAt = now;
      if (limit.invalidFrames >= WS_MAX_INVALID_FRAMES) {
        limit.blockedUntil = now + WS_PENALTY_COOLDOWN_MS;
        limit.blockReason = 'TOO_MANY_INVALID_FRAMES';
        close(ws, 1008, limit.blockReason);
      }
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
