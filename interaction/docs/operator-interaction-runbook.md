# 年會互動｜控台及影音綵排操作卡

**失控先截聲。** 影音員在實體 PA 混音台靜音所有播放聲道，聽實際混音輸出確認全靜，切安全待機畫面。A1 急停、B2 停播、A3「立即靜音」逐路覆核。任何時候只開一個聲源。

## 付印前放行

由節目負責人記錄日期、版本、證據、Go／No-Go 及後備玩法。以下指令在專案根目錄用 Windows PowerShell 5.1 執行，先替換尖括號內的佔位符（連括號），測試資料及報告放在專案外的受限目錄。`interaction/package.json` 及 `interaction/cloud/package.json` 均列明 `engines.node` 為 `>=22.0.0`。兩組測試用內置 `node:sqlite`，建議用 **Node 24**，或用 **Node 22.13+**，毋須額外旗標。Node 22.5–22.12 須加 `--experimental-sqlite`。

- [ ] **T−21 P0A**　用真實 Basic 試玩場次、已知答案及六位代號匯出 XLSX。按[核對表](p0a-test-checklist.md)核對場次、穩定參加者鍵、暱稱、答對數 C 及原始分 S。手算與重匯一致，試錯答、漏答、重連及重名。失敗即賽前改用原生 Time-based Top 10，私下核對有效代號，只作表揚，取消本機換算及入圍抽籤。
- [ ] **T−21 P0B**　按[壓測手冊](p0b-runbook.md)用獨立測試帳戶、單一 SQLite RaceRoom。先載入測試密鑰及設定 $origin。700 條 WebSocket，三種模式各一局再重賽。核對六批尖峰、接管、撤銷、漏交重送、亂序衝突、截頂、重啟、零人隊、最低分母、33 秒封盤及中止不可發布。記錄延遲、CPU、錯誤及全日餘額。未通過便撤個人 Portal、競速 QR 及連點，保留共用 Menti QR 和代號，改玩 100 Points 打氣。
- [ ] **雙閘通過才開完整方案**。T−14 凍結場次 ID、入口、PICS、負責人、查閱及改正聯絡地址、清理日。T−10 正背打稿，用 iPhone／Android 實掃，試無 Teams、手輸、鎖屏、重載及返回 Menti。微信內置瀏覽器（`MicroMessenger`／`WeChat`）應顯示提示並保留 `#t=...`，按右上角「⋯」→「在瀏覽器 / Safari 開啟」。轉到 Safari／Chrome 後，核對遊戲卡存入 `sessionStorage`、網址片段自動清除。T−7 簽批後按枱分包，備 20–30 張空白卡。

```powershell
npm --prefix interaction test
npm --prefix interaction/cloud test
npm --prefix interaction run p0a -- "<綵排目錄>\basic.xlsx" --questions 3 --out "<綵排目錄>\report.json"
foreach ($mode in 'race','charge','coop') {
  npm --prefix interaction run p0b:load -- --url $origin --players 700 --rounds 1 --mode $mode --zero-team
  if ($LASTEXITCODE -ne 0) { throw "P0B 未通過 $mode" }
}
```

## 開機及分窗

1. Windows 用延伸顯示，關通知。主控有線上網，試後備網絡及各區手機 4G／5G。A 屏只供操作員，B 屏每次只見一個獨立播放視窗，切勿鏡像或用同窗分頁。
2. 按[啟動指引](../../docs/start-show.md)先做隔離綵排。正式場另用已核對的停機備份及正式音庫，核對人數、結果、獎項及「語音 · 限本機」。兩組指令只選一組，預檢失敗先停。

```powershell
# 隔離綵排
.\start-show.ps1 -Rehearsal -CheckOnly
.\start-show.ps1 -Rehearsal

# 正式場
.\start-show.ps1 -Offline -CheckOnly
.\start-show.ps1 -Offline
```

3. 等 `ready`。A1 開 http://127.0.0.1:18888/admin.html ，B1 用「開啟獨立投影」，點空白角落解鎖，核對主投影、音訊、角色就緒。自動遮擋測試前先關 B1。A2 編輯及匯出，B2 播指定 Menti 場次，音樂預設關閉。
4. 另開終端啟動 A3。**正式舞台的隔離選項不會隔離互動資料**。綵排用全新資料夾及試玩場次，正式場指定原有已製卡的資料夾。未指定時預設 `%LOCALAPPDATA%\HanaMusubiInteractionData`。
   - 匯入名單或填密鑰前，先用 `icacls` 收緊資料夾權限。Windows NTFS 不能靠 POSIX `0o600` 隔離用戶。以下用綵排路徑，按實際場次修改首行。已有檔案時，在授權指令末加 `/T`，亦要逐層核對權限。

```powershell
$env:INTERACTION_DATA_DIR = '<綵排互動目錄>'
$dataDir = $env:INTERACTION_DATA_DIR
New-Item -ItemType Directory -Path $dataDir -Force -ErrorAction Stop | Out-Null
icacls $dataDir /inheritance:r /grant:r "${env:USERDOMAIN}\${env:USERNAME}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"
if ($LASTEXITCODE -ne 0) { throw '設定 NTFS ACL 失敗' }
icacls $dataDir
```

