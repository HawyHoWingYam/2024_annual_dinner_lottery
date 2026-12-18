# 隔離示範的粵語人聲

可用[本機示範錄影](showcase.md)把一段女聲倒數、十人抽獎、男聲讀名及邀請合照錄成有聲影片。

`artifacts/demo-speech-v1/` 只供 `e2e/show-server.cjs` 的固定虛構場次。此目錄只在本機保留，Git 不包含音檔。已有 `manifest.json` 和 `audio/` 時，用 `-NoVoice` 播放示範不需安裝 Python、連網、下載語音或重新合成。

- 測試場次有 32 位虛構參加者、3 件獎品和 4 個頒獎部分。只有頒獎的 20 個位置會讀名，重複的部門和讀法會共用同一段。開獎和祝賀使用通用短句，獎品留在畫面。
- 明亮女聲及男聲各有 5 種性格、7 種情緒，共 70 組。770 段角色對白加 32 段虛構讀名，合共 802 個 WAV，對應 1,580 個播報位置。讀名按聲線共用。額外的溫暖女聲不在這套示範人聲中。
- 公開對白沿用本機 `public-70b` 的錄音及實測分句時間。讀名用固定示例句生成，時間軸為估算。更正讀法時，畫面仍顯示虛構原名。本批讀名在本機配平至約 −23 LUFS，並以 24 kHz 單聲道 PCM 16-bit 儲存。
- 主版的 `activeVersion` 及 `demoModel` 標記是 `demo-speech-v1`。角色模板的 `model` 沿用標準驗證要求的 `edge-beats-1`。`synthetic: true` 和臨時目錄標記限制用途。示範備援仍是原有的測試提示音，不能用來驗收備援人聲。

## 直接試聽

在抽獎專案執行 `.\start-show.ps1 -Rehearsal -DemoVoices -NoVoice`。等候 `ready`，開啟終端列出的 Stage 及 Admin 網址，在投影手動解鎖，管理台會顯示「隔離綵排」。試用聲卡及頒獎姓名時可切換性格和情緒。詳見 [Windows 啟動器](start-show.md)。

## 示範備播

用 `-Rehearsal -DemoVoices -DemoBackup` 可在同一綵排對照主版與 3A。主版是 70 組分拍錄音。3A 直接播兩把聲的原稿 MP3，保留獎品名稱，不跟性格及情緒另錄，也不依賴 Studio。兩條路徑均需操作員手動選擇。

已備妥兩套示範音庫可直接在抽獎專案執行以下步驟。每一步成功才做下一步。

```powershell
node server/scripts/demo_backup.cjs --check
.\start-show.ps1 -Rehearsal -DemoVoices -DemoBackup -NoVoice -CheckOnly
.\start-show.ps1 -Rehearsal -DemoVoices -DemoBackup -NoVoice
```

