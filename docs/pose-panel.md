# A10 飯糰動作辨識盲測

這份工具用九段無聲舞台影片，讓五位觀眾各自判斷飯糰在做甚麼。每個畫面和動作配搭都要至少四人辨認正確，九項全數達標才算通過。本文只說明操作和計算方法，沒有真人試看結果。

**新版 A10 請重新錄製九段，另建批次。** 舊錄影器在祝賀時額外加入獎盃，觀眾可能靠獎盃辨認。現行控台「祝賀收勢」會清空道具。以下步驟只評估現行手動按鍵，保留原來的咪、手臂及帽子。自動抽獎播報、追蹤中由真人帶動的姿勢需另行評估。

## 1　主持人準備影片

用[瀏覽器綵排環境](ci.md)、[錄影依賴](showcase.md)、已建好的前端及配對 Studio，在主庫執行。每次請用新的輸出目錄。錄影器只開本機合成場次，從主投影分頁收集影格，不錄電腦桌面、聲音、實體鏡頭或咪高峰。

```powershell
python -B -X utf8 e2e/pose_clips.py --dist artifacts/e2e-static --out artifacts/pose-capture-admin-01
python -B -X utf8 e2e/pose_browser.py --clips artifacts/pose-capture-admin-01/clips --out artifacts/pose-check-admin-01
```

第一行在管理台先按「清空道具」，再按「聆聽」、「引導名單」或「祝賀收勢」。每段均核對管理台的請求、主投影送出的動作、Studio 的設定回覆及動作中可見的手臂、頭飾與道具。角色在畫面右側。每段取相同的 4 秒，以瀏覽器時間戳重排至 30 fps，記錄原始影格間距及核對尺寸。影格間距過長會停止匯出，請在電腦閒置時重試。

保留同一輪的 `clips/pose-capture.json` 和九段 MP4。檔案記錄版本 `admin-no-props-v2`、錄影輪次、各段指令及影片 SHA-256。原始影格若屬舊版或混用不同輪次，`--encode-only` 會拒絕。第二行在獨立暫存批次完整播放九段，核對全屏、答題限制、匯出及重開時的鎖定。它不會讀寫下文的五席批次，也不保留模擬答案。執行整套軟件測試時，向 `e2e/programme.py` 明確提供 `--pose-clips artifacts/pose-capture-admin-01/clips`。

以下是九段影片的檔名。若用自備綵排片段作獨立參考，把九個 MP4 放在同一個本機資料夾，只用虛構名單。同一個畫面的三段影片應使用相同的版面、角色大小及構圖，避免字幕、答案提示、私人名單和可識別個人的影像。

| 舞台畫面 | 聆聽 | 望向名單 | 祝賀 |
| --- | --- | --- | --- |
| 單人 | `single-listening.mp4` | `single-look.mp4` | `single-congrats.mp4` |
| 十人 | `ten-listening.mp4` | `ten-look.mp4` | `ten-congrats.mp4` |
| 下一頁 | `next-listening.mp4` | `next-look.mp4` | `next-congrats.mp4` |

每段用 1440 × 810、H.264、單一影片軌的 MP4，完全移除聲軌。使用有正常片長的獨立短片，每段最多 96 MiB。資料夾內不要放其他 MP4。工具會檢查標頭、影片軌、尺寸及 SHA-256，不能自行判斷片中內容是否符合檔名，請由主持人核實動作和私隱。播放頁另會檢查瀏覽器實際解碼尺寸及播放結束事件。

從專案根目錄使用 Python 3.12（只需標準庫；3.11+ 亦相容），不用開啟伺服器、相機、咪高峰或模型。

Windows PowerShell 5.1 請加 `-X utf8`，讓 Python 的 `stdout` 和 `stderr` 都用 UTF-8。交付 JSON 前請核對 UTF-8 及 LF 換行，Windows 寫檔可能使用 CRLF。`--out` 可跨本機磁碟，請用實體路徑，避開 UNC 和符號連結。報告須另存於 `received/` 以外的新 JSON 檔。

```powershell
$clips = "artifacts/pose-capture-admin-01/clips"
$panel = "artifacts/pose-panel-admin-01"
python -B -X utf8 scripts/pose_panel.py build --require-controls --clips $clips --out $panel
```

請選用新目錄，既有輸出不會被覆寫。確認 `source.kind` 為 `admin-no-props-v2`，`source.run` 與錄影輪次相同。每份 HTML 都內嵌所有影片，五份合計約為原片總大小的 6.7 倍。新建批次會另產生批次編號、匿名席位憑證及五個不同的隨機次序。重新建立後不可混用舊票。

