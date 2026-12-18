# Annual dinner lottery and Cantonese MC

[简体中文](README-ZH_CN.MD) · [Docs index](docs/INDEX.md) · [繁中現場操作卡](docs/operator-card.md) · [Windows launcher](docs/start-show.md) · [CI](docs/ci.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [GLOSSARY](GLOSSARY.md)

Run the draw, fixed award lists, video and the MC from one Windows computer. The projection owns the MC audio and the character. One or two control windows can operate the same show. Start with an isolated rehearsal to keep test draws away from event records.

## First run with test tones

Use Windows PowerShell, Node.js 22 or later with npm, and a current Edge or Chrome browser. Open PowerShell in this checkout, beside `start-show.ps1`. Install dependencies while online. Use a separate installation directory for preparation if another show is already running.

```powershell
node --version
npm.cmd --prefix server ci --ignore-scripts --no-audit --no-fund
npm.cmd --prefix product ci --ignore-scripts --no-audit --no-fund
.\start-show.ps1 -Rehearsal -NoStudio -NoVoice -CheckOnly
```

Check the terminal for errors. A build marked `needed` will run on launch. The check leaves the services stopped. Start the isolated show with the same options.

```powershell
.\start-show.ps1 -Rehearsal -NoStudio -NoVoice
```

1. Wait for `"event":"ready"`. Keep PowerShell open. The launcher builds into `artifacts/show-dist` when required.
2. Open one [projection](http://127.0.0.1:18888/) and click an empty corner to unlock sound. Open [the console](http://127.0.0.1:18888/admin.html#aimc) in another window. Use the terminal URLs if you changed ports.
3. Confirm **隔離綵排**, **主投影 · 就緒** and **音訊 · 就緒**. Press `Shift+W` outside a form field. Expect a test tone. This first run needs no Studio, Python, voice model or physical devices.
4. Check the selected test prize. Press `Shift+D` once to draw, wait for the winner cards, then press `Shift+G` to dismiss them. Check the saved round in the console. [Silent preview](http://127.0.0.1:18888/?preview=1) is for viewing only.
5. Type `stop` in PowerShell and press Enter. Wait for `stopped` before launching another configuration. A new rehearsal normally creates a fresh temporary event. To resume one, pass its printed `rehearsalDir` to `-RehearsalDir` with the same voice library.

## Rehearse with the character and speech

Choose the components needed for the next run. The launcher uses existing local installations. It does not install packages or fetch models.

| Component | Preparation |
| --- | --- |
| Studio character | Use a compatible, prepared local Studio installation with its dependencies and character assets. The launcher checks the adjacent `..\langcore-live2d-studio` directory by default. Use `-StudioDir` for another location. `-NoStudio` skips character rendering and camera tracking. |
| Recorded demo speech | Prepare the local `artifacts/demo-speech-v1` library as described in [Demo speech](docs/demo-speech.md). The build needs the public dialogue takes, timing data, fixed fictional name clips and mixing tools. The completed library is outside Git. Generating the sample names uses an online service. |
| Live conversion | Follow the optional setup below. `-NoVoice` disables live conversion and microphone access while keeping prepared clips available. |

With all three components ready, check and launch the demo. For a character and speech rehearsal without live conversion, append `-NoVoice` to both commands.

```powershell
.\start-show.ps1 -Rehearsal -DemoVoices -CheckOnly
.\start-show.ps1 -Rehearsal -DemoVoices
```

The demo has two voices, five personalities and seven emotions. [Cantonese performance demos](docs/demo-whole.md) pair full sentences with the original phrasing for the countdown, congratulations and a bonus. The ten-line pack also covers the photo invitation and redraw. Add `-DemoWhole` to try six lines or `-DemoWhole -DemoExtra` to try ten. Use `-DemoAuto` for [twenty complete AI performances](docs/automatic-host.md) including the draw, redraw and award introduction. Select 元氣 and 興奮 in the console. Open the [private rehearsal room](docs/rehearsal-room.md) to try the character, compare both versions offline and rehearse the keyboard controls. The 3A backup uses tones by default. Add `-DemoBackup` to both commands to also hear the [separate rehearsal MP3 library](docs/demo-speech.md#示範備播). The [offline speech preview](docs/voice-preview.md) pairs the 70 combinations with the animated host. Omit the demo voice pack flags for a tone-only run with the other selected services. All rehearsals disable online synthesis and block camera and microphone access by default. Use only fictional data in rehearsal. Keep demo assets and temporary results separate from event folders.

### Optional live conversion on the same computer

Install 64-bit Python 3.12 with the Windows launcher and check model permissions first. The workstation uses four isolated Python 3.12 environments under the gitignored `artifacts\` directory. Create only the ones you need.

| Environment | Purpose and dependencies |
| --- | --- |
| `artifacts\mc-onnx` | Live ONNX conversion. Choose **one** runtime from `requirements-voice.txt` (CPU, `onnxruntime==1.23.2`) or `requirements-voice-gpu.txt` (GPU, `onnxruntime-gpu==1.23.2` plus CUDA 12 / cuDNN 9 DLLs). Never install PyTorch here. |
| `artifacts\voice-gpu-py312` | Non-Qwen offline GPU TTS (`render_voice_gpu.py`), Cantonese viseme alignment (`align_visemes.py --backend ctc`), Python unit tests and PyTorch `rvc-pth-v2`. For Blackwell (`sm_120`), install PyTorch 2.7+ (`cu128`) fresh. Never copy a CUDA 12.4 environment. |
| `artifacts\qwen-tts-py312` | PyTorch `cu128` and `qwen-tts` for offline CC0 Cantonese MC packs and 13 B3 PA cues. This keeps the pinned `transformers` version separate from `artifacts\voice-gpu-py312`. |
| `artifacts\e2e-pw` | Install `playwright==1.58.0` and `server\scripts\requirements-audition.txt` for local `e2e/` browser suites. Use installed Windows Edge or Chrome without downloading Chromium or modifying `artifacts\mc-onnx`. |

The commands below set up live ONNX and create the separate PyTorch environment. Run `live_voice.py --install` only to download, verify and prepare the LLVC reference model.

```powershell
py -3.12 -m venv .\artifacts\mc-onnx
$py = '.\artifacts\mc-onnx\Scripts\python.exe'
& $py -m pip install -r .\server\scripts\requirements-voice.txt
# GPU alternative, replace the preceding pip command
# & $py -m pip install -r .\server\scripts\requirements-voice-gpu.txt
& $py .\server\scripts\live_voice.py --install

py -3.12 -m venv .\artifacts\voice-gpu-py312
$gpu = (Resolve-Path .\artifacts\voice-gpu-py312\Scripts\python.exe).Path
```

Install PyTorch and the required backend packages separately in `artifacts\voice-gpu-py312`. For live PyTorch RVC, also install the GPU requirements and RVC runner there and append `-VoicePython $gpu` to the RVC command. See the [production guide](docs/voice-production.md).

**RTX 5060 Ti 16GB (`sm_120` / `cu128`) qualification**

- **Preflight** passed `-Offline -CheckOnly` with both `-Inference auto` and `-Inference cpu`. The CUDA probe allows 90 s for cold PTX JIT and took under 1 s with a warm NVIDIA ComputeCache. LLVC always uses `CPUExecutionProvider`.
- **Live conversion** qualified for real-time use with the default [hybrid execution](server/scripts/meanvc_engine.py) of `-VoiceEngine meanvc2-cuda`. The CPU runs `content_80ms.onnx` on up to four threads. CUDA runs `dit_40ms.onnx` and `vocoder.onnx`. An RMS gate suppresses silence. Each model loads from the same bytes read once for SHA-256 verification.
- **Latency** averaged 14 ms per 40 ms frame (16 ms P95, 0.36× RTF, about 281 MiB VRAM). Estimated end-to-end PA delay is still about 230 ms. **Use MeanVC2 backstage without monitoring your converted voice** and [measure latency at the venue](docs/pa-latency.md).

The default live profiles share a reference voice. See [Voice configuration](docs/start-show.md) for a separate `-Profiles` file. To try the computer's camera or microphone, stop the previous rehearsal and run `.\start-show.ps1 -Rehearsal -DemoVoices -EnableDevices`. Omit `-DemoVoices` if the demo library is unavailable. Access still needs manual activation.

Use headphones, unlock the projection audio, select and apply the input and output, then run **變聲自檢**. Press `Shift+M` and wait for **可以講嘢** before speaking. Press `Shift+B` to hand back. For fixed sections use `Shift+6`. The [operator card](docs/operator-card.md) covers the other modes, two-person operation and camera loss.

### Xiaomi 13 Ultra desk rehearsal

**Show day requires a close-talking wired headset mic. Never use the phone bridge or Bluetooth HFP.**

1. In Windows PowerShell 5.1, run the [bridge](scripts/start-xiaomi-bridge.ps1) read-only check `.\scripts\start-xiaomi-bridge.ps1 -CheckOnly`. Omit `-CheckOnly` to launch. Capture the `scrcpy 5.0.1` window (`--window-title=Xiaomi-13U-Cam`) in OBS and start OBS Virtual Camera.
2. For phone audio, set both `CABLE Input` and `CABLE Output` to **48000 Hz, 24-bit**. Mute the PA and wear closed-back headphones before launching with `-WithMic`.
3. **Route audio once per app.** `SDL3.dll` silently ignores `SDL_AUDIODEVICE` in this build. In Windows Settings → System → Sound → Volume mixer → Apps → `scrcpy.exe`, select `CABLE Input (VB-Audio Virtual Cable)`. Select `CABLE Output` as the mic and [check the route](docs/audio-recovery.md).

### Offline CC0 Cantonese voice packs

Stage models locally and set `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1` (`local_files_only=True`). The RTX 5060 Ti 16GB passed both offline checks.

- **Rendering** with `render_voice_gpu.py --backend hk-qwen3-tts` in `artifacts\qwen-tts-py312` (`cu128`) produced mono 24 kHz PCM16 WAVs targeting `-16.0 LUFS` / `-1.0 dBTP`, including all 13 B3 PA cues in the [interaction manifest](interaction/audio/manifest.json). **Operator listening sign-off is still required before show use.** The same environment supports `--backend qwen3-tts`.
- **Cantonese CTC viseme alignment** with `scottykwok/wav2vec2-large-xlsr-cantonese` on CUDA in `artifacts\voice-gpu-py312` used about 1.4 GiB peak VRAM and took 43–74 ms per clip in steady state.

Retain `render-origin.json` and `render-receipts/` for both MC packs (`voice_pack.js`) and B3 cues.

## Event operation with offline speech

**Omitting `-Rehearsal` selects event data.** Stop all rehearsal services and close their browser tabs first. Back up the event and verify the intended result directory before starting. Use the [backup procedure](docs/event-backup.md) and [voice preparation guide](docs/voice-production.md) for event-specific materials.

- Prepare participants, quotas, prizes and optional award lists with the console's UTF-8 CSV templates. Preview and validate edits before applying. Give people with the same name and public department in one award section distinct `winner_id` values.
- The defaults are `server/data` for inputs and media and `server/cache` for saved results. To change them, pass **both** `-DataDir` and `-CacheDir` to the check and the launch. Use separate local directories. Keep lists, audio, videos, backups and exported records private.
- `-Offline` disables online speech synthesis and pre-baking. Check local audio coverage, backup clips, videos, the projection and the physical audio route separately. The launcher uses the selected Studio and voice services unless explicitly disabled.

```powershell
.\start-show.ps1 -Offline -CheckOnly
```

Verify participant and record counts, version and paths. If they match the intended event, start it with the same component and directory options.

Choose **one** launch below. Run it first with `-CheckOnly` appended to verify that exact configuration. CUDA engines require prepared assets. Replace the example RVC profile with your local SHA-256-pinned file.

```powershell
.\start-show.ps1 -Offline -Inference auto
.\start-show.ps1 -Offline -Inference cpu
.\start-show.ps1 -Offline -Inference auto -VoiceEngine meanvc2-cuda
.\start-show.ps1 -Offline -Inference auto -VoiceEngine rvc-cuda -Profiles .\artifacts\rvc\profiles.json
```

Confirm **語音 · 限本機** and the expected event details. The rehearsal banner must be absent. During a live event, `Shift+D` saves a real draw. `Shift+V` only plays the redraw announcement. Use the console's separate confirmation for a void.

**Formal Draw Keyboard Lock** — before a break or switching windows, select **鎖定舞台鍵盤** to block `Shift+D`, Space, Enter, Esc and arrows. `Shift+X` stays active on Stage. Return to B1, verify the prize, records and next line, then select **解除舞台鍵盤鎖**.

**Emergency stop** — on Stage (B1), `Shift+X` immediately cuts mixed MC/SFX audio, hides Live2D and the speech pill, and automatically mutes and pauses the Stage `<video>` even if the server is slow or unreachable. Admin **急停** sends `panic-hide` through the server, which also pauses active video. Stop B2 (Mentimeter) and B3 (Interaction) separately. Check the mute acknowledgement and physical PA silence. Select **恢復至待命**, verify the last completed line and resume manually. For an interrupted reveal, check the saved round and use **重顯本輪**. See [lottery recovery](docs/lottery-recovery.md).

## Isolated interaction and cloud race

`interaction/` runs Express 5 on Node.js ≥ 22, bound only to `127.0.0.1:18890`. Data stays outside Git in `%LOCALAPPDATA%\HanaMusubiInteractionData` or `$env:INTERACTION_DATA_DIR`. It never reads or writes `server/cache/state.json`. Operators can explicitly import `server/data/participants.csv` read-only. See [ADR-0004](docs/adr/0004-isolated-interaction-and-cloud-race.md) for the isolation design.

- [A3 console](http://127.0.0.1:18890/) scores Mentimeter `.xlsx` quizzes with integer `Score500` and prepares printable double-sided HTML cards with SVG QR codes and six-digit Damm codes. `cardSafety.mjs` enforces ADR-0001.
- [B3 projection](http://127.0.0.1:18890/projection.html) follows SSE updates independently. Unlock audio there, then toggle game audio and select the PA output (`setSinkId`) from A3.
- `interaction/cloud/` uses Cloudflare Workers Free and one SQLite Durable Object (`RaceRoom`). Six teams send phone taps in 5-second batches for `race`, `charge` or `coop`. Pseudonymous tokens use 96-bit truncated HMAC-SHA-256. No employee names, departments or lottery data go to Cloudflare. Revocation versions only increase. Wait for revocation ACK before handing over a replacement card.
- **Cloud remains No-Go** pending remote 700-player acceptance. Rehearse with `local-sim`. If the race fails, abort the unfinished round and use `menti-100-points` with internet or `offline-easter-egg` without it. The main show runs independently.

Use Node 24 or 22.13+ for tests. Run long-lived services in separate windows and prepare local test secrets per P0B. Run the occlusion drill only against an idle rehearsal with a drawable prize and no other primary projection. Stop interaction before backing up to a fresh restricted folder.

```powershell
npm.cmd --prefix interaction ci --ignore-scripts --no-audit --no-fund
npm.cmd --prefix interaction/cloud ci --no-audit --no-fund
npm.cmd --prefix interaction test
npm.cmd --prefix interaction start

npm.cmd --prefix interaction/cloud run dev

node --env-file=interaction/cloud/.dev.vars interaction/scripts/p0b-loadtest.mjs --url http://127.0.0.1:8787 --players 700 --rounds 3 --mode race --zero-team --fast
npm.cmd --prefix interaction run drill:occlusion -- --duration-sec 600 --switch-interval-sec 60 --out "$env:TEMP\occlusion.json"

node interaction/scripts/interactionBackup.mjs create --out "$env:LOCALAPPDATA\HanaMusubiBackups\Backup01"
node interaction/scripts/interactionBackup.mjs verify --from "$env:LOCALAPPDATA\HanaMusubiBackups\Backup01"
```

## Security and operations in Waves 1–3

- **Local access.** Lottery (`:18888`), Studio (`:5173`), live VC (`:19982`) and Interaction (`:18890`) bind to `127.0.0.1`. Interaction rejects non-loopback `Host` or `Origin` (`403 LOCAL_ONLY`), sends CSP, `nosniff` and `no-referrer`, and checks canonical paths with `outsideRepo()`. `mediaStore.js` rejects Windows device names such as `CON`, `PRN` and `NUL`.
- **Stage and draws.** Even offline, `Shift+X` cuts audio, hides Live2D and the speech pill, and mutes and pauses `<video>` locally. Pressing `Shift` alone cannot unmute autoplay-muted video before panic. Video commands check panic state and revision. Use the Formal Draw Keyboard Lock (**鎖定舞台鍵盤**) during breaks. FT Safeguard counts only FT pools eligible for Large or Grand.
- **Recovery.** USB `-MirrorDir` detects divergence and refuses to silently overwrite newer state. `recover-lottery.js` checks active cache locks and 64-hex SHA-256 digests. `eventBackup.cjs` matches Windows allowlists case-insensitively.
- **Cards and race.** `cardSafety.mjs` checks printed cards against ADR-0001. `reissueCard()` revokes outside `store.withLock`, checks the ACK’s `opId` and `minVer >= targetVer` and records completed `reissueOpIds`. `raceService` clears retained bearer credentials on `cloudBaseUrl` origin changes and switches sources atomically. `RaceRoom` uses exact `BigInt` recovery settlement and rejects unsafe swings (`RECOVERY_SCORE_SWING_UNSAFE`).
- **Cloud pages.** [Static headers](interaction/cloud/public/_headers) set CSP (`'self'` plus `ws:`/`wss:` for connections), `X-Frame-Options: DENY`, `nosniff` and `Referrer-Policy: no-referrer`.

## Further checks

[Operator card](docs/operator-card.md) · [Launcher](docs/start-show.md) · [Backup](docs/event-backup.md) · [Lottery recovery](docs/lottery-recovery.md) · [Audio recovery](docs/audio-recovery.md) · [Phone bridge](scripts/start-xiaomi-bridge.ps1) · [Voice production](docs/voice-production.md) · [PA latency](docs/pa-latency.md) · [Soak test](docs/soak-test.md)

[Interaction operations](interaction/docs/operator-interaction-runbook.md) · [P0A checklist](interaction/docs/p0a-test-checklist.md) · [P0B cloud race](interaction/docs/p0b-runbook.md)

[Rehearsal matrix](docs/e2e-matrix.md) · [Computer comparison](docs/machine-report.md) · [Voice comparison](docs/meanvc-trial.md) · [Shortcut tests](docs/shortcut-tests.md) · [Character recovery](docs/rig-recovery.md) · [Full rehearsal](docs/dress.md) · [Isolated CI checks](docs/ci.md) · [Container rehearsal](docs/container-rehearsal.md)

[Docs index](docs/INDEX.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [GLOSSARY](GLOSSARY.md)

[ADR-0001](docs/adr/0001-separate-display-label-from-eligibility-tier.md) · [ADR-0002](docs/adr/0002-uniform-ticket-draw-with-quota-caps-and-void-redraw.md) · [ADR-0003](docs/adr/0003-dual-repo-aimc-live2d-and-multilingual-tts.md) · [ADR-0004](docs/adr/0004-isolated-interaction-and-cloud-race.md)

## Origin and license

Based on [moshang-xc/lottery](https://github.com/moshang-xc/lottery) and its Three.js draw interface. The [MIT license](LICENSE) retains the original copyright notice. Check the separate terms for Studio, media, voices and model weights before use or redistribution.
