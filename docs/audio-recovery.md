# 本機音庫復原

遇到主聲庫缺檔、備播讀名失敗，或安裝期間電腦意外關機，先停止抽獎、頒獎及即時接手。保留名單、原工作目錄、核音紀錄、已封裝的版本和快取。請在同一台電腦的專案根目錄執行以下 PowerShell 命令。

## 先分清受影響的聲庫

```powershell
$cache = "server/data/audio_cache"
$data = "server/data"
node server/scripts/voice_pack.js status --cache $cache
```

| 聲庫 | 目前版本 | 上一版 | 該層錯誤 |
| --- | --- | --- | --- |
| 角色主聲庫 | `activeVersion` | `previousVersion` | `rolesError` |
| Edge 備播 | `edgeVersion` | `previousEdgeVersion` | `edgeError` |

`error` 保留整體警告。兩邊可以各自存有相同的讀名錄音。若其中一份損毀，播放器只隔離出問題的版本及副本。另一份仍須獨立核對，不會自動切換聲線或播放未核准的舊名。

`status` 只讀索引。另開終端機查詢狀態看不到演出程序在播放時記下的缺檔。要核對整套音檔和目前名單，請執行下列指令。每行只查一層。

```powershell
node server/scripts/voice_pack.js verify --data $data --cache $cache
node server/scripts/voice_pack.js verify --edge --data $data --cache $cache
```

在對應的 `verify` 成功後，再於後台確認需要的聲線及讀名可用。更改名單、部門或指定讀音後，兩層都要重新核對。

## 回到已驗證的上一版

只執行受影響的一組。回退成功後停止重試，以免再次切換。索引損壞時，即使目前版本顯示空白，只要版本指標完好並記載上一版，仍可嘗試回退。復原前會檢查上一版的聲庫類型、版本、索引摘要、現用名單、讀音、稿件與所有音檔。任一檢查失敗會保留原指標。

**角色主聲庫**

```powershell
node server/scripts/voice_pack.js rollback --data $data --cache $cache
node server/scripts/voice_pack.js verify --data $data --cache $cache
```

**Edge 備播**

```powershell
node server/scripts/voice_pack.js rollback --edge --data $data --cache $cache
node server/scripts/voice_pack.js verify --edge --data $data --cache $cache
```

程式不會刪除原版本資料夾。若目前版本的索引已無法載入，回退後不會再把該損壞版本列作上一版。如果版本指標 `packs/roles.json` 或 `packs/edge.json` 本身遺失或損壞，切勿手改摘要、改資料夾名稱或猜哪個版本是上一版。請保留副本，按[聲庫製作及部署指引](voice-production.md)使用與當前名單相符的獨立封裝和新版本編號。

## 安裝中斷或顯示音庫鎖

安裝和回退各自使用 `packs/.change-roles` 或 `packs/.change-edge`。正常結束會移除本次的鎖。只在本機實體磁碟上操作，請勿共用網絡磁碟、同步中的目錄或跨機搬動安裝鎖。

1. 先執行 `status` 及該層的 `verify`。若目標版本已啟用並通過檢查，毋須再安裝或回退。中斷可能發生在版本已切換之後。
2. 若尚未切換，確認舊程序已結束才重試原操作。只有鎖標記與本機及快取位置一致，且作業系統明確回報原程序不存在時，程式才會自動接管。沒有逾時強制解鎖。
3. 若仍提示鎖定，先等候可能執行中的製作或部署程序完成。程序編號被重用、權限不足、標記缺失、舊式空鎖、目錄搬移和來源不明都可能阻止接管。
4. 若無法可靠判斷，請勿刪鎖或終止不明程序。將聲庫所在電腦正常重新啟動，確認沒有自動部署、同步、其他使用者或工作排程正在寫入同一個本機快取。無法確認獨佔時，保留原目錄並請管理員協助。
5. 僅在能確認完全停用及獨佔後，先將整個快取備份到受控的本機位置。用檔案總管把受影響的那個 `.change-*` 目錄移到備份位置另行保留，再試一次。不要移動版本目錄、指標、音檔或其他層的鎖。若已有同版本資料夾但未啟用，保留現有內容，另用新版本編號重新封裝。

鎖和安裝暫存檔不包含咪高峰錄音。音庫、封裝和備份可能包含私人名單及姓名錄音，請勿連同錯誤報告上載或送出。

## 桌面綵排測試路徑：Xiaomi 13 Ultra（`scrcpy` + OBS 虛擬鏡頭 + `VB-Audio Virtual Cable`）

**僅供無實體 USB 咪／電腦鏡頭時的桌面綵排與功能驗證，嚴禁用於正式晚宴主會場。**

先用 `.\start-show.ps1 -Rehearsal -EnableDevices` 開隔離場。手機用 USB 接駁並允許偵錯。建議先用 Windows PowerShell 5.1 執行[橋接腳本](../scripts/start-xiaomi-bridge.ps1)預檢。腳本會自動偵測 `scrcpy` 版本（實測 5.0.1）及 `SDL3.dll`，透過 Windows `MMDevices` 檢查 `CABLE Input` 和 `CABLE Output` 是否同為 48000 Hz，並列出音量混音程式（Volume Mixer）及 OBS Virtual Camera 的設定步驟。

