---
status: accepted
---

# 雙倉庫隔離整合 3D 飯糰吉祥物 AI MC（Live2D）與免金鑰粵・英・日雙聲道預烘焙語音

我們決定採用「雙倉庫並排獨立運行（`2024_annual_dinner_lottery` + 相鄰 `../langcore-live2d-studio`）」架構整合 **無頸 3D 飯糰吉祥物 AI MC（`onigiri_mc`）**，並搭配免金鑰神經語音（`edge-tts` / `node-edge-tts` 男女雙聲道＋日語自動分段路由＋自訂覆蓋音檔入口）預烘焙本地音訊快取，取代頒獎環節的預錄唸名影片，同時完整保留 `Video Deck` 作為無縫備援。

## Decisions

1. **雙倉庫零源碼合併與 60fps 效能預算**：
   - `langcore-live2d-studio` 保持獨立倉庫運行於 `:5173`，透過 `/?mode=pet&character=onigiri_mc&stage=1` 提供 `480×640` 有界透明 WebGL2 畫布（~22 層吉祥物專屬綁定，關閉人形 `bust` 與 `bangsShadow`）。
   - 主舞台於全屏飯糰雨及影片播放期間透過 `postMessage` 暫停副屏 `requestAnimationFrame`；當 `:5173` 未啟動時，抽獎、頒獎與影片系統優雅降級零報錯。
2. **頒獎全名單唸名高亮 vs 抽獎無分級短句**：
   - **頒獎環節（`awards.csv`）**：AI MC 播報獎項封面引言，並於名單頁逐一唸出每位得獎者「部門＋姓名」，同步高亮放大對應飯糰卡片，唸完本頁後停住等待操作員手動翻頁合照。
   - **抽獎環節（`prizes.csv`）**：不唸得獎者姓名與部門，僅播報遵守 [ADR-0001](./0001-separate-display-label-from-eligibility-tier.md) 無分級規範之短句氣氛詞（控台可單獨靜音）。
3. **可選男女主持聲線與粵・英・日三語路由**：
   - 控台可即時切換女聲（`zh-HK-HiuGaaiNeural` 曉佳／`zh-HK-HiuMaanNeural` 曉曼 ＋ 日文 `ja-JP-NanamiNeural`）與男聲（`zh-HK-WanLungNeural` 雲龍 ＋ 日文 `ja-JP-KeitaNeural`），彩排前一次預烘焙男女雙套本地快取至 `server/data/audio_cache/`，並支援 `overrides/` 放入高階同音色（如 CosyVoice 2）音檔覆蓋。
4. **備援影片互斥與緊急逃生掣**：
   - 保留 `Video Deck` 全部全屏／四角 `Corner PiP`／縮放／上下支播控；任何影片播放時 AI MC 自動中斷語音並隱藏避讓，控台常駐 `PANIC MUTE & HIDE` 一鍵靜音隱藏。

## 實作補充與強化（2026 綵排前加固）

- **執行環境。** Blackwell（RTX 5060 Ti，`sm_120`）以獨立 Python 3.12 環境分隔即時與離線工作。`artifacts\mc-onnx` 的 CUDA 探測預留 90 秒供首次 PTX JIT 編譯。`artifacts\voice-gpu-py312` 用於 CosyVoice3 及本機粵語 wav2vec2 CTC 口型對齊。以 CC0 粵語素材製作離線音包時，`hk-qwen3-tts` 或 `qwen3-tts`（`Qwen3-TTS-12Hz-1.7B-Base`）另用專屬 `qwen-tts` 環境，隔離固定版本的 `transformers`，並設定 `HF_HUB_OFFLINE=1`。
- **即時變聲。** `meanvc2-cuda` 預設混合推理。CPU 最多用四條執行緒運行動態 INT8 編碼器 `content_80ms.onnx`，CUDA 運行 `dit_40ms.onnx` 及 `vocoder.onnx`。內置 RMS 靜音閘。每個模型只讀取一次，直接載入通過 SHA-256 驗證的同一份資料。
- **舞台急停。** 即使斷線，`Shift+X` 仍會在舞台本機截斷混音、隱藏 Live2D 及對白氣泡，並將 `<video>` 靜音及暫停。急停前單按 `Shift` 不會解除自動播放靜音。影片控制指令須通過急停狀態及版本檢查。
- **桌面綵排。** Xiaomi 13 Ultra [橋接腳本](../../scripts/start-xiaomi-bridge.ps1)以 `scrcpy 5.0.1` 配合 OBS Virtual Camera。`SDL_AUDIODEVICE` 無效，須在 Windows Volume Mixer 為 `scrcpy.exe` 單獨指定 48 kHz 的 `VB-Audio Virtual Cable`。正式演出必須使用近講式有線耳咪，嚴禁手機橋接及藍牙 HFP。
- **雙庫邊界。** 抽獎、Studio 及即時變聲服務只綁定 `127.0.0.1`。Studio 只經本機 HTTP 及 iframe `postMessage` 整合，沒有從 `../langcore-live2d-studio` 複製任何 AGPL 原始碼。