啟動後先確認後台顯示示範備播及裝置鎖定。先聽倒數，再手動揀 3A，試開獎及宣讀姓名。要測試即時變聲，須先備妥[變聲環境](whole-handoff.md#即場變聲與離線對照)，預檢及啟動都把 `-NoVoice` 換成 `-EnableDevices`，再手動接手。換掉任何一個示範選項時必須開新場次，避免沿用舊備播。缺檔或音檔資料不符時，請先修復示範庫，不會靜默改播測試音。

### 缺少 MP3 時才製作

先依下文建立主版並保留 `artifacts/demo-speech-v1/names/`。用 `node server/scripts/demo_backup.cjs --dry-run` 核對計劃，過程不連網。只有在同意送出固定公開稿時才執行 `node server/scripts/demo_backup.cjs --publicEdge`。全新一批有 20 條固定內容 × 2 把聲，中日混合句分段，共 44 次公開合成請求。32 份虛構讀名直接重用本機 MP3，不從正式場次讀取或送出姓名。請先確認服務條款適合使用場景。

成品 `artifacts/demo-backup-v1/` 有 72 個獨立檔，供 84 個用途使用。意外中斷時，原料不變可用同一命令繼續。指令不覆蓋已完成清單。測試完整性識別碼只供合成場次，`reviewStatus` 仍是 `synthetic-unreviewed`。毋須把測試庫複製到正式快取。

```powershell
node --test server/demoBackup.test.js
python -B -X utf8 e2e/crew.py --dist artifacts/e2e-static --out artifacts/crew-demo-01
```

第二行需要兩套示範音庫、前端建置、配對 Studio、測試瀏覽器及本機變聲服務環境。只使用虛擬輸入，逐一驗證兩種人手配置、六種角色模式及三個應急選項。單獨驗證 70 組主版及預設測試音，見下面的雙窗測試。要用同一句話比較角色和表情，可開[離線試音室](voice-preview.md)。

## 啟動器接入

`e2e/show-server.cjs` 首次初始化時，預設以 `buildFixturePack` 建立測試備援。選 `-DemoBackup` 則建立 `.synthetic-testing`、呼叫 `installDemoBackup` 並寫入場次標記 `demo-backup`，不混入測試音。以下節錄預設備援配原節奏主版的流程。`base.cacheDir` 指向臨時場次的 `data/audio_cache`，勿傳入抽獎結果目錄。

```js
await buildFixturePack(base);
const { installDemo, VERSION } = require("../server/testing/demoSpeech");
await installDemo(base.cacheDir, base, path.resolve(__dirname, "../artifacts", VERSION));
fs.writeFileSync(demoMarker, VERSION, {flag:"wx"});
```

`demoMarker` 指向場次根目錄的 `demo-voices`，記錄主版版本。每個新場次只初始化一次。工具只接受系統臨時目錄下一層的 `mc-e2e-*` 場次，檢查根目錄的 `synthetic.only`、快取內的 `.synthetic-testing`、固定示例稿、聲線、時間軸及各音檔摘要。安裝失敗不會要求網上服務補錄。請使用新隔離場次修復，不要在正式快取手動加測試標記。

## 從固定公開素材重製

已備妥本機成品時請跳過重製。需要重製時，保留上一版於另一個受控位置，使用未有成品的輸出目錄。製作工具不覆蓋已有 `manifest.json` 或 `audio/`。

**只有產生示例讀名的指令會連線。** 在專案根目錄使用 PowerShell。先確認可使用現有 `node-edge-tts` 服務及聲線。這個步驟只允許程式碼寫死的 16 句虛構示例和兩把指定聲線，最多 32 次逐一請求。沒有 CSV、其他姓名或自訂文字入口。中斷後可用同一命令接續，已有有效 MP3 會沿用。

```powershell
node server/scripts/demo_speech.cjs names --publicEdge
```

**離線製作**需要本機 `artifacts/hk-show-review-01/public-70b/` 的 `metrics.json` 和 `takes/`，以及剛才的 `artifacts/demo-speech-v1/names/`。不需要任何演出核音頁、私人名單、正式快取或讀名。若缺少公開對白，參閱[完整公開對白的製作步驟](voice-production.md#在本機製作新一批)，把公開輸出位置設為上述 `public-70b`。製作程式直接呼叫 `python`，請確認指向已備妥 `pilot_mix.py` 依賴的 Python 3.12。下例假設本機依賴放在 `artifacts/voice-tools`。

```powershell
$env:PYTHONPATH = (Resolve-Path -LiteralPath "artifacts/voice-tools").Path
node server/scripts/demo_speech.cjs build
```

成品位於 `artifacts/demo-speech-v1/`。`audio/` 內含 WAV 和 `.segments.json`。匯入使用 `manifest.json` 所記錄的時間軸及摘要。測試音庫內的完整性識別碼只用於測試，沒有建立、讀取或修改任何正式核音決定。正式演出請按[人手核音與離線部署指引](voice-production.md#封裝與離線部署)另行處理。

## 離線測試

```powershell
node --test --test-concurrency=1 server/demoSpeech.test.js
python -B -X utf8 -m unittest discover -s e2e -p demo_test.py
```

Node 測試會在臨時目錄建立合成測試音，檢查固定文字限制、隔離標記、三件獎品、虛構讀音、70 組角色、備援保留及正式匯入拒絕。Python 單元測試檢查共用錄音有沒有錯配、讀名能否維持清晰穩定的設定，以及能否排除靜音和 440 Hz 測試音。以上兩項不需網路、瀏覽器、咪高峰或實際演出資料。

## 控台和投影雙窗測試

使用本機示範人聲成品、已安裝依賴的 Studio 及 [Playwright 測試環境](ci.md)。在專案根目錄準備最新前端並執行。若已有最新建置，可略過第一行。請每次選用新的測試輸出目錄，方便保留上一輪結果。

```powershell
npm --prefix product run build -- --output-path "$PWD/artifacts/e2e-static"
python -B -X utf8 e2e/rehearsal.py --suite demo --dist artifacts/e2e-static --out artifacts/demo-check-01
```

預設在主庫的上一層尋找 `langcore-live2d-studio`，可加 `--studio` 指定本機路徑。測試起動 Studio 和隔離場次，只允許本機瀏覽器請求，不會啟動即時變聲或取用實體收音、相機。測試完結後，臨時場次會清除。

1. 先從隔離快取核對全部 70 組、1,580 個位置及 802 份 WAV 的摘要與時間，並檢查控台顯示「隔離綵排」、「男女聲 70 組試聽」、「備援為測試音」及裝置鎖定提示。
2. 在控台依次選女聲鬼馬興奮、男聲大方感動，各播一段相同倒數，再用男聲讀出 B1 的一個虛構名字。逐段比對投影實際收到的音檔、瀏覽器聲音分析器、角色起動、姓名高亮，以及播畢確認。這三段合計約 12 秒，另需服務起動、檔案核對及截圖時間。
3. 查看 `summary.json` 的 `success`、`errors` 和 `metrics.demo.played`，以及 `demo-console.png`、`demo-female_lively.png`、`demo-male_host.png`、`demo-winner.png`。錄音測試在瀏覽器內實際解碼及播畢，瀏覽器輸出靜音。440 Hz 能量只用來排除原有測試音。粵語感情、讀音自然度及現場揚聲器仍需另外聽辨。

以下保留本機首輪紀錄。當時 `artifacts/run-demo1/summary.json` 通過。下表的播放時間從瀏覽器開始播音回報計至播畢回報，不包含按鍵至第一個聲音的等待時間。

| 測試片段 | 音檔長度 | 瀏覽器播放時間 |
| --- | ---: | ---: |
| 女聲倒數 | 4,193 ms | 4,194 ms |
| 男聲倒數 | 5,019 ms | 5,025 ms |
| 男聲讀名 | 2,856 ms | 2,853 ms |
