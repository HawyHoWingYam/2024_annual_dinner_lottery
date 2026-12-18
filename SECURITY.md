# Security Policy

## Supported scope and versions

Run the show on one trusted Windows workstation. The Lottery, Stage and Admin core (`server/` and `product/`) can run without the optional sibling Live2D Studio, local Python voice conversion (VC) or isolated Interaction service (`interaction/`). Only the optional Cloudflare Workers race portal (`interaction/cloud/`) is designed for public access.

| Version | Security support |
| --- | --- |
| `master` | Current fixes |
| Active pre-rehearsal hardening branch | Fixes during active preparation |
| Older snapshots | Unsupported. Upgrade before rehearsal. |

**Never expose ports `:18888`, `:5173`, `:19982` or `:18890` to an untrusted LAN or the public internet.** Shared-host deployments, tunnels and reverse proxies to these services are outside the supported model.

## Loopback trust and HTTP security

Bind every local show process exclusively to `127.0.0.1`. Check the listeners before admitting guests and avoid wildcard host overrides.

| Port | Local service | Trust boundary |
| --- | --- | --- |
| `:18888` | Lottery Stage and Admin | **Admin has no password login or per-user authentication.** Anyone with local access may control the draw. |
| `:5173` | Sibling Studio | Keep avatar controls on the workstation. |
| `:19982` | Live VC WebSocket | Restrict browser connections to loopback Stage origins. |
| `:18890` | Interaction | Keep roster, cards and operator controls local. |

Restrict physical access and OS sign-in to the operator. Lock unattended sessions, close unrelated browser tabs and keep untrusted software off the host. Loopback cannot distinguish trusted operators from other local processes.

Interaction accepts only a loopback `Host` and checks any supplied `Origin` against the exact HTTP origin, including port. Mismatches return `403 LOCAL_ONLY`. API POST and PUT requests require JSON. Responses set `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` and a restrictive Content Security Policy (CSP). Printable cards allow inline styles.

Keep Interaction data in `%LOCALAPPDATA%\HanaMusubiInteractionData`. Before importing or entering secrets, use `icacls` to restrict and verify Windows NTFS permissions, including inherited access. `outsideRepo()` checks the resolved path and its canonical destination against the repository and rejects symbolic links at the existing path it checks.

The [portal headers](interaction/cloud/public/_headers) apply to static assets. Check dynamic Worker responses separately.

```http
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
```

