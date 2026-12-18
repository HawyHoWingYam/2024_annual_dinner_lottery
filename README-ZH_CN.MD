# 年会抽奖与粤语主持

[English](README.MD) · [文档索引](docs/INDEX.md) · [演出日总核对表](docs/show-day-checklist.md) · [繁中现场操作卡](docs/operator-card.md) · [Windows 启动说明](docs/start-show.md) · [CI 检查](docs/ci.md) · [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [GLOSSARY](GLOSSARY.md)

一台 Windows 电脑可以运行抽奖、固定名单颁奖、影片及饭团主持。主投影负责主持音频和角色画面，操作员可使用一个或两个控制台。第一次请用隔离彩排，测试抽奖记录会保存在临时目录。

## 第一次启动，使用测试音

准备 Windows PowerShell、Node.js 22 或更新版本、自带的 npm，以及近期版本的 Edge 或 Chrome。在包含 `start-show.ps1` 的本项目根目录打开 PowerShell。联网安装锁定版本的依赖。已有演出运行时，请在独立副本准备新环境。

```powershell
node --version
npm.cmd --prefix server ci --ignore-scripts --no-audit --no-fund
npm.cmd --prefix product ci --ignore-scripts --no-audit --no-fund
.\start-show.ps1 -Rehearsal -NoStudio -NoVoice -CheckOnly
```

检查终端是否报错。`-CheckOnly` 只做准备检查，显示 `needed` 代表启动时仍需构建网页。确认无误后运行以下命令。

```powershell
.\start-show.ps1 -Rehearsal -NoStudio -NoVoice
```

1. 等待终端出现 `"event":"ready"`，保持 PowerShell 窗口开启。启动器按需在 `artifacts/show-dist` 下独立构建网页。
2. 只打开一个[主投影](http://127.0.0.1:18888/)，点击空白角落解锁声音。在另一个窗口打开[控制台](http://127.0.0.1:18888/admin.html#aimc)。自定义端口时使用终端显示的网址。
3. 核对画面上的「隔離綵排」「主投影 · 就緒」「音訊 · 就緒」。让键盘焦点离开输入框，按 `Shift+W` 应听到测试音。这套配置只需 Node.js 和网页依赖，Studio、Python、变声模型和实体设备均可省略。
4. 确认选中的测试奖品，按一次 `Shift+D`。等中奖卡片出现并停稳，按 `Shift+G` 退场，再到控制台核对已保存的轮次。可另开[静音预览](http://127.0.0.1:18888/?preview=1)查看舞台。
5. 在 PowerShell 输入 `stop` 并回车，等候 `stopped` 后再换配置启动。每次彩排默认新建临时场次。要继续上一场，请把之前输出的 `rehearsalDir` 路径传给 `-RehearsalDir`，并使用同一种彩排音库。

## 加入饭团和粤语示范人声

按下一次彩排要用的功能准备。启动器只使用本机已有环境，不会自动安装依赖或下载模型。

| 组件 | 准备方法 |
| --- | --- |
| Studio 角色 | 需有与本版本兼容的本地 Studio、依赖及角色素材。默认检查同层 `..\langcore-live2d-studio`，也可用 `-StudioDir` 指定其他位置。`-NoStudio` 会停用角色及镜头追踪。 |
| 示范音库 | 按[示范音库说明](docs/demo-speech.md)准备本机 `artifacts/demo-speech-v1`。重制需要公开对白录音和时间数据、固定虚构姓名片段及混音工具。Git 不包含成品，生成虚构读名时需要联网。 |
| 即时变声 | 按下一节安装。只试听已有对白时可用 `-NoVoice` 关闭即时变声及麦克风。 |

三项都备妥后，先检查再启动。仅使用角色和录制对白时，在两行命令末尾都加 `-NoVoice`。

```powershell
.\start-show.ps1 -Rehearsal -DemoVoices -CheckOnly
.\start-show.ps1 -Rehearsal -DemoVoices
```

示范音库有两把声音、五种性格、七种情绪。在后方加 `-DemoWhole` 可试六句 [AI 粤语整句演绎](docs/demo-whole.md)，加 `-DemoWhole -DemoExtra` 可试含合照和补抽提示的十句版。用 `-DemoAuto` 可试[二十句全句版](docs/automatic-host.md)，包括自动开奖、单人和多人祝贺、补抽及颁奖开场。在控制台选「元氣」「興奮」。亦可直接打开[本机彩排室](docs/rehearsal-room.md)比较预制音色、听语气和看投影示范。彩排中的 3A 备用音库默认使用测试音。准备好[独立的彩排 MP3](docs/demo-speech.md#示範備播)后，在以上两条命令同时加入 `-DemoBackup` 就可以听到备用人声。[离线试音室](docs/voice-preview.md)可以配合饭团动作试听 70 种组合。省略 `-DemoVoices` 后，彩排里的固定对白都会使用测试音。所有彩排均停用在线合成，默认锁定镜头及麦克风。请只使用虚构数据，并将示范音库、临时结果与正式活动目录分开存放。

### 可选的本机即时变声

安装 64 位 Python 3.12 和 Windows Python 启动器，先确认模型使用权限。以下四个 Python 3.12 虚拟环境相互隔离，均放在 Git 忽略的 `artifacts\` 目录下，按需创建即可。

| 环境 | 用途和依赖 |
| --- | --- |
| `artifacts\mc-onnx` | ONNX 即时变声。运行时**二选一**：`requirements-voice.txt`（CPU，`onnxruntime==1.23.2`）或 `requirements-voice-gpu.txt`（GPU，`onnxruntime-gpu==1.23.2` 及 CUDA 12 / cuDNN 9 DLL）。切勿在此安装 PyTorch。 |
| `artifacts\voice-gpu-py312` | 非 Qwen 的离线 GPU 语音合成（`render_voice_gpu.py`）、粤语口型对齐（`align_visemes.py --backend ctc`）、Python 单元测试及 PyTorch `rvc-pth-v2`。Blackwell（`sm_120`）须全新安装 PyTorch 2.7+（`cu128`），切勿复制 CUDA 12.4 环境。 |
| `artifacts\qwen-tts-py312` | 使用 PyTorch `cu128` 和 `qwen-tts` 离线制作 CC0 粤语主持音包和 13 条 B3 PA 提示音。将 `qwen-tts` 固定的 `transformers` 版本与 `artifacts\voice-gpu-py312` 隔离。 |
| `artifacts\e2e-pw` | 安装 `playwright==1.58.0` 和 `server\scripts\requirements-audition.txt` 中的依赖，用 Windows 已安装的 Edge 或 Chrome 运行本机 `e2e/` 浏览器测试。无需下载 Chromium 或修改 `artifacts\mc-onnx`。 |

以下命令配置 ONNX 即时变声并创建独立的 PyTorch 环境。`live_voice.py --install` 仅用于下载、校验和准备 LLVC 参考模型。

```powershell
py -3.12 -m venv .\artifacts\mc-onnx
$py = '.\artifacts\mc-onnx\Scripts\python.exe'
& $py -m pip install -r .\server\scripts\requirements-voice.txt
# GPU 方案，替换上一行
# & $py -m pip install -r .\server\scripts\requirements-voice-gpu.txt
& $py .\server\scripts\live_voice.py --install

py -3.12 -m venv .\artifacts\voice-gpu-py312
$gpu = (Resolve-Path .\artifacts\voice-gpu-py312\Scripts\python.exe).Path
```

在 `artifacts\voice-gpu-py312` 中另行安装 PyTorch 和所需的后端依赖。用 PyTorch RVC 即时变声时，还须在此环境安装 GPU 清单中的依赖和 RVC 运行程序，并在 RVC 命令后加 `-VoicePython $gpu`。详见[语音制作指南](docs/voice-production.md)。

**RTX 5060 Ti 16GB（`sm_120` / `cu128`）资格检验**

- **预检**：`-Inference auto` 和 `-Inference cpu` 均通过 `-Offline -CheckOnly`。Blackwell 冷启动时为 PTX JIT 探测预留 90 秒，命中 NVIDIA ComputeCache 后不到 1 秒。LLVC 始终使用 `CPUExecutionProvider`。
- **即时变声**：`-VoiceEngine meanvc2-cuda` 默认的[混合推理](server/scripts/meanvc_engine.py)已通过实时资格检验。CPU 最多用 4 个线程运行 `content_80ms.onnx`，CUDA 运行 `dit_40ms.onnx` 和 `vocoder.onnx`。RMS 静音门抑制底噪。每个模型仅读取一次，校验 SHA-256 后加载同一份字节。
- **延迟**：每个 40 ms 帧平均耗时约 14 ms，P95 约 16 ms（约 0.36× RTF，显存约 281 MiB）。PA 端到端延迟估计仍有约 230 ms，**MeanVC2 仅限后台无返听操作**，须在[场地实测延迟](docs/pa-latency.md)。

默认变声配置共用一个参考音色。如有独立模型，请参阅[启动说明](docs/start-show.md)中的 `-Profiles`。要试用本机镜头或麦克风，先停止上一场，再运行 `.\start-show.ps1 -Rehearsal -DemoVoices -EnableDevices`。没有示范包时省略 `-DemoVoices`。操作员仍需手动启用设备。

接好耳机，在投影解锁声音后到控制台选择并应用输入和输出，按「變聲自檢」。用 `Shift+M` 接手，看到「可以講嘢」才开始讲话。用 `Shift+B` 交回。固定环节可用 `Shift+6` 自动主持。其他模式、双人分工和镜头故障处理见[现场操作卡](docs/operator-card.md)。

### Xiaomi 13 Ultra 桌面彩排

**正式演出必须使用近讲式有线耳麦，严禁手机桥接或蓝牙 HFP。**

1. 在 Windows PowerShell 5.1 运行[桥接脚本](scripts/start-xiaomi-bridge.ps1)的只读预检 `.\scripts\start-xiaomi-bridge.ps1 -CheckOnly`。去掉 `-CheckOnly` 即可启动。用 OBS 捕获 `scrcpy 5.0.1` 窗口（`--window-title=Xiaomi-13U-Cam`），再启动 OBS Virtual Camera。
2. 如需手机麦克风，将 `CABLE Input` 和 `CABLE Output` 均设为 **48000 Hz, 24-bit**。先将 PA 静音，戴好封闭式耳机，再加 `-WithMic` 启动。
3. **必须按应用设置一次输出。** 此版本的 `SDL3.dll` 会忽略 `SDL_AUDIODEVICE`，且不报错。在 Windows 设置 → 系统 → 声音 → 音量合成器（Volume mixer）→ 应用 → `scrcpy.exe` 中选择 `CABLE Input (VB-Audio Virtual Cable)`。麦克风选 `CABLE Output`，再[核对音频路由](docs/audio-recovery.md)。

### 离线制作 CC0 粤语音包

备好本地模型后，设置 `HF_HUB_OFFLINE=1` 和 `TRANSFORMERS_OFFLINE=1`（`local_files_only=True`）。RTX 5060 Ti 16GB 已通过以下两项离线检查。

- **合成**：在 `artifacts\qwen-tts-py312`（`cu128`）中运行 `render_voice_gpu.py --backend hk-qwen3-tts`，输出单声道 24 kHz PCM16 WAV（目标为 `-16.0 LUFS` / `-1.0 dBTP`），涵盖[互动清单](interaction/audio/manifest.json)中全部 13 条 B3 离线 PA 提示音。**正式上台前仍须操作员试听签收**。同一环境也支持 `--backend qwen3-tts`。
- **粤语 CTC 口型对齐**：在 `artifacts\voice-gpu-py312` 中用 CUDA 运行 `scottykwok/wav2vec2-large-xlsr-cantonese`，峰值显存约 1.4 GiB，稳态下每条约 43–74 ms。

主持音包（`voice_pack.js`）和 B3 提示音均须保留 `render-origin.json` 及 `render-receipts/`，供追溯来源。

## 正式活动，使用离线语音

**省略 `-Rehearsal` 会选用正式活动数据。** 先停止彩排服务并关闭相关网页，再核对活动目录并备份。按[活动备份说明](docs/event-backup.md)及[正式音库制作说明](docs/voice-production.md)分别准备正式数据和录音。

- 按控制台的 UTF-8 CSV 模板准备参加者、配额、奖品和可选的颁奖名单。修改时先上传检查，通过后再应用。同一颁奖部分内，公开部门及姓名相同的每个人都要填写不同的 `winner_id`。
- 默认输入及媒体目录为 `server/data`，抽奖结果放在 `server/cache`。自定义时必须成对提供 `-DataDir` 和 `-CacheDir`，两次命令使用相同的独立本机目录。名单、音视频、备份和导出文件只限授权人员查阅。
- `-Offline` 停用在线语音合成和预生成。开场前逐项检查本地音库覆盖、备用录音、影片、投影及实际音响。启动器仍会检查未明确关闭的 Studio 和变声服务。

```powershell
.\start-show.ps1 -Offline -CheckOnly
```

核对路径、参加人数、已保存结果笔数和版本。确认属于本次活动后，用相同的组件及目录选项启动。

以下启动命令**只选一条**，先在末尾加 `-CheckOnly` 预检所选配置。CUDA 引擎需先备好模型等文件。请把 RVC 示例路径换成本机已固定 SHA-256 的配置文件。

```powershell
.\start-show.ps1 -Offline -Inference auto
.\start-show.ps1 -Offline -Inference cpu
.\start-show.ps1 -Offline -Inference auto -VoiceEngine meanvc2-cuda
.\start-show.ps1 -Offline -Inference auto -VoiceEngine rvc-cuda -Profiles .\artifacts\rvc\profiles.json
```

进入控制台后确认「語音 · 限本機」及活动信息，画面应没有「隔離綵排」标记。此时 `Shift+D` 会写入正式抽奖记录。`Shift+V` 只播重抽提示，作废必须在控制台单独确认。

**正式抽奖键盘锁**　中场休息或切换窗口前按「鎖定舞台鍵盤」，拦截 `Shift+D`、空格、回车、Esc 和方向键。舞台仍可用 `Shift+X` 急停。返回 B1 后核对奖品、记录和下一句，再按「解除舞台鍵盤鎖」。

**紧急停止**　在舞台（B1）按 `Shift+X`，即使服务器响应慢或断线，本机也会立即切断主持和音效混音，隐藏 Live2D 和对白气泡，自动将舞台 `<video>` 静音并暂停。管理台「急停」经服务器发送 `panic-hide`，也会暂停正在播放的视频。B2（Mentimeter）和 B3（互动）须分别停声。核对静音回报和实际 PA 输出，确认全静后按「恢復至待命」。核对最后读完的一句，再手动继续。揭晓中断时，先核对已保存的轮次，再按「重顯本輪」。详见[抽奖恢复说明](docs/lottery-recovery.md)。

## 独立互动与云端竞赛

`interaction/` 使用 Node.js ≥ 22 和 Express 5，只监听 `127.0.0.1:18890`。数据保存在 Git 仓库外的 `%LOCALAPPDATA%\HanaMusubiInteractionData` 或 `$env:INTERACTION_DATA_DIR`。服务从不读写 `server/cache/state.json`，操作员可手动只读导入 `server/data/participants.csv`。隔离设计详见 [ADR-0004](docs/adr/0004-isolated-interaction-and-cloud-race.md)。

- [A3 控台](http://127.0.0.1:18890/)用整数 `Score500` 计算 Mentimeter `.xlsx` 问答积分，生成带 SVG 二维码和六位 Damm 检核码的双面 HTML 打印卡。`cardSafety.mjs` 按 ADR-0001 检查卡面。
- [B3 独立投影](http://127.0.0.1:18890/projection.html)通过 SSE 同步。先在 B3 解锁声音，再由 A3 开关游戏音频并选择 PA 输出（`setSinkId`）。
- `interaction/cloud/` 使用 Cloudflare Workers Free 和单个 SQLite Durable Object（`RaceRoom`）。六队用手机连点，每 5 秒提交一批，支持 `race`、`charge` 和 `coop`。假名令牌使用截短至 96 位的 HMAC-SHA-256。员工姓名、部门和抽奖数据均不上传 Cloudflare。撤销版本只升不降，收到撤销确认后才可交付补发卡。
- **云端正式使用维持 No-Go**，须先通过远程 700 人验收。彩排用 `local-sim`。竞赛故障时先中止未完成的场次，有网可用 `menti-100-points`，断网可用 `offline-easter-egg`。主舞台独立运行。

测试建议用 Node 24 或 22.13+。常驻服务分别开窗口，按 P0B 手册准备本机测试密钥。遮挡演练只在空闲的彩排场次运行，确保有可抽奖品并关闭其他主投影。备份前停止互动服务，使用新的受限目录。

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

## 第一至三轮安全与运行加固

- **本机访问。** 抽奖（`:18888`）、Studio（`:5173`）、即时变声（`:19982`）和互动（`:18890`）均绑定 `127.0.0.1`。互动服务拒绝非回环地址的 `Host` 或 `Origin`（`403 LOCAL_ONLY`），发送 CSP、`nosniff` 和 `no-referrer`，并用 `outsideRepo()` 检查规范化路径。`mediaStore.js` 拒绝 `CON`、`PRN`、`NUL` 等 Windows 保留设备名。
- **舞台与抽奖。** 即使断线，`Shift+X` 也会在本机立即停声、隐藏 Live2D 和对白气泡，将 `<video>` 静音并暂停。急停前单按 `Shift` 不会解除自动播放静音。视频控制命令检查急停状态和版本号。休息时启用「鎖定舞台鍵盤」。FT Safeguard 只计入有资格抽 Large 或 Grand 的 FT 池。
- **恢复。** USB `-MirrorDir` 检查状态分歧，拒绝静默覆盖较新记录。`recover-lottery.js` 检查活动缓存锁和 64 位十六进制 SHA-256 摘要。`eventBackup.cjs` 在 Windows 上匹配允许列表时忽略大小写。
- **卡片与竞赛。** `cardSafety.mjs` 按 ADR-0001 检查印刷卡。`reissueCard()` 在 `store.withLock` 外撤销旧卡，核对回执的 `opId` 和 `minVer >= targetVer`，记录已完成的 `reissueOpIds`。`cloudBaseUrl` 的源改变时，`raceService` 清除保留的持有者令牌，并支持原子切换数据源。`RaceRoom` 用 `BigInt` 精确结算恢复分数，拒绝不安全的分差（`RECOVERY_SCORE_SWING_UNSAFE`）。
- **云端页面。** [静态响应头](interaction/cloud/public/_headers)设置 CSP（`'self'`，连接另允许 `ws:`/`wss:`）、`X-Frame-Options: DENY`、`nosniff` 和 `Referrer-Policy: no-referrer`。

## 其他核对

[演出日总核对表](docs/show-day-checklist.md) · [操作卡](docs/operator-card.md) · [启动指南](docs/start-show.md) · [备份](docs/event-backup.md) · [抽奖恢复](docs/lottery-recovery.md) · [音频恢复](docs/audio-recovery.md) · [手机桥接](scripts/start-xiaomi-bridge.ps1) · [语音制作](docs/voice-production.md) · [PA 延迟](docs/pa-latency.md) · [长时间测试](docs/soak-test.md)

[互动操作手册](interaction/docs/operator-interaction-runbook.md) · [P0A 核对表](interaction/docs/p0a-test-checklist.md) · [P0B 云端竞赛验收](interaction/docs/p0b-runbook.md)

[完整测试矩阵](docs/e2e-matrix.md) · [演出电脑对比](docs/machine-report.md) · [两种变声模型试听](docs/meanvc-trial.md) · [快捷键测试](docs/shortcut-tests.md) · [角色恢复](docs/rig-recovery.md) · [完整彩排](docs/dress.md) · [隔离 CI 检查](docs/ci.md) · [容器彩排](docs/container-rehearsal.md)

[文档索引](docs/INDEX.md) · [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [GLOSSARY](GLOSSARY.md)

[ADR-0001](docs/adr/0001-separate-display-label-from-eligibility-tier.md) · [ADR-0002](docs/adr/0002-uniform-ticket-draw-with-quota-caps-and-void-redraw.md) · [ADR-0003](docs/adr/0003-dual-repo-aimc-live2d-and-multilingual-tts.md) · [ADR-0004](docs/adr/0004-isolated-interaction-and-cloud-race.md)

## 来源与授权

本项目基于 [moshang-xc/lottery](https://github.com/moshang-xc/lottery) 及其 Three.js 抽奖界面，保留原有 [MIT 授权及版权声明](LICENSE)。使用或分发 Studio、媒体、声音及模型权重前，请分别核对相应条款。
