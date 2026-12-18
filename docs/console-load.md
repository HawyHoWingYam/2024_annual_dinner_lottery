# A09 單、雙控制台的投影負荷對照

這個短測在一個後台按「開啟獨立投影」，核對開啟的視窗、網址和音訊就緒，再加第二個後台，沿用同一投影和場次。兩組都不開預覽頁，以免多一個渲染頁面影響比較。預設有飯糰角色，無變聲服務。所有人名、名單和提示音均來自新建的臨時測試場次。瀏覽器靜音，測試不會要求開咪或鏡頭。

## 投影要用獨立視窗

請從後台按「開啟獨立投影」，再把投影視窗移到觀眾螢幕。控制台與主投影放在同一視窗的不同分頁時，瀏覽器會延後處理看不見的頁面。即使後台按鍵反應很快，觀眾畫面仍可能停住。

同一部 Intel 綵排機的合成短測，主投影帶飯糰、單控台及雙控台都試過。以下只比較相同測試內的視窗擺法。原始摘要位於本機 `artifacts/run-console5crew/` 及 `artifacts/run-console5tabs/`。

| 視窗安排 | 一個控台 | 兩個控台 |
| --- | --- | --- |
| 獨立視窗，前景、後台操作、縮細後台及切換四段 | 59.99–60.13 fps | 60.01–60.10 fps |
| 同一視窗，投影分頁在後 | 4.36 fps | 4.20 fps |
| 同一視窗，反覆切換分頁 | 25.68 fps | 26.07 fps |

以上使用經過時間計算主投影平均幀率。兩次都沒有在普通輪詢時讀齊整套備播檔。無畫面瀏覽器無法可靠核對實體視窗焦點，故保留 `review`。到場須實際切換兩個螢幕，並從觀眾席確認投影持續可見。

## 執行

只核對焦點判定可在專案根目錄用一般 Python 執行。`e2e/console_load.py` 到 `main()` 才匯入 `sync_playwright`，建立測試類別時才載入 `rehearsal`。以下單元測試不需 Playwright、Studio 或前端建置。

```powershell
python -B -X utf8 -m unittest e2e/console_focus_test.py
```

實測則在抽獎專案根目錄用 PowerShell，沿用 [綵排環境](soak-test.md) 的 Node、Python 3.12、Playwright、Edge 或 Chromium 和已安裝依賴的相鄰 Studio。`--dist` 預設為 `artifacts/e2e-static`，須指向已建置好的前端，當中要有 `mc-voice-worklet.js`。程式不會自行安裝或建置。預留約兩分鐘，實際時間受本機啟動及渲染速度影響。

```powershell
$run = Get-Date -Format "yyyyMMdd-HHmmss"
python -B -X utf8 e2e/console_load.py --dist artifacts/e2e-static --studio ../langcore-live2d-studio --out "artifacts/console-$run"
```

預設會驗證每個頁面都有獨立 Chromium 視窗識別碼，並檢查投影沒有保留對後台的開窗參照。要重現同一視窗多個分頁互相遮蓋的情況，可改加 `--tabs`，這時直接開分頁，不經後台的新視窗按鈕，也不執行縮細步驟。`--stage-only` 不啟動 Studio，仍需 Playwright。另開一個結果目錄量度沒有角色的舞台。

```powershell
python -B -X utf8 e2e/console_load.py --stage-only --dist artifacts/e2e-static --out "artifacts/console-stage-$run"
```

`--out` 必填，輸出目錄必須是 `artifacts` 內未存在的路徑。保留 Python 斷言，勿用 `-O`。`--gpu default` 沿用瀏覽器的 GPU 設定，亦可另跑 `--gpu d3d11` 或 `--gpu software`。比較單、雙控制台時請使用同一場次、相同渲染選項。若要判斷差異是否穩定，應再跑幾次，留意單控台先跑、雙控台後跑的暖機效應。

## 每組量度

| 階段 | 操作 | 核對項目 |
| --- | --- | --- |
| A · `poll` | 顯示十人名單，停聲等候 6.2 秒 | 各視窗實際收到多少個狀態回應、投影幀間距及伺服器同步讀取 |
| A · `minimized` | 透過瀏覽器縮細全部後台，核對視窗狀態後等候 6.2 秒，再還原 | 只在獨立視窗量度。保留各控台狀態、背景輪詢和主投影取樣 |
| A · `fixed` | 第一控台保持在前，每隔約 550 毫秒切換一次情緒，共 12 次 | 操作至收到 HTTP 回應、投影收到演出設定的時間 |
| B · `switch` | 每次把主投影移至前面，再切回控台，雙人時輪流操作，共 12 次 | 使用相同情緒及近似操作間隔，另記錄視窗焦點和可見性 |
| C · `panic` | 轉到 3A 備播，用同一句測試音，量到電平後按 Shift+X，共 6 次 | 投影收到急停、增益歸零、發出靜音確認及後級分析器觀察到無聲的延遲 |
| D · `assets` | 暫時移走測試庫的版本指標再歸還。再用另一段提示音測試檔案內容出錯 | 觀察索引監測、錯誤音檔拒播、完成數維持零。歸還原檔後明確更新音庫，再要求播一次，完成數應為一 |

`fixed` 和 `switch` 交替選 `happy`、`neutral`。有已安裝的角色組合時，後台以 `action: "set-preset"` 一次送出聲線、性格和情緒。測試接受 `set-emotion` 或 `set-preset`，逐次核對送出的情緒、回應的 `pendingRole`（沒有待切換時看當前設定）及 `progress.displayOnly`。全程不得有裝置取用紀錄或抽獎紀錄。

