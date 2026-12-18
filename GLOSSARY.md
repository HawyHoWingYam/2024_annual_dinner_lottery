# 年度聚餐抽獎領域（Annual Dinner Lottery）

百農社年度聚餐現場抽獎與控台管理領域，負責在維持無分級慶典體驗的前提下，確保跨組別中獎資格、配額與現場補抽規則一致且可稽核。

## 參加者與資格

**參加者（Participant）**：
受邀參與本次年度聚餐並具備抽獎登錄身分的員工或嘉賓。
_Avoid_: 用戶、User、名單項目

**抽獎券（Ticket）**：
歸屬於單一參加者的唯一抽獎憑證，是抽獎過程中的基本抽選單位；一位參加者至多中獎一次。
_Avoid_: 號碼牌、抽籤序號、ID

**部門（Department）**：
參加者於日常組織或活動對外識別的單位名稱（如分店名、辦公室部門或嘉賓），顯示於得獎飯糰內人名下方以利現場辨識。
_Avoid_: 組別、Pool

**參加者組別（Participant Pool）**：
由「所屬群組（Factory / Shop / Office / Guest）」與「僱用或受邀身分（FT / PT / Guest）」組合而成的分組（例如 `Factory FT`、`Shop PT`、`Guest`），僅供內部判定資格與管理配額。舞台介面不得顯示，AI MC 不得讀出。
_Avoid_: 部門、群組、身分等級

**組別配額（Winner Quota）**：
單一參加者組別在整場活動中允許累積中獎人數的上限。
_Avoid_: 名額上限、抽獎額度、人數比例

## 獎項與抽獎規則

**獎項（Prize）**：
單一抽獎輪次的定義，包含「抽獎主題（A，`item_name`，顯示於揭曉畫面頂部大標題框）」、可選的「細項獎品（B，`sub_items` / `subItem`，顯示於每顆得獎飯糰正下方的獨立獎品框，支援單一品名、混合配額如 `品名:數量|品名:數量` 或留空隱藏 B 框）」，以及應抽出總名額與單次抽出人數。
_Avoid_: 獎項等級、獎池、禮物清單

**舞台顯示標籤（Display Label）**：
顯示於待機預告條與控台的中性輪次或輔助名稱（如「第 1 輪」），刻意不含排名或高低等級含義；開獎揭曉畫面則僅以頂部 A 框呈現抽獎主題，不額外顯示眉標或輪次字眼。
_Avoid_: 獎等、一二三等獎、ABCDE 等級

**內部資格層級（Prize Tier）**：
用於界定各參加者組別的中獎資格及計算保留名額的分類（`Small`、`Medium`、`Large`、`Grand`），僅供內部規則判定與控台管理。舞台介面不得顯示，AI MC 不得讀出。
_Avoid_: 獎項等級、舞台標題

**正職大獎保留機制（FT Safeguard）**：
在抽取 `Small` 與 `Medium` 獎項時，動態保留足夠正職（FT）組別剩餘配額，確保所有尚未抽出的 `Large` 與 `Grand` 獎項名額皆可由正職參加者承接的防線規則。
_Avoid_: VIP 保護、大獎鎖定

**`Hall's Marriage FT Safeguard`（霍爾婚配定理正職保留機制）**：
當正職組別的資格不對稱時，以霍爾婚配定理延伸 FT Safeguard。就 `Large` 與 `Grand` 而言，L、G、B 分別代表只可抽前者、只可抽後者及兩者皆可抽的正職有效剩餘配額。只可抽 `Small`／`Medium` 的組別不計入。`product/src/lottery/lotteryEngine.cjs` 確保每次抽出 `Small`／`Medium` 後仍同時滿足 `L + B >= largeSlots`、`G + B >= grandSlots` 及 `L + G + B >= largeSlots + grandSlots`，為兩類剩餘名額保留足夠的合資格人選。參見 [ADR-0002](docs/adr/0002-uniform-ticket-draw-with-quota-caps-and-void-redraw.md)。
_Avoid_: 只核對正職總數、重複計算共用配額

**作廢回補（Void & Redraw）**：
將已中獎但現場缺席或失格的得獎紀錄標記為永久作廢、退回其所屬組別已耗用配額，並保留原細項獎品（B）槽位重新開放對應缺額以供後續補抽的流程。
_Avoid_: 刪除得獎者、跳過、取消重來

