# 飯糰離線試音室

開啟本機的 `artifacts/onigiri-voice-v2.html` 即可聽 2 把聲 × 5 種性格 × 7 種情緒。每個組合均有開場、倒數、祝賀、合照、補抽、加碼六個場景。舞台角色和聲音跟隨同一段示範對白，適合排戲及揀選角色方向。頁面不會開咪、取用鏡頭或連接抽獎服務，也不會寫入核音決定。

## 同句比較

1. 預設用女聲倒數。「試聽所選」播活潑興奮版，「聽參考」播同聲線、同性格的自然版。先聽「準備好未」有沒有留位，再聽數字重音和「開獎」的收結。
2. 改一項再聽，例如只改性格為沉穩，或者只換男聲。要比較其他組合，先按「將所選設為參考」。更換場景時兩邊會同步換稿。
3. 按 `Esc` 停止、`A` 聽參考。焦點在空白處時空格鍵播所選。每次只播一個檔，轉場、換設定及離開分頁均會停止。需要匿名比較原稿和新版請用[盲聽工具](listening.md)。

新版在倒數、祝賀及加碼的基礎上，為合照及補抽加入停頓後的手勢和抬頭回應。歡迎詞仍分開處理粵語和日語。`artifacts/onigiri-voice.html` 保留舊版示範。此處的 420 種組合採用節奏版音檔。要聽 AI 全句演繹和同稿節奏版連播，請用[十句及六句全句試演](demo-whole.md)。要另製整套聲庫，請按[GPU 離線批量製作](voice-production.md#gpu-離線批量製作)用 `voice_pack.js` 開工作及核音，配合 `render_voice_gpu.py` 的 CC0 香港粵語 `hk-qwen3-tts` 等後端。

## 私人重建

在主庫根目錄執行。需備有[示範人聲](demo-speech.md)及配對 Studio 的依賴。建置器來自 Studio，並使用該庫的角色貼圖、WebGL 渲染器、物理與演出引擎。主庫提供固定聲卡、實際關鍵幀和道具。角色沿用 `schema: 2`、`id: "onigiri_mc"`。建置器留在獨立 Studio，勿將 AGPL 原始碼複製到主庫。所有生成品均留在私人目錄。

`e2e/offline_preview.py` 用 Python 3.12 Playwright 環境（例如 `artifacts\e2e-pw`）核對現成試音頁，毋須 `mc-onnx` 或 TTS 權重。

```powershell
$build = "..\langcore-live2d-studio\scripts\build-stage-rehearsal.mjs"
node $build .\server\avatarBridge.js onigiri-voice-v2.html speech
python -B -X utf8 e2e/offline_preview.py --page artifacts/onigiri-voice-v2.html --out artifacts/preview-check-v2-01
```

以上命令不覆蓋舊頁或舊測試結果，重跑請改用新的檔名和目錄。搬至另一部電腦時，把 HTML 與 `demo-speech-v1/audio/` 內對應 WAV 保持相同相對位置。不要發佈至公開網站或送入 Git。可在同一套 Studio 以 `node $build .\server\avatarBridge.js onigiri-poses.html poses` 建立獨立的 15 段無聲動作預覽，結果在 Studio 的 `exports/`。

建置器只取固定六段示範稿，逐一比對內容、聲線、動作、取樣格式、時長及 SHA-256。HTML 不含得獎名單、錄音路徑清單或服務設定。由於瀏覽器對本機音檔的讀取限制，製作時會先量度每 20 ms 的音量包絡，播放時依音檔時鐘帶動嘴形。真正投影使用最終輸出後的實時取樣，實際同步結果以投影測試為準。
