import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';
import { TEAM_IDS } from '../cloud/src/hmac.js';
import { generateUniqueCodes, normalizeGameCode } from '../src/scoring/codeCheck.js';
import { renderPortal } from './cardRenderer.mjs';
import { checkParticipantCardSafety } from './cardSafety.mjs';
import { problem } from './store.mjs';

const snapshot = new URL('../../server/data/participants.csv', import.meta.url);
const now = () => new Date().toISOString();
const clean = value => typeof value === 'string' ? value.trim() : '';
const unique = values => [...new Set(values)];

function csv(text, required) {
  if (!clean(text)) throw problem('MISSING_CSV');
  try {
    return parse(text, {
      bom: true, trim: true, skip_empty_lines: true,
      // Discard every unrelated column, including the formal ticket, at parse time.
      columns(headers) {
        if (required.some(key => headers.filter(h => h === key).length !== 1)) throw problem('INVALID_HEADERS');
        return headers.map(h => required.includes(h) ? h : false);
      },
    });
  } catch (e) {
    throw problem(e.code === 'INVALID_HEADERS' ? e.code : 'INVALID_CSV');
  }
}

function duplicates(values) {
  const seen = new Set();
  return unique(values.filter(value => {
    if (seen.has(value)) return true;
    seen.add(value);
    return false;
  }));
}

function hasCompletedReissueOp(p, opId) {
  return p.lastReissueOpId === opId || (Array.isArray(p.reissueOpIds) && p.reissueOpIds.includes(opId));
}

function credentials(previous, count) {
  const existingCodes = new Set(previous.map(p => p.gameCode));
  if (existingCodes.size + count > 90000) throw problem('CODE_CAPACITY');
  const codes = generateUniqueCodes(count, { existingCodes });
  const nonces = new Set(previous.map(p => p.seatNonce));
  return () => {
    let seatNonce;
    do { seatNonce = randomBytes(8).toString('hex'); } while (nonces.has(seatNonce));
    nonces.add(seatNonce);
    return { gameCode: codes.pop(), seatNonce, tokenVersion: 1, checkedInAt: null, pendingReissue: null, reissueOpIds: [] };
  };
}

const cardSafetyOptions = config => config
  ? { portalBaseUrl: config.portalBaseUrl, mentiJoinUrl: config.mentiJoinUrl }
  : {};

export function validateRoster({ participants, importIssues = {}, config: embeddedConfig }, config = embeddedConfig) {
  const safetyOptions = cardSafetyOptions(config);
  const teamCounts = Object.fromEntries(TEAM_IDS.map(id => [id, { count: 0, tables: new Set() }]));
  const names = new Map();
  const unseatedParticipantIds = [], unmapped = new Set(), unsafeCardParticipants = [];
  for (const p of participants) {
    if (!names.has(p.name)) names.set(p.name, []);
    names.get(p.name).push(p.department);
    const unsafeFields = checkParticipantCardSafety(p, safetyOptions);
    if (unsafeFields.length) unsafeCardParticipants.push({ participantId: p.participantId, fields: unsafeFields });
    if (!p.tableNo) unseatedParticipantIds.push(p.participantId);
    else if (!TEAM_IDS.includes(p.teamId)) unmapped.add(p.tableNo);
    else {
      const team = teamCounts[p.teamId];
      team.count++;
      team.tables.add(p.tableNo);
    }
  }
  const counts = Object.values(teamCounts).map(team => {
    team.tables = [...team.tables].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    return team.count;
  });
  const errors = {
    duplicateParticipantIds: duplicates(participants.map(p => p.participantId)),
    duplicateSeatingIds: [], unknownSeatingParticipantIds: [], invalidTeamMappings: [],
    ...importIssues, unseatedParticipantIds, unmappedTables: [...unmapped], unsafeCardParticipants,
  };
  return {
    totalParticipants: participants.length, guestCount: participants.filter(p => p.isGuest).length,
    ineligibleCount: participants.filter(p => !p.eligible).length, ...errors,
    duplicateNames: [...names].filter(([, depts]) => depts.length > 1)
      .map(([name, departments]) => ({ name, count: departments.length, departments: unique(departments) })),
    teamCounts, balanceSpread: Math.max(...counts) - Math.min(...counts),
    readyToLock: counts.every(Boolean) && Object.values(errors).every(list => !list.length),
  };
}

