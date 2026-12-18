---
name: project-stack
description: >-
  Tech stack, runnable commands, directory boundaries, and architectural guardrails
  for Hyakunousha / Hana-Musubi Annual Dinner Lottery & Award Stage System.
---

# Project Stack & Architecture Guide

## Tech Stack
- **Frontend (`product/`)**: Vanilla JS (ES modules + CommonJS `.cjs` pure domain modules), GSAP 3.15, PostCSS, Webpack 5 (`index.html` Stage + `admin.html` Admin Console). Node >= 22.
- **Backend (`server/`)**: Node.js CommonJS Express 4 (`server/server.js`, `server/showController.js`, `server/mediaStore.js`, `server/csvData.js`, `server/ttsService.js`, `server/avatarBridge.js`, `server/mcPreferences.js`, `server/mcDirector.js`). File-based atomic state (`server/cache/state.json` + `.bak`, `server/cache/lottery_results.csv`, `server/data/*.csv`).
- **Offline audio production** uses Python 3.12 and `server/scripts/offline_audio_utils.py`. For Blackwell GPU synthesis and CTC alignment follow `server/scripts/requirements-offline-tts-gpu.txt` in a dedicated CUDA 12.8 environment. Stage plays prepared clips.
- **Modes** use `Shift+1..8` in order for Face (`face`), Upper (`upper`), Full (`full`), Manual (`manual`), Auto (`auto`), 3A Edge (`audio`), 3B Video (`video`), 3C Human (`human`). Use the current `playbackRevision` as `expectedPlaybackRevision` for guarded commands. Xiaomi supplies camera video only.
- **FFmpeg**: Installed via WinGet (`Gyan.FFmpeg.Essentials` -> `%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg.Essentials_*\ffmpeg-*-essentials_build\bin\ffmpeg.exe`, with `ffmpeg` alias on PATH) and repo-bundled fallback (`artifacts/capture-deps/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe`).
- **Sibling Live2D Studio (`../langcore-live2d-studio`)**: Separate Vite + React + TypeScript + WebGL2 repo running on `:5173`. Connected ONLY via local HTTP (`http://127.0.0.1:5173/api/agent/*`) and iframe `postMessage` (`/?mode=pet&character=onigiri_mc&stage=1`). Never copy AGPL source files from `langcore-live2d-studio` into this repository. Keep character ID `onigiri_mc` and schema v2 across both repos (use `-StudioDir` for A/B candidate rigs).

## Commands
- **Canonical show launcher (preflight check, strictly read-only)**: `.\start-show.ps1 -Offline -CheckOnly`
- **Canonical show launcher (live/rehearsal)**:
  - Offline formal show: `.\start-show.ps1 -Offline -Inference auto`
  - CPU inference preference: `.\start-show.ps1 -Offline -Inference cpu`
  - Isolated rehearsal: `.\start-show.ps1 -Rehearsal -NoStudio`
  - Legacy wrapper (delegates to `start-show.ps1` with automatic `-NoStudio` fallback): `.\start-with-aimc.ps1`
- **Event backup & verification**:
  - `node server/scripts/eventBackup.cjs status --data server/data --cache server/cache`
  - `node server/scripts/eventBackup.cjs create --stopped --data server/data --cache server/cache --out artifacts/backups/<name>`
  - `node server/scripts/eventBackup.cjs verify --from artifacts/backups/<name> --sha256 <hex>`
  - `node server/scripts/recover-lottery.js --status`
- **Frontend unit tests**: `npm --prefix product test` (`node --test src/lottery/*.test.cjs`)
- **Backend unit/integration tests**: `node --test server/*.test.js`
- **Launcher integration tests**: `node --test e2e/launcher.test.cjs`
- **Python unit tests**:
  - `python -B -X utf8 -m unittest discover -s scripts -p "test_*.py"`
  - `python -B -X utf8 -m unittest discover -s server/scripts -p "*test*.py"`
  - `python -B -X utf8 -m unittest discover -s e2e -p "*test*.py"`
- **Sibling Live2D Studio tests**: `npm --prefix ..\langcore-live2d-studio test`
- **Production frontend build**: `npm --prefix product run build`
- **Pre-bake Cantonese/EN/JP audio cache**: `node server/scripts/prebake_tts.js`

## Critical Guardrails
1. **Non-Tiered Stage Presentation (`docs/adr/0001-*.md`)**: Never expose `tier` (`Small`/`Medium`/`Large`/`Grand`), `pool`, `FT/PT/Guest`, `ticketNo`, or tier words (`頭獎`/`特等獎`/`一二三等獎`/`大獎`/`小獎`) in stage UI or AI MC spoken lines.
2. **Quota & FT Safeguard (`docs/adr/0002-*.md`)**: Do not alter `lotteryEngine.cjs` uniform ticket draw or FT Safeguard invariants.
3. **Graceful Offline Degradation (`docs/adr/0003-*.md`)**: Stage, Lottery, Awards, and Video Deck must work 100% cleanly even when `../langcore-live2d-studio` (`:5173`), camera, or internet TTS is unreachable.
4. **Safe `state.json` Handling**: Never delete or move `server/cache/state.json` independently while `lottery_results.csv` exists (`readSnapshot()` throws on missing primary). Always create & verify a stopped backup with `eventBackup.cjs` and migrate through `help.saveStateAtomic`.
5. **Emergency Failover Ladder**: `Shift+X` panic -> confirm total mixed-output silence -> explicit `restore` -> switch to `3A` Edge / `3B` Video Deck / `3C` human MC -> verify position -> manually resume.
