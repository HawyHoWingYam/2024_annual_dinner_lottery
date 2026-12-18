# 主持人私人試咪與交接盲聽

要判斷觀眾會否聽出換人，用自己當晚的咪高峰說話，跟兩條預製路徑分開比較。女聲及男聲各試三句同稿和一段即興。**這套工具只供私人排練**，與抽獎、主持控制及正式音庫分開，不能接管現場。一般工作毋須收音，可先用[合成試音](whole-handoff.md)。

只想聽交接時機，可先看[合成試咪短片](showcase.md#換角和即時變聲短片)。片中使用實際變聲器配合虛構輸入，無法判斷本人接咪時的角色相似度。請先完成盲聽再讓評審觀看。

## 先做一次接咪排練

兩邊都用 Python 3.12。`artifacts\mc-onnx` 專供 `live_voice.py` 和 `host_capture.py`，切勿裝入 PyTorch。配對及混音另用 `artifacts\voice-gpu-py312` 或配合 `artifacts/voice-tools` 的 Python，詳見[Blackwell 雙環境與離線準備](voice-production.md#blackwell-雙環境與離線準備)。

1. 在受控本機備妥[即時 LLVC](live-voice-blocks.md) 的 Python 環境及 416 點參考模型。用 USB 咪或耳機咪，關掉裝置的直接監聽、混音回送及其他錄音程式。重聽請戴耳機。避免與演出、合成或其他效能測試同時執行。
2. 在抽獎專案根目錄開 PowerShell，執行下方命令。預設試咪頁為 `http://127.0.0.1:18889/`，獨立變聲服務在 `127.0.0.1:19983`。兩個服務只在本機運行，預設不啟動。若連接埠已佔用，另加 `--port 18989 --voice-port 19984`，依終端顯示的網址開啟。保留終端，結束時輸入 `stop` 再按 Enter。
3. 以 Edge 或 Chrome 開啟網址，挑選輸入。沒有清單時先確認系統預設裝置，首次授權後按「更新清單」。確認用途及同意後才按「開始試錄」。見到「可以講嘢」再開口。倒數讓台下跟拍，祝賀帶笑，加碼有驚喜。即興題只需回答，避免真名或私人資料。
4. 講完按「完成錄音」，等收好尾音。按「重聽」核對，必要時重錄。每次一至二十秒。太短、音量太小、變聲中斷、咪失聯、切到其他分頁或按 Esc 會放棄當次試錄，保留上次成功的版本。若偵測到斷聲或丟段，會放棄當次試錄。見到爆音或達到時限提示請重錄。「刪除呢段」只移除目前選中一段。
5. 按「下一句」，女男各四段。八段齊全後按「匯出交接試音」。瀏覽器會下載 `host-takes-編號.json`，內含變聲錄音。重新整理或離開會清空頁面記憶中的試錄。**已下載的副本會保留**，請放在受控的本機目錄，處理完畢按公司要求清理。

~~~powershell
& .\artifacts\mc-onnx\Scripts\python.exe -B -u -X utf8 server/scripts/host_capture.py --practice
~~~

### 聲音經過哪裏

試咪台沿用主投影的 `voiceInput.js`、Worker、AudioWorklet 及內建 LLVC。原咪取樣只用於本機變聲，錄音節點只接變聲輸出，揚聲器支路持續送零。試錄不啟動相機、不提供原咪監聽、不在伺服器寫錄音。停止時預留約 210 毫秒收尾，取消則即時截斷。只匯出 16 kHz 單聲道 PCM16、SHA-256、用途、引擎及測試標記。沒有咪的名稱、裝置識別碼、真名或活動資料欄。

這個比較固定用兩個內建設定與 0 dB 額外補償，錄的是壓縮器前的聲音。自訂角色圖、實際場地的音量、喇叭串音、音樂和耳返需另外試。程式可核對檔案與標記，但無法從音訊本身證明其來歷。**變聲後仍有機會認出主持人。** 錄音、匯出檔及席位頁都只限獲准在場人士使用。不要透過 GitHub、一般分享連結、同步目錄或綵排 ZIP 傳送。

## 產生五席私人盲聽

把下載的原檔移至抽獎專案的 `artifacts/` 直下，保留檔名。備妥 `artifacts/voice-tools` 和[交接對照](whole-handoff.md)的 `whole-handoff-02` 原件。核對參照批次、兩把聲的實際 WAV、取樣率及摘要後再建立席位。PowerShell 的 `python` 要能配合 `voice-tools`。下例請將 `abcd1234` 換成該次下載的八個字元，輸出目錄每次用新名稱。

~~~powershell
node server/scripts/host_jury.cjs --takes artifacts/host-takes-abcd1234.json --out artifacts/host-jury-01
~~~

| 路徑 | 音訊 | 用途 |
| --- | --- | --- |
| A | 預製 AI 全句 | 目前示範舞台的固定稿聲線 |
| B | 同一句預製聲再過同一角色的 LLVC | 檢查多一次變聲有否改善連貫性或損失表情 |
| C | 主持接咪後的變聲 | 每把聲三句同稿和一段即興 |

- 兩把聲 × 四段 × 兩路對照，共 16 對。每段 C 分別跟 A、B 比較。即興用同聲線的祝賀作參照，避免只靠對白內容判斷。所有錄音統一至 16 kHz，整批 20 段以 −23 LUFS 為目標，有需要時一同降低，量化後誤差不超過 0.1 LU，估計真峰值不高於 −1 dBTP。
- 主持人留起 `index.html`。五人逐一在受控本機各開不同的 `listen-1.html` 至 `listen-5.html`，每席獨立打亂題次和 A/B 位置。先聽完兩段，再答「同一角色」「唔同角色」或「唔肯定」。中止不算聽完。可以返回上一對或重播。換人前先關頁，未匯出即會失去進度。
- 每位完成 16 對後下載一份匿名答案。主持頁一次選齊五份 JSON，不分檔名順序。錯輪、重複席、次序不符、漏答或測試標記不一致會整批拒收。改選檔案會清空上次結果。席位記號不能證明是五個不同的人，主持仍要親自分配。
- 每對至少四人聽成同一角色才顯示達標。「唔肯定」留在分母，直出與二次變聲、女與男、固定稿與即興均分開看。記錄較差一項的咬字、距咪、底噪和接話時機。沒有自動核准、換聲、啟用或上載。原版對全句的粵語自然度請用[另一輪盲聽](listening.md)。
- 最後用[雙軌量度](pa-latency.md)檢查 USB 咪至會場喇叭的 P95、背景音樂、回音及停聲。盲聽不會量度現場延遲。

## 隔離驗證

以下測試只操作合成資料。實際主持人試錄、聽眾評分與會場音響須另行安排。

~~~powershell
node --test e2e/host_recorder.test.cjs e2e/host_jury.test.cjs
python -B -X utf8 e2e/host_capture_test.py
python -B -X utf8 e2e/host_pairs_test.py
python -B -X utf8 e2e/host_panel_smoke.py
~~~

前三項用標準庫和假資料測錄音器、試咪台、配對及判準。配平測試另設 `ONIGIRI_HOST_PAIRS_DSP=1` 並使用已有的音訊依賴。最後一項用 Playwright 在暫存目錄產生一秒脈衝和 `TEST ONLY` 頁，實際播完一席和匯出，另四席在記憶體模擬，測試匯入、拒收、清空及重讀。這些票據與實際音庫無關。

以下需要完整本機環境、Playwright、六句和十句的合成示範批次。請按次序執行，重跑時同時更新三行的編號。

~~~powershell
python -B -X utf8 e2e/host_capture_browser.py --run 01
node server/scripts/host_jury.cjs --takes artifacts/host-takes-TEST-01.json --out artifacts/host-jury-TEST-01
python -B -X utf8 e2e/host_jury_browser.py --source artifacts/host-jury-TEST-01 --out artifacts/host-jury-check-TEST-01
~~~

第一項透過 `--test-only` 禁用實體咪及相機，交叉用另一把合成聲模擬輸入，經真正的 LLVC 和錄音器匯出八段。即興位置用另一句已知合成稿代替。第三項只接受 `TEST ONLY` 頁，測五席和主持頁，首對按介面播放，其餘三十段以獨立 Web Audio 播放，不答題、不匯入或下載答案。測試檔及試咪台均不加入[綵排室](rehearsal-room.md)。
