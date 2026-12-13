# 飯糰主持的粵語製作與核音

所有命令在專案根目錄的 PowerShell 執行。使用 Node.js 22 或以上，另備一個只供製作使用的 Python 3.11 環境。現場播放已匯入的 WAV 或 MP3 只需現有伺服器。語音製作不會啟動咪高峰、動捕或即時變聲。

## 先比較同一句

如已取得 `artifacts/voice-pilot-v1/review.html`，直接用 Edge 開啟。每次會打亂男女聲六組、每組 A/B 次序。請在同一耳機音量下，逐項評 1 至 5 分。5 分最好。量度的響度可控制音量偏差，情緒是否自然由聽眾判斷。

- **咬字同粵語聲調**　留意「準備好未」、「恭喜晒」有沒有讀錯，單字本身的粵語聲調可否聽清楚。
- **抑揚頓挫同停頓**　提問後有沒有等回應，三二一是否逐拍加強，最後一字有沒有被切走。
- **感情自然度**　掌聲邀請、驚喜同祝賀有沒有分別，有沒有過分叫喊、誇張拉音或拼接痕跡。

每句播畢才開放評分。六組完成後按「揭曉並儲存評分」，下載 `pilot-ratings.json`。每個檔案只代表當次聆聽，保留不同聽眾的獨立檔案。按同一句、同性別比較三個分數，先剔除讀錯及切尾的版本，再看語氣與感情有沒有穩定改善。沒有評分時不能聲稱新版更自然。試聽頁不會將評分傳出，也不會啟用音庫。

如要重做這六組，先確認本機有 `female_lively`、`male_host` 各自的 `countdown`、`congrats`、`bonus_hype` 原版快取。所有輸出選新路徑。以下 Python 依賴供本機混音使用，只需安裝一次。

```powershell
python -m venv artifacts/voice-env
$py = ".\artifacts\voice-env\Scripts\python.exe"
& $py -m pip install numpy scipy soundfile==0.13.1 pyloudnorm==0.1.1 future==1.0.0
$cache = "server/data/audio_cache"
$work = "artifacts/voice-pilot-02"
node server/scripts/pilot_edge.js --cache $cache --out $work --publicEdge
& $py server/scripts/pilot_mix.py --work $work
node server/scripts/voice_pack.js review --work $work
```

`--publicEdge` 代表同意用現有 `node-edge-tts` 連線合成三句固定公開預設稿。男女聲用同一套字句。原版只取本機檔案。節拍版分句調整速度、音高、音量與停頓，再在本機校正響度。`metrics.json` 有每句毫秒、綜合 LUFS、4 倍取樣估算峰值及 SHA-256。目標為 −23 LUFS，同組配對峰值預留至少 1.5 dB。網上服務可用性及輸出會變動，請保存已核實的成品。需要自行核對所用服務、聲線及錄音的活動使用權。

## 在 Intel 主機預製公開對白

試跑可以用 `--fixture` 代替 `--data server/data`。這樣只會用虛構名字、長獎品及混語範例。先用 `--dryRun` 查看數量。`--publicEdge` 才會連線。正式製作前確認資料夾中 `prizes.csv` 及適用的 `awards.csv` 與演出版本一致。製作工具不讀參加者清單。

```powershell
$work = "artifacts/role-hk-01"
$cache = "server/data/audio_cache"
node server/scripts/voice_pack.js prepare --edge-beats --data server/data --cache $cache --version role-hk-01 --out $work --voices female_lively,male_host --personalities lively,warm --emotions neutral,happy
node server/scripts/edge_beats.js --work $work --dryRun
node server/scripts/edge_beats.js --work $work --publicEdge
& $py server/scripts/pilot_mix.py --work $work --pack
```

- 節拍版會在 `server/edgeScripts.js` 的固定公開句中選擇。開場分粵、日、粵三段。抽獎、補抽、祝賀及頒獎開場用通用短句，獎品及獎項全名保留在畫面。**CSV 文字、姓名、部門、讀音修正、管理台自訂文字都不交給網上引擎。** 需要讀出完整獎品名，可使用下面的本機模型流程。
- 重複的公開句、分句及讀名會共用成品。若連線中斷，可再次執行同一個 `edge_beats.js` 命令，已取得的有效節拍可沿用。混音完成後，`takes` 存有 PCM 16-bit WAV 和實際語段邊界。`metrics.json` 只涵蓋本次混音的公開句。
- `missingLocalNames` 是缺少的讀名數量。只會依聲線及修正後的完整讀法，從本機舊快取找相符 MP3。缺失時使用經授權的本機成品補上。姓名未齊時不會封裝。音庫版本、聲線及讀音有變，都要再核對。
- `--fixture` 節拍工作可加 `node server/scripts/voice_pack.js review --work $work --public-preview`，單獨製作只包含公開句的離線 HTML。這個頁面只供比較，不可核准讀名。
- 舊的 `prebake_tts.js` 仍可查快取和合成內建預設句。遇到需要網上合成的名單或動態稿件會返回缺句，請用本機工作流程補齊。

