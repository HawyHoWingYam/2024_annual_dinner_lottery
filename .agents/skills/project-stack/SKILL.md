---
name: project-stack
description: >-
  Tech stack, runnable commands, directory boundaries, and architectural guardrails
  for Hyakunousha / Hana-Musubi Annual Dinner Lottery & Award Stage System.
---

# Project Stack & Architecture Guide

## Tech Stack
- **Frontend (`product/`)**: Vanilla JS (ES modules + CommonJS `.cjs` pure domain modules), GSAP 3.15, PostCSS, Webpack 5 (`index.html` Stage + `admin.html` Admin Console). Node >= 22.
- **Backend (`server/`)**: Node.js CommonJS Express 4 (`server/server.js`, `server/showController.js`, `server/mediaStore.js`, `server/csvData.js`, `server/ttsService.js`, `server/avatarBridge.js`). File-based atomic state (`server/cache/state.json`, `server/cache/lottery_results.csv`, `server/data/*.csv`).
- **Sibling Live2D Studio (`../langcore-live2d-studio`)**: Separate Vite + React + TypeScript + WebGL2 repo running on `:5173`. Connected ONLY via local HTTP (`http://127.0.0.1:5173/api/agent/*`) and iframe `postMessage` (`/?mode=pet&character=onigiri_mc&stage=1`). Never copy AGPL source files from `langcore-live2d-studio` into this repository.

## Commands
- **Frontend unit tests**: `npm --prefix product test` (`node --test src/lottery/*.test.cjs`)
- **Backend unit/integration tests**: `node --test server/*.test.js`
- **Production frontend build**: `npm --prefix product run build`
- **Pre-bake Cantonese/EN/JP audio cache**: `node server/scripts/prebake_tts.js`
- **Full stack launch (with sibling Live2D)**: `.\start-with-aimc.ps1`

## Critical Guardrails
1. **Non-Tiered Stage Presentation (`docs/adr/0001-*.md`)**: Never expose `tier` (`Small`/`Medium`/`Large`/`Grand`), `pool`, `FT/PT/Guest`, `ticketNo`, or tier words (`頭獎`/`特等獎`/`一二三等獎`) in stage UI or AI MC spoken lines.
2. **Quota & FT Safeguard (`docs/adr/0002-*.md`)**: Do not alter `lotteryEngine.cjs` uniform ticket draw or FT Safeguard invariants.
3. **Graceful Offline Degradation**: Stage, Lottery, Awards, and Video Deck must work 100% cleanly even when `../langcore-live2d-studio` (`:5173`) or internet TTS is unreachable.
