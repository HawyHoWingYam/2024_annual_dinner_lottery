# 年会抽奖与粤语主持

[English](README.MD) · [繁中现场操作卡](docs/operator-card.md) · [Windows 启动说明](docs/start-show.md) · [CI 检查](docs/ci.md)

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

如要使用参考模型，准备 64 位 Python 3.11 和 Windows Python 启动器。使用前请确认模型的使用权限。最后一行会在缺少原始参考模型时下载并校验。

```powershell
py -3.11 -m venv .\artifacts\mc-onnx
$py = '.\artifacts\mc-onnx\Scripts\python.exe'
& $py -m pip install -r .\server\scripts\requirements-voice.txt
& $py .\server\scripts\live_voice.py --install
```

默认变声配置共用一个参考音色。如有独立模型，请参阅[启动说明](docs/start-show.md)中的 `-Profiles`。要试用本机镜头或麦克风，先停止上一场，再运行 `.\start-show.ps1 -Rehearsal -DemoVoices -EnableDevices`。没有示范包时省略 `-DemoVoices`。操作员仍需手动启用设备。

接好耳机，在投影解锁声音后到控制台选择并应用输入和输出，按「變聲自檢」。用 `Shift+M` 接手，看到「可以講嘢」才开始讲话。用 `Shift+B` 交回。固定环节可用 `Shift+6` 自动主持。其他模式、双人分工和镜头故障处理见[现场操作卡](docs/operator-card.md)。

## 正式活动，使用离线语音

**省略 `-Rehearsal` 会选用正式活动数据。** 先停止彩排服务并关闭相关网页，再核对活动目录并备份。按[活动备份说明](docs/event-backup.md)及[正式音库制作说明](docs/voice-production.md)分别准备正式数据和录音。

- 按控制台的 UTF-8 CSV 模板准备参加者、配额、奖品和可选的颁奖名单。修改时先上传检查，通过后再应用。同一颁奖部分内，公开部门及姓名相同的每个人都要填写不同的 `winner_id`。
- 默认输入及媒体目录为 `server/data`，抽奖结果放在 `server/cache`。自定义时必须成对提供 `-DataDir` 和 `-CacheDir`，两次命令使用相同的独立本机目录。名单、音视频、备份和导出文件只限授权人员查阅。
- `-Offline` 停用在线语音合成和预生成。开场前逐项检查本地音库覆盖、备用录音、影片、投影及实际音响。启动器仍会检查未明确关闭的 Studio 和变声服务。

```powershell
.\start-show.ps1 -Offline -CheckOnly
```

核对路径、参加人数、已保存结果笔数和版本。确认属于本次活动后，用相同的组件及目录选项启动。

```powershell
.\start-show.ps1 -Offline
```

进入控制台后确认「語音 · 限本機」及活动信息，画面应没有「隔離綵排」标记。此时 `Shift+D` 会写入正式抽奖记录。`Shift+V` 只播重抽提示，作废必须在控制台单独确认。

**紧急停止**可按 `Shift+X` 或「急停」。核对静音回报和实际声音，必要时另行停止影片。按「恢復至待命」后保持静音，核对上一句再决定从哪里继续。揭晓中断时，先核对已保存的轮次，按「重顯本輪」重新展示。详见[抽奖恢复说明](docs/lottery-recovery.md)。

## 其他核对

[完整测试矩阵](docs/e2e-matrix.md) · [演出电脑对比](docs/machine-report.md) · [两种变声模型试听](docs/meanvc-trial.md) · [快捷键测试](docs/shortcut-tests.md) · [角色恢复](docs/rig-recovery.md) · [完整彩排](docs/dress.md) · [隔离 CI 检查](docs/ci.md) · [容器彩排](docs/container-rehearsal.md)

## 来源与授权

本项目基于 [moshang-xc/lottery](https://github.com/moshang-xc/lottery) 及其 Three.js 抽奖界面，保留原有 [MIT 授权及版权声明](LICENSE)。使用或分发 Studio、媒体、声音及模型权重前，请分别核对相应条款。
