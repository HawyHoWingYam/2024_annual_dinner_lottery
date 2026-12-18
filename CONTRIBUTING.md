# Contributing

Start with [README.MD](README.MD) for the show workflow and [GLOSSARY.md](GLOSSARY.md) for domain terms. The four Architecture Decision Records cover [public presentation](docs/adr/0001-separate-display-label-from-eligibility-tier.md), [draw fairness](docs/adr/0002-uniform-ticket-draw-with-quota-caps-and-void-redraw.md), [offline operation](docs/adr/0003-dual-repo-aimc-live2d-and-multilingual-tts.md) and [interaction isolation](docs/adr/0004-isolated-interaction-and-cloud-race.md). Use the review checklist below before opening or approving a PR.

## Developer environment setup

Run commands from the repository root in Windows PowerShell 5.1.

### Node.js 22 or 24

All four workspaces require Node >= 22.0.0. Prefer Node 24 or Node 22.13+ so the interaction tests can use built-in `node:sqlite`.

```powershell
npm.cmd --prefix server ci --ignore-scripts --no-audit --no-fund
npm.cmd --prefix product ci --ignore-scripts --no-audit --no-fund
npm.cmd --prefix interaction ci --ignore-scripts --no-audit --no-fund
npm.cmd --prefix interaction/cloud ci --no-audit --no-fund
```

Leave installation scripts enabled in `interaction/cloud/`. Wrangler requires the `workerd` and `esbuild` postinstall scripts.

### Four isolated Python 3.12 environments

