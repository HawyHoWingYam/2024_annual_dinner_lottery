# 飯糰逐句核音

用兩套虛構綵排聲庫檢查長獎名、混語和讀名。女聲與男聲各有七項單句、一組同稿 A/B，共 18 段。這份個人筆記不會核准聲庫、改動名單或計入 [A06 五人盲聽](listening.md)。正式讀名仍須另行核對。

## 在本機開始

在專案根目錄使用 Python 3.12。先檢查示範標記、固定計劃、角色、實際發聲稿和所選檔案的 SHA-256。此步只需標準庫。

```powershell
python -B -X utf8 server/scripts/demo_listening.py check
```

出現 `singles: 14`、`pairs: 2`、`recordings: 18` 後，使用已有 NumPy、SciPy、SoundFile 和 pyloudnorm 的製作環境建立試聽頁。沿用現有 `artifacts/voice-tools` 的本機依賴亦可。程式不會連線、下載語音、讀取 CSV 或啟動現場服務。

```powershell
python -B -X utf8 server/scripts/demo_listening.py build
```

用 Edge 或 Chrome 直接開啟 `artifacts/demo-speech-v1/demo-listening.html`。頁面已內嵌音訊，可離線播放。若檔案已存在，程式會拒絕覆寫。再次製作請用 `demo-listening-` 加 1 至 40 個英文字母、數字、底線或連字號，毋須填副檔名。

```powershell
python -B -X utf8 server/scripts/demo_listening.py build --name demo-listening-02
```

來源限定為 `artifacts/demo-speech-v1` 和 `artifacts/demo-backup-v1`。若缺少示範原音、來源摘要不符、用稿變更或版本重複，請先還原同一批虛構示範，不要用活動音檔填補。

## 試聽流程

1. 選聲線及項目。先完整聽一次，記低自己聽到嘅讀法。每段可以重播，也可重聽最後兩秒。中途停止或只聽尾段不會增加完整播放次數。
2. 每段可標記多項問題。「未聽出問題」會清除其他標記。若判斷不到可選「聽唔清」。筆記可寫錯讀字、重音位置或修改建議，請勿輸入任何真人個資。
3. 該項全部錄音播畢後，按「核對原稿及來源」。同稿 A/B 每次開頁會重新隨機排列，同一頁切換聲線及項目會保留次序和筆記。
4. 按「匯出核音筆記」下載本機 JSON。聽完一段已可匯出草稿。先確認檔案已下載再關頁，重新整理後不會保留筆記。

## 哪些項目可以比較

向試聽者提供原頁便可。首次聆聽前避免展示下表。

| 項目 | 核音重點 | 使用方式 |
| --- | --- | --- |
| 長獎名、粵英獎品 | Grand Hyatt 和 Small World 的重音、禮盒名稱、句尾 | 兩個單句。只有備播讀出完整名稱，角色版使用通用句。 |
| 粵日歡迎詞 ①、② | 粵語轉日語再轉回粵語的語速、停頓及尾音 | 兩份發聲稿的開首不同，各自核音。 |
| 長部門及姓名、指定讀音、英文姓名 | 部門末字與姓名的分界、指定讀音有否保留、英文名字是否清晰 | 兩版共用同一份虛構原音。核對原始 MP3 後，只播放配平的角色版。指定讀音會同時顯示原文供核對。 |
| 領獎提示 | 同一句請同事領獎及合照的重音、節奏及尾音 | 每把聲各一組 A/B，只比較兩個同稿版本。 |

角色示例固定為 `lively / neutral`。工具按 `spokenText` 選句，畫面有寫出獎名不代表錄音有讀出。兩套音庫的姓名為同一原音轉格式，不可當成兩種演繹。核音表沒有真人收音、正式姓名或現場變聲驗收。

## 音量與匯出

沿用試音程式的 BS.1770 響度量度，先配至 −23 LUFS。如任何一段峰值餘量不足，全部錄音一致調低，頁頂顯示實際目標。重新量度輸出 24 kHz 單聲道 PCM，響度誤差最多 0.1 LU，四倍取樣估算真峰值不高於 −1.5 dB。保留原有音高、停頓和尾音。

下載檔名為 `demo-notes-批次.json`，格式為 `onigiri-demo-listening-1`。根欄位有 `synthetic`、`id`、`targetLufs`、已標記段數 `marked` 和總段數 `total`。每個 `groups[]` 記錄 `voiceId`、`scene`、`mode`、`revealed` 和下列 `clips[]` 資料。

| 欄位 | 用途 |
| --- | --- |
| `slot`、`plays` | 本次頁面的 A 或 B，以及完整播放次數。單句固定為 A。 |
| `sourceSha256`、`sha256` | 輸入及配平後的音檔摘要。 |
| `source` | 揭稿前為 `null`，揭稿後為 `demo-speech-v1`、`demo-backup-v1` 或共用的 `shared`。 |
| `issues`、`notes` | 多選問題代碼及文字筆記。空陣列代表未標記。 |

問題代碼依次為部門 `department`、重音或停頓 `stress`、姓名 `name`、尾音 `ending`、語言切換 `language`、聽唔清 `unsure` 和未聽出問題 `clear`。

## 隔離測試

```powershell
python -B -X utf8 e2e/demo_listening_test.py
```

只用暫存的測試標記和模擬量度，檢查選稿、拒絕錯誤來源、共用原音、整組配平規則、單檔頁面和防覆蓋。測試不使用真實音訊或生成試聽者決定。實際解碼及播放可用已安裝 Playwright 和 Edge 或 Chromium 的環境另驗。`--page` 預設為下列頁面，`--out` 須指定 `artifacts` 內未存在的目錄。

```powershell
python -B -X utf8 e2e/demo_listening_browser.py --page artifacts/demo-speech-v1/demo-listening.html --out artifacts/demo-listening-check-01
```

查看 `result.json`，核對 18 段解碼、尾段重播、揭稿前隱藏來源及筆記匯出。自動填寫的筆記只供測試，粵語讀音仍須人工辨識。
