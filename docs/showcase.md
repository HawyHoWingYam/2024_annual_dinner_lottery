# 錄一段飯糰主持示範

[綵排錄影程式](../e2e/showcase.py) 在本機另開一個空白場次，使用[虛構粵語音庫](demo-speech.md)、配對 Studio、實際投影及後台。不要提供正式名單或錄音。程式檢查場次標記、空白抽獎紀錄及裝置鎖，只連本機。只有主投影分頁的畫面和飯糰播音匯流排會入片。瀏覽器靜音，不錄桌面、其他應用程式或實體咪。

## 在 Windows 重新製作

先按[綵排清單](e2e-matrix.md)備妥前端、Studio、Edge 及瀏覽器測試環境。另須本機示範音庫和提供 H.264、AAC 編碼器的 FFmpeg。如已安裝 FFmpeg 並可從命令列找到，省略第一行。選一個尚未存在的 `artifacts` 直屬目錄，保留舊紀錄。

```powershell
python -m pip install --target artifacts/capture-deps imageio-ffmpeg==0.6.0
python -B -X utf8 e2e/showcase.py --dist artifacts/e2e-static --out artifacts/showcase-01
```

十句版可建立另一段示範。需要 [`demo-whole-v2`](demo-whole.md)、`voice-picks-02.json` 及 `demo-backup-v1`。拍攝前先核對 10 項替換、1,580 個用途及備援。啟動場次仍鎖住咪及鏡頭。兩把聲都選元氣、興奮，穩定讀名保持原檔。

```powershell
python -B -X utf8 e2e/showcase.py --extra --dist artifacts/e2e-static --out artifacts/run-whole3
```

- 十句版錄影會先播放女聲加碼、倒數，抽十人後引導視線，播放祝賀。完成退場轉男聲，讀一個虛構部門和姓名，再邀請合照。五句各播一次，核對實際請求與檔案摘要，包含四段指定全句和一段穩定讀名。若重拍請使用 `run-whole4` 等新名稱。
- 原版順序為女聲倒數 → 抽十人 → 飯糰指向名單 → 女聲祝賀 → 退場，然後轉男聲，穩定讀一個虛構部門和姓名，再邀請合照。每次結果會隨機抽出。
- 正常結束時原版四句及十句版示範的五句都各有一次開始和結束，共十筆抽獎紀錄，沒有要求實體裝置。每幀須為 1440 × 810。若 Edge 的主控台視窗比投影高，程式會先校正無頭瀏覽器的內容區。
- `onigiri-rehearsal.mp4` 為 30 fps、48 kHz 單聲道。FFmpeg 會從頭解碼到尾檢查兩條軌道。`recording.json` 包括來源更新率、幀距、時鐘差及音訊跳格。`summary.json` 是主持流程結果，`timing.json`、`frames`、`host.wav` 供本機核對，保留約數百 MB 空間。
- 可用 `--record-only` 先錄原檔，再給相同輸出位置加 `--encode-only` 編碼。已存在的成片不會被覆蓋。
- 瀏覽器以畫面時間戳回傳 JPEG，音訊取自主音量之後。程式以兩個時鐘的同步紀錄配對，靜音區跳格用等長靜音保留時間。若遇倒退或距有聲樣本 50 毫秒內的跳格會拒絕輸出。
- 錄影會額外消耗資源。瀏覽器有時會合併畫面，成片幀數不能用來驗收現場動畫速度、實際咪延遲或擴音。效能請看[六模式長測](soak-test.md)。

## 換角和即時變聲短片

兩套腳本都用臨時場次、虛構名單和受控合成聲。請先完成上文的十句版及[自動主持二十句版](automatic-host.md)。試咪影片的本機 LLVC 用 Python 3.12（`artifacts\mc-onnx`）。如另有已準備好的環境，可在 `e2e/handoff_video.py` 加 `--voice-python` 指定該環境的 `python.exe`。「合成試咪」是指把另一把合成聲送入實際串流變聲器，沒有擷取真人、麥克風、鏡頭、桌面或系統聲音。

~~~powershell
python -B -X utf8 -u e2e/handoff_video.py --dist artifacts/e2e-static --out artifacts/handoff-run-01
python -B -X utf8 -u e2e/automatic_rehearsal.py --dist artifacts/e2e-static --out artifacts/automatic-01 --film
python -B -X utf8 scripts/rehearsal_films.py --handoff handoff-run-01 --automatic automatic-01
~~~

- 第一段先播女聲倒數。中途要求接咪，等整句播完後，合成男聲的祝賀經女聲設定即時變聲。交還後由女聲邀請合照。再播男聲加碼，以合成女聲倒數測男聲變聲，交還後由男聲祝賀。程式會檢查主輸出、兩次單一變聲音路、四段預製音訊及裝置模擬記錄。
- 另外兩段分別用男女聲開場。十人結果退場才交給另一個角色，然後補抽、宣佈頒獎及讀名。每次重拍用新目錄，最後一行 `scripts/rehearsal_films.py` 的 `--handoff` 和 `--automatic` 只填 `artifacts/` 下通過檢查的場次資料夾名稱，毋須加上 `artifacts/`。
- 打包前核對 `summary.json` 和 `recording.json`，對照實際成片摘要、畫面大小、聲道、聲音中斷及接手次序。只取三份投影影片到新建的 `artifacts/mc-films-01`，不帶入音軌、原始畫格或控制台記錄。已有此目錄時不會覆蓋。[綵排室](rehearsal-room.md)會在清單齊全後顯示四個選片鍵。

這些示範未量度真人變聲。要看交接、變聲、急停與失聯處理，請跑 `show`、`handoffs`、`lipsync`、`safety` 及 `outage`。