## 2　每人只交一個席位

- **每位觀眾只取得自己的單一檔案**，依次為 `seat-1.html` 至 `seat-5.html`。請勿交出整個資料夾。`panel.json` 含答案和所有席位憑證，`received/` 保留已收的匿名選票，均由主持人保管。原片檔名也會提示答案。
- 觀眾用支援 H.264 的桌面 Edge 或 Chromium 直接開啟自己的 HTML。各自獨立作答，毋須登入或填姓名。以相同觀看距離及畫面大小試看為宜。按「全螢幕」看大圖，按 Esc 或「退出全螢幕」返回選項。
- 每段按「播放」，完整播完才能選。可重播，亦可選「睇唔出」。按「下一段」繼續，提交前可用「上一段」改選。每段只保留最後一個選擇，重播不會增加票數。
- 看完並回答九段後，按「確認提交」鎖定答案，再按「下載匿名答案 JSON」。只把下載的 `pose-…-seat-N.json` 交回主持人。頁面不顯示答案或得分，也不會自動傳送資料。
- 提交前不要關頁或重新整理。完成後，同一瀏覽器若支援本機檔案儲存，重開原檔只會顯示下載頁。若瀏覽器未能保留答案，請在關頁前立即下載。複製頁面、改用其他瀏覽器或清除本機儲存可能失去鎖定紀錄。主持人端仍以每席首次接收的有效票為準。

## 3　主持人收票

將交回的檔案放在獨立的本機收件資料夾，例如 `artifacts/pose-inbox-admin-01/`。請勿手動放入或更改 `received/`。可先在沒有提交任何票的情況下檢查批次及原片。

```powershell
python -B -X utf8 scripts/pose_panel.py report --require-controls --panel $panel --clips $clips
```

以下命令可分次執行。每批新檔都會先核對批次、席號、席位憑證、片段次序、影片雜湊、完整播放紀錄、答案及選票摘要，再保留每個新席位的有效票。

```powershell
$files = @(Get-ChildItem -LiteralPath "artifacts/pose-inbox-admin-01" -File -Filter "pose-*.json" | Select-Object -ExpandProperty FullName)
python -B -X utf8 scripts/pose_panel.py report --require-controls --panel $panel --clips $clips @files
```

重複提交相同內容會列入 `duplicates`，不增加票數。同席不同答案、混入其他批次或摘要不符會拒絕這一批輸入，已保留的票維持原樣。請先核實原票，切勿以新答案覆蓋既有票。一次只開一個收票程序。

不提供新檔時會重算已收的票。加上 `--out` 可留存一份全新 JSON 報告，檔案須在 `received/` 以外。`--require-controls` 必須配合 `--clips`，每次核對九段原片及錄影紀錄。

```powershell
python -B -X utf8 scripts/pose_panel.py report --require-controls --panel $panel --clips $clips --out "$panel/results-01.json"
```

## 4　閱讀結果

先看 `source.kind`。舊批次或缺少錄影紀錄的自備片可省略 `--require-controls` 獨立建頁或覆核，顯示 `unverified`。即使它們各自的票數達標，也不計入新版手動姿勢 A10。單獨重算封存選票時可省略兩個檢查參數，當次不會重讀原片。錄影紀錄若存在但不符，請保留原件並重新錄製。

| `status` | 意義 |
| --- | --- |
| `untested` | 未測，尚無有效票。正確人數為空 |
| `partial` | 未測完，只收到 1 至 4 席。`missing` 列出尚欠席號 |
| `passed` | 已收齊五席，該項至少 4 人答對。總表達標需全部九項均達標 |
| `failed` | 已收齊五席，但該項少於 4 人答對，或總表最少一項未達標 |

`rows` 逐項列出 `scene`、`correct`、`unsure` 和各選項的 `counts`。`unknown` 代表「睇唔出」，保留在五人分母內。任何一項的不足都不會被其他八項的高分抵消。命令退碼 0 只表示建頁或匯總成功，達標與否請看報告。退碼 1 表示資料或檔案有問題，退碼 2 表示命令參數有誤。

匿名憑證及摘要可發現意外混票、改動及重複提交，不能證明受測者身份或其觀看專注程度。請由主持人安排五位不同人士並保管原始資料。

## 隔離測試

```powershell
python -B -X utf8 scripts/test_pose_panel.py
```

測試只使用臨時合成的 MP4 結構和帶有獨立測試格式的模擬選票，不會打開瀏覽器、讀取正式影片、寫入真人批次或代替觀眾作答。實際解碼、播放及辨認仍須另行核對。