Keep all four environments under the Git-ignored `artifacts\` directory. Never install PyTorch in `mc-onnx`. For Blackwell `sm_120`, create fresh PyTorch 2.7+ environments with CUDA 12.8 (`cu128`). Never copy an older CUDA 12.4 environment onto that hardware.

| Environment | Purpose | Packages or lockfile |
| --- | --- | --- |
| `artifacts\mc-onnx` | Live voice conversion (VC) via `live_voice.py` with `llvc`, `meanvc2-cuda` or `rvc-cuda` (`rvc-onnx-v1`). Use `live_voice.py --install` only for the LLVC reference. | Choose either `server\scripts\requirements-voice.txt` (CPU, `onnxruntime==1.23.2`) or `server\scripts\requirements-voice-gpu.txt` (GPU, `onnxruntime-gpu==1.23.2` with CUDA 12 and cuDNN 9 DLLs). |
| `artifacts\voice-gpu-py312` | Non-Qwen offline GPU TTS (`render_voice_gpu.py`), Cantonese viseme alignment (`align_visemes.py --backend ctc`), Python unit suites and PyTorch `rvc-pth-v2`. | PyTorch 2.7+ (`cu128` for Blackwell), `transformers`, `pycantonese`, `pyloudnorm`, `soundfile`, `Pillow`. |
| `artifacts\qwen-tts-py312` | Offline CC0 Cantonese voice pack and B3 cue synthesis with `hk-qwen3-tts` / `qwen3-tts`. | PyTorch (`cu128`) and `qwen-tts`. Isolation keeps its pinned `transformers` version from conflicting with `voice-gpu-py312`. |
| `artifacts\e2e-pw` | Browser tests with installed Windows Edge or Chrome. No Chromium download needed. | `playwright==1.58.0` and `server\scripts\requirements-audition.txt`. |

This example creates all four environments and installs the CPU ONNX and local browser dependencies. For GPU ONNX, substitute the GPU lockfile before installing.

```powershell
py -3.12 -m venv artifacts\mc-onnx
py -3.12 -m venv artifacts\voice-gpu-py312
py -3.12 -m venv artifacts\qwen-tts-py312
py -3.12 -m venv artifacts\e2e-pw
.\artifacts\mc-onnx\Scripts\python.exe -m pip install -r server\scripts\requirements-voice.txt
.\artifacts\e2e-pw\Scripts\python.exe -m pip install playwright==1.58.0 -r server\scripts\requirements-audition.txt
```

See [voice production](docs/voice-production.md) for GPU and model setup and [show startup](docs/start-show.md) for launcher options. Optional Live2D Studio runs separately from the sibling repository `../langcore-live2d-studio` on port `5173`.

## Running tests, builds and preflight checks

### Frontend build and Node unit and integration tests

```powershell
npm.cmd --prefix product run build
npm.cmd --prefix product test
npm.cmd --prefix server test
npm.cmd --prefix interaction test
npm.cmd --prefix interaction/cloud test
node --test e2e/launcher.test.cjs
node --test e2e/xiaomi_bridge.test.cjs
```

### Python unit tests

Use Python 3.12 with the suite's dependencies installed. For live VC or GPU tests, replace `python` with `.\artifacts\mc-onnx\Scripts\python.exe` for ONNX or `.\artifacts\voice-gpu-py312\Scripts\python.exe` for PyTorch.

```powershell
python -B -X utf8 -m unittest discover -s scripts -p "test_*.py"
python -B -X utf8 -m unittest discover -s server/scripts -p "*test*.py"
python -B -X utf8 -m unittest discover -s e2e -p "*test*.py"
```

Discovery includes `e2e/console_focus_test.py` and `e2e/landmark_ready_test.py`. Both are pure Python tests and run without Playwright.

### Local Playwright E2E

Build the frontend first. Use only isolated synthetic data. These runs must never mutate `server/cache/state.json`. See the [E2E matrix](docs/e2e-matrix.md) for coverage.

```powershell
$pw = '.\artifacts\e2e-pw\Scripts\python.exe'
& $pw -B -X utf8 e2e/listening_test.py
& $pw -B -X utf8 e2e/rehearsal.py --suite stage --dist .\product\dist
& $pw -B -X utf8 e2e/control_focus.py --dist .\product\dist
& $pw -B -X utf8 e2e/console_load.py --stage-only --dist .\product\dist
& $pw -B -X utf8 e2e/meter_continuity.py --dist .\product\dist
```

### Read-only preflight, backup status and container checks

Run the offline preflight on a configured show machine. The Compose check validates the [rehearsal configuration](docs/container-rehearsal.md) without starting containers.

```powershell
.\start-show.ps1 -Rehearsal -NoStudio -NoVoice -CheckOnly
.\start-show.ps1 -Offline -CheckOnly
node server/scripts/eventBackup.cjs status --data server/data --cache server/cache
node server/scripts/recover-lottery.js --status
$env:LOTTERY_REHEARSAL_DIR = Join-Path $env:TEMP 'onigiri-compose-check'
docker compose config --quiet
```

## ADR-0001 through ADR-0004 review checklist

Every PR author and reviewer must verify all four decisions.

- [ ] **[ADR-0001](docs/adr/0001-separate-display-label-from-eligibility-tier.md) · Non-tiered public presentation.** Inspect the Stage UI, `buildStageState()`, AI MC lines in `server/speechPlan.js` and printed cards in `interaction/server/cardSafety.mjs`. Exclude `tier` (`Small`, `Medium`, `Large`, `Grand`), `pool`, `FT/PT/Guest`, `ticketNo` and ranking terms such as 頭獎, 特等獎, 一二三等獎, 大獎 and 小獎.
- [ ] **[ADR-0002](docs/adr/0002-uniform-ticket-draw-with-quota-caps-and-void-redraw.md) · Uniform draw and atomic state.** Sample eligible tickets uniformly at 1:1 odds after quota checks. The FT Safeguard must reserve enough quota in Large/Grand-eligible FT groups for all remaining Large and Grand slots. Preserve append-only `VALID`/`VOIDED` history. Return the voided winner's quota to the original group and redraw without that winner. Preserve atomic `state.json` and `.bak` writes and USB `-MirrorDir` divergence protection. Never delete or overwrite `server/cache/state.json` during tests.
- [ ] **[ADR-0003](docs/adr/0003-dual-repo-aimc-live2d-and-multilingual-tts.md) · Offline operation and panic safety.** Verify Stage, Lottery, Awards and Video Deck remain fully functional without Studio (`:5173`), live VC, camera or internet. Even offline, Stage `Shift+X` must immediately silence audio, hide Live2D and the speech pill, and mute and pause `<video>`. Bare `Shift` must never unmute autoplay-muted video. Keep `HF_HUB_OFFLINE=1` and `local_files_only=True` in offline voice loaders.
- [ ] **[ADR-0004](docs/adr/0004-isolated-interaction-and-cloud-race.md) · Interaction isolation and cloud privacy.** Keep `interaction/` on `127.0.0.1:18890` with data under `%LOCALAPPDATA%` outside the repository. Never read or write `server/cache/state.json` from interaction. Send no employee names, departments, tickets or lottery state to Cloudflare Workers or `RaceRoom`. Keep network I/O outside `store.withLock`. Preserve offline fallbacks and abort settlement with `RECOVERY_SCORE_SWING_UNSAFE` if missing scores could change the winner, ranking or cooperative outcome.

## Windows PowerShell 5.1 coding rules

All `.ps1` files and documented PowerShell examples must run in Windows PowerShell 5.1 without PowerShell 7+, `pwsh` or Bash.

- Never use `&&`, `||`, `??`, `??=` and ternary `?:`. Separate statements with newlines or `;`. Check `$LASTEXITCODE` immediately after native commands or `$?` after cmdlets. Use `if` for conditional execution.
- Use `Get-Content`, `Remove-Item`, `Select-String` and `Join-Path`. Do not depend on `rm -rf`, `grep`, `head -n` or `tail -n`.
- Write ASCII `.ps1` scripts. If non-ASCII is unavoidable, use UTF-8 **with BOM** because Windows PowerShell 5.1 can misread BOM-less UTF-8.
- Before passing directory arguments to native executables such as `node` or `python`, reject embedded `"` characters and strip trailing `\` or `/` while preserving drive roots.

