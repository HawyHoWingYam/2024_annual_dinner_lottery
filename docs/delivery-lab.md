# 22 組粵語同稿比較

要聽句子有沒有抑揚頓挫，先在 Edge 或 Chrome 開 `artifacts/delivery-lab-02/index.html`，戴耳機，別急着睇稿。每組的兩個版本會隨機排列。按 A、B 或「連聽 A → B」，Esc 停止。兩段完整播畢才可以看稿及揭曉。換題會停播，重開頁面重新開始。所有錄音已內嵌，本頁不收票、不寫筆記、沒有外部連線，不能核准聲庫。需要五人評分的話，應先完成[匿名盲聽](listening.md)，再給聽眾看本頁。

## 先用耳朵檢查

每項有一組女聲和一組男聲。頭三項比較兩個不同的 AI 合成器。其餘八項比較原有版本和全句演繹。後五項會在[自動主持試演](automatic-host.md)按流程播放。試音全部由 AI 產生，沒有真人聲音或活動名單。

| 稿件 | 聽甚麼 |
| --- | --- |
| 倒數開獎 | 「好未」是否有提問的期待感。三、二、一能否逐拍跟上。「開獎」要兩個字都清楚。 |
| 祝賀 | 「恭喜晒」有沒有真心的笑意。試聽「掌聲鼓勵一下」連讀會否含糊。 |
| 特別加碼 | 「嘩」要有驚喜，喊到「歡呼聲」後稍留空間，尾句讓觀眾有機會接話。 |
| 粵日開場 | 「晚上好」的字調及轉語言後再接粵語是否順暢。中段保留相同日語和間隔，只替換頭尾兩段粵語。 |
| 英文長獎名 | 核對「接下來」「頒獎」及兩個英文名稱，留意讀成普通話、漏音、錯重音或吞尾。 |
| 虛構部門及姓名 | 先不看稿，寫下部門及兩個「可」字。正式讀名要清晰平穩，前後對白可以較有感情。 |
| 自動開獎 | 「開獎喇」和「邊位咁好彩呢」之間有沒有換氣，台下是否想答？ |
| 多人祝賀 | 恭喜各位後能否帶領觀眾拍掌？ |
| 單人祝賀 | 「份禮物係你㗎喇」聽起來是否直接跟得獎者說？ |
| 自動補抽 | 聽得出多一次機會的期待嗎？留意「補抽」的字音。 |
| 頒獎開場 | 能否聽清楚「頒獎環節」？由「同事」過渡到邀請鼓掌有沒有層次？ |

每對以 24 kHz 單聲道 PCM16 配平至 −23 LUFS，有需要時一對一同調低。量化後再量，容許與目標相差 0.1 LU，四倍超取樣估計真峰值不超過 −1.5 dBTP。比較波形、時間和響度只能幫助找出要聽的位置，不能判斷字調和感情。

## 本機版本與初聽筆記