**`MIRROR_DIVERGENT`（USB 即時鏡像分歧保護）**：
以 `-MirrorDir`／`--mirror-dir` 啟用非同步 USB 即時鏡像後，啟動或重新插入備用 USB 手指時，`server/lotteryStore.js` 會核對 `<MirrorDir>\state.json`。若鏡像的 `version` 較新、得獎紀錄較多、有紀錄且雙方的 `datasetDigest` 不同，或鏡像含本機缺少的 `recordId`，系統會報錯並拒絕覆寫，須由操作員核對及處理分歧。參見 [event-backup.md](docs/event-backup.md)。
_Avoid_: 自動合併、強制以本機覆蓋

## 現場畫面與角色

**投影舞台（Stage）**：
面向現場全體嘉賓的大螢幕呈現介面，負責待機店鋪動畫、預告下一輪抽出項目、開獎演出與得獎名單停留揭曉。
_Avoid_: 前台頁、抽獎面板

**控台頁（Admin Console）**：
供活動工作人員於獨立螢幕操作的管理介面，負責資料範本下載與上傳檢核、配額儀表板監看、輪次切換、作廢回補、重置、稽核報表匯出，以及頒獎環節切換與影片即時播控。
_Avoid_: 設定頁、上傳頁

## 頒獎與影片播控

**頒獎環節（Award Section）**：
獨立於抽獎名單與組別配額之外的固定名單表揚段落（如長期服務獎、傑出表現獎），定義於 `awards.csv`，可於抽獎輪次之間無縫穿插切換，支援標題封面頁、飯糰名單柔和淡入與多頁分頁。
_Avoid_: 抽獎獎項、內定抽獎

**影片播控（Video Deck）**：
投影舞台最上層的常駐無縫影片疊加播放器，用於開場介紹、頒獎唸名與轉場銜接；支援由控台即時執行播放／暫停／停止／循環／上下支切換，並可於播放途中平滑切換「居中全屏」與「小角落模式」。
_Avoid_: 背景動畫、外部播放器

**小角落模式（Corner PiP）**：
影片疊加於投影舞台四角（預設右下角，可即時切換四角與小／中／大尺寸）的畫中畫呈現模式，讓影片在唸出得獎人名字時與底層頒獎飯糰名單或抽獎舞台無縫共存。
_Avoid_: 縮圖、浮動廣告框

## AI MC 虛擬主持與多語音快取

**AI MC（虛擬主持吉祥物，`onigiri_mc`）**：
以獨立相鄰倉庫 `langcore-live2d-studio` 透明副屏疊加於投影舞台（`z-index: 35`）的無頸 3D 飯糰吉祥物角色，負責待機迎賓視線跟隨、抽獎無分級氣氛串場、以及頒獎環節逐一唸出得獎者「部門＋姓名」並同步高亮得獎飯糰；當備援影片播放或觸發緊急逃生掣（`PANIC MUTE & HIDE`）時自動靜音並隱藏避讓。
_Avoid_: 少女店長、內嵌單體 Live2D

**`Protocol 2 StageApp`（第 2 版舞台角色整合協議）**：
`product/src/lottery/projection.js` 與獨立倉庫 `langcore-live2d-studio` 的 `StageApp` 透過 iframe 及 `postMessage` 通訊，維持 AGPL 原始碼隔離。嵌入參數為 `?mode=pet&character=onigiri_mc&stage=1&externalAudio=1&role=stage_primary`，握手須符合 `protocol: 2`、`role: "stage_primary"`、`characterId: "onigiri_mc"`、`externalAudio: true`。舞台以外部 Web Audio 同步口型與表情，失去臉部追蹤 1.5 秒後鎖定，須手動重連。操作員主動開啟預覽後，舞台才按當次工作階段的權杖轉送 320×180 鏡頭畫格，僅供控台查看。參見 [ADR-0003](docs/adr/0003-dual-repo-aimc-live2d-and-multilingual-tts.md)。
_Avoid_: 複製角色程式碼、公開投放鏡頭畫面

**預烘焙語音快取（Pre-baked TTS Cache）**：
彩排前依 `awards.csv` 與 `prizes.csv` 預先合成並儲存於 `server/data/audio_cache/` 的本地男女雙聲道（粵英混讀＋日文分段路由，並支援高階同音色覆蓋檔）音訊集合，確保晚宴現場在零網路連線下仍可以 0ms 延遲播報並驅動 30fps AIUEO 口型同步。
_Avoid_: 即時綁定付費金鑰語音

