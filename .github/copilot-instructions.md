# Hana-Musubi annual dinner lottery and award stage

Use `.agents/skills/project-stack/SKILL.md` and the accepted decisions in `docs/adr/`.
Keep the show operable offline and isolate rehearsals from event data.

## Runtime boundaries

- Use Node.js >= 22. In `product/`, vanilla JS ES modules share pure `.cjs` domain logic
  with the server. Webpack 5 builds Stage (`index.html`) and Admin (`admin.html`)
  with GSAP 3.15 and PostCSS.
- `server/server.js` uses CommonJS and Express 4. CSV inputs live in `server/data/*.csv`.
  Keep the atomic snapshot, backup and audit CSV together in `server/cache/`.
- Use Python 3.12 for offline production with `server/scripts/offline_audio_utils.py`.
  Follow `server/scripts/requirements-offline-tts-gpu.txt` for Blackwell. The Xiaomi bridge is camera-only.
- Keep the eight modes in order. `Shift+1` Face (`face`), `Shift+2` Upper (`upper`), `Shift+3` Full (`full`), `Shift+4` Manual (`manual`), `Shift+5` Auto (`auto`), `Shift+6` 3A Edge (`audio`), `Shift+7` 3B Video (`video`), `Shift+8` 3C Human (`human`).
  Use `playbackRevision` as `expectedPlaybackRevision` for guarded commands.

## Stage and draw rules

- **ADR-0001** keeps eligibility private. Use neutral standby labels. On reveal, show
  prize text only in A (`item_name`) and optional B (`sub_items` / `subItem`). Hide empty B.
  Never put `tier` (Small/Medium/Large/Grand), `pool`, FT/PT/Guest, `ticketNo` or rank
  wording (頭獎、特等獎、一二三等獎、大獎、小獎) on Stage or in spoken AI MC lines.
- **ADR-0002** governs `product/src/lottery/lotteryEngine.cjs`. Draw uniformly 1:1
  among eligible tickets after pool, quota and prior-result checks. Preserve the
  dynamic FT Safeguard. Remaining FT quota must cover all remaining Large + Grand slots.
  Keep VALID and VOIDED records. Voiding returns one quota to the original pool,
  permanently excludes the winner and redraws the vacancy under the same rules.
- Never delete, move or hand-edit `server/cache/state.json` independently while
  `lottery_results.csv` exists. `readSnapshot()` throws if the primary is missing.
  Preserve `state.json.bak`. Stop the service and create and verify a backup before
  recovery or migration. Persist snapshot mutations only via `help.saveStateAtomic`.

## Optional services and failover

- **ADR-0003** keeps Stage, Lottery, Awards and Video Deck usable without Studio,
  camera or internet TTS. Preserve local multilingual audio playback.
- Keep AGPL source in `../langcore-live2d-studio` (Vite, React, TypeScript, WebGL2).
  Never copy it here. Use only local HTTP at `http://127.0.0.1:5173/api/agent/*`
  and iframe `postMessage` at `/?mode=pet&character=onigiri_mc&stage=1`.
  Preserve character ID `onigiri_mc` and rig schema v2.
- Press `Shift+X` for panic. Confirm all mixed output including `<video>` is silent.
  Explicitly `restore`, choose 3A Edge, 3B Video Deck or 3C human MC, verify show
  position and state, then resume manually.
- `interaction/` runs independently (ESM, Express 5). `server/index.mjs` there binds
  `127.0.0.1:18890` by default. Its `server/store.mjs` keeps state outside the repo
  in `%LOCALAPPDATA%\HanaMusubiInteractionData` (temporary directory fallback,
  `INTERACTION_DATA_DIR` override). Never exchange PII with the lottery, write
  interaction state into `server/cache/state.json` or make draws wait on interaction.
- Optional `interaction/cloud/` uses Cloudflare Workers Free with one SQLite Durable
  Object (`RaceRoom`). On disconnect, pause online scoring, retain confirmed records
  and switch to offline activities. Never announce an unsealed result.
  Follow `interaction/docs/operator-interaction-runbook.md`.

## Windows and verification

Keep all `.ps1` scripts compatible with Windows PowerShell 5.1 (`powershell.exe`).
Use ASCII or UTF-8 with BOM for non-ASCII scripts. Avoid `&&`, `||`, `??` and `?:`.
Separate commands with `;` and check `$LASTEXITCODE` or `$?` immediately.
Use native cmdlets instead of assuming `head -n`, `rm -rf` or `grep` exists.

Run individual commands from the repository root. Choose one launch mode after preflight.

```powershell
.\start-show.ps1 -Offline -CheckOnly
.\start-show.ps1 -Offline -Inference auto
.\start-show.ps1 -Offline -Inference cpu
.\start-show.ps1 -Rehearsal -NoStudio
```

For event backups, substitute a fresh name and the recorded SHA-256 hash.

```powershell
node server/scripts/eventBackup.cjs status --data server/data --cache server/cache
node server/scripts/eventBackup.cjs create --stopped --data server/data --cache server/cache --out artifacts/backups/NAME
node server/scripts/eventBackup.cjs verify --from artifacts/backups/NAME --sha256 HASH
node server/scripts/recover-lottery.js --status
```

Build and run the checks relevant to your changes.

```powershell
npm --prefix product run build
npm --prefix product test
node --test server/*.test.js
node --test e2e/launcher.test.cjs
npm --prefix interaction test
python -B -X utf8 -m unittest discover -s scripts -p "test_*.py"
python -B -X utf8 -m unittest discover -s server/scripts -p "*test*.py"
python -B -X utf8 -m unittest discover -s e2e -p "*test*.py"
```
