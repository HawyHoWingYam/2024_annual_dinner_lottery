# 飯糰主持的粵語製作與核音

[開始試聽](#打開現成檔案)　[核音和續審](#逐句核音和續審)　[檢查缺項](#在命令列查缺項或改稿)　[封裝與部署](#封裝與離線部署)　[匯出及回滾](#匯出及回滾)　[重製錄音](#在本機製作新一批)　[雙環境](#blackwell-雙環境與離線準備)　[GPU 製作](#gpu-離線批量製作)　[口型](#粵語-ctc-口型對齊)　[模型目錄](#rtx-5060-ti-16gb-開源模型目錄)　[即場變聲](#即場粵語變聲與對照)

[22 組同稿比較](delivery-lab.md)用全合成示範比較語氣、混語、長句和[自動主持的五種用途](automatic-host.md)。[私人試咪台](host-audition.md)可另外試本人變聲接咪及五人盲聽。兩項都不會開啟活動場次或改動安裝版本。選定聲卡或自動對白後，請按[獨立候選工作](voice-candidate.md)核對新音檔和共用用途。

## 打開現成檔案

已取得本機工作目錄的話，可直接在 Edge 開啟以下檔案，毋須啟動伺服器、咪高峰或變聲。位置均相對於 `artifacts/hk-show-review-01/`。這個目錄只保留在本機，從 Git 下載原始碼不會附帶這批素材。**要正式核准，請先按表格下方的命令建立新版核音頁。**

| 想做的事 | 開啟檔案 | 範圍 |
| --- | --- | --- |
| 先聽語氣有何分別 | `public-70b/review.html` | 兩聲線 × 五性格 × 七情緒 × 11 句，合共 770 段，與旁邊的 `takes` 一起使用 |
| 核對 70 組完整候選 | `roles-70/review-indexed.html` | 打開後選 `roles-70/takes`。770 段公開對白及 28 段讀名，共 798 段 |
| 先核一批常用組合 | `roles/review-indexed.html` | 明亮女聲、男聲 × 元氣、親切 × 自然、開心，共 8 組，連穩定讀名共 116 段 |
| 核對舊版備援 | `backup/review-indexed.html` | 明亮女聲、溫暖女聲、男聲，共 441 段，備援只按聲線選擇 |
| 對照即場變聲 | `../vc-audition-02/review.html` | 六組固定測試句，另見下方即場變聲一節 |

**私隱提醒**　上表的三份核音頁及下文另建的 `review-scoped.html` 均含私有資料，8 組版和備援更內嵌了錄音。工作表、進度檔、備註、封裝及匯出的備份亦可能識別個人。只在受控本機使用，勿上傳、公開分享、存入同步資料夾或提交 Git。核音頁不會上載資料、代為核准或啟用任何音庫。初次交付全數待核。

**首次用新版核音**　上表的舊核音頁可繼續試聽。正式核音請用下列命令另建含用途紀錄的頁面。從專案根目錄開啟 PowerShell，使用 Node.js 22 或以上。只需執行所選版本的一行，無須重製任何錄音。輸出檔已存在時，請直接用現有新版頁面。如有更改錄音，請另選新檔名。

```powershell
$root = "artifacts/hk-show-review-01"
node server/scripts/voice_pack.js review --work "$root/roles-70" --data server/data --cache server/data/audio_cache --out "$root/roles-70/review-scoped.html"
node server/scripts/voice_pack.js review --work "$root/roles" --data server/data --cache server/data/audio_cache --inline-local --out "$root/roles/review-scoped.html"
node server/scripts/voice_pack.js review --work "$root/backup" --data server/data --cache server/data/audio_cache --inline-local --out "$root/backup/review-scoped.html"
```

這三行的 `--cache` 只在舊工作欠缺來源記錄時，比對指定聲線及完整讀法的本機 MP3。沒有本機快取時可省略此參數，核音頁會提示缺少對照的錄音。工具不會上網、掃描整個快取、下載或改寫錄音。

如先前在舊頁暫存過，請先回該頁匯出 JSON，再在新版「匯入進度檔」。舊進度沒有用途指紋，相符的拒絕、待更正及游標會保留，舊核准會退回待核。舊版已封裝音庫仍可按原方式驗證、播放和回滾。

### 先聽三句，再決定用哪些組合

1. 在 `public-70b/review.html` 選倒數，按「複製 A 設定到 B」，只改 B 的情緒。先聽「三、二、一」有沒有保持清楚，再聽開獎一拍有沒有帶動全場。
2. 換祝賀、加碼句，固定聲線和情緒，改性格。聽前半句如何提問、留了多少回應時間，以及尾句是收慢還是加強。換另一把聲再比一次。
3. 想使用全部組合，可直接核對 `roles-70`。若只需要 8 組，可先核較短的 `roles`。兩版共用的 116 段內容、時間軸及核音識別碼完全相同，兩邊均用新版頁面且稿件及用途一致時，可把 8 組進度匯入完整候選，繼續核對餘下 682 段。**匯入會替換目前的進度**，請在開始審其他組合前匯入。公開試聽沒有讀名，也不能核准或安裝。

兩批公開試聽都來自 48 個原有分句音檔。原版 `public-70/review.html` 有 110 對只靠停頓長短區分。`public-70b` 在本機加入分句的語速和重音變化，保留原有音高設定及頭 8 組的 88 段錄音。兩批都留在本機方便比較。新版 770 段的音訊內容各異，扣除停頓後的分句設定亦各異，但會聽到相同的原始咬字，部分組合聽感仍會很接近。綜合響度約 −23 LUFS，總長約 65 分 41 秒。詳細數字見該目錄的 `summary.json`。能否聽出情緒、是否自然，仍需真人聽辨。

### 逐句核音和續審

1. 打開所選版本的 `review-scoped.html`。70 組頁會要求選取同目錄的 `takes`，應顯示「已找到 798 / 798 個錄音檔」。選取資料夾只供本機讀取。試聽前會逐檔核對 SHA-256。選聲線、性格和情緒，按「只看這個角色」，會列出同聲線的 11 段角色對白和 14 段共用讀名。按「取消角色限定」恢復全部。備援只可選聲線。
2. 用「待核」、聲線和「讀名」先檢查名字。核對畫面原名、實際讀法、部門、粵語聲調和尾音。再檢查倒數、補抽、祝賀和混語。若有多個使用位置，請捲動看完**所有原稿**，確認每次使用均合適，才勾選用途確認。每個共用檔只需核准一次。換檔或沿用舊進度時，留意額外的確認提示。
3. 按「試聽」，完整播畢並核對無誤後按「核准此句」，或按「核准此句並試聽下一句」。後者只核准當前一段，然後播放篩選範圍內下一段待核錄音。下一段仍須人手決定。「下一句待核」只跳轉。兩個按鈕均保留角色、聲線、分類、狀態及搜尋範圍，找不到時可放寬篩選。
4. 需要修改時，填寫備註再按「要求更正」。不合用的按「拒絕此句」。兩種決定都會阻止封裝。要撤銷決定，先按「退回待核」再重聽。更正備註只寫入進度檔，不會改原稿或錄音。
5. 每完成一批，按「暫存本機」和「匯出進度」。下次回同一瀏覽器及頁面「載入暫存」，或從 `版本-progress.json`「匯入進度檔」。相符的角色、篩選及游標可以恢復，搜尋文字不會儲存。70 組頁重開後需再選一次 `takes`。瀏覽器對本機檔案的儲存支援不一，應保留最新 JSON。
6. 檢查「待更正」及「拒絕」。修正後另建核音頁並匯入進度。新進度會逐段比對角色、台詞、錄音、時間軸及用途指紋。共用短句增減使用位置或原稿改動，只有受影響的錄音需要重核。單純調序且穩定編號不變可保留決定。**全部經人手核准後才會匯出 `approved.json`**。主版和備援分開存回各自工作目錄。確認備份後才「清除暫存」。

### 在命令列查缺項或改稿

以下命令在專案根目錄的 PowerShell 執行，使用 Node.js 22 或以上。現成工作不必重新製作。這份例子會檢查一個已備妥及一個缺少的組合，沒有核准動作。

```powershell
$root = "artifacts/hk-show-review-01"
$roles = "$root/roles-70"
$backup = "$root/backup"
node server/scripts/voice_pack.js coverage --work $roles --data server/data --cache server/data/audio_cache --voices female_lively,female_warm --personalities warm --emotions happy
node server/scripts/voice_pack.js coverage --work $backup --data server/data --cache server/data/audio_cache
```

- `prepared` 表示有安排該組合，`readyForReview` 表示檔案齊全、可核音。`unavailableTakeIds` 列出缺檔、重複格式、時間軸或音訊檢查不通過的錄音編號。`sharedTakes` 為共用錄音數。不要把各組合的數字相加，因為同一把聲會共用讀名。
- 加上 `--review "實際進度檔路徑"` 才會計算進度。`pending` 為待核，`approved` 為核准，`flagged` 為拒絕或要求更正。不指定進度檔時全部按未核算。
- 正式用 `--data server/data` 核對當前的 `prizes.csv` 和適用的 `awards.csv`。不會讀取抽獎參加者清單。若省略 `--data`，正式作業只檢查工作快照。已改稿、改讀音或更換名單時，請重新準備新版本，勿直接編輯 `jobs.json`。最終封裝及匯入都會再核對演出資料。

### 留存離線核音報告

把從核音頁匯出的 JSON 放回該工作目錄。下例把副本命名為 `progress-01.json`。以下命令只讀取工作檔，另存一份本機報告。每次存檔請更換輸出檔名。

```powershell
$w = "artifacts/hk-show-review-01/roles-70"
$report = node server/scripts/voice_pack.js coverage --work $w --data server/data --cache server/data/audio_cache --review "$w/progress-01.json"
if ($LASTEXITCODE -ne 0) { throw "檢查失敗，請先核對工作版本及名單。" }
$report | Out-File -FilePath "$w/coverage-01.json" -Encoding utf8 -NoClobber
```

| 欄位 | 如何解讀 |
| --- | --- |
| `version`、`model`、`roles` | 工作版本、模型標記、可選配搭及各自使用量。配搭間的讀名可重疊，整批統計看 `totals` |
| `layers` | 按每把聲的主持句 `host` 與讀名 `names` 分層。備援另跑一份報告 |
| `issues` | 每個問題列出 `takeId`、聲線、分類、原因及 `positions`。位置從 `jobs.json` 的 `entries` 第 1 項開始計算。報告不抄錄原稿、姓名或更正備註 |
| `sourceMatched`、`missingSourceTakeIds` | 前者是與來源紀錄或快取一致的錄音數。後者列出預期由快取複製、但找不到來源紀錄或對照檔的編號。`cacheRequested` 表示是否有指定對照快取 |
| `audioBytes`、`storedBytes`、`durationMs` | 通過檔案檢查的逐檔容量、按內容去重的封裝音訊容量及逐檔總長度。容量不含工作表、時間軸檔及頁面 |
| `plays`、`listenMs`、`decisionMs` | 完整播放次數、含中途停止的累計播放時間、播畢至同一頁決定的累計時間。時間以毫秒計，決定時間可包含等候 |
| `reviewed`、`rework`、`reworkRate` | 履歷中曾作決定的獨立錄音數、曾被拒絕、要求更正或退回待核的錄音數，及後者除以前者。修正後核准仍保留歷史。未有決定時比率為 `null` |

播放及決定紀錄來自新版匯出的進度。`historyAvailable` 為 `false` 代表沒有履歷可分析。報告只統計目前工作內能配對的錄音編號。這些紀錄用來安排覆核，不能證明有人實際聽見聲音。

先看 `issues` 再決定要重製哪些錄音。`scope-changed` 只需重核用途。`missing`、`duplicate-format`、`invalid-audio`、`edge-format`、`timing` 分別提示缺檔、重複格式、內容損壞、備援格式錯誤或時間軸錯配。`wrong-voice`、`wrong-take` 代表已知錄音錯置，先按原編號找回檔案。`replacement` 代表換上了新錄音，請查明來源並重聽。`rejected` 和 `correction` 的細節見私有進度。

製作端會比對 `metrics.json` 及新版從本機快取複製時在 `jobs.json` 記錄的來源。已知音檔連同時間軸一併調換也會被攔截。`review`、`coverage` 和 `build` 均接受同一個可選的 `--cache`。舊工作缺少來源紀錄及快取，或新錄音沒有已知雜湊時，無法據此自動辨識男女聲，請親自確認聲線、角色及使用權。毋須把履歷和私人備註帶上現場機。這些檢查不會加入日常控台輪詢。

## 封裝與離線部署

### 核准後才封裝

以下以現成 70 組與備援為例。若只使用 8 組，將 `$roles` 改為 `artifacts/hk-show-review-01/roles` 並為主版選另一個輸出目錄。8 組或 70 組同一時間只會有一個生效版本。自製版本請改用實際工作目錄。先把兩份人手匯出的 `approved.json` 放回各自目錄。只處理其中一套時，執行該套對應的命令即可。

```powershell
$roles = "artifacts/hk-show-review-01/roles-70"
$backup = "artifacts/hk-show-review-01/backup"
$primaryPack = "artifacts/delivery-roles-70-01"
$edgePack = "artifacts/delivery-edge-01"
node server/scripts/voice_pack.js coverage --work $roles --data server/data --cache server/data/audio_cache --review "$roles/approved.json"
node server/scripts/voice_pack.js coverage --work $backup --data server/data --cache server/data/audio_cache --review "$backup/approved.json"
node server/scripts/voice_pack.js build --work $roles --review "$roles/approved.json" --data server/data --cache server/data/audio_cache --out $primaryPack
node server/scripts/voice_pack.js build --work $backup --review "$backup/approved.json" --data server/data --cache server/data/audio_cache --out $edgePack
```

`build` 按工作表識別主版與備援。缺句、讀音或稿件過時、未核准、拒絕或待更正均會中止封裝。核准摘要防止意外錯配，不具身分簽署功能。只接收可信任製作者交付的音庫。

### 現場機安裝與驗證

`--fixture` 只供獨立的虛構試音。使用全新本機快取，避免活動 CSV 所在位置或既有的正式聲庫。匯入及回退會檢查版別，勿把測試檔改名放入正式目錄。演出使用 `--data` 並按本場名單核對。

如需搬機，只經受控離線方式搬運各封裝的 `manifest.json` 及完整 `audio/`。現場機需有相同版本程式、當晚的獎項及頒獎資料。請先完成正在進行的抽獎、頒獎及咪高峰互動，在排練空檔操作。每行確認完成後才執行下一行。

```powershell
$cache = "server/data/audio_cache"
$primaryPack = "artifacts/delivery-roles-70-01"
$edgePack = "artifacts/delivery-edge-01"
node server/scripts/voice_pack.js status --cache $cache
node server/scripts/voice_pack.js install --pack $primaryPack --data server/data --cache $cache
node server/scripts/voice_pack.js verify --data server/data --cache $cache
node server/scripts/voice_pack.js install --edge --pack $edgePack --data server/data --cache $cache
node server/scripts/voice_pack.js verify --edge --data server/data --cache $cache
node server/scripts/voice_pack.js status --cache $cache
```

- `install` 驗證內容後會切換該套版本，現有版本不會被覆寫。`verify` 重讀所有檔案。`status` 顯示版本及角色索引，不能取代完整驗證。管理台平時使用索引摘要，開始播放前會再核對所選音檔。
- 在管理台確認 `activeVersion`、`edgeVersion`、所需角色及讀名覆蓋。斷網排練倒數、補抽、祝賀及連續頒獎，確認嘴形跟得上混語、名字和長句尾音。再手動選用已核音的 Edge 備援試播。從未啟用角色庫的普通模式仍可讀取舊本機快取，這些檔案沒有核音保證。
- 只做排練時，可在準備、封裝、安裝及驗證使用 `--fixture` 取代 `--data server/data`，整套流程用獨立的測試快取。純公開對照及六句試音工作不支援封裝。

### 匯出及回滾

已啟用的兩套版本可各自驗證並匯出到新目錄。在更新前為現有版本備份，妥善保存同一場次的獎項、名單和讀音資料。

```powershell
$cache = "server/data/audio_cache"
node server/scripts/voice_pack.js export --data server/data --cache $cache --out artifacts/export-roles-01
node server/scripts/voice_pack.js export --edge --data server/data --cache $cache --out artifacts/export-edge-01
node server/scripts/voice_pack.js status --cache $cache
```

`previousVersion` 為主版上一版，`previousEdgeVersion` 為備援上一版。要回滾時只選受影響的一套，在空檔執行。沒有上一版或上一版不符合現行名單、讀音及台詞時會停止。切換後再核對管理台與實際播放。

```powershell
# 只回滾主版
node server/scripts/voice_pack.js rollback --data server/data --cache $cache
node server/scripts/voice_pack.js verify --data server/data --cache $cache
```

```powershell
# 只回滾 Edge 備援
node server/scripts/voice_pack.js rollback --edge --data server/data --cache $cache
node server/scripts/voice_pack.js verify --edge --data server/data --cache $cache
```

## 在本機製作新一批

已有可核音檔案可直接參閱[封裝與離線部署](#封裝與離線部署)。每次重製都選新的版本編號、工作目錄及輸出位置。每步確認成功才繼續。語音製作可在 Intel CPU 進行。播放已安裝的 WAV 或 MP3 只需現有伺服器。

### 先選聲線、性格和情緒

| 選項 | 識別碼 |
| --- | --- |
| 聲線 | `female_lively` 明亮女聲、`female_warm` 溫暖女聲、`male_host` 男聲 |
| 性格 | `lively` 元氣、`playful` 鬼馬、`warm` 親切、`calm` 沉穩、`formal` 大方 |
| 情緒 | `neutral` 自然、`happy` 開心、`excited` 興奮、`surprised` 驚喜、`tense` 緊張、`touched` 感動、`playful` 俏皮 |

每個選項用逗號分隔，工具會建立所有交叉組合。聲線與性格分開選擇，例如 `female_lively` 可配 `calm`。缺指定角色錄音時不會改播另一個性格或聲線。讀名則按聲線共用一套清楚平穩的讀法，感情放在前後對白及動作。

`awards.csv` 可加 `winner_id` 及 `pronunciation`。前者是在同一頒獎部分內穩定而唯一的識別碼，同名同部門時必須填。後者只寫姓名的讀法替代字，部門照舊。畫面保留 `name` 原文。調序可沿用原錄音，改名、改部門或改讀音會令舊對應失效。

### 本機節拍和依賴

這部電腦已備有原始節拍和混音依賴。每次開新 PowerShell 視窗先設定以下變數。

```powershell
$cache = "server/data/audio_cache"
$source = "artifacts/voice-beats-demo1"
$py = "python"
$env:PYTHONPATH = (Resolve-Path -LiteralPath "artifacts/voice-tools").Path
$env:OPENBLAS_NUM_THREADS = "1"
$env:OMP_NUM_THREADS = "1"
```

其他製作機可用下方「先比較同一句」的獨立 Python 3.12 環境和依賴代替 `artifacts/voice-tools`。只要 `$source` 中有相同聲線、語言及文字的原始 `phrases.json` 與 `phrases/`，`--reuse` 就在本機選擇最接近的節拍。缺少來源會停止，不會連線。請使用直接合成的原始節拍，已調整過的批次不能再當來源。

如沒有原有節拍，可在取得語音服務使用授權後，選擇另行產生少量固定公開句。先看 `--dryRun` 的數量，確定同意連線才移除最後一行的 `#` 並執行該行。切勿用全套 70 組向網上服務發送大量要求。

```powershell
$source = "artifacts/voice-source-02"
node server/scripts/voice_pack.js prepare --fixture --public-only --edge-beats --version source-02 --out $source --voices female_lively,male_host --personalities lively --emotions neutral
node server/scripts/edge_beats.js --work $source --dryRun
# node server/scripts/edge_beats.js --work $source --publicEdge
```

`--publicEdge` 只會發送程式內固定的公開句。CSV、姓名、部門、讀音及自訂文字都留在本機。中斷時，可在相同工作目錄沿用已取得的有效節拍。`--publicEdge` 和 `--reuse` 不能同時使用。以下各組完全在本機完成。

### 方案一　8 組正式候選

```powershell
$roles = "artifacts/hk-roles-02"
node server/scripts/voice_pack.js prepare --edge-beats --data server/data --cache $cache --version roles-02 --out $roles --voices female_lively,male_host --personalities lively,warm --emotions neutral,happy
node server/scripts/edge_beats.js --work $roles --reuse $source --delivery --dryRun
node server/scripts/edge_beats.js --work $roles --reuse $source --delivery
& $py -B server/scripts/pilot_mix.py --work $roles --pack
node server/scripts/voice_pack.js coverage --work $roles --data server/data
node server/scripts/voice_pack.js review --work $roles --data server/data --inline-local --out "$roles/review-scoped.html"
```

- `--edge-beats` 使用 `server/edgeScripts.js` 的通用短句。開場分為粵、日、粵三段。抽獎、補抽、祝賀及頒獎開場以畫面呈現完整項目。需要朗讀完整獎品名可用下方本機長稿流程。
- `--delivery` 只適用於 `--reuse`，按情緒調整分句強弱和快慢，不改粵語逐字音高。上述 8 組保留原演繹。混音會量度分句邊界和響度，`metrics.json` 列出公開音檔的原設定、目標和估算結果。音高變化有保守上限，實際偏移可能與目標有差距。請在核音頁展開分句設定細聽。
- `missingLocalNames` 是欠缺的讀名數量。工具只取用本機舊快取中聲線與完整讀法吻合的 MP3，未齊時需以獲授權的本機錄音補上，再執行 `coverage` 和 `review`。原有 `prebake_tts.js` 遇到需要在網上合成的名單或動態稿件會回報缺句。
- `--inline-local` 只容許在專案 `artifacts/` 下原工作目錄建立單檔核音頁。省略時會產生較小的頁面，開啟後選同一工作目錄的 `takes` 資料夾。

### 方案二　完整 5 × 7

**只聽公開對白**可用以下命令重製 70 組。`--public-only` 要配合 `--fixture --edge-beats`，不接受正式名單或音訊快取。試聽頁使用相對路徑，請與 `takes` 一起保留在原工作目錄。

```powershell
$demo = "artifacts/public-70-02"
node server/scripts/voice_pack.js prepare --fixture --public-only --edge-beats --version public-70-02 --out $demo --voices female_lively,male_host --personalities lively,playful,warm,calm,formal --emotions neutral,happy,excited,surprised,tense,touched,playful
node server/scripts/edge_beats.js --work $demo --reuse $source --delivery --dryRun
node server/scripts/edge_beats.js --work $demo --reuse $source --delivery
& $py -B server/scripts/pilot_mix.py --work $demo --pack
node server/scripts/voice_pack.js review --work $demo --public-preview
```

**需要重製完整候選**才使用以下命令。現有 `roles-70` 已依本次資料備妥 9,618 個播報位置，770 段公開句與 28 段讀名共 798 段待核，總長約 67 分 8 秒。每個組合適用 151 個位置，讀名由同一聲線的 35 組共用。若只需要額外一兩種語氣，可縮減下列選項，保留正式要用的所有組合。新版本安裝後會取代當前主版，不會自動合併。

```powershell
$roles = "artifacts/hk-full-02"
node server/scripts/voice_pack.js prepare --edge-beats --data server/data --cache $cache --version full-02 --out $roles --voices female_lively,male_host --personalities lively,playful,warm,calm,formal --emotions neutral,happy,excited,surprised,tense,touched,playful
node server/scripts/edge_beats.js --work $roles --reuse $source --delivery --dryRun
node server/scripts/edge_beats.js --work $roles --reuse $source --delivery
& $py -B server/scripts/pilot_mix.py --work $roles --pack
node server/scripts/voice_pack.js coverage --work $roles --data server/data
node server/scripts/voice_pack.js review --work $roles --data server/data --out "$roles/review-scoped.html"
```

### 三聲線舊版 Edge 備援

只取用本機相同聲線和完整文字雜湊的 MP3。舊的 `award_winner_*` 順序檔、全域覆蓋或其他讀名不能補缺。備援與主版獨立核音。

```powershell
$backup = "artifacts/hk-edge-02"
node server/scripts/voice_pack.js prepare --edge --cache $cache --data server/data --version edge-02 --out $backup --voices female_lively,female_warm,male_host
node server/scripts/voice_pack.js coverage --work $backup --data server/data
node server/scripts/voice_pack.js review --work $backup --data server/data --inline-local --out "$backup/review-scoped.html"
```

### 補檔、換錄音或更新時間軸

`jobs.json` 列出 `takeId`、台詞和角色。在工作副本的 `takes/` 放入 `<takeId>.wav` 或 `<takeId>.mp3`，每個編號只可有一種，Edge 備援只接受 MP3。單檔上限 16 MiB、120 秒。WAV 支援單聲或雙聲道 PCM 16-bit。

可選的 `takes/<takeId>.segments.json` 包含音檔 `sha256`、`timingSource`（`aligned` 或 `measured`）及 `segments`。每段為 `lang`（`yue`、`en` 或 `ja`）、`text`、`startMs`、`endMs`。次序及文字須對稿，時間不可重疊。欠缺時間軸時會標明 `estimated`。換音檔時切勿沿用已失效的時間軸。

例如主版補錄後可用 `node server/scripts/voice_pack.js review --work $roles --data server/data --out "$roles/review-02.html"` 建立新頁，選同一個 `takes` 資料夾，匯入舊進度並重聽有改動的項目。

## 先比較同一句

如已取得 `artifacts/voice-pilot-v1/review.html`，直接用 Edge 開啟。每次會打亂男女聲六組、每組 A/B 次序。請在同一耳機音量下，逐項評 1 至 5 分。5 分最好。量度的響度可控制音量偏差，情緒是否自然由聽眾判斷。

- **咬字同粵語聲調**　留意「準備好未」、「恭喜晒」有沒有讀錯，單字本身的粵語聲調可否聽清楚。
- **抑揚頓挫同停頓**　提問後有沒有等回應，三二一是否逐拍加強，最後一字有沒有被切走。
- **感情自然度**　掌聲邀請、驚喜同祝賀有沒有分別，有沒有過分叫喊、誇張拉音或拼接痕跡。

每句播畢才開放評分。六組完成後按「揭曉並儲存評分」，下載 `pilot-ratings.json`。每個檔案只代表當次聆聽，保留不同聽眾的獨立檔案。按同一句、同性別比較三個分數，先剔除讀錯及切尾的版本，再看語氣與感情有沒有穩定改善。沒有評分時不能聲稱新版更自然。試聽頁不會將評分傳出，也不會啟用音庫。

如要重做這六組，先確認本機有 `female_lively`、`male_host` 各自的 `countdown`、`congrats`、`bonus_hype` 原版快取。所有輸出選新路徑。以下 Python 依賴供本機混音使用，只需安裝一次。

```powershell
py -3.12 -m venv artifacts/voice-env
$py = ".\artifacts\voice-env\Scripts\python.exe"
& $py -m pip install numpy scipy soundfile==0.13.1 pyloudnorm==0.1.1 future==1.0.0
$cache = "server/data/audio_cache"
$work = "artifacts/voice-pilot-02"
node server/scripts/pilot_edge.js --cache $cache --out $work --publicEdge
& $py server/scripts/pilot_mix.py --work $work
node server/scripts/voice_pack.js review --work $work
```

`--publicEdge` 代表同意用現有 `node-edge-tts` 連線合成三句固定公開預設稿。男女聲用同一套字句。原版只取本機檔案。節拍版分句調整速度、音高、音量與停頓，再在本機校正響度。`metrics.json` 有每句毫秒、綜合 LUFS、4 倍取樣估算峰值及 SHA-256。目標為 −23 LUFS，同組配對峰值預留至少 1.5 dB。網上服務可用性及輸出會變動，請保存已核實的成品。需要自行核對所用服務、聲線及錄音的活動使用權。

## 本機 AI 原創聲線與長稿

新工作保留[來源核對紀錄](voice-origin.md)。請保留原有 `render-origin.json`、`render.json`、`jobs.json`、參考聲和 `render-receipts/`。更改模型、稿件或聲線時另開新工作。舊批次可沿用原核音及封裝流程，若要重新生成請另開版本。

選擇已有本機權重的 [VoxCPM2](https://github.com/OpenBMB/VoxCPM#python-api) 及相容的獨立 Python 環境。核對 [載入及合成參數](https://github.com/OpenBMB/VoxCPM/blob/main/src/voxcpm/core.py)，使用支援 `device`、`local_files_only` 及 `seed` 的版本。`render_voice.py` 不會安裝套件、下載權重或主動上傳。請預先離線備好模型、依賴及使用授權。純 CPU 預製的速度、記憶體及香港粵語品質需在指定機器實測。

```powershell
$work = "artifacts/local-hk-01"
node server/scripts/voice_pack.js prepare --fixture --out $work --version local-hk-01 --model VoxCPM2-hk-r1 --voices female_lively,male_host --personalities lively --emotions neutral
python -B server/scripts/render_voice.py --work $work --dry-run
python -B server/scripts/render_voice.py --work $work --model-dir D:\Models\VoxCPM2 --anchors-only
python -B server/scripts/render_voice.py --work $work --model-dir D:\Models\VoxCPM2 --limit 3
python -B server/scripts/render_voice.py --work $work --model-dir D:\Models\VoxCPM2
```

先檢查 `anchors` 中的 AI 原創聲線。只有在已取得明確授權的情況下，才可另用真人參考錄音。換聲線、參考檔、引擎、處理設定或種子時，請換 `--model` 修訂編號及工作資料夾，避免混用新舊版本。這套工具只製作固定對白。即場變聲另有模型與驗收，不能假設兩種聲音會完全一致。

預設使用短版開獎、補抽，以及帶獎品名的祝賀。`--original` 保留較長原稿。`--pilot --cache server/data/audio_cache` 可取代 `--fixture` 準備六組原稿作比對。六個試音檔齊備後，執行 `& $py server/scripts/pilot_mix.py --work $work` 製作響度配平的副本，再執行 `review`。先確認音高變化沒有改變粵語字音。`--split-languages` 會分開合成中、英、日語段並量度時間。整句模式較連貫，語段邊界會標成估算。請在台上先驗收口型，特別看混語、讀名、長句尾段。

## Blackwell 雙環境與離線準備

在 RTX 5060 Ti 16GB（Blackwell `sm_120`）用 64 位 Python 3.12 重建兩個環境。不要搬用舊機 CUDA 12.4 的環境。[根目錄說明](../README-ZH_CN.MD)有建置及啟動指令。

- `artifacts\mc-onnx` 專供 `live_voice.py`。在 `server\scripts\` 選一份清單，CPU 用 `requirements-voice.txt`（`onnxruntime==1.23.2`），CUDA 引擎用 `requirements-voice-gpu.txt`（`onnxruntime-gpu==1.23.2` 及 CUDA 12 / cuDNN 9 DLL）。`live_voice.py --install` 只下載缺少的 LLVC 參考模型、校驗及製作參考圖。
- 建議另設 `artifacts\voice-gpu-py312`，獨立安裝 PyTorch 2.7+（`cu128`）及所選後端依賴，供批量合成、CTC 對齊及 `rvc-pth-v2` 使用。上述清單不會安裝 PyTorch，請勿把 PyTorch 裝進 `mc-onnx`。用此環境跑即場 RVC 仍須符合 GPU 清單、備妥 RVC 執行程式，再用 `-VoicePython` 指定直譯器。

連線時先取得授權，下載完整權重、設定、詞表及依賴到 Git 以外的本機目錄。離線製作前在同一個 PowerShell 視窗清除代理及設定環境變數。

```powershell
$env:HTTP_PROXY = $null
$env:HTTPS_PROXY = $null
$env:HF_HUB_OFFLINE = '1'
$env:TRANSFORMERS_OFFLINE = '1'
$env:HF_HUB_DISABLE_TELEMETRY = '1'
$gpu = '.\artifacts\voice-gpu-py312\Scripts\python.exe'
```

`render_voice_gpu.py` 的模型載入器與 `align_visemes.py` 的 CTC 載入器亦會設定 `HF_HUB_OFFLINE=1`、`TRANSFORMERS_OFFLINE=1` 及 `HF_HUB_DISABLE_TELEMETRY=1`。Qwen、Python VoxCPM 及 CTC 載入時指定 `local_files_only=True`。環境變數不能代替作業系統防火牆，有隔離要求時請斷網驗收。

## GPU 離線批量製作

`server/scripts/render_voice_gpu.py` 沿用 H3 六步來源核對流程。

1. 核對 `voice_pack.js prepare` 建立的本機工作，包括 `jobs.json`、`render.json` 及 `render-origin.json`。
2. 按每個錄音編號合成、轉聲或直接匯入。TTS 防止漏掉句末訊號（EOS）的自動時限為 `max(18, min(60, 1.1*chars + 8))` 秒，`chars` 不計空白。可用 `--max-duration-sec` 覆寫，設 0 關閉此檢查。
3. 轉為單聲道 24 kHz float32，預設配平至 `-16.0 LUFS`，峰值上限 `-1.0 dBTP`。先處理響度才量化及計算摘要。
4. 寫入單聲道 24 kHz PCM16 `takes/<takeId>.wav`，上限 16 MiB，以最終檔案計算 SHA-256。
5. 在 `render-origin.json`（`voice-render-1`）登記或核對 `batch.configSha256` 及各聲線或情緒的參考音摘要。
6. 寫入 `render-receipts/<takeId>.json`（`voice-take-1`），保留收據供覆核及口型對齊。

### 選擇後端

| `--backend` | 本機素材及處理方式 |
| --- | --- |
| `cosyvoice3-yue` | CosyVoice3 以參考 WAV 及下方粵語指令呼叫 `inference_instruct2`。可用 `--cosy-no-frontend` 關閉文字前處理。 |
| `cosyvoice2-yue`（預設） | ASLP-lab 粵語模型用參考 WAV 及 `--anchor-text` 逐字稿作零樣本合成。`text_frontend=False`，停用 JIT、TRT 及 FP16。 |
| `hk-qwen3-tts` | `qwen_tts.Qwen3TTSModel` 自訂聲線，需 `config.json`，可配 LoRA `adapter_config.json`。預設 `--hk-speaker hk_voice_343`，按子句切分，每段最多 45 字，CUDA BF16 及 SDPA。 |
| `qwen3-tts` | Qwen3-TTS Base 的 `generate_voice_clone`，提供參考 WAV 和吻合的逐字稿，CUDA 用 BF16。 |
| `voxcpm2-cuda` | Python `VoxCPM.from_pretrained`（CFG 2.0、10 步），或同目錄各一個模型 GGUF 及 `mmproj*.gguf`。`--llama-bin` 預設 `artifacts/tts-models/llama-cuda/llama-tts.exe`，CUDA 用 `-ngl 99`。 |
| `human-rvc` | `rvc_python` 讀取 `--model-dir` 下的本機 `.pth`／`.onnx`，可用 `--rvc-checkpoint` 指定。預設 `--rvc-pitch 7.0`、`--rvc-formant 0.45`、`--rvc-f0-method rmvpe`、`--rvc-index-rate 0.5`。 |
| `mascot-dsp` | 真人錄音經 Praat-Parselmouth 或 FFmpeg 一次調整。`--mascot-pitch 6.5` 範圍 `[-12,12]`，`--mascot-formant 0.35` 範圍 `[-2,2]`。 |
| `human-ingest` | 直接匯入真人錄音，只作格式及響度處理，保留原聲。仍須通過 `prepare_anchor()`。 |

CosyVoice3 內建指令為 `You are a helpful assistant. 请用广东话表达。<|endofprompt|>`。真人後端只用已獲授權的錄音，預設讀取 `--input-dir` 下的 `<takeId>.wav`，亦可用 `--source-map` 指定錄音編號對應的目錄內相對路徑（JSON）。三個真人後端均須備妥工作內的參考聲或明確指定 `--anchor`。

以下用單一聲線示範。先核對參考聲及同名 UTF-8 逐字稿。多聲線要逐一提供，亦可用 `--anchor-text "female_lively=逐字稿"`。換模型或參考聲請另開工作。

```powershell
$work = 'artifacts/gpu-yue-01'
node server/scripts/voice_pack.js prepare --fixture --out $work --version gpu-yue-01 --model cosy2-yue-r1 --voices female_lively --personalities lively --emotions neutral
$render = 'server/scripts/render_voice_gpu.py'
$plan = @('--work', $work, '--backend', 'cosyvoice2-yue', '--model-dir', 'D:\models\CosyVoice2-Yue', '--anchor', 'female_lively=D:\refs\lively.wav', '--anchor-text-file', 'female_lively=D:\refs\lively.txt')
& $gpu -B $render @plan --dry-run
& $gpu -B $render @plan --anchors-only
& $gpu -B $render @plan --limit 3
& $gpu -B $render @plan
& $gpu -B $render --work $work --audit
```

先用 `--dry-run` 核對計劃，`--anchors-only` 只處理參考聲。聽完 `--limit 3` 的試音才跑整批，再用 `--audit` 核對來源及響度。多語 TTS 如要量度各語段邊界，可從一開始就將 `--split-languages` 加入 `$plan`。

例如要比較真人原聲及離線 RVC，先用上面的 `prepare` 分別建立兩個單聲線工作，改用各自的版本及模型識別碼。以下各試一句，兩個工作共用已授權的原始錄音。

```powershell
$human = @('--input-dir', 'D:\recordings', '--anchor', 'female_lively=D:\refs\lively.wav', '--limit', '1')
& $gpu -B $render --work artifacts/human-01 --backend human-ingest @human
& $gpu -B $render --work artifacts/rvc-01 --backend human-rvc --model-dir D:\models\rvc --rvc-checkpoint D:\models\rvc\voice.pth @human
```

## 粵語 CTC 口型對齊

定稿後以同一個 `$work` 執行。`--device` 可選 `cpu`（預設）、`cuda` 或 `mps`。`--dry-run` 用於預檢，`--limit` 限制試做數量。

```powershell
$align = 'server/scripts/align_visemes.py'
$ctc = @('--work', $work, '--backend', 'ctc', '--model-dir', 'D:\models\w2v2-yue-ctc', '--device', 'cuda', '--min-confidence', '0.65')
& $gpu -B $align @ctc --dry-run
& $gpu -B $align @ctc --limit 3
& $gpu -B $align @ctc
Get-Content "$work\alignment-report.json" -Encoding UTF8
```

- 有 `render-receipts/` 時先核對最終 WAV 的 SHA-256。以本機 `AutoProcessor` 及 `AutoModelForCTC` 處理 16 kHz 聲學輸入。粵語可用 PyCantonese 粵拼，英語及日語另有映射，輸出 `A/I/U/E/O/REST`，每句最多 2,048 個口型。
- 成功會寫入 `takes/<takeId>.segments.json`（`timingSource: "aligned"`）。檔內 `text` 可含人名，與音檔一併保密。對齊失敗或低於信心門檻（預設 0.65）會清除舊對齊標記，播放時改用音量包絡。
- 即使退出碼為 0，仍須逐項查看 `alignment-report.json`（`viseme-align-1`），特別留意模型未載入及詞表缺字。抽查混語及句尾口型後再沿用原有核音和封裝流程。

## RTX 5060 Ti 16GB 開源模型目錄

「固定」指指定流程有版本或摘要依據。「候選」是建議自行備妥的本機權重，統一製作程式不會替你鎖定上游版本。容量為約數，實際顯存另計。逐項核對程式、權重及聲線授權，記錄版本和摘要，在演出機實測粵語聽感、峰值顯存、延遲及長時間穩定性後才採用。

| 用途及入口 | 模型及版本依據 | 格式及容量 | 建議本機位置 |
| --- | --- | --- | --- |
| 即場 `meanvc2-cuda` | `moonbox-dev/MeanVC2-ONNX` 固定 `efb0d9bcca3c96511e7a120d2f0f10d73d479610` | 4 個 ONNX 各有 SHA-256，約 455 MB | `artifacts/meanvc2-pilot` |
| 即場 CPU `llvc` | `KoeAI-LLVC.llvc.onnx`，固定 SHA-256 前綴 `4ae5246f`，衍生 416 樣本圖 `d15a5fc3` | ONNX 原圖及衍生圖 | `artifacts/llvc/` |
| `align_visemes.py --backend ctc` | 候選 `scottykwok/wav2vec2-large-xlsr-cantonese` | wav2vec2 CTC 推理檔約 1.28 GB（不含訓練用的 `optimizer.pt`） | `D:\models\w2v2-yue-ctc` |
| `qwen3-tts` | 候選 `Qwen/Qwen3-TTS-12Hz-1.7B-Base` | BF16，完整下載約 4.54 GB。`qwen-tts` 鎖定較舊的 `transformers` 版本，建議另設獨立 venv，避免與 CTC 環境衝突。 | `D:\models\Qwen3-TTS-1.7B-Base` |
| `hk-qwen3-tts` | 自備香港粵語自訂模型，預設聲線 `hk_voice_343` | BF16，可配 LoRA | `D:\models\HK-Qwen3` |
| `cosyvoice3-yue` | 候選 `FunAudioLLM/Fun-CosyVoice3-0.5B-2512` | BF16，完整下載約 9.75 GB（含完整權重與 BlankEN） | `D:\models\Fun-CosyVoice3-0.5B-2512` |
| [CPU 對照](delivery-lab.md) | `moonbox-dev/Fun-CosyVoice3-0.5B-2512-ONNX` 對照版固定 `a5117fc99f951945b756191b7400727a48ba8392` | ONNX INT8 | `artifacts/cosy3-source` |
| `cosyvoice2-yue` | 候選 `ASLP-lab/Cosyvoice2-Yue-ZoengJyutGaai`（Apache-2.0） | CosyVoice2 權重及 YAML | `D:\models\CosyVoice2-Yue` |
| `voxcpm2-cuda` | 候選 `openbmb/VoxCPM2` | Python 模型目錄 | `D:\models\VoxCPM2` |
| `voxcpm2-cuda` | `ggml-org/VoxCPM2-GGUF` [試音版](expressive-pilot.md)固定 `7ea3060b0878d56dc14325b24daadd18de7a943c` | `VoxCPM2-Q8_0.gguf` 約 1.57 GB 及 `mmproj-VoxCPM2-BF16.gguf` 約 2.01 GB | `D:\models\VoxCPM2-GGUF` |
| 即場 `rvc-cuda`／離線 `human-rvc` | 自備 Streaming RVC v2，即場以 `-Profiles` 固定 SHA-256 | 模組式 `rvc-onnx-v1` 配 HuBERT、RMVPE，或 `rvc-pth-v2` | `D:\models\rvc` |

## 即場粵語變聲與對照

`server/scripts/live_voice.py --engine` 只接受 `llvc`、`meanvc2-cuda`、`rvc-cuda`，啟動器對應 `-VoiceEngine`。`-Inference` 只可用 `auto` 或 `cpu`，兩個 CUDA 引擎須用 `auto`。Blackwell `sm_120` 的 CUDA 探測時限為 90 秒，首次 PTX 即時編譯約 30 秒，命中 NVIDIA ComputeCache 後通常少於 1 秒。

### LLVC 參考聲線

預設 `llvc` 固定使用 `CPUExecutionProvider`。16 kHz 參考圖每塊 416 個樣本，即 26 毫秒。

`server/scripts/live_voice.py` 只用經神經網絡轉換後的訊號調聲。預設的三把聲線共用一個本機 LLVC 參考模型。男女聲試音仍會帶有同一模型的音色。`--profiles` 配置的獨立模型保留各自的升降調設定，不會套用這套參考模型專用等化。

- 內建明亮女聲、溫暖女聲及男聲的音高倍率分別為 0.93、0.89 及 0.61。這是相對神經模型輸出的倍率。處理保留每句原有的音高起伏。
- 低頻按波形相似度對齊再疊加，男聲用較長的片段。聲道共鳴只作部分調整。較高頻的「聲」、「晒」等子音使用同一個模型的未降調輸出，避免變得含糊。這一段也沒有接入原咪聲。
- 啟用前核對模型摘要和串流狀態，再以測試音確認可轉換。推理例外、回傳原聲、無效數值或次序錯誤會結束連線。新一輪接手使用新的串流狀態。現場仍需核實咪高峰硬件的直接監聽已關閉。
- 模型通過檢查後可從同一台電腦讀 `http://127.0.0.1:19982/health`。回覆的 `id` 應為 `onigiri-llvc`，`ready` 為 `true`，`profiles` 只列當次載入的聲線。若啟動時另設連接埠，請改用對應數字。查詢不會佔用變聲連線，也不代表咪高峰及現場擴音已通過測試。

### CUDA 即場引擎

- **`meanvc2-cuda`**（`id: onigiri-meanvc2`）用雙路 CUDA ONNX，每塊 640 個樣本（40 毫秒）。按上表備齊四個固定摘要的模型，預設音色清單為 `artifacts/mc-two-01/anchors.json`（`onigiri-synthetic-timbres-v1`）。`--meanvc-steps` 可選 1 或 2，預設 2，每種步數預熱 6 塊。`/health` 會報 `backstageLatencyWarning: true` 及 `estimatedPaLatencyMs: 230`。每塊時長不能當作咪高峰到 PA 的總延遲。
- **`rvc-cuda`**（`id: onigiri-rvc`）必須用 `-Profiles` 指定本機模型及配套檔的 SHA-256。`rvc-onnx-v1` 用 CUDA ONNX，`rvc-pth-v2` 用 PyTorch CUDA、cuDNN 及 `rvc.load_cuda_synthesizer`。即場預設 `pitchShift=7.0`、`formantShift=0.4`、`f0Method=rmvpe`、`indexRate=0.0`、`blockSize=640`、`crossfadeMs=20`、`extraContextMs=160`。離線 `human-rvc` 有獨立參數，兩者須分開試音。

### 離線比對

已製作的 `artifacts/vc-audition-02/review.html` 可直接在本機開啟。先聽預製參考，再按隨機次序聽舊版與調校版，按粵語咬字、自然程度及角色聲線一致性評分。聽完六組可下載 `vc-ratings.json`。HTML 內每組試聽按 RMS 配平，原始輸出保留在同一資料夾。沒有聽眾評分前，不應將量度數字當成主觀喜好。

在已備妥 `server/scripts/requirements-voice.txt` 所列依賴及已核對參考模型的本機環境，可用以下命令重做。`--compare` 選用上次對照資料夾，程式會核對每句輸入的 SHA-256。首次試音可略去此選項，只產生預製與變聲對照。請選新輸出資料夾。命令不會開咪、播放聲音或下載權重。

```powershell
$vc = ".\artifacts\mc-onnx\Scripts\python.exe"
& $vc -B -m unittest discover -s e2e -p test_live_voice.py
& $vc -B e2e/test_live_voice.py --audition artifacts/voice-pilot-v1 --compare artifacts/vc-audition-01 --out artifacts/vc-audition-03
```

### 本次六句固定稿量度

每把聲線分別以倒數、祝賀和加碼同字稿對照。下表用每句中位數與預製參考的絕對差，再取三句平均。基頻由短時間自相關估算，頻譜重心反映高低頻的分布。兩者都不能代替真人聽辨。

| 量度 | 舊版 | 調校版 |
| --- | ---: | ---: |
| 女聲基頻差 | 19.9 Hz | 6.6 Hz |
| 男聲基頻差 | 43.9 Hz | 18.2 Hz |
| 女聲頻譜重心差 | 676.6 Hz | 150.0 Hz |
| 男聲頻譜重心差 | 608.1 Hz | 42.3 Hz |

調校後六句的 RMS 相對上一版最多相差 0.20 dB。這次單執行緒共量度 532 幀，模型每幀 832 個樣本，即 52 毫秒。每句處理耗時 P95 介乎 13.66 至 19.37 毫秒，最慢一幀約 25.72 毫秒。另有約 14 至 17 毫秒的調聲歷史窗口。這些數字只供這部電腦在本次離線測試時參考。現場延遲還包括咪高峰、收集輸入、瀏覽器緩衝、輸出裝置及場地混音。正式活動前應用實際主持試讀三句及測試字音相近的名字，另行量度由開口到喇叭出聲的延遲。

## 測試

`node --test --test-concurrency=1 server/ttsService.test.js server/audioPacks.test.js server/voiceProduction.test.js` 在隔離臨時目錄運行。`server/testing/buildFixturePack.js` 的 1.728 秒測試音只供控制流程測試，不是人聲。測試音庫有專用記號，正式匯入和匯出均會拒絕。
