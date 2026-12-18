# Isolated Interaction Subsystem

Interaction runs the quiz, participant cards, race and game audio independently of the lottery.
The native ESM Express 5 server listens only on `127.0.0.1`, port `18890` by default
(`INTERACTION_PORT`). Open both windows on the control PC.

| Window | Default URL | Role |
| --- | --- | --- |
| A3 | `http://127.0.0.1:18890/` | Private operator console |
| B3 | `http://127.0.0.1:18890/projection.html` | Independent audience projection and audio, synced by SSE at `/api/interaction/events` |

Keep A3 off the projector. The server accepts only loopback `Host` values and requires an
exact match to the HTTP origin when `Origin` is supplied. Violations return `403 LOCAL_ONLY`.
Responses use CSP, `no-store`, `no-referrer` and `nosniff`.

Persistent local data stays outside Git in `%LOCALAPPDATA%\HanaMusubiInteractionData` or
`$env:INTERACTION_DATA_DIR`. `outsideRepo()` checks canonical paths and symlinks. Before first
use, restrict data and backup directories with Windows NTFS `icacls` to the operator, SYSTEM
and Administrators as described in the [operator runbook](docs/operator-interaction-runbook.md).

There is no runtime dependency on the lottery server and no read or write access to
`server/cache/state.json`. The only optional input from the lottery is an operator-triggered,
read-only UTF-8 snapshot of `server/data/participants.csv` via `useFormalSnapshot: true`.
See [ADR-0004](../docs/adr/0004-isolated-interaction-and-cloud-race.md).

## Prerequisites and rehearsal commands

Run each block from the repository root in Windows PowerShell 5.1. Use Node.js **>=22.13.0**
(prefer Node 24). Both packages declare `engines.node` as `>=22.0.0`, but the tests need
unflagged built-in `node:sqlite`. Allow Wrangler's `workerd` and `esbuild` postinstall scripts.

```powershell
npm.cmd --prefix interaction ci --ignore-scripts --no-audit --no-fund
npm.cmd --prefix interaction/cloud ci --no-audit --no-fund
npm.cmd --prefix interaction test
npm.cmd --prefix interaction/cloud test
```

Start A3 and B3 with a dedicated rehearsal directory. Keep this terminal for shutdown.

```powershell
$env:INTERACTION_DATA_DIR = Join-Path $env:LOCALAPPDATA 'HanaMusubiInteractionRehearsal'
npm.cmd --prefix interaction start
```

For P0A, place a three-question Mentimeter export in the indicated temporary location.
Inspect the redacted report and verify question mapping before locking the quiz.

```powershell
npm.cmd --prefix interaction run p0a -- "$env:TEMP\basic.xlsx" --questions 3 --out "$env:TEMP\p0a.json"
```

For P0B, prepare two distinct local test secrets in untracked `interaction/cloud/.dev.vars`
per the [P0B runbook](docs/p0b-runbook.md). Clear conflicting environment values.
Start Wrangler in another terminal at `http://127.0.0.1:8787`.

```powershell
npm.cmd --prefix interaction/cloud run dev
```

With Wrangler running, use a separate terminal for the local 700-player test.

```powershell
node --env-file=interaction/cloud/.dev.vars interaction/scripts/p0b-loadtest.mjs --url http://127.0.0.1:8787 --players 700 --rounds 3 --mode race --zero-team
```

Run the single-PC occlusion drill separately. Review the report before relying on window switching.

```powershell
npm.cmd --prefix interaction run drill:occlusion -- --duration-sec 600 --switch-interval-sec 60 --out "$env:TEMP\occlusion.json"
```

## Core subsystems and hardened wire contracts

**Version scope.** Paragraphs marked **Target** describe hardening absent from `1d202c5`.
Verify both ends of each contract before relying on it in a deployed build.

### Quiz scoring and deterministic pool lock

ExcelJS imports Mentimeter `.xlsx` files with SHA-256 deduplication. For correct count `C`,
raw score `S` and speed weight `W`, rank by the integer
`Score500 = (50000 - 1000W) * C + W * S`. Display `Score500 / 500` to two decimals.
Competition ranking keeps everyone tied at the Top N cutoff. The draw samples without
replacement using a partial Fisher–Yates shuffle driven by `crypto.randomInt`.