**`CC0 hk-qwen3-tts`（CC0 香港粵語離線語音後端）**：
以 `render_voice_gpu.py --backend hk-qwen3-tts` 製作香港粵語語音。此配置將 CC0 授權的 LoRA 權重合併至 `Qwen3-TTS-12Hz-1.7B`，內置 `hk_voice_343`、`hk_voice_777` 兩把聲線，使用前須核對模型及授權。文字按子句自動切分，每段最多 45 字。在 `HF_HUB_OFFLINE=1` 及 `local_files_only=True` 下以 CUDA BF16 與 SDPA 離線推理，輸出單聲道 24 kHz PCM16，響度及真峰值目標為 `-16.0 LUFS / -1.0 dBTP`。參見 [voice-production.md](docs/voice-production.md)。
_Avoid_: 整個基礎模型均屬 CC0、即場變聲

**`CTC Jyutping OOV Fallback`（CTC 粵拼同音缺字回退）**：
`server/scripts/align_visemes.py --backend ctc` 呼叫 `build_jyutping_homophone_index`，以 `pycantonese` 為粵語 wav2vec2 CTC 詞表建立粵拼同音字索引。遇上詞表以外的香港粵語口語字，先找同音同調字，再找聲韻相同的字。只替換送入 Viterbi 強制對齊的代碼，保留原文與 `timingSource: "aligned"` 的口型時序，避免漏字或退回音量包絡估時。參見 [voice-production.md](docs/voice-production.md)。
_Avoid_: 改寫台詞、略過缺字

## 年會互動與舞台操作

**`A3` / `B3`（互動控台與互動獨立投影）**：
本機 `127.0.0.1:18890` 的操作員控台（`/`）與觀眾投影（`/projection.html`），以 SSE 同步畫面。遊戲聲在 B3 解鎖及輸出，由 A3 獨立控制。
_Avoid_: 主抽獎控台、舞台鏡像

**`Score500`（整數化精準積分）**：
以答對數 C、Mentimeter 原始分 S 及速度權重 W 計算的整數 `(50000 − 1000W) × C + W × S`。加權排名直接比較整數，顯示時才除以 500 並保留兩位小數。
_Avoid_: 原始分、四捨五入後排名

**`Damm`（Damm 檢核碼／6 位遊戲碼）**：
從 10000–99999 無放回抽出的五位數字，附加一位 Damm 檢核碼（共 90,000 個合法六位碼），分成兩組各三位印在遊戲卡，可偵測所有單位數輸錯與相鄰兩位換位，供匯入答題紀錄時校驗及配對。
_Avoid_: 抽獎票號、登入密碼

**`RaceRoom` SQLite DO（單一 SQLite Durable Object 競賽房間）**：
六隊共用的 Cloudflare 競賽實例，統一倒數、凍結各隊分母、封盤及發布，並以 SQLite 保存檢查點、撤銷版本與管理回執。
_Avoid_: 每隊一房、抽獎資料庫

**`RECOVERY_SCORE_SWING_UNSAFE`（DO 冷重啟分數波動不安全中止碼）**：
Cloudflare `RaceRoom` SQLite DO 冷重啟並載入檢查點後，`RaceCore` 以 `BigInt` 按各隊鎖定分母、`maxTapsPerBatch`、`maxTapsPerRound` 及未撤銷席位，精確計算尚未寫入檢查點且未回補的批次最多可令分數變動多少。只要可能改變名次、平手結果或 `coop` 解鎖狀態，便中止該局。快照及 `RACE_ABORTED` 稽核紀錄保留原因，`POST /api/admin/publish` 回傳 HTTP `409`，禁止公布未能確定的賽果。參見 [ADR-0004](docs/adr/0004-isolated-interaction-and-cloud-race.md) 及 [p0b-runbook.md](interaction/docs/p0b-runbook.md)。
_Avoid_: 一律採用檢查點排名、強行發布

**`Draw Key Lock`（正式抽獎舞台鍵盤鎖）**：
切窗前在控台按「鎖定舞台鍵盤」，確認控台顯示「鍵盤已鎖 · 防誤抽」、主舞台顯示「舞台鍵盤已鎖」。鎖定期間攔截舞台的 `Shift+D`、空白鍵（`Space`）、`Enter`、`Esc`、方向鍵及點擊獎品牌的操作，並停用控台開抽與選獎（`select-prize`）。B1 的 `Shift+X` 急停及帶 `Ctrl`、`Alt` 或 `Meta` 的瀏覽器與系統快捷鍵仍有效。返回主舞台核對狀態後，才手動按「解除舞台鍵盤鎖」。參見 [operator-card.md](docs/operator-card.md)。
_Avoid_: 自動失焦鎖、全機靜音

