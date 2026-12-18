# 年會演出日主控 Go / No-Go 總核對清單

> **任何階段遇異常先於實體 PA 混音台靜音並執行 `Shift+X`（B1）＋ A3「立即靜音」（B3），任一必過閘未達標即切換對應降級方案，不抱僥倖上台。**

[現場操作卡](operator-card.md) · [Windows 啟動指引](start-show.md) · [場次備份與還原](event-backup.md) · [音庫與收音復原](audio-recovery.md) · [互動操作卡](../interaction/docs/operator-interaction-runbook.md) · [P0B 壓測手冊](../interaction/docs/p0b-runbook.md) · [ADR-0004 互動隔離架構](adr/0004-isolated-interaction-and-cloud-race.md)

場次＿＿＿＿　主控＿＿＿＿　聲畫＿＿＿＿　覆核＿＿＿＿　版本 `fix/pre-rehearsal-hardening@19d4f76`  
於專案根目錄用 Windows PowerShell 5.1 逐行執行，先替換 `<…>`。每步成功才繼續。

## T−24h｜封版、離線音庫、Blackwell 預熱與雲端核對

- [ ] **正式資料**　核對 `server/data` 的 `participants.csv`、`prizes.csv`、`pool_quotas.csv`、`awards.csv`。同名同事各有獨立 `winner_id`。資料及 `server/cache` 均無綵排標記。
- [ ] **USB**　備妥已格式化的本機主碟及備用碟。`-MirrorDir` 用 `<MirrorDrive>:\ShowMirror`，與活動及專案目錄分離，整條路徑無符號連結或 junction。

**RTX 5060 Ti｜三套 Python 3.12 環境互相隔離**　見 [voice-production.md](voice-production.md)

- [ ] 現場 `artifacts\mc-onnx` 用 `requirements-voice-gpu.txt`，不裝 PyTorch。首行跑兩次，啟用 GPU 變聲才另測第二行。

```powershell
.\start-show.ps1 -Offline -Inference auto -CheckOnly
.\start-show.ps1 -Offline -Inference auto -VoiceEngine meanvc2-cuda -CheckOnly
```

- [ ] 確認實際使用 CUDA。冷啟 PTX JIT 約 30 秒寫入 `%APPDATA%\NVIDIA\ComputeCache`，勿設 `CUDA_CACHE_DISABLE=1`。GPU 探針上限 **90 秒**、CPU 15 秒，暖機探針 `< 1 秒`。MeanVC2 預設 CPU 編碼器＋CUDA 流／聲碼器，約 230 ms，限後台無返聽。
- [ ] 離線驗收 `artifacts\voice-gpu-py312`（PyTorch 2.7+、`cu128`、`sm_120`）批量合成、CTC 對齊及 `rvc-pth-v2`。
- [ ] 如選用 `artifacts\qwen-tts-py312`，離線驗收 CC0 香港粵語 `hk-qwen3-tts` 內置 `hk_voice_343`／`hk_voice_777`，`HF_HUB_OFFLINE=1`，`-16.0 LUFS / -1.0 dBTP`。

**主庫及 Plan 3A｜必過閘**

```powershell
$cache = 'server/data/audio_cache'
node server/scripts/voice_pack.js status --cache $cache
node server/scripts/voice_pack.js verify --data server/data --cache $cache
node server/scripts/voice_pack.js verify --edge --data server/data --cache $cache
```

- [ ] `activeVersion`、`edgeVersion` 均已安裝，兩庫缺檔均為 0，試聽響度一致。**欠已核音備援時 `Shift+7` 會拒播。** 缺包才於停機時執行下列安裝，今日內重驗並重查版本。

```powershell
node server/scripts/voice_pack.js install --edge --pack '<已核音備援包目錄>' --data server/data --cache $cache
node server/scripts/voice_pack.js verify --edge --data server/data --cache $cache
```

- [ ] **封版停機**　執行文末「雙套停機備份」首段抽獎命令，依次 `status` → `create --stopped --audio --videos` → `verify --sha256`。僅 `initial: true` 且確認全新場次、無舊副本或稽核才於建立時加 `--initial`。完整 64 位 SHA-256 分開保管，切勿直接以備份原件開場。見 [event-backup.md](event-backup.md)。