**AI 全句示範繼續用 [VoxCPM2](https://huggingface.co/openbmb/VoxCPM2)。** 倒數、祝賀、加碼採用[六句固定批次](demo-whole.md)的原檔，連合照和補抽，兩把聲一共有十段全句。只有示範聲庫的「元氣 × 興奮」會使用這批演繹。現場即時變聲另用 LLVC。本頁沒有換掉任何已啟用的聲卡。

比較用的 [CosyVoice 3](https://huggingface.co/FunAudioLLM/Fun-CosyVoice3-0.5B-2512) 用同角色另一句合成音作參考。各做三輪六句，分別用逐句語氣指令、跟隨參考、廣東話指令配合模型用讀法。指定指令時參照[官方範例](https://github.com/QwenAudio/CosyVoice/blob/main/example.py)及 [frontend_instruct2](https://github.com/QwenAudio/CosyVoice/blob/main/cosyvoice/cli/frontend.py)，保留聲音給聲學模型，語言模型只收指令與目標稿。這是社群 INT8 版本的本機對照，結果受模型轉換、取樣、文本和合成參考影響。

- 指令版的「二、一」「嘩」及「鼓勵」有字音或連讀問題。跟隨參考時更曾在句尾多讀一段，未採用。頁內保留第三輪 `hk` 供診斷。男女聲倒數同樣只有 2.76 秒，「二、一」連得急，「開獎」尾字不清。祝賀各 3.56 秒，字音較清楚。加碼各 5.24 秒，「嘩」和結尾提問仍然偏平。這一輪每句在兩把聲的時長相同。沒有把任何一輪升為現場版本。
- 開場及頒獎用兩組 seed 試讀，再對其中三段改合成器讀法。女聲的「晚上好」試用「晚尚好」，男女的「頒獎」試用「班獎」。參考[粵語審音配詞字庫](https://humanum.arts.cuhk.edu.hk/Lexis/lexi-can/pho-rel.php?s1=s&s2=oeng)及[粵典「頒獎」](https://words.hk/zidin/%E9%A0%92%E7%8D%8E)。調整後「頒」較接近「班」音，女聲「接下來」仍帶普通話感，英文銜接仍需核對。這兩個試音提示只供合成器使用，畫面、原稿、參照聲和部門姓名不變。
- 虛構長部門較清楚的一輪仍偏用力。正式姓名保留獨立穩定版本，按[逐句核音](voice-production.md)處理。

以上是試音時的觀察，沒有真人票數。相關音檔均標記為 `synthetic-unreviewed`，供試聽和找錯音。不要把這一頁當成可直接安裝的音庫。

## 重製方式

每次另選新的輸出目錄。只使用受控本機原件，保留授權說明及檔案來源。工具不會自動取得模型、連到活動服務或觸碰正式音庫。CPU 合成較耗時，請與現場變聲、效能測試及綵排分開。

### 比較兩個合成器

這 22 組歷史試音中，倒數、祝賀和加碼共六組比較 CPU VoxCPM2 與 ONNX CosyVoice 3。其餘十六組比較原版和全句演繹。RTX 5060 Ti 離線製作另見[GPU 離線批量製作](voice-production.md#gpu-離線批量製作)，可用 `voice_pack.js` 配合 `render_voice_gpu.py` 製作 CC0 香港粵語 `hk-qwen3-tts` 聲庫。

現用 Python 3.12。即場變聲和本節 `cosy_pilot.py` 使用 `artifacts\mc-onnx` 的 ONNX Runtime，試製另需 NumPy、SoundFile 和 `tokenizers==0.21.4`。音訊工具和 PyTorch GPU 合成另用 `artifacts\voice-gpu-py312`，Qwen 後端獨立用 `artifacts\qwen-tts-py312`。切勿把 PyTorch 裝進 `mc-onnx`。另備 `artifacts/demo-whole-v1/` 及[指定的社群 ONNX 版本](https://huggingface.co/moonbox-dev/Fun-CosyVoice3-0.5B-2512-ONNX/tree/a5117fc99f951945b756191b7400727a48ba8392/int8)。模型和對應推理程式不隨專案或試演 ZIP 提供。請先核對來源、程式碼和演出使用條件。

~~~powershell
$mc = "artifacts/mc-onnx/Scripts/python.exe"
$repo = "moonbox-dev/Fun-CosyVoice3-0.5B-2512-ONNX"
$rev = "a5117fc99f951945b756191b7400727a48ba8392"
hf download $repo --revision $rev --include "int8/*" --local-dir artifacts/cosy3-source
& $mc -B -m pip install --only-binary=:all: --target artifacts/cosy3-deps --no-deps tokenizers==0.21.4
~~~

以上兩個下載步驟只在準備素材時使用，需已有 `hf` 指令及網絡。把下載中 `int8/` 下對應 [FILES](../server/scripts/cosy_pilot.py) 的 16 個檔案複製到一個全新的 `artifacts/cosy3-int8/`，合計約 2.24 GB。執行前會逐檔驗 SHA-256，包括 `pipeline.py`。`--dry-run` 只核對合成示範及組合，不載入模型。

~~~powershell
& $mc -B -X utf8 server/scripts/cosy_pilot.py --style hk --seed 76 --out artifacts/cosy3-demo-03 --dry-run
& $mc -B -u -X utf8 server/scripts/cosy_pilot.py --style hk --seed 76 --out artifacts/cosy3-demo-03
~~~

若只重試某句，另加 `--voice female_lively --scene countdown` 等選項並換新目錄。參照用同聲線另一條稿，避免直接把要比較的原句交給模型。每句的實際讀法、版本、seed、參考摘要、輸出摘要及秒數在 `manifest.json`。第一輪用 `--style directed --seed 42`，第二輪用 `--style reference --seed 12`。

### 另做混語和長句

先備妥[本機全句工具與指定合成參考](expressive-pilot.md)、[混音依賴](expressive-comparison.md)及示範版 `demo-speech-v1`、`demo-backup-v1`。原件識別碼見 [expressive_challenge.py](../server/scripts/expressive_challenge.py)。每個任務先獨立試，方便只重做讀錯的一句。兩個開場的日語區間在整句配平之前保留原始樣本。

~~~powershell
$tool = "server/scripts/expressive_challenge.py"
python -B -X utf8 -u $tool --voice female_lively --scene welcome --threads 4 --out artifacts/expressive-challenge-13 --seed 76 --respell
python -B -X utf8 -u $tool --voice female_lively --scene award --threads 4 --out artifacts/expressive-challenge-14 --seed 76 --respell
python -B -X utf8 -u $tool --voice female_lively --scene department --threads 4 --out artifacts/expressive-challenge-09 --seed 76
python -B -X utf8 -u $tool --voice male_host --scene welcome --threads 4 --out artifacts/expressive-challenge-10 --seed 76
python -B -X utf8 -u $tool --voice male_host --scene award --threads 4 --out artifacts/expressive-challenge-15 --seed 76 --respell
python -B -X utf8 -u $tool --voice male_host --scene department --threads 4 --out artifacts/expressive-challenge-12 --seed 76
~~~

### 建立比較頁

同一個聲線及稿件可有不同批次，命令列最後列出的版本優先。`--cosy` 和 `--challenge` 各需要六組，`--automatic` 需要十組。可以只選其中一類另建新頁。綵排室完整版要齊 22 組。舊版十二組可用下文首兩類資料另存，保留原來的 `delivery-lab-01`。

### 新增開獎和頒獎流程的五句

沿用上文的離線合成環境，分別生成男女聲。開獎、單人及多人祝賀、補抽和頒獎開場以固定公開稿和兩把合成參考聲生成。這批語音不包含參加者、獎名或咪高峰錄音。

~~~powershell
foreach ($part in 'open','multi','single','redraw','cover') {
  $opts = @('--scene', "auto_$part", '--out', "artifacts/expressive-challenge-run-$part-01")
  if ($part -eq 'cover') { $opts += '--respell' }
  python -B -X utf8 -u server/scripts/expressive_challenge.py --threads 4 --seed 76 @opts
  if ($LASTEXITCODE -ne 0) { throw "Failed $part" }
}

# 重做覆聽時需要修正的句子
foreach ($part in 'multi','single') {
  python -B -X utf8 -u server/scripts/expressive_challenge.py --threads 4 --seed 12 --scene "auto_$part" --voice male_host --out "artifacts/expressive-challenge-run-$part-m-04"
  if ($LASTEXITCODE -ne 0) { throw "Failed $part" }
}
python -B -X utf8 -u server/scripts/expressive_challenge.py --threads 4 --seed 31 --scene auto_cover --respell --out artifacts/expressive-challenge-run-cover-05
~~~

本批女男聲開獎和補抽、女聲單人及多人祝賀用 seed 76，男聲兩段祝賀用 seed 12。頒獎開場兩把聲用 seed 31 和固定的「班獎」讀法。合成參考保持相同。前幾輪出現「恭」聲調偏差、「環節」收音不清或第一字後停頓太長。選擇時先核對咬字，再比較提問、鼓掌和祝賀的節奏。這些屬 AI 覆聽筆記，沒有計入真人票。

~~~powershell
python -B -X utf8 -u server/scripts/delivery_lab.py --out artifacts/delivery-lab-02 --cosy artifacts/cosy3-demo-03 --challenge `
  artifacts/expressive-challenge-13 `
  artifacts/expressive-challenge-14 `
  artifacts/expressive-challenge-09 `
  artifacts/expressive-challenge-10 `
  artifacts/expressive-challenge-15 `
  artifacts/expressive-challenge-12 `
  --automatic artifacts/expressive-challenge-run-open-01 `
  artifacts/expressive-challenge-run-multi-01 `
  artifacts/expressive-challenge-run-single-01 `
  artifacts/expressive-challenge-run-redraw-01 `
  artifacts/expressive-challenge-run-multi-m-04 `
  artifacts/expressive-challenge-run-single-m-04 `
  artifacts/expressive-challenge-run-cover-05
python -B -X utf8 -u e2e/delivery_lab_browser.py --source artifacts/delivery-lab-02 --out artifacts/delivery-lab-check-02
~~~

`index.html` 可單獨使用。`metrics.json` 保留來源批次、配對、響度、時長、音檔及頁面摘要。瀏覽器測試核對三種畫面寬度、44 段正常速度播放、五次中斷、連播空檔取消、睇稿和揭曉門檻及重開清空。毋須開咪、評分或匯出。完整素材留在本機。
