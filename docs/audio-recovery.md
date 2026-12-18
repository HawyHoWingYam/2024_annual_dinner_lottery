# 本機音庫復原

遇到主聲庫缺檔、備播讀名失敗，或安裝期間電腦意外關機，先停止抽獎、頒獎及播報。保留名單、原工作目錄、核音紀錄、已封裝的版本和快取。請在同一台電腦的專案根目錄執行以下 PowerShell 命令。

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

音庫、封裝和備份可能包含私人名單及姓名錄音，請勿連同錯誤報告上載或送出。

## Xiaomi 13 Ultra 桌面綵排（只傳鏡頭影像）

手機透過 USB 將畫面送到 OBS Virtual Camera。音訊仍由舞台播放。

先用 `.\start-show.ps1 -Rehearsal -EnableDevices` 開隔離場。手機用 USB 接駁並允許偵錯。用 Windows PowerShell 5.1 執行[橋接腳本](../scripts/start-xiaomi-bridge.ps1)預檢。

```powershell
.\scripts\start-xiaomi-bridge.ps1 -CheckOnly
```

通過後移除 `-CheckOnly` 啟動鏡頭。若改用以下手動指令，勿重複啟動橋接。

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

3. 測試後關閉預覽、追蹤、OBS 虛擬攝影機及 `scrcpy`。若舞台聲畫異常，按 `Shift+X`，核對實體 PA，依[現場操作卡](operator-card.md)恢復至待命，再選備援。