function merge(previous, text, seating, mapping) {
  const rows = csv(text, ['participant_id', 'name', 'department', 'role', 'eligible']);
  const seats = csv(seating, ['participant_id', 'table_no']);
  const teams = csv(mapping, ['table_no', 'team_id']);
  if (rows.some(r => !r.participant_id || !r.name)) throw problem('MISSING_ID_OR_NAME');
  const ids = new Set(rows.map(r => r.participant_id));
  const byId = new Map(seats.map(r => [r.participant_id, r.table_no]));
  const byTable = new Map();
  const invalidTeamMappings = [];
  for (const { table_no: tableNo, team_id: teamId } of teams) {
    if (!tableNo || !TEAM_IDS.includes(teamId) || byTable.has(tableNo)) {
      invalidTeamMappings.push({ tableNo, teamId });
    } else byTable.set(tableNo, teamId);
  }
  const old = new Map(previous.map(p => [p.participantId, p]));
  const walkIns = previous.filter(p => p.walkIn);
  if (walkIns.some(p => ids.has(p.participantId))) throw problem('WALKIN_ID_CONFLICT', 409);
  if (previous.some(p => p.pendingReissue && !p.walkIn && !ids.has(p.participantId))) {
    throw problem('PENDING_CLOUD_REVOKE', 409);
  }
  const fresh = credentials(previous, rows.length - [...ids].filter(id => old.has(id)).length);
  const participants = rows.map(row => {
    const participantId = row.participant_id;
    const tableNo = byId.get(participantId) || '';
    const retained = old.get(participantId);
    old.delete(participantId);
    return {
      ...(retained || fresh()), participantId, name: row.name, department: row.department, tableNo,
      teamId: byTable.get(tableNo) || null, isGuest: row.role.toUpperCase() === 'GUEST',
      eligible: row.eligible.toUpperCase() === 'Y', walkIn: false,
    };
  });
  for (const walkIn of walkIns) {
    participants.push({ ...walkIn, teamId: byTable.get(walkIn.tableNo) || walkIn.teamId });
  }
  return {
    participants, importIssues: {
      duplicateSeatingIds: duplicates(seats.map(r => r.participant_id)),
      unknownSeatingParticipantIds: [...byId.keys()].filter(id => !ids.has(id)),
      invalidTeamMappings,
    },
    sourceCsvSha256: createHash('sha256').update(text).digest('hex'),
  };
}

function safeView(p) {
  const { participantId, name, department, tableNo, teamId, gameCode, tokenVersion, checkedInAt, pendingReissue, walkIn } = p;
  const { opId, targetVer, requestedAt, lastError } = pendingReissue ?? {};
  return { participantId, name, department, tableNo, teamId, gameCode, tokenVersion, checkedInAt,
    pendingReissue: pendingReissue ? { opId, targetVer, requestedAt, lastError } : null, walkIn };
}

export function findParticipant(roster, { participantId, gameCode }) {
  const code = normalizeGameCode(gameCode);
  if (!participantId && !gameCode) throw problem('MISSING_IDENTIFIER');
  if (gameCode && !code.valid) throw problem('INVALID_CODE');
  const matches = roster.participants.filter(p => (!participantId || p.participantId === participantId) &&
    (!gameCode || p.gameCode === code.normalized));
  if (!matches.length) throw problem('PARTICIPANT_NOT_FOUND', 404);
  if (matches.length > 1) throw problem('AMBIGUOUS_PARTICIPANT', 409);
  return matches[0];
}