## 本機 AI 原創聲線與長稿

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

## 聲線、性格、情緒與讀名

| 選項 | 識別碼 |
| --- | --- |
| 聲線 | `female_lively`、`female_warm`、`male_host` |
| 性格 | `lively`、`playful`、`warm`、`calm`、`formal` |
| 情緒 | `neutral`、`happy`、`excited`、`surprised`、`tense`、`touched`、`playful` |

逗號分隔的選項會製作所有交叉組合。缺少指定組合時會停下來提示，避免播到另一個性格或聲線。每把聲線只需一套清楚平穩的讀名。讀名前後的對白及表情可另選情緒。`awards.csv` 可加 `winner_id` 及 `pronunciation`。前者是在同一頒獎部分內穩定而唯一的識別碼，同名同部門時必須填。後者只寫姓名的讀法替代字，部門照舊。畫面保留 `name` 原文。調序可沿用原錄音，改名、改部門或改讀音會令舊對應失效。

## 核音、封裝及回退

`jobs.json` 列出每個 `takeId` 對應的台詞和角色。缺檔時放入 `takes/<takeId>.wav` 或 `takes/<takeId>.mp3`，每句只能有一種。單檔上限 16 MiB、120 秒。WAV 支援單聲或雙聲道 PCM 16-bit。可選的 `takes/<takeId>.segments.json` 包含音檔 `sha256`、`timingSource`（`aligned` 或 `measured`）及 `segments`。每段為 `lang`（`yue`、`en` 或 `ja`）、`text`、`startMs`、`endMs`，次序及文字須對稿，時間不可重疊。缺時間軸時清楚標為 `estimated`。

```powershell
node server/scripts/voice_pack.js review --work $work
```

用 Edge 開啟工作資料夾的 `review.html`，選取同一個 `takes` 資料夾。檔案只在瀏覽器本機讀取。逐句播畢後核對聲線、讀音、語氣、長度、口型邊界及尾音，再按確認。下載 `approved.json`，可在新試聽頁載入繼續。改檔或改時間軸後，用 `review --work $work --out "$work/review-02.html"` 重新建立頁面。已變動的錄音不能沿用舊核准。核准摘要防範意外錯配，不具身分簽署功能。只接收可信任製作者交付的音庫。

下例使用正式 `--data` 工作。排練時所有步驟一致使用 `--fixture` 及獨立測試快取，切勿寫入演出資料夾。

```powershell
$pack = "artifacts/delivery-01"
$cache = "server/data/audio_cache"
node server/scripts/voice_pack.js build --work $work --review "$HOME/Downloads/approved.json" --data server/data --out $pack
node server/scripts/voice_pack.js install --pack $pack --data server/data --cache $cache
node server/scripts/voice_pack.js verify --data server/data --cache $cache
node server/scripts/voice_pack.js status --cache $cache
node server/scripts/voice_pack.js export --data server/data --cache $cache --out artifacts/backup-01
```

只搬運 `manifest.json` 及 `audio` 的完整封裝。工作資料夾、試聽頁、讀音、稿件及封裝都可能含個人資料，請在受控本機保存，勿公開或提交 Git。匯入在新目錄檢查檔名、摘要、語音容器、長度、台詞、角色、讀音及核准，完成才原子切換。現有版本不會被覆寫。`verify` 會重讀全部音檔，請在演出前離線執行。管理台平時只讀已建立的摘要。開始播放前仍會核對所選檔案摘要。

結束正在進行的抽獎、頒獎及咪高峰互動後，再查管理台版本、缺句及角色組合。需要回退時執行 `node server/scripts/voice_pack.js rollback --data server/data --cache $cache`。上一版如與現行名單或讀音不符，回退會中止。保留已核音及對應當晚名單的版本。

### 只播音的 Edge 備援

用 `prepare --edge --cache $cache --data server/data --out artifacts/edge-01 --version edge-01` 另建本機 Edge 備援。只查聲線及正確文字雜湊對應的 MP3。舊的 `award_winner_*` 順序檔、全域覆蓋或其他名字不能補缺。重新核音、`build` 後，另在 `install`、`verify`、`export` 或 `rollback` 加上 `--edge`。正式切換前確認備援版本及讀名覆蓋完整。角色音庫和備援是兩個獨立指標，只有手動選中的已核音 Edge 可供這個模式使用。普通模式在從未啟用角色庫時保留舊本機快取相容性，這些舊快取沒有核音保證。

## 測試

`node --test server/ttsService.test.js server/audioPacks.test.js` 在隔離臨時目錄運行。`server/testing/buildFixturePack.js` 的 1.728 秒測試音只供控制流程測試，不是人聲。測試音庫有專用記號，正式匯入和匯出均會拒絕。
