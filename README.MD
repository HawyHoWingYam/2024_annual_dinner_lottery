# Annual dinner lottery and Cantonese MC

[简体中文](README-ZH_CN.MD) · [繁中現場操作卡](docs/operator-card.md) · [Windows launcher](docs/start-show.md) · [CI](docs/ci.md)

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

For the reference setup, install 64-bit Python 3.11 with the Windows Python launcher. Check permission to use the model before running the explicit install step. The final command downloads the reference model if missing and verifies it.

```powershell
py -3.11 -m venv .\artifacts\mc-onnx
$py = '.\artifacts\mc-onnx\Scripts\python.exe'
& $py -m pip install -r .\server\scripts\requirements-voice.txt
& $py .\server\scripts\live_voice.py --install
```

The default live profiles share a reference voice. See [Voice configuration](docs/start-show.md) for a separate `-Profiles` file. To try the computer's camera or microphone, stop the previous rehearsal and run `.\start-show.ps1 -Rehearsal -DemoVoices -EnableDevices`. Omit `-DemoVoices` if the demo library is unavailable. Access still needs manual activation.

Use headphones, unlock the projection audio, select and apply the input and output, then run **變聲自檢**. Press `Shift+M` and wait for **可以講嘢** before speaking. Press `Shift+B` to hand back. For fixed sections use `Shift+6`. The [operator card](docs/operator-card.md) covers the other modes, two-person operation and camera loss.

## Event operation with offline speech

**Omitting `-Rehearsal` selects event data.** Stop all rehearsal services and close their browser tabs first. Back up the event and verify the intended result directory before starting. Use the [backup procedure](docs/event-backup.md) and [voice preparation guide](docs/voice-production.md) for event-specific materials.

- Prepare participants, quotas, prizes and optional award lists with the console's UTF-8 CSV templates. Preview and validate edits before applying. Give people with the same name and public department in one award section distinct `winner_id` values.
- The defaults are `server/data` for inputs and media and `server/cache` for saved results. To change them, pass **both** `-DataDir` and `-CacheDir` to the check and the launch. Use separate local directories. Keep lists, audio, videos, backups and exported records private.
- `-Offline` disables online speech synthesis and pre-baking. Check local audio coverage, backup clips, videos, the projection and the physical audio route separately. The launcher uses the selected Studio and voice services unless explicitly disabled.

```powershell
.\start-show.ps1 -Offline -CheckOnly
```

Verify participant and record counts, version and paths. If they match the intended event, start it with the same component and directory options.

```powershell
.\start-show.ps1 -Offline
```

Confirm **語音 · 限本機** and the expected event details. The rehearsal banner must be absent. During a live event, `Shift+D` saves a real draw. `Shift+V` only plays the redraw announcement. Use the console's separate confirmation for a void.

**Emergency stop** — use `Shift+X` or **急停**. Check the mute acknowledgement and physical output. Stop the video separately if necessary. Select **恢復至待命** to return to silent standby. Check the last completed line before resuming. If a reveal was interrupted, compare the saved round and use **重顯本輪**. See [lottery recovery](docs/lottery-recovery.md).

## Further checks

[Rehearsal matrix](docs/e2e-matrix.md) · [Computer comparison](docs/machine-report.md) · [Voice comparison](docs/meanvc-trial.md) · [Shortcut tests](docs/shortcut-tests.md) · [Character recovery](docs/rig-recovery.md) · [Full rehearsal](docs/dress.md) · [Isolated CI checks](docs/ci.md) · [Container rehearsal](docs/container-rehearsal.md)

## Origin and license

Based on [moshang-xc/lottery](https://github.com/moshang-xc/lottery) and its Three.js draw interface. The [MIT license](LICENSE) retains the original copyright notice. Check the separate terms for Studio, media, voices and model weights before use or redistribution.