只應見操作員、SYSTEM 及 Administrators。若仍有其他明確授權，先停機處理。核對後在同一視窗啟動。

```powershell
npm --prefix interaction start
```

5. A3 開 http://127.0.0.1:18890/ ，「飯糰大暴走」開唯一 B3 http://127.0.0.1:18890/projection.html 。同機同一瀏覽器設定檔及來源。填操作員、活動設定及獲批的雲端設定。在鎖名單（`ROSTER_LOCK`）前凍結並實掃核對已設定的 HTTPS Worker Portal 網址及 Menti 網址，核對 `PLAYER_HMAC_SECRET` 和 `ADMIN_BEARER_SECRET`，付印前再核一次，印後不可更換網址或簽卡密鑰。密鑰、名單、匯出及稽核畫面只留 A 屏。
6. 用 700 筆模擬資料驗代號唯一、Damm、同名、缺漏、同枱同隊。鎖名單及付印前均須核對第 5 步的網址及密鑰，確認所有參加者的上卡欄位通過 `cardSafety.mjs`。現場補登亦須逐欄檢查，遇 `422 UNSAFE_CARD_OUTPUT` 即停印。依 [ADR-0001](../../docs/adr/0001-separate-display-label-from-eligibility-tier.md) 禁止外露內部資格組別、層級、抽獎票號、員工編號及分級字眼。列印雙面卡（`GET /api/interaction/cards/print`）須先鎖定名單（`ROSTER_LOCK`），未鎖定時回覆 `409 ROSTER_NOT_LOCKED`。報到按枱派卡，漏報到、臨時到場、遺失交例外櫃位。試兩櫃位重試、斷網及遺失 ACK。補發沿用原操作編號，收到撤銷 ACK 及確認舊卡失效才交新卡。

## B3 試聲及交接

- 按[聲帶表](../audio/manifest.json)備齊 **13 / 13** 段無分級字眼的粵語短句（離線 CC0 `hk-qwen3-tts` 或自錄）。先逐段配平至 **`-16.0 LUFS / -1.0 dBTP`**，確認單聲道、零削波，再放在 `$env:INTERACTION_DATA_DIR\audio`。按 basename 找 WAV 再找 MP3，缺檔才查 `interaction/audio/`。A3「重新檢查」核對 13 / 13，逐段試播，數量只代表有檔。毋須啟動正式語音服務。
- A3 看 `#sinkCapability`，不支援 `setSinkId` 時用系統預設輸出。支援但未見裝置名稱，按「授權掃描 PA 裝置」，允許一次咪高峰存取，讓 `enumerateDevices()` 顯示 `audiooutput` 名稱。掃描後即停咪高峰音軌，不錄音。未能掃描可手輸「裝置 ID」。
- 開機先按「立即靜音」，設定會跨重啟保存。關 B1、B2 聲道，A3 調低音量，選 PA 輸出，語音 On，在 B3 按「解鎖遊戲音訊」。影音員只開 B3 聲道，A3 按「PA 試聲」，即使零聲帶也應聽到短響。再播「獎品投票過場」，核對實際喇叭及音量，播完才交 B2 投票。
- 播音中再發一段，按 Off／「立即靜音」，確認即停、再開不補播。重載 B3 要重新解鎖。未能確認、缺聲帶或連線中斷即關 B3 語音，由真人主持接手。
- 拔走已選的 USB／PA 介面，確認 B3 偵測輸出失效後即停播，顯示「PA 輸出未就緒」。插回同一 `deviceId` 時，`devicechange` 觸發 B3 重試 `setSinkId` 恢復輸出，A3 亦自動更新清單。若 Windows 派發新 `deviceId`，回 A3 重選。**每次插回都要按「PA 試聲」確認才開場。**

### 單機三道閘

1. **抽獎鍵盤鎖**　等 B1 對白完、結果退場。A1 按「鎖定舞台鍵盤」，核對 B1 鎖定標記。只在隔離綵排把焦點交回 B1，單按 Space、Enter、各方向鍵及點獎品牌，確認無操作、無新增抽獎紀錄，Shift+X 仍有效。
2. **實體 PA 及十次切換**　逐次執行 **B1 → B2 → B3 → B1 → B3 → B2 → B1 → B2 → B3 → B2 → B1**。每次先報目標、鎖 B1、截舊聲、聽靜音、切畫面、核對後才開新一路。離開 B3 必按立即靜音。回 B1 核對主投影、獎項、紀錄及下一句才手動「解除舞台鍵盤鎖」。逐次記錄無黑屏、誤抽、疊聲、私隱外露及租約異常。
3. **遮擋 10 分鐘**　正式 Windows 硬件，隔離綵排閒置、可抽、角色開啟、未上鎖、無主投影、無影片或直播。執行下列指令。自動測試用有畫面的瀏覽器及模擬遮擋窗，另開齊六個真實視窗重驗 10 分鐘，B2／B3 每分鐘輪流完全遮住 B1，不可最小化。