`server/mediaStore.js` rejects disallowed upload extensions and reserved Windows device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`). Audio and SFX delivery checks for regular, non-symlink files inside canonical media directories and sets `X-Content-Type-Options: nosniff`.

## Data isolation and show integrity

### Public Stage and cards

Under [ADR-0001](docs/adr/0001-separate-display-label-from-eligibility-tier.md), the public prize and winner details in `buildStageState()` are limited to neutral `label`, `item_name`, optional `subItem` and the public winner name and department. Treat even these winner details as personal data.

Keep `tier`, `pool`, FT/PT/Guest status, `ticketNo` and ranking words confined to Admin and audit views. `server/speechPlan.js` screens speech and `interaction/server/cardSafety.mjs` checks visible card text. The card filter uses word boundaries for English terms and lacks full Unicode NFKC normalization. Review final cards and spoken lines for joined words and lookalike characters.

### Draw integrity and atomic state

[ADR-0002](docs/adr/0002-uniform-ticket-draw-with-quota-caps-and-void-redraw.md) gives every currently eligible ticket equal weight (1:1). Quota caps remove ineligible tickets. The dynamic FT Safeguard reserves remaining Large/Grand capacity only in FT pools eligible for those prizes.

Interaction quiz draws use `crypto.randomInt`. Production lottery deployments requiring cryptographic unpredictability must verify that an unbiased CSPRNG sampler (`crypto.randomInt`) is active in place of `Math.random`. Reserve injectable RNGs for deterministic tests only.

- Enable the manual Formal Draw Keyboard Lock (`鎖定舞台鍵盤`) during breaks or before switching windows to Mentimeter (B2) or Interaction (B3), and unlock only after returning to B1 and verifying the current round. Preserve append-only draw history with `VALID` and `VOIDED` outcomes. Voiding retains the record, permanently excludes the winner and returns the quota before a fresh eligible-pool draw.
- The Windows named-pipe cache lock (`\\.\pipe\onigiri-<id>`) serializes access. Atomic writes use a temporary file, flush (`fsync`) and rename for `server/cache/state.json` and its `.bak` copy separately. Never remove the primary while results exist.
- For USB replication with `-MirrorDir`, stop on `MIRROR_DIVERGENT`. Reconcile histories before resuming to avoid overwriting newer state.
- Follow the [event backup procedure](docs/event-backup.md). Stop writers, create a backup and verify it against a separately retained 64-hex-digit SHA-256 digest. Run serialized recovery with `recover-lottery.js` while other writers remain stopped.

### Offline operation, failover and licensing

Follow [ADR-0003](docs/adr/0003-dual-repo-aimc-live2d-and-multilingual-tts.md). Preload approved models and audio, rehearse disconnected and launch with `-Offline`. Keep `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1` and `local_files_only=True` for local model loading. For live VC (`llvc`, `meanvc2-cuda`, `rvc-cuda`), verify the selected `-Profiles` and require single-read SHA-256 verification of weights. Load only the bytes checked against trusted pins.

Pressing bare `Shift` on Stage never unmutes autoplay-muted `<video>` before `Shift+X`. **Press `Shift+X`** to cut Stage audio immediately, hide Live2D and the speech pill, and mute and pause `<video>` even if the server is unreachable. Check the mixed output. If sound continues, mute the physical PA. Restore explicitly, confirm the fallback and show position, then resume manually.

Keep the AGPL sibling `../langcore-live2d-studio` in a separate repository and process. Its only integration channels are loopback HTTP and iframe `postMessage`. Keep all AGPL source out of this [MIT-licensed repository](LICENSE).

## Cloud Race privacy boundary

Under [ADR-0004](docs/adr/0004-isolated-interaction-and-cloud-race.md), Interaction never reads or writes `server/cache/state.json`. The only roster bridge is an optional operator-triggered, read-only UTF-8 import of `server/data/participants.csv`. No employee names, departments, employee IDs, lottery tickets, eligibility tiers or pools, or lottery state go to Workers or the SQLite-backed `RaceRoom` Durable Object.

Player WebSocket tokens sign the pseudonymous payload `teamId.seatNonce.ver` with HMAC-SHA-256 truncated to 96 bits. Use distinct secrets for player signatures (`PLAYER_HMAC_SECRET`) and operator routes (`ADMIN_BEARER_SECRET`). The Worker verifies the token and reconstructs `X-Seat` without forwarding cookies, query strings or client-supplied identity headers to the Durable Object.

Reissue sends revocation outside `store.withLock`. The minimum accepted version (`minVer`) only increases. Completion requires a matching `opId` and `minVer >= targetVer`. Completed `reissueOpIds` identify retries. Changing the `cloudBaseUrl` origin clears retained bearer credentials in `raceService`. For recovery settlement, `RaceRoom` uses exact `BigInt` arithmetic and rejects unsafe swings with `RECOVERY_SCORE_SWING_UNSAFE`.

Tokens remain linkable to connections and game activity. The `/ws/player` handshake carries credentials in the query string. **Never persist full URLs or raw request logs**, including in proxy traces and diagnostics.

**Production is No-Go** until the remote 700-player acceptance test passes under the [P0B runbook](interaction/docs/p0b-runbook.md).

### PDPO post-event purge across three locations in 14–30 days

Disable credentials immediately after the event. On the date specified by the Personal Information Collection Statement (PICS), within 14–30 days, the data owner must record the time, scope and exceptions and sign off separately for each location in the [operator runbook](interaction/docs/operator-interaction-runbook.md).

1. **Local host and copies.** Stop services. Have two people verify the directory and owner before running the irreversible `interactionBackup.mjs purge` with `--data-dir`, `--confirm-owner` and `--out-receipt`. Keep the signed receipt outside the repository. Verify removal of Interaction state, secrets, imports, exports and audit files. Manually clear browser Downloads, print queues, paper and PDF cards, backups, restore copies and pre-collected blessing sources. Main lottery records follow separate event retention rules.
2. **Mentimeter.** Delete event presentations, sessions, responses and spreadsheet exports. Verify vendor retention arrangements.
3. **Cloudflare.** Rotate or revoke secrets, clear Durable Object state and identifiable logs, and verify vendor retention arrangements. Resetting a round leaves revocation history intact.

The local receipt covers only the files it lists. Verify all other copies and vendor deletions separately.

## Supply chain, containers and input safety

Use the pinned Node lockfiles. Run `npm ci --ignore-scripts --no-audit --no-fund` separately in `server/`, `product/` and `interaction/`. In `interaction/cloud/`, review dependencies and allow the required `workerd` and `esbuild` postinstall scripts. Use the appropriate pinned Python voice environment from `server/scripts/requirements-voice.txt` or `server/scripts/requirements-voice-gpu.txt`.

For [container rehearsal](docs/container-rehearsal.md), preserve the default-deny `.dockerignore` allowlist and non-root `USER node` in `Dockerfile`. Keep `docker-compose.yml` settings `read_only: true`, `init: true`, `security_opt: [no-new-privileges:true]` and loopback-only port publishing. Use isolated rehearsal mounts because data and cache remain writable.

- Reject symlinks, junctions and UNC paths for backups, restores, mirrors and Interaction storage. Check every parent directory before use. Path checks vary by tool.
- Validate CSV headers, identifiers and counts. Bound prize and sub-item totals before expansion to avoid excessive allocations. For spreadsheet downloads, neutralize formula-leading cells such as those starting with `=`, `+`, `-` or `@`. Import untrusted columns as text. CSV quoting alone cannot prevent formula injection.
- Accept only trusted Mentimeter XLSX exports. Reject malformed archives. Enforce entry-count and bounded decompressed-size limits before ExcelJS ingestion, since HTTP body-size limits alone do not prevent ZIP bombs.
- Never commit attendee CSVs, `server/cache/`, audio caches, `.dev.vars`, backups or model weights. `.gitignore` covers known locations, including `artifacts/` and `interaction/cloud/.dev.vars`, but cannot protect every path or tracked file. Review staged changes before publishing.

## Reporting a vulnerability

**Do not open a public GitHub issue or pull request for a suspected vulnerability.** Use GitHub Private Vulnerability Reporting under **Security → Report a vulnerability** (GitHub Security Advisories). If unavailable, contact a maintainer directly through a private channel.

Use synthetic fixtures only. Never include real employee or guest rosters, names, secrets, HMAC or bearer tokens, full `/ws/player?token=...` URLs, backups or absolute machine paths. Sanitize screenshots, logs and attachments too.

Include the affected component, file and commit SHA, clear reproduction steps, likely impact and any suggested mitigation. We aim to acknowledge reports within **three business days** and coordinate disclosure with the reporter after a fix has been verified and released.