function cloudOrigin(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return '';
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return '';
  return url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)) ? url.origin : '';
}

function secretHash(value) {
  return typeof value === 'string' && value ? createHash('sha256').update(value).digest('hex') : '';
}

function reissueBinding(secrets) {
  return { cloudOrigin: cloudOrigin(secrets?.cloudBaseUrl), playerSecretHash: secretHash(secrets?.playerHmacSecret) };
}

function bindingMatches(a, b) {
  return a.cloudOrigin === b.cloudOrigin && a.playerSecretHash === b.playerSecretHash;
}

export function hasCloudConfig({ cloudBaseUrl, adminBearerSecret } = {}) {
  return Boolean(adminBearerSecret && cloudOrigin(cloudBaseUrl));
}

async function revoke(secrets, body) {
  const origin = cloudOrigin(secrets?.cloudBaseUrl);
  if (!secrets?.adminBearerSecret || !origin) return { ok: false, code: 'CLOUD_NOT_CONFIGURED' };
  const response = await fetch(origin + '/api/admin/revoke', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Bearer ' + secrets.adminBearerSecret, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return response.ok ? response.json() : { ok: false };
}

function summary(roster, config) {
  const { locked, lockedAt, sourceCsvSha256, participants } = roster;
  return { locked, lockedAt, sourceCsvSha256, checkedInCount: participants.filter(p => p.checkedInAt).length,
    pendingCount: participants.filter(p => p.pendingReissue).length, validation: validateRoster(roster, config) };
}

async function issued({ p, config, secrets, opId }) {
  return {
    ok: true, status: 'ACKED', opId, gameCode: p.gameCode, tokenVersion: p.tokenVersion,
    ...await renderPortal(p, config, secrets.playerHmacSecret), participant: safeView(p),
  };
}

export function createRosterService({ store, cloudAdminClient }) {
  const inFlightReissues = new Map();
  const mutate = fn => store.withLock(async () => {
    await store.ready;
    return fn(await store.read('roster'));
  });
  async function save(roster, action, actor, details) {
    await store.write('roster', roster);
    await store.audit(action, actor, details);
  }
  return {
    async summary() {
      await store.ready;
      const [roster, config] = await Promise.all([store.read('roster'), store.read('config')]);
      return summary(roster, config);
    },

    importRoster({ participantsCsvText, seatingCsvText, teamMapCsvText, useFormalSnapshot, actor }) {
      return mutate(async roster => {
        if (roster.locked) throw problem('ROSTER_LOCKED', 409);
        const config = await store.read('config');
        const text = useFormalSnapshot === true ? await readFile(snapshot, 'utf8') : participantsCsvText;
        Object.assign(roster, merge(roster.participants, text, seatingCsvText, teamMapCsvText));
        await save(roster, 'ROSTER_IMPORT', actor, { sha256: roster.sourceCsvSha256, count: roster.participants.length });
        return summary(roster, config);
      });
    },

    lockRoster({ actor, force = false } = {}) {
      return mutate(async roster => {
        const config = await store.read('config');
        if (!roster.locked) {
          if (!validateRoster(roster, config).readyToLock && force !== true) throw problem('ROSTER_NOT_READY', 409);
          roster.locked = true;
          roster.lockedAt = now();
          await save(roster, 'ROSTER_LOCK', actor, { force: force === true, sha256: roster.sourceCsvSha256 });
        }
        return summary(roster, config);
      });
    },

    registerWalkIn({ name, department, tableNo, teamId, isGuest = true, actor }) {
      return mutate(async roster => {
        tableNo = clean(String(tableNo ?? ''));
        const cleanName = clean(name);
        const cleanDepartment = clean(department);
        if (!cleanName || !tableNo || !TEAM_IDS.includes(teamId)) throw problem('INVALID_WALKIN');
        const config = await store.read('config');
        const participantId = 'WALKIN-' + randomBytes(8).toString('hex');
        if (checkParticipantCardSafety({
          participantId, name: cleanName, department: cleanDepartment, tableNo, teamId,
        }, cardSafetyOptions(config)).length) {
          throw problem('UNSAFE_CARD_OUTPUT', 422);
        }
        if (roster.participants.some(p => p.tableNo === tableNo && p.teamId !== teamId)) {
          throw problem('TABLE_TEAM_CONFLICT', 409);
        }
        const p = { participantId, walkIn: true,
          name: cleanName, department: cleanDepartment, tableNo, teamId, isGuest: isGuest !== false,
          eligible: false, ...credentials(roster.participants, 1)() };
        roster.participants.push(p);
        await save(roster, 'WALKIN', actor, { participantId: p.participantId });
        return safeView(p);
      });
    },

    async searchParticipants(query = '') {
      await store.ready;
      const normalize = value => value.normalize('NFKC').replace(/\s/g, '').toLowerCase();
      const q = normalize(clean(query));
      return (await store.read('roster')).participants.filter(p =>
        [p.name, p.department, p.tableNo, p.gameCode].some(value => normalize(value).includes(q))).map(safeView);
    },

    checkIn(input) {
      return mutate(async roster => {
        const p = findParticipant(roster, input);
        const repeated = Boolean(p.checkedInAt);
        p.checkedInAt ??= now();
        await save(roster, 'CHECK_IN', input.actor, { participantId: p.participantId, repeated });
        return safeView(p);
      });
    },

    async reissueCard(input) {
      const intent = await mutate(async roster => {
        const p = findParticipant(roster, input);
        if (!TEAM_IDS.includes(p.teamId)) throw problem('INVALID_TEAM');
        const opId = input.opId ?? p.pendingReissue?.opId ?? randomUUID();
        if (typeof opId !== 'string' || !/^[\w.:-]{1,128}$/.test(opId)) throw problem('INVALID_OP');
        if (p.pendingReissue && opId !== p.pendingReissue.opId) throw problem('REISSUE_CONFLICT', 409);
        const [config, secrets] = await Promise.all([store.read('config'), store.read('secrets')]);
        if (!p.pendingReissue && opId === p.lastReissueOpId) return { p, config, secrets, opId };
        if (hasCompletedReissueOp(p, opId)) throw problem('OP_ID_CONFLICT', 409);
        if (roster.participants.some(other => other !== p &&
          (other.pendingReissue?.opId === opId || hasCompletedReissueOp(other, opId)))) throw problem('OP_ID_CONFLICT', 409);
        const active = inFlightReissues.get(p.participantId);
        if (active) {
          if (active.opId !== opId) throw problem('REISSUE_CONFLICT', 409);
          return { join: active.promise };
        }
        if (!p.pendingReissue && !cloudAdminClient && !hasCloudConfig(secrets)) {
          throw problem('CLOUD_NOT_CONFIGURED', 409);
        }

        // Persist intent first. A crash after remote success must replay the same Worker operation.
        const binding = reissueBinding(secrets);
        if (!p.pendingReissue) {
          p.pendingReissue = { opId, targetVer: p.tokenVersion + 1, requestedAt: now(), lastError: null, ...binding };
          await store.write('roster', roster);
        } else if (p.pendingReissue.cloudOrigin === undefined || p.pendingReissue.playerSecretHash === undefined) {
          Object.assign(p.pendingReissue, binding);
          await store.write('roster', roster);
        } else if (!bindingMatches(p.pendingReissue, binding)) {
          p.pendingReissue.lastError = 'REISSUE_CONFIG_CHANGED';
          await save(roster, 'REISSUE_CONFIG_CHANGED', input.actor, {
            participantId: p.participantId, opId, targetVer: p.pendingReissue.targetVer,
            expectedOrigin: p.pendingReissue.cloudOrigin, currentOrigin: binding.cloudOrigin,
          });
          throw problem('REISSUE_CONFIG_CHANGED', 409);
        }
        const { promise, resolve: resolveOp, reject: rejectOp } = Promise.withResolvers();
        promise.catch(() => {});
        const entry = { opId, promise };
        inFlightReissues.set(p.participantId, entry);
        return { participantId: p.participantId, opId, targetVer: p.pendingReissue.targetVer,
          seatNonce: p.seatNonce, secrets, binding, entry, resolveOp, rejectOp };
      });

      if (intent.p) return issued(intent);
      if (intent.join) {
        const result = await intent.join;
        return { ...result, ...(result.participant && { participant: { ...result.participant } }) };
      }
      const { participantId, opId, targetVer, seatNonce, secrets, entry, resolveOp, rejectOp } = intent;
      const cleanup = () => {
        if (inFlightReissues.get(participantId) === entry) inFlightReissues.delete(participantId);
      };
      try {
        // Neither the remote operation nor callers waiting on it may hold the store lock.
        const body = { opId, seatNonce, minVer: targetVer };
        let ack;
        try {
          ack = cloudAdminClient ? await cloudAdminClient.revokeSeat(body) : await revoke(secrets, body);
        } catch {
          ack = { ok: false };
        }

        const outcome = await mutate(async roster => {
          try {
            const [config, currentSecrets] = await Promise.all([store.read('config'), store.read('secrets')]);
            const currentBinding = reissueBinding(currentSecrets);
            const p = roster.participants.find(item => item.participantId === participantId);
            if (!p) throw problem('PARTICIPANT_NOT_FOUND', 404);
            if (p.pendingReissue?.opId !== opId) {
              if (!p.pendingReissue && p.lastReissueOpId === opId) return { p, config, secrets: currentSecrets, opId };
              throw problem('REISSUE_CONFLICT', 409);
            }
            if (p.pendingReissue.targetVer !== targetVer || p.seatNonce !== seatNonce) {
              throw problem('REISSUE_CONFLICT', 409);
            }
            const details = { participantId, opId, targetVer };
            if (!bindingMatches(p.pendingReissue, currentBinding) || !bindingMatches(intent.binding, currentBinding)) {
              p.pendingReissue.lastError = 'REISSUE_CONFIG_CHANGED';
              await save(roster, 'REISSUE_CONFIG_CHANGED', input.actor, { ...details,
                expectedOrigin: p.pendingReissue.cloudOrigin, currentOrigin: currentBinding.cloudOrigin });
              throw problem('REISSUE_CONFIG_CHANGED', 409);
            }
            if (ack?.ok !== true || ack.opId !== opId ||
                !Number.isSafeInteger(ack.minVer) || ack.minVer < targetVer) {
              const error = ack?.code === 'CLOUD_NOT_CONFIGURED' ? ack.code : 'CLOUD_REVOKE_FAILED';
              p.pendingReissue.lastError = error;
              await save(roster, 'REISSUE_PENDING', input.actor, { ...details, error });
              return { ok: false, status: 'PENDING_CLOUD_REVOKE', opId, targetVer, gameCode: p.gameCode,
                backupMentiUrl: config.mentiJoinUrl, error };
            }
            p.tokenVersion = Math.max(targetVer, ack.minVer);
            const history = Array.isArray(p.reissueOpIds) ? [...p.reissueOpIds] : [];
            if (p.lastReissueOpId && !history.includes(p.lastReissueOpId)) history.push(p.lastReissueOpId);
            if (!history.includes(opId)) history.push(opId);
            p.reissueOpIds = history;
            p.lastReissueOpId = opId;
            p.pendingReissue = null;
            await save(roster, 'REISSUE_ACK', input.actor, { ...details, tokenVersion: p.tokenVersion });
            return { p, config, secrets: currentSecrets, opId };
          } finally {
            cleanup();
          }
        });
        const result = outcome.p ? await issued(outcome) : outcome;
        resolveOp(result);
        return result;
      } catch (error) {
        rejectOp(error);
        throw error;
      } finally {
        cleanup(); // Also cover failures before the final lock callback runs.
      }
    },
  };
}