`quizService.mjs` caches the sanitized public projection in memory to avoid disk reads
every 500 ms during races. At the baseline, `lockRanking` checks the supplied `expectedSha256`
and the imported roster hash. Review eligibility again after edits before locking.

**Target.** Bind the reviewed pool to a deterministic `poolRevision`. Callers forward it as
`expectedPoolRevision` alongside `expectedSha256` so `lockRanking` rejects a stale preview
after roster or eligibility changes even when the workbook is unchanged.

### Participant cards and reissue safety

Sample five-digit bases from `10000–99999` without replacement and append a Damm check
digit. This yields 90,000 valid six-digit codes printed in groups of three (format `123 456`).
Double-sided printable HTML cards use SVG QR codes. `cardSafety.mjs` screens public content
under [ADR-0001](../docs/adr/0001-separate-display-label-from-eligibility-tier.md).

`reissueCard()` locks to save intent, unlocks for remote revocation, then locks to finalize.
No network I/O runs inside `store.withLock`. Retry with the same `opId` after interruption.
Completed IDs in `reissueOpIds` prevent duplicate issuance. **Hand over the replacement only
after a successful revoke ACK** with matching `opId` and integer `minVer >= targetVer`.

**Target.** Bind pending reissues to the active cloud origin and HMAC secret fingerprint.
Abort with `409 REISSUE_CONFIG_CHANGED` if either changes mid-reissue. At the baseline,
freeze configuration until completion. If it changes, withhold the card and verify revocation.

### A3 time and B3 projection resilience

**Target.** Pin A3 timestamps to `Asia/Hong_Kong` (HKT, UTC+8) regardless of host locale.
The baseline formats times with `zh-HK` using the host time zone. Check the PC is on HKT
before comparing console times with operator logs.

B3 `raceRenderer.js` derives charge checkpoint seconds from `batchIntervalMs / 1000`,
falling back to `5`. On SSE reconnect, the baseline resets cue sequence tracking so a
lower sequence after a restart or backward clock jump can advance without replaying old cues.

### B3 audio, byte ranges and emergency mute

`GET /api/interaction/audio/clip/:cueId` uses `resolveClip()` and Express `sendFile` at
the baseline. Clip lookup rejects symlinks and paths outside canonical audio directories.

**Target.** Stream via `audioService.readClipRange()` with `Accept-Ranges: bytes` and
`Content-Length`. Return `200 OK` for a full clip, `206 Partial Content` with `Content-Range`
for a valid range, or `416 RANGE_NOT_SATISFIABLE` for an invalid range. Support `HEAD`
with the corresponding headers and no body.

**Target.** In `audioService.mjs`, stamp every audio mutation with a monotonic
`audioRevision` and preempt in-flight broadcasts on `stopAll()`. B3 `gameAudio.js` must
discard snapshots when `rev < lastAudioRevision` or `incomingStopSeq < lastStopSeq`
so delayed SSE frames cannot unmute or replay cues. The baseline uses `stopSeq` alone.
For an emergency, mute the physical PA first, mute B3 from A3 and confirm silence.
The lottery stage panic control does not silence B3.

#### CC0 B3 audio pack staging

1. Prepare all 13 Cantonese cues using the filenames in the [manifest](audio/manifest.json).
   Verify CC0 provenance separately. For an offline render, use `HF_HUB_OFFLINE=1` with
   `render_voice_gpu.py --backend hk-qwen3-tts`. Target mono 24 kHz PCM16 WAV,
   `-16.0 LUFS` and `-1.0 dBTP`.
2. Stage the pack in `$env:INTERACTION_DATA_DIR\audio`. `audioService.mjs` searches the
   data directory's audio folder first, then bundled `interaction/audio/`, preferring
   `.wav` over `.mp3` within each directory.
3. Unlock audio in B3. Authorize PA device enumeration in A3 if needed, select the output
   via `setSinkId` and play a test cue. Recheck routing and audible PA output after every
   USB replug or `devicechange`.

## Cloudflare Workers race and offline fallbacks

**Cloud production remains No-Go** pending [remote 700-player acceptance](docs/p0b-runbook.md).
Local load tests alone cannot clear this gate.

[Wrangler](cloud/wrangler.toml) binds `RACE_ROOM` to one named SQLite Durable Object,
`RaceRoom`, with `ROOM_NAME="annual-dinner"`. All six teams (red, orange, yellow, green,
blue and purple) share one settlement in `race`, `charge` or `coop` mode. Phones batch taps
every five seconds. [Static asset headers](cloud/public/_headers) enforce
`Content-Security-Policy`, `X-Frame-Options: DENY`, `nosniff` and `Referrer-Policy: no-referrer`.