**獨立互動 `:18890`｜Node 24 或 22.13+**

```powershell
npm --prefix interaction test
npm --prefix interaction/cloud test
```

- [ ] 兩套測試通過。匯入前按[開機及分窗](../interaction/docs/operator-interaction-runbook.md#開機及分窗)用 `icacls` 收緊並逐層核對 `$env:INTERACTION_DATA_DIR`（預設 `%LOCALAPPDATA%\HanaMusubiInteractionData`）的 NTFS 權限，只限操作員、`SYSTEM`、`Administrators`。
- [ ] 按 `interaction/audio/manifest.json` 在 `$env:INTERACTION_DATA_DIR\audio` 或 `interaction/audio/` 核聽粵語聲帶 **13 / 13**。
- [ ] Cloudflare Workers Free 單一 `RaceRoom` SQLite DO 的 P0B 壓測報告及 `_headers` 安全標頭通過。每日 **08:00 HKT（00:00 UTC）** 重設後核餘額。每場三回合 Worker 請求、DO 計費請求、SQLite 寫入各 `< 5,000`，寫入 `< 1,500` 行。未達標停用雲端連點。
- [ ] 隔離綵排拔網線、關 Wi-Fi 冷啟，實試抽獎、頒獎、影片及離線互動。

## T−2h｜現場接線、單機三道閘、鏡頭橋接與收音核對

- [ ] **防止鎖檔**　暫停 OneDrive 及其他雲端硬碟同步。將 `server/cache/`、USB 鏡像目錄 `<MirrorDrive>:\ShowMirror` 及 `%LOCALAPPDATA%\HanaMusubiInteractionData` 加入 Windows Defender 即時掃描排除清單，避免抽獎、備份或稽核時鎖檔（`EPERM`／`EBUSY`）。
- [ ] **離線前校時**　斷網或以 `-Offline` 啟動前，核對 Windows 系統時間為香港時間（HKT），執行 `w32tm /query /status` 核對 NTP 來源及上次成功同步時間。
- [ ] Windows 延伸顯示，關通知及螢幕保護。A 屏只供操作員，B 屏每次只顯示一個獨立投影視窗，禁止鏡像或同窗分頁。主碟已接，預檢通過才啟動。選用 MeanVC2 時兩行均加 `-VoiceEngine meanvc2-cuda`。

```powershell
.\start-show.ps1 -Offline -Inference auto -MirrorDir '<MirrorDrive>:\ShowMirror' -CheckOnly
.\start-show.ps1 -Offline -Inference auto -MirrorDir '<MirrorDrive>:\ShowMirror'
```

- [ ] 等 `ready` → A1 `http://127.0.0.1:18888/admin.html#aimc` →「開啟獨立投影」移 B1 至 B 屏 → 點空白角落解鎖音訊。
- [ ] 「主投影 · 就緒」「音訊 · 就緒」「飯糰 · 就緒」「語音 · 限本機」。無綵排標記，核參加人數、結果筆數、輪次及「USB 鏡像同步狀態」為「零延遲」。

**A08｜Xiaomi 13 Ultra 只作鏡頭**　選用[橋接腳本](../scripts/start-xiaomi-bridge.ps1)時，首行核對 ADB `device`、相機支援尺寸、`obs64.exe` 及 VirtualCam DLL 後才啟動。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\start-xiaomi-bridge.ps1 -CheckOnly
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\start-xiaomi-bridge.ps1
```

- [ ] OBS 新增視窗擷取 `Xiaomi-13U-Cam` → 啟動「虛擬攝影機」→ 後台「Studio 鏡頭」選 `OBS Virtual Camera` →「預載追蹤模型」→ 開追蹤 →「鏡頭監察 · 只限後台」按「開啟鏡頭預覽」→ 核取景、方向及 FPS →「校正姿勢」。
- [ ] **收音 No-Go｜正式場嚴禁 `start-xiaomi-bridge.ps1 -WithMic`、筆電內置咪及藍牙 HFP 耳麥。** 手機收音只供桌面綵排（`scrcpy 5.x` ＋ `VB-Audio Virtual Cable`，Windows 音量混音程式單獨指定 `scrcpy.exe` → `CABLE Input`，兩端 `48000 Hz, 24-bit`）。
- [ ] **只用近講式有線 USB／3.5 mm 頭戴式耳麥**或獨立有線 USB 聲卡＋有線近講咪。固定嘴角旁 2–3 cm，關硬件原咪直通，保持 WebRTC `AEC/NS` 開啟。
- [ ] 「現場變聲引導」三步「授權並列出耳麥」→「套用並自檢」→ 0 dB 實測 `Shift+M`，見「可以講嘢」才講，`Shift+B` 交回。核實體 PA 增益、舞台音效預設 75%、播音自動壓低 −8 dB，僅語音驅動嘴形。

**互動及 B3 PA**

- [ ] 另開終端確認正式 `$env:INTERACTION_DATA_DIR`，執行 `npm --prefix interaction start`。開 A3 `http://127.0.0.1:18890/` 及唯一 B3 `http://127.0.0.1:18890/projection.html`。
- [ ] A3「立即靜音」→ 未見名稱按「授權掃描 PA 裝置」（`enumerateDevices()` 後即釋放咪）→ 選 PA 輸出（`setSinkId`）→ B3「解鎖遊戲音訊」→ 僅開 B3 PA 聲道，按「PA 試聲」並試播一段 → 拔插 USB 介面，確認 `devicechange` 復原再按「PA 試聲」。

**單機三道閘｜任一失敗即改雙機＋AV Switcher，重驗交接及急停**

- [ ] **① 鍵盤**　A1「鎖定舞台鍵盤」→ 後台「鍵盤已鎖 · 防誤抽」、主投影頂部置中「舞台鍵盤已鎖」。抽獎鍵及選獎停用，`Shift+X` 及 `Ctrl`／`Alt`／`Meta` 仍有效。
- [ ] **② 實體 PA 十次切換**　B1 抽獎、B2 Menti、B3 互動。每次報目標 → 鎖 B1 → 截舊聲（離 B3 必按「立即靜音」）→ 聽靜音 → 切畫面 → 核對再開新聲。  
  `B1 → B2 → B3 → B1 → B3 → B2 → B1 → B2 → B3 → B2 → B1`
- [ ] **③ 遮擋 10 分鐘**　核對前一日最終硬件簽收報告，否則在隔離綵排先關 B1 再執行。須觀察到角色、`leaseDrops=0`、`renderStalled=0`、`panic=true`、零誤抽。測後重開正式 B1，重新解鎖音訊及核對就緒狀態。

```powershell
npm --prefix interaction run drill:occlusion -- --duration-sec 600 --switch-interval-sec 60 --out "$env:TEMP\occlusion.json"
```

## T−30m｜入場前最終 Go / No-Go 放行表

逐項剔選 Go。未過即執行右欄，覆核降級方案後才放行。

| 項目 | Go 門檻 | No-Go 即時降級行動 |
|---|---|---|
| □ 抽獎／投影／Studio | `ready`、獨立窗、音訊解鎖、角色就緒、無綵排標記。依 [ADR-0001](adr/0001-separate-display-label-from-eligibility-tier.md) 核對舞台及主持只用中性標籤、主題與細項描述獎品 | 角色故障轉已驗證 3A／3C。抽獎、投影或內容有誤先停抽修正 |
| □ USB／停機備份 | 零延遲、備用 USB 在手、封版 SHA-256 已封存 | 換碟補同步，欠備份先停機補驗 |
| □ 主庫／Plan 3A | `activeVersion`、`edgeVersion` 均通過 `verify` | 標記 3A 不可用，備 3B 影片／3C 真人 |
| □ 變聲／收音 | 近講式有線耳麥自檢及實測通過，MeanVC2 已確認無返聽 | `Shift+5`／`Shift+6` 預製聲卡或 3C |
| □ 鏡頭／追蹤 | 預載就緒，後台監察正常 | 手動 `Shift+4`／`Shift+5`／`Shift+6` 無鏡頭 |
| □ 互動 `:18890`／P0B | 08:00 HKT 重設後餘額足、B3「PA 試聲」通過、聲帶 13/13 | 雲端異常轉卡背 Menti 100 Points／離線飯糰彩蛋。聲帶異常關 B3 語音，改真人 |
| □ 單機三道閘 | 鍵盤、十次切換、遮擋全過 | 雙機＋AV Switcher，一機 A1／B1，另一機 A2／B2 及 A3／B3 |

放行時間＿＿＿＿　□ Go　□ 降級後 Go　□ No-Go　採用方案＿＿＿＿　主控／覆核＿＿＿＿

## Live Show｜現場操作紀律與即時異常處置

- [ ] **只開一路聲源。** 離場或切 B2／B3 前等當句播畢、結果退場，A1「鎖定舞台鍵盤」，按十次切換流程交接。回 B1 核連線、獎項、紀錄與下一句，才手動「解除舞台鍵盤鎖」。
- [ ] **兩人報輪次再操作。** 一人控抽獎／頒獎／影片（`admin.html#mc-round`），一人控聲卡／變聲接手／鏡頭監察（`admin.html#aimc`）。待接手時勿開抽或重顯，揭曉退場前勿切全屏影片。
- [ ] **作廢補抽**　`Shift+V` 只播提示音。到「得獎與作廢稽核」確認作廢，聽完補抽提示、核剩餘名額才按 `Shift+D`。
- [ ] **離鏡超過 1.5 秒鎖定**　站回取景 →「重連鏡頭」→ 穩定後「校正姿勢」。仍不穩手動轉 `Shift+4`／`Shift+5`／`Shift+6`。
- [ ] **USB 離線／壞碟**　本機抽獎不阻斷、不回滾。看落後筆數，系統每 5 秒重試。插回原碟或同代號備用碟（`<MirrorDrive>:\ShowMirror`），毋須重啟，自動補至「零延遲」。系統拒覆蓋較新 USB 狀態，分歧警示即停手人工比對。
- [ ] **稽核被佔用**　關試算表後按「重建稽核檔」。**主檔損毀立即停抽、停機、保留原目錄**，按 [lottery-recovery.md](lottery-recovery.md) 執行首行。核對輪次、筆數、稽核及副本，僅 `canRestore=true` 才以該副本摘要執行第二行。

```powershell
node server/scripts/recover-lottery.js --status --data '<資料目錄>' --cache '<快取目錄>'
node server/scripts/recover-lottery.js --restore '<backupHash>' --data '<資料目錄>' --cache '<快取目錄>'
```

## Emergency Failover Ladder｜緊急急停與分級備援階梯

**Step 0 — 即時截聲（0–2 秒）**

- [ ] **實體 PA 混音台全靜**，B1 主投影按 **`Shift+X`**。同步清零語音、即時變聲、舞台音效三路 Web Audio，自動靜音並暫停 `<video>`，停止後台鏡頭預覽。即使伺服器延遲或斷線亦立即隱藏本地 Live2D 飯糰及對白氣泡。已存抽獎紀錄不撤銷。
- [ ] `Shift+X` 只管 B1。另停 B2，A3 按 **「立即靜音」**。查「投影已確認靜音」並聽實體 PA，未確認即在混音台再截聲，保持全靜。

**Step 1 — 確認安全並恢復待命**

- [ ] 全場靜音，核目前輪次、已存得獎紀錄、下一句、讀名位置 → A1 **「恢復至待命」**。仍維持靜音，不自動開聲或續播。

**Step 2 — 操作員手動選擇降級模式**

- [ ] **Plan 2｜無鏡頭保角色**　`Shift+4` 即時變聲／`Shift+5` 手動聲卡／`Shift+6` 自動主持。
- [ ] **Plan 3A｜無角色備播**　T−24h 已通過 `voice_pack.js verify --edge` 才按 **`Shift+7`** 使用已核音語音。無角色期間 `Shift+M` 無效。
- [ ] **Plan 3B｜無角色應急影片**　**`Shift+8`** 進「影片待選」，不自動播放。影片台手選全屏／角落播放。停片後維持 3B，確認進度再手動切回。
- [ ] **Plan 3C｜真人獨立主持**　**`Shift+9`** 停用系統語音與變聲，保留抽獎大螢幕揭曉，真人接棒。
- [ ] **B3**　雲端斷網、超額或未封盤異常即中止回合，不宣布臨時勝方。用卡背直達 Menti 改玩 100 Points 打氣，或轉 A3 本機離線模擬／飯糰彩蛋。聲帶異常關 B3 語音，改真人主持。

**Step 3 — 核對位置後手動恢復**

- [ ] 讀名中斷核「最後播畢」及「由此讀起」。揭曉中斷先查已存結果，必要才按「重顯本輪」，沿用原結果，不重播主持。

**Step 4 — 復播確認**

- [ ] 兩人報讀模式、位置及下一句，只開目標聲道，手動續播。確認現場聲畫一致，異常即回 Step 0。

## Post-Event｜收場停機、歸檔備份與 PDPO 三處清理

**當晚｜雙套停機備份**

- [ ] B1 停播、停片，核最後一輪並匯出最終稽核。「USB 鏡像同步狀態」達「零延遲」後，抽獎 PowerShell 輸入 `stop` 按 Enter，等 `"event":"stopped"`。
- [ ] A3「立即靜音」、停監看、結束回合。`Ctrl+C` 停互動服務，關閉所有網頁。
- [ ] **抽獎備份（T−24h 及收場各一次）**　用專案外加密限權目錄，每次用新路徑。建立後分開保存完整 SHA-256，填入末行再驗。兩套備份均禁上傳 Git 或傳送群組。

```powershell
$kit = Join-Path '<BackupDrive>:\PrivateShows' (Get-Date -Format 'yyyyMMdd-HHmmss')
node server/scripts/eventBackup.cjs status --data server/data --cache server/cache
node server/scripts/eventBackup.cjs create --stopped --data server/data --cache server/cache --out $kit --audio --videos
node server/scripts/eventBackup.cjs verify --from $kit --sha256 '<建立時保存的64位SHA256>'
```

- [ ] **互動備份**　於正式互動終端確認資料目錄，另存加密限權位置，保留清單及完整 SHA-256。

```powershell
$interKit = Join-Path '<BackupDrive>:\Restricted' ('InteractionBackup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
node interaction/scripts/interactionBackup.mjs create --out $interKit
node interaction/scripts/interactionBackup.mjs verify --from $interKit
```

- [ ] 停用活動用 Cloudflare／互動憑證，保存當晚用量截圖及簽收紀錄。

**會後 14–30 日內｜按 PICS 指定日期，由資料負責人與覆核人逐處簽記**

- [ ] **① 本機及副本**　停機，雙人確認 `$env:INTERACTION_DATA_DIR` 已明確設為實際場次路徑，核實負責人。以下清理**不可復原**，執行後保存簽署收據 `purge-receipt.json`。

```powershell
node interaction/scripts/interactionBackup.mjs purge --data-dir "$env:INTERACTION_DATA_DIR" --confirm-owner "<填入實際負責人>" --out-receipt "<BackupDrive>:\Restricted\purge-receipt.json"
```

- [ ] 另清下載、匯出、列印佇列、印件、備份及復原副本。正式抽獎財務／稽核紀錄依公司規範另存受控處。
- [ ] **② Mentimeter**　刪除指定簡報、場次、回應及匯出檔，記錄供應商保留期限。
- [ ] **③ Cloudflare**　撤銷 `PLAYER_HMAC_SECRET`／`ADMIN_BEARER_SECRET`，清除 Durable Object 狀態及可識別日誌。`reset` 不會清除撤銷紀錄。

| 清理處 | 日期 | 範圍及例外 | 負責人／覆核人 |
|---|---|---|---|
| 本機及副本 | ＿＿＿＿ | ＿＿＿＿＿＿＿＿ | ＿＿＿＿／＿＿＿＿ |
| Mentimeter | ＿＿＿＿ | ＿＿＿＿＿＿＿＿ | ＿＿＿＿／＿＿＿＿ |
| Cloudflare | ＿＿＿＿ | ＿＿＿＿＿＿＿＿ | ＿＿＿＿／＿＿＿＿ |