```powershell
npm --prefix interaction run drill:occlusion -- --duration-sec 600 --switch-interval-sec 60 --out "$env:TEMP\occlusion.json"
```

要求 `leaseDrops=0`（stageChannel 租約 5.2 秒）、`renderStalled=0`、急停有效、紀錄不變。未觀察到角色須開 Studio 重驗。**任一閘失敗即改雙機＋AV switcher**，第一部專責 A1／B1，第二部負責 A2／B2、A3／B3。影音台切換，重做十次交接及急停，未通過維持待機及真人主持。

## 當晚及斷網綵排

- **知識王**　公布題數、權重或字典序、資格、同分、份數及延後期限。A3 儲存專用下載路徑、欄位對照及答案，鎖規則、開監看。A2 封題後 Results → Export results → Spreadsheet。核對場次、雜湊、隔離及人數。重複代號全部隔離，勿即場改分。45 秒未妥即轉過場，保留原 Session，按預告延後。鎖榜後 B3 顯示代號及入圍人數，踩線同分全入，抽一次，核卡、手機及名單才簽領。爭議交裁決人。綵排試重匯及重啟，確認無重派。
  - **XLSX 安全防護**　上載及資料夾監看均檢查 ZIP 檔頭與實際 Deflate 解壓串流（64 MiB、100:1），遇偽報大小或超限檔即拒收（上載回 HTTP `422 XLSX_UNSAFE_ARCHIVE`），期間 A3「立即靜音」維持暢通。現場仍只匯入受控來源的原始檔案。
- **大暴走**　綵排用本機離線模擬、開回合、模擬入隊。正式用雲端正式，核對連線、玩法、目標、最低分母及六隊就緒。倒數 5 秒、連點 30 秒、寬限 3 秒，封盤核對後才發布。未封盤或超額即中止，不報臨時勝方。DO 冷重啟後，若遺失批次可能改變名次、同分或合作解鎖，核對 A3 顯示 `ABORTED`、稽核有 `RACE_ABORTED`，並從雲端快照查 `RECOVERY_SCORE_SWING_UNSAFE`。發布會被拒（HTTP `409`）。保留稽核，另開新局或用卡背直達 Menti 改玩 `menti-100-points`，再失效切 `offline-easter-egg`。
- **全場急停**　先靜音實體 PA，B1 按 `Shift+X`。即使伺服器延遲或離線，B1 亦會在本機把 Web Audio 音量歸零、自動靜音並暫停 `<video>`，隱藏 Live2D 及對白氣泡。另停 B2，按 A3「立即靜音」截停 B3。聽實體 PA 確認全靜，核對「投影已確認靜音」，未確認前保持截聲。急停不撤銷結果。依[正式操作卡](../../docs/operator-card.md)按「恢復至待命」，必要時轉 3A 備播、3B 影片或 3C 真人。核對模式、位置、下一句及聲道，手動逐路復原。
- **實體斷網**　隔離綵排停機，拔網線、關 Wi-Fi 及後備外網再冷啟兩套服務。`-Offline` 只限制網上語音。暫停網上計分，保留已確認紀錄。試本機聲帶、真人離線題、抽獎、補抽、頒獎、影片及真人備援。核對互動前後正式設定、狀態、鏡像及稽核檔雜湊不變，測試抽獎另計。

## 停機、復原與 PDPO 三處清理

A3 靜音、停監看及回合，Ctrl+C 停互動服務。正式場輸入 `stop` 等 `stopped`，分開做[正式停機備份及驗證](../../docs/event-backup.md)。在原 A3 終端核對資料夾及專案外空白備份位置。

```powershell
node interaction/scripts/interactionBackup.mjs create --out "<受限備份目錄>\Backup01"
node interaction/scripts/interactionBackup.mjs verify --from "<受限備份目錄>\Backup01"
```

驗證成功後由授權人把清單內檔案按原相對路徑複製到全新隔離目錄，勿複製備份清單或覆蓋原場。斷外網，用另一終端指定該 `INTERACTION_DATA_DIR` 重開，核對名單、鎖榜、簽領、回合、聲音設定及稽核。

完場停用憑證。按 PICS 指定會後 **14–30 日** 內日期，由資料負責人逐處記錄時間、範圍、例外及簽名。

1. **本機及副本**　停機，雙人核對實際資料路徑及負責人，才執行不可復原的清理。核對簽署收據及 `audio.json`、備份檔、密鑰、匯入及稽核已移除。另清下載、匯出、列印佇列、印件、備份、復原副本及預收祝福來源。正式抽獎紀錄另按既有程序保管。
2. **Mentimeter**　刪指定簡報、場次、回應及匯出，核對供應商保留安排。
3. **Cloudflare**　撤銷密鑰，清 Durable Object 狀態及可識別日誌，核對保留安排。`reset` 重設回合不會清除撤銷紀錄。收據只證明本機工具所列檔案，三處另行簽記。

```powershell
node interaction/scripts/interactionBackup.mjs purge --data-dir "$env:INTERACTION_DATA_DIR" --confirm-owner "<實際負責人>" --out-receipt "<受限目錄>\purge-receipt.json"
```