`PLAYER_HMAC_SECRET` signs pseudonymous `teamId.seatNonce.ver` payloads with a 96-bit
HMAC-SHA-256 tag. Keep `ADMIN_BEARER_SECRET` separate and keep token URLs out of logs.
`raceService` clears the previous bearer when the `cloudBaseUrl` origin changes unless
a replacement is supplied. It stages the next snapshot before switching source and state
atomically. Recovery uses exact `BigInt` comparisons and aborts with
`RECOVERY_SCORE_SWING_UNSAFE` if missing taps could change the result.

Use `local-sim` for rehearsal. If cloud play fails, withhold provisional results and use
`menti-100-points` while internet access remains available. Offline, select
`offline-easter-egg` or run human-led questions. The main lottery stage continues independently.

## Backups, restore and 14–30 day PDPO purge

Mute B3, stop the watcher and round, then press Ctrl+C in the Interaction terminal.
Confirm `$env:INTERACTION_DATA_DIR` points to the intended data. For the default installation,
set it to `Join-Path $env:LOCALAPPDATA 'HanaMusubiInteractionData'` first. Use a fresh backup
destination under the restricted backup directory.

```powershell
$backupRoot = Join-Path $env:LOCALAPPDATA 'HanaMusubiBackups'
$backup = Join-Path $backupRoot (Get-Date -Format 'yyyyMMdd-HHmmss')
node interaction/scripts/interactionBackup.mjs create --data-dir "$env:INTERACTION_DATA_DIR" --out "$backup"
if ($LASTEXITCODE -ne 0) { throw 'Backup creation failed' }
node interaction/scripts/interactionBackup.mjs verify --from "$backup"
if ($LASTEXITCODE -ne 0) { throw 'Backup verification failed' }
```

After verification, copy only the files listed in `manifest.json` to a new isolated directory,
preserving relative paths. Leave the manifest and original data in place. Disconnect external
network access, point a separate terminal's `INTERACTION_DATA_DIR` at the restore and restart.
Check roster, locked rankings, claims, rounds, audio settings and audit history.

Disable credentials after the event. On the scheduled cleanup date **14–30 days after the
event**, follow the [operator runbook](docs/operator-interaction-runbook.md). **Purge is
irreversible.** Stop the service and have two people verify the actual directory and owner
before running this block. The CLI records one owner. The second check is procedural.

```powershell
if (-not $env:INTERACTION_DATA_DIR) { throw 'Set and verify the data directory first' }
$backupRoot = Join-Path $env:LOCALAPPDATA 'HanaMusubiBackups'
$receipt = Join-Path $backupRoot (Get-Date -Format "'purge-'yyyyMMdd-HHmmss'.json'")
$owner = Read-Host 'Enter the confirmed data owner'
node interaction/scripts/interactionBackup.mjs purge --data-dir "$env:INTERACTION_DATA_DIR" --confirm-owner "$owner" --out-receipt "$receipt"
```

Record scope, time, exceptions and sign-off separately for all three locations.

1. **Local host and copies.** Verify the signed receipt covers the intended local files.
   Separately clear downloads, exports, print jobs, paper cards, backups and restored copies.
   Preserve lottery records under their own retention procedure.
2. **Mentimeter.** Remove presentations, sessions, responses and exports. Check provider retention.
3. **Cloudflare.** Revoke secrets and clear Durable Object state and identifiable logs.
   Round reset retains revocations. Confirm provider retention separately.

## Related documentation

- [Operator interaction runbook](docs/operator-interaction-runbook.md)
- [P0A Menti XLSX checklist](docs/p0a-test-checklist.md)
- [P0B cloud race runbook](docs/p0b-runbook.md)
- [B3 audio manifest](audio/manifest.json)
- [ADR-0004](../docs/adr/0004-isolated-interaction-and-cloud-race.md)
- [ADR-0001](../docs/adr/0001-separate-display-label-from-eligibility-tier.md)
- [Main lottery operator card](../docs/operator-card.md)
- [Windows show start guide](../docs/start-show.md)
- [Event backup and restore](../docs/event-backup.md)
- [Root README](../README.MD)
- [GLOSSARY](../GLOSSARY.md)