焦點切換使用 Playwright 的 `bring_to_front()`。程式另外觀察 `focus`、`blur`、`visibilitychange` 和 `document.hasFocus()`。無頭瀏覽器可能讓多頁同時擁有焦點。程式關閉強制焦點模擬，仍有可能看不到跨視窗的真正失焦。此時把 B 視為切換要求下的負荷測試。即使瀏覽器回報 `minimized`，實體桌面、投影機、會場擴音和現場急停仍須另驗。

程式會在每個切換操作前後讀取所有視窗。先要主投影獨佔焦點並可見，再要指定控台獨佔焦點並可見，同時收到新一次投影 `blur` 和該控台 `focus`。單、雙控台分別要求 `focusAttempts` 和 `focusVerified` 均為 12，並且 `unconfirmed` 為空。缺項或舊報告未能逐次核實的情況均要覆核。後台欄位的輸入和快捷鍵互斥另由 `control_focus.py` 檢查。

需要核實作業系統切換時，在專用綵排桌面執行下列命令。`--headed` 會開啟可見視窗並多次切換、縮細視窗。一般測試不會執行這個選項。

~~~powershell
python -B -X utf8 e2e/console_load.py --headed --dist artifacts/e2e-static --studio ../langcore-live2d-studio --out "artifacts/console-visible-$run"
~~~

## 看結果

先看 `summary.json` 的 `metrics.consoleLoad.rows`，按 `phase` 對照 `consoles` 為 1 和 2 的兩行。`success` 表示執行及功能斷言完成。獨立視窗應有 12 行，`--tabs` 為 10 行。`success` 為真仍須查看 `metrics.consoleLoad.review`，當中列出缺測、長幀或需要查核的讀取。全部原始時間點、焦點紀錄、檔案操作、各階段時間範圍及伺服器請求保存在 `console-load.json`。

- `stage` 記錄主投影的 requestAnimationFrame 間距，包括 P50、P95、P99、最長一幀及超過 100 毫秒的次數。`wallFps` 用整段經過時間計算，`firstMs` 和 `tailMs` 可找出兩端沒有取到幀的時段。正常演出以穩定 60 fps、P95 不超過 20 毫秒和零次超過 100 毫秒停格為目標。沒有幀間距、P95 超過 20 毫秒、有超過 100 毫秒的長幀或首尾取樣空隙超過 100 毫秒，都要覆核。急停和故障測試另列，避免混入正常播放結論。
- `longFrames` 按頁面列出瀏覽器可觀察的長工作和長動畫幀。原始 `slow` 項目包含起始時間、耗時，以及瀏覽器有提供的程式和排版時間。兩種指標可能重疊，不能直接相加。未提供這些 API 時仍會保留逐幀資料。
- `stateResponseMs` 來自各頁的瀏覽器 Resource Timing，包含定時輪詢和事件觸發的狀態請求。`controlHttpMs` 只計後台指令的 HTTP 耗時。`changeToResponseMs` 從選單 change 事件算至回應收完。`changeToStageConfigMs` 算至主投影收到設定事件。若兩端事件數對不上會標示缺測，不能據此推斷角色已畫到屏幕。
- `panicMs` 從操作員視窗收到按鍵算起，`receive` 是投影收到指令，`gain` 是軟件音量歸零，`ackSent` 是投影發出確認，`observed` 是後級分析器首次觀察到無聲。分析器約每 8 毫秒取樣一次，判斷門檻為絕對振幅 0.001。請一併參考 `activeAtPress`。若按鍵剛好落在提示音間隙，該樣本不足以證實由急停令聲音消失。每次須確認 `mute` 為 `confirmed`、角色停用、接咪關閉，再送 `restore`，核對 3A 暫停待命。這裏量度 Web Audio 混音，未測影片或現場擴音。

## 分辨全庫重讀和正常播音

[測試伺服器](../e2e/console_load_server.cjs) 只接受系統臨時目錄下新建的空白場次。普通測試包把所有用途合併成一個 MP3。這次把原有已編碼的合成提示音按完整聲段重複，透過測試匯入流程建立 12 個不同長度的 3A 檔案。程式核對 32 位虛構參加者、`synthetic-1` 主版、`console-tones` 備播及 12 份 MP3 的 SHA-256。探針在匯入完成後才開始記錄，正式資料和原有程式不會被修改。

`/_console-load` 只供此測試讀取伺服器紀錄。`io.calls` 分列 `readFileSync`、`lstatSync`、`statSync`、`readdirSync` 和 `createReadStream` 的呼叫次數。`syncAudioBytes` 只計同步音檔讀取，`syncReadMs` 包括其他同步讀檔。

在 `io` 內查看 `syncAudioReads`、`expectedSingleClipReads` 和 `otherSyncAudioReads`。正常播放前會同步讀指定音檔一次核對摘要，故障測試亦會讀該檔。只有頒獎請求剛好讀取一個符合預期的音檔才歸入單句校驗。HTTP 串流傳送的 `createReadStream`、版本指標及清單的 `metadataReads` 另計。每組 C 至少須量到 6 次 `syncAudioReads`，D 至少 2 次，否則斷言失敗。門檻計同步音檔讀取總數。出現其他同步音檔讀取或整段讀齊備播庫時會列入 `review`。

`fullEdgeReadsInRequest` 是一次請求內讀齊 12 個不同備播音檔的次數。`fullEdgeSetInWindow` 則包括整段內的背景讀取。可在原始檔中用每項 `operations.request` 對照 `requests` 的編號，查出哪個請求觸發讀取。背景工作沒有請求編號。這些數字反映本次 Node 程序使用的同步檔案 API。作業系統檔案快取、實際磁碟吞吐和其他程序的讀取不在量度範圍。