```powershell
.\scripts\start-xiaomi-bridge.ps1 -CheckOnly
```

通過後移除 `-CheckOnly` 啟動鏡頭。要一併試咪，先靜音實體 PA、戴好密封式耳機，再加 `-WithMic`，依下文設定輸出。若改用以下手動指令，勿重複啟動橋接。

### 鏡頭橋接：手機鏡頭 → OBS Virtual Camera → Studio／後台「鏡頭監察」

先確認裝置顯示 `device` 並查支援尺寸，再開前鏡視窗。後鏡改用 `--camera-facing=back`。

```powershell
adb devices -l
$serial = Read-Host '輸入 adb devices 顯示的序號'
scrcpy --serial=$serial --list-cameras --list-camera-sizes
scrcpy --serial=$serial --video-source=camera --camera-facing=front --camera-size=1280x720 --camera-fps=30 --no-audio --window-title="Xiaomi-13U-Cam"
```

1. OBS Studio 新增「視窗擷取 (Window Capture)」，用 Windows 10/11 擷取方式選 `Xiaomi-13U-Cam`。核對畫面後按「啟動虛擬攝影機 (Start Virtual Camera)」。
2. 後台「Studio 鏡頭」選 **`OBS Virtual Camera`**，啟動追蹤後在「鏡頭監察 · 只限後台」按「開啟鏡頭預覽」核對取景。首次設定若 Chromium 找不到裝置，以系統管理員身分執行一次 `%ProgramFiles%\obs-studio\core\win-dshow\data\virtualcam-install.bat`，再重開瀏覽器核對。

### 收音橋接：手機咪 → VB-Audio Virtual Cable → 瀏覽器 `voiceInput.js`

**切勿依賴 `SDL_AUDIODEVICE`。** `scrcpy 5.x`（實測 5.0.1）的 `SDL3.dll` 會忽略此設定而不報錯，`scrcpy` 亦沒有 `--audio-device` 選項。手機咪聲可能直接由系統預設喇叭播出，引起回授。

1. 在 Windows 音效內容把播放端 **`CABLE Input (VB-Audio Virtual Cable)`** 及錄音端 **`CABLE Output (VB-Audio Virtual Cable)`** 都設為 **48000 Hz, 24-bit**。Windows 常把 `CABLE Output` 預設為 `44100 Hz`，造成 `48 → 44.1 → 16 kHz` 兩次重採樣。兩端用 48 kHz 可配合 `mcAudio.js` 的首選取樣率，讓 `voiceInput.js` 以 3:1 整數比降至 16 kHz。
2. 先靜音實體 PA，戴好密封式有線耳機。另開 PowerShell 執行下列指令，隨即到 Windows **設定 → 系統 → 音效 → 音量混音程式 (Volume mixer) → 應用程式 (Apps) → `scrcpy.exe`**，必須把輸出選為 **`CABLE Input (VB-Audio Virtual Cable)`**。Windows 會按執行檔記住設定，毋須更改全機預設 PA 輸出。

```powershell
$serial = Read-Host '輸入 adb devices 顯示的序號'
scrcpy --serial=$serial --no-video --audio-source=mic --audio-buffer=20 --audio-output-buffer=5
```

3. 對手機咪試講，核對 `CABLE Output` 錄音電平有反應，確認咪聲沒有送到預設喇叭。需要時可改試 `--audio-source=mic-unprocessed` 或 `--audio-source=mic-voice-recognition`，重開後再核對輸出。
4. 主投影解鎖聲音及授權後，後台咪輸入選 **`CABLE Output (VB-Audio Virtual Cable)`**，MC 輸出選有線耳機。**MC 輸出絕不可選 `CABLE Input`**，以免形成迴路。按「套用並自檢」。MeanVC2 不開返聽。
5. 試完停咪、停鏡頭，關閉虛擬攝影機及兩個 `scrcpy` 程序。確認手機咪已截聲，才恢復 PA。

## 正式演出日收音硬性規範（近講式有線頭戴耳麥規則）

**禁止**用手機 `scrcpy` 配虛擬音源線、筆電內置咪或藍牙 HFP 耳麥。無線及橋接路徑有延遲、抖動及斷線風險，內置咪易收 PA 串音。藍牙通話模式會降質，瀏覽器不能單憑取樣率準確辨識。

**必須用近講式有線頭戴式耳麥（Close-talking wired USB / 3.5 mm headset mic）**，或用獨立有線 USB 聲卡接有線近講咪。

- 咪固定在嘴角旁 2–3 cm，減少 PA 串音。關閉硬件原咪直通，現場只出一路處理後的聲音。
- 保持後台「啟用 WebRTC 回音消除與降噪（AEC/NS）」開啟。切換後重跑「變聲自檢」。
- `meanvc2-cuda` 在 Blackwell 預設用 CPU 編碼、CUDA 執行流模型及聲碼器，並設 RMS 靜音閘。PA 延遲仍約 230 ms，只限後台操作，勿開耳機返聽。
- 聲音異常或回授立即按 `Shift+X`，由 PA 混音台確認靜音，未確認先截聲。依[現場操作卡](operator-card.md)恢復至待命，再選 3A 備播、3B 影片或 3C 真人。