**`PDPO 3-Place Purge`（私隱條例三處資料清理）**：
按收集個人資料聲明（PICS）指定的日期，在會後 14–30 日內完成三處清理，逐處由兩人核對及簽署。（一）停機後執行 `node interaction/scripts/interactionBackup.mjs purge --confirm-owner <負責人> --out-receipt <收據檔>` 清除本機互動資料，另清下載、匯出、列印佇列、印件及備份與復原副本。（二）刪除 Mentimeter 簡報、回應及匯出檔。（三）撤銷 Cloudflare 的 `PLAYER_HMAC_SECRET` 與 `ADMIN_BEARER_SECRET`，清理 Worker 及 `RaceRoom` SQLite DO 儲存資料，核查請求日誌並清除可識別資料。`POST /api/admin/reset` 會保留撤銷紀錄。參見 [operator-interaction-runbook.md](interaction/docs/operator-interaction-runbook.md#停機復原與-pdpo-三處清理)。
_Avoid_: 以重設回合代替清理、以本機收據證明三處已清

## 即場變聲與製作硬件

**`MeanVC2 Hybrid`（MeanVC2 混合推理即時變聲引擎）**：
以 `-VoiceEngine meanvc2-cuda` 啟動的雙路 ONNX 變聲引擎，每塊 640 個樣本（40 ms）。預設由 CPU 編碼語音內容，CUDA 執行流模型及聲碼器，配合合成音色向量轉換咪高峰訊號，並以靜音閘抑制無人說話時的底噪。現場擴音（PA）延遲估計約 230 ms，須另行實測。限後台無返聽模式，勿開耳機返聽。參見 [start-show.md](docs/start-show.md)。
_Avoid_: 離線文字轉語音、40 毫秒端到端延遲

**`Blackwell sm_120`（NVIDIA Blackwell GPU 架構 `sm_120`）**：
RTX 5060 Ti 16 GB 等顯示卡的 CUDA 運算能力 12.0 編譯目標。各用途使用獨立的 Python 3.12 虛擬環境。即場變聲用 `artifacts\mc-onnx`，安裝 `onnxruntime-gpu==1.23.2` 及 CUDA 12／cuDNN 9 DLL，不裝 PyTorch。離線語音合成與 CTC 對齊用 `artifacts\voice-gpu-py312`（PyTorch 2.7+、`cu128`，原生支援 `sm_120`），亦可為 Qwen 另設 `artifacts\qwen-tts-py312`。切勿複製手提電腦的 CUDA 12.4 環境。首次 ONNX CUDA 探測需約 30 秒進行 PTX 即時編譯，結果存於 `%APPDATA%\NVIDIA\ComputeCache`。啟動器保留 NVIDIA PTX 快取，探測逾時設為 90 秒，快取命中後通常不到 1 秒。參見 [start-show.md](docs/start-show.md)。
_Avoid_: CUDA 版本號、沿用舊機 CUDA 12.4 環境

**`A08 Xiaomi 13 Ultra Bridge`（A08 手機鏡頭與桌測橋接）**：
在 Windows PowerShell 5.1 執行 [start-xiaomi-bridge.ps1](scripts/start-xiaomi-bridge.ps1)，以 USB 連接手機。由 `scrcpy` 輸出 720p30 的 `Xiaomi-13U-Cam` 視窗，經 OBS Window Capture 及 `OBS Virtual Camera` 送入 Studio，控台可選開「鏡頭監察 · 只限後台」。僅限桌測時加上 `-WithMic`，經 `VB-Audio Virtual Cable` 傳送手機咪聲。`CABLE Input` 與 `CABLE Output` 均設為 48000 Hz、24-bit。因 `scrcpy 5.x` 的 `SDL3.dll` 會忽略 `SDL_AUDIODEVICE`，須在 Windows 音量混音器將 `scrcpy.exe` 的輸出指定為 `CABLE Input`。正式演出必須使用近嘴式有線 USB 或 3.5 mm 耳麥。參見 [audio-recovery.md](docs/audio-recovery.md)。
_Avoid_: 正式演出用手機收音、依賴預設喇叭路由