Parse every `.ps1` file in the PR with Windows PowerShell 5.1. Require zero errors. This example checks all tracked scripts.

```powershell
foreach ($file in (git ls-files -- '*.ps1')) {
    $path = (Resolve-Path -LiteralPath $file -ErrorAction Stop).Path
    $tokens = $errors = $null
    $null = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
    if ($errors.Count -gt 0) { throw ($errors -join [Environment]::NewLine) }
}
```

## Public PR hygiene gate

Require zero PII and zero machine-specific local paths in every public change.

- Never commit real attendee rosters, names, departments, phone numbers, emails, uploaded videos, model weights, backups, `server/cache/`, `server/data/audio_cache/`, `.dev.vars`, `.codex-tasks/` or `artifacts/`.
- Check code, tests, docs, commit messages and PR output for hardcoded drive-letter paths, AD or OS usernames, hardware or ADB serials and full `/ws/player?token=...` URLs. Remove all such values. Use synthetic fixtures, repository-relative paths or variables such as `$env:LOCALAPPDATA`, `$env:TEMP` and `%ProgramFiles%`.
- Save Markdown, JavaScript, JSON and Python as UTF-8 without BOM. Run `git diff --check`, resolve every relative Markdown link and anchor, and parse every PowerShell block with Windows PowerShell 5.1.
- Verify `server/cache/state.json` remains untouched. Leave `server/data/*.csv` unchanged except for intentional changes to synthetic test fixtures.
- When CI tests or scripts reference new files, update the sparse-checkout paths in `.github/workflows/lottery-ci.yml` and [docs/ci.md](docs/ci.md) in the same PR.

## AGPL dual-repo boundary and licensing

This repository is [MIT-licensed](LICENSE). Optional Live2D Studio (`../langcore-live2d-studio`) is AGPL-licensed and runs in a separate process from its own repository.

**Never copy AGPL source files, shaders or Studio code into this repository.** Integrate only through loopback HTTP (`http://127.0.0.1:5173/api/agent/*`) and iframe `postMessage`. Keep character ID `onigiri_mc` and rig schema v2 compatible across both repositories.

Keep third-party voice models, media and audio packs outside Git. Verify their separate licenses before distribution or event use.

## Commit and PR workflow

Keep each PR focused. Write concise conventional commits using `feat(...)`, `fix(...)`, `perf(...)`, `docs(...)`, `test(...)` or `chore(...)`. Include the exact verification commands and their sanitized outputs in the PR description. Identify any skipped checks and keep the change compatible with [CI](docs/ci.md).
