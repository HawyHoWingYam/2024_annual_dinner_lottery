# 本機 CPU 粵語整句試音

這個工具只會產生供試聽的原始候選音檔。每句獨立生成，不接駁演出服務、讀取活動名單、修改聲庫或啟用咪高峰。開始前請預留空閒時段，避免和直播、投影或綵排同時佔用 CPU。

## 先預覽

在專案根目錄用 PowerShell 執行。預覽建議沿用專案的 Python 3.12，另需 Node.js 22 或以上，毋須 Python 額外套件、模型或網絡。預覽只列出計劃，指定參考檔時也會核對其來源。

```powershell
python -B server/scripts/expressive_pilot.py --dry-run
```

工具只從 `server/speechPlan.js` 的 `SOUNDBOARD_PRESETS` 讀取固定對白。預設生成下表前三句，每句各試 `female_lively` 和 `male_host`，合共六條。角色代號用於試音分組，聲線由提示及模型生成。同一代號的不同候選也可能聽起來像不同的人。

| `--scene` | 對白 |
| --- | --- |
| `countdown` | 大家準備好未？三、二、一，開獎！ |
| `congrats` | 恭喜晒！掌聲鼓勵一下各位得獎同事！ |
| `bonus_hype` | 嘩！多謝特別加碼！全場掌聲同歡呼聲喺邊度呀？ |
| `claim_remind` | 請得獎嘅同事上台領獎，同我哋一齊影張靚相留念啦！ |
| `void_redraw` | 哎呀，得獎同事暫時唔喺現場？機會留俾下一位好運同事，準備補抽！ |

## 準備本機資產

請自行備妥以下三個檔案及同版本執行庫。工具不會下載檔案。每次開始生成前會核對兩個 GGUF 的大小及 SHA-256，同一批次只核對一次。若不符，先核對來源與版本。

| `artifacts/expressive-cpu/` 下的檔案 | 大小（bytes） | SHA-256 |
| --- | ---: | --- |
| `VoxCPM2-Q8_0.gguf` | 1565764064 | `b09cd3afab454f23922632fd474aa0d5d667e128e8bf36e81e77ec7e71fac64b` |
| `mmproj-VoxCPM2-BF16.gguf` | 2007741504 | `2d0be367461d11e12a8544487491936a8f1d61d70d5313bb25dd50a4693be2ee` |

- 模型版本見 [ggml-org/VoxCPM2-GGUF 固定修訂](https://huggingface.co/ggml-org/VoxCPM2-GGUF/tree/7ea3060b0878d56dc14325b24daadd18de7a943c)。
- 執行檔放在 `bin/llama-tts.exe`，同層放所需 DLL。採用 [llama.cpp b13171](https://github.com/ggml-org/llama.cpp/releases/tag/b13171) Windows CPU x64。原始壓縮檔 `llama-b13171-bin-win-cpu-x64.zip` 的 SHA-256 為 `5d91f747a77f5418ba825ec7f6b7a51c31fdbada720a51ad6ba3c3982525fbef`。解壓前可用 `Get-FileHash -Algorithm SHA256` 核對。工具另行記錄實際執行檔的雜湊值，壓縮檔需自行核對。
- [b13171 的 VoxCPM2 說明](https://github.com/ggml-org/llama.cpp/blob/b13171/docs/multimodal/tts.md#voxcpm2) 列出括號提示、參考聲及短句重複等限制。原始輸出保留原有取樣率及音量。

## 先試一條，再擴大批次

先聽無參考版本。下列命令依次示範單一女聲倒數、兩條男聲恭賀，以及全組兩個種子。每條會順序啟動獨立程序。

```powershell
python -B server/scripts/expressive_pilot.py --voice female_lively --scene countdown --seed 42
python -B server/scripts/expressive_pilot.py --voice male_host --scene congrats --seed 42 --seed 43 --threads 4
python -B server/scripts/expressive_pilot.py --seed 42 --seed 43
```

- `--threads` 可選 3 或 4，預設 3。兩個執行緒參數 `-t`、`-tb` 會用相同數字。程式固定傳入 `--offline -ngl 0 --no-mmproj-offload`。
- `--seed` 預設 42，範圍 0 至 2147483647，可重複指定，相同值只處理一次。遇上漏字、重複或讀出提示語時，可另選種子試聽。
- `--max-tokens` 控制 `-n`，預設 96，可選 4 至 256。過小可能截斷結尾。`--timeout` 是每次生成的秒數上限，預設 1800，範圍 1 至 86400。
- `--out` 預設 `artifacts/expressive-pilot`。可另選 `artifacts/` 下的獨立目錄，請避開 `expressive-cpu/` 及其他工具的資料夾。

### 手動調整導演語

使用 `--instruction` 時必須指定角色。它會整段取代預設導演語，請寫明語言、聲線及情緒。只接受一行、最多 100 個字元，可加一對外括號。工具會把 `(導演語)固定對白` 以無 BOM 的 UTF-8 寫入 `prompt.txt`，再用 `-f` 傳入。請勿填入姓名、私人資料或額外台詞。

```powershell
python -B server/scripts/expressive_pilot.py --voice female_lively --scene bonus_hype --seed 43 --instruction '香港粵語，明亮女聲，笑住多謝，尾句邀請全場回應'
```

### 可選用同角色合成參考聲

先試聽並選好一條由本工具成功生成、沒有使用參考聲的原始錄音。把下方的 `TAKE_ID` 換成該次輸出的 `take` 值。只在明確指定 `--anchor` 時傳入 `--tts-speaker-file`。

```powershell
$anchor = 'artifacts/expressive-pilot/TAKE_ID/raw.wav'
python -B server/scripts/expressive_pilot.py --voice female_lively --scene congrats --seed 43 --anchor $anchor
```

工具先核對 `run.json`、角色、對白、提示及生成狀態，再核對 WAV 雜湊值和格式。只接受同角色的完整原檔，不接受再次引用已用參考聲生成的候選。請勿放入真人錄音、活動素材或外來紀錄。來源核對依靠本機檔案，請只使用自己建立和保管的目錄。

### 合照和補抽

歡迎詞含有粵日語切換，沿用原來的分語言製作流程。新增兩段純粵語稿分別練習邀請和轉折。合照一句在「領獎」後留位，邀請同事企近啲。補抽一句先問、稍停，再由「機會」開始振奮。只播對白，不會作廢或補抽。

可以重複 `--scene` 一次生成同一把聲的兩段。真正生成時必須提供同聲線、來自前三段試音的無引用合成 `--anchor`。預覽稿件可單獨加 `--dry-run`。用下例時把 `FEMALE_TAKE` 和 `MALE_TAKE` 改成已檢聽的原始錄音目錄。兩把聲的參考檔不可互換。

```powershell
$pilot = "server/scripts/expressive_pilot.py"
$scenes = @("--scene", "claim_remind", "--scene", "void_redraw", "--max-tokens", "128")
python -B -X utf8 $pilot @scenes --voice female_lively --anchor artifacts/expressive-pilot/FEMALE_TAKE/raw.wav --seed 76
python -B -X utf8 $pilot @scenes --voice male_host --anchor artifacts/expressive-pilot/MALE_TAKE/raw.wav --seed 42
```

逐句對照台詞，注意「得獎嘅」「暫時唔喺」有沒有吞字。若錄音缺字、失去粵語字調或太快，先另試種子或導演語再加入[比較頁](expressive-comparison.md)。試演版本仍待真人核音。

## 續跑及檢查

每條嘗試都有獨立目錄 `artifacts/expressive-pilot/<take>/`。工具保留 `prompt.txt`、`cli.log`、`run.json` 和已產生的 `raw.wav`。終端每行輸出一筆 JSON。以下命令只列出成功紀錄，試聽前請自行調低播放音量。

```powershell
Get-ChildItem -Path 'artifacts/expressive-pilot/*/run.json' | ForEach-Object {
    $run = Get-Content -LiteralPath $_.FullName -Encoding UTF8 -Raw | ConvertFrom-Json
    if ($run.status -eq 'ok') {
        [pscustomobject]@{
            take = $_.Directory.Name
            role = $run.voiceId
            scene = $run.scene
            seed = $run.seed
            seconds = $run.durationSec
            elapsed = $run.elapsedSec
        }
    }
}
```

- `run.json` 記錄對白、導演語、參數、模型及執行檔雜湊值、參考聲雜湊值、開始時間、`elapsedSec`、`returnCode` 和狀態。成功時另有 `durationSec`、`sampleRate`、`codec` 和原始 WAV 的 `sha256`。異常結束可能缺少 WAV、秒數或程序退出碼。
- 重跑相同命令，完整且參數相符的成功紀錄會顯示 `reused`。如需獨立重做一批，可改用新的 `--out`。如要比較不同演繹，請改變 `--seed` 或 `--instruction`。
- `failed`、`timeout`、`interrupted`、未完成的 `running`、缺檔或校驗失敗都會保留原目錄。待上一次程序已停止後重跑，工具會另開新目錄。某條失敗時仍會繼續餘下批次。整批完成回傳 0，執行或校驗失敗回傳 1，參數錯誤回傳 2，手動中止回傳 130。
- `ok` 只表示程序成功及 WAV 結構可讀。等音量比較、粵語咬字、數拍、說話自然度、角色一致性和完整收尾仍需另行試聽。請保留原檔，在另一目錄製作比較版本。

另一條[指定角色音色的 CPU 轉換試驗](meanvc-trial.md)只接受本工具核實的無參考樣本。2026-12-14 在 Intel i7-1355U、16 GB 綵排機上最快的試驗組合，每 40 ms 輸入仍需約 60 至 69 ms 處理。

## 2026-12-18 更新（19d4f76）

[整句試音工具](../server/scripts/expressive_pilot.py) 組合指令時會先取模型、投影器和參考聲檔的相對路徑。若檔案與工作目錄分屬不同磁碟機，`os.path.relpath()` 拋出 `ValueError` 時便改用解析後的絕對路徑（`b3cdfc5`）。原有的資產及來源核對照常執行。

即時主持已可用 `.\start-show.ps1 -VoiceEngine meanvc2-cuda -Inference auto`。CPU 負責內容編碼，CUDA 跑流模型和聲碼器。RTX 5060 Ti 閒置時，兩步（`steps=2`）的合成訊號引擎處理時間 P95 為 14.83 ms。詳見[角色音色試驗](meanvc-trial.md#rtx-5060-ti-16gb-混合運算)和[聲音製作](voice-production.md)。

## 隔離測試

```powershell
python -B -m unittest discover -s e2e -p 'expressive_pilot_test.py' -v
```

測試使用臨時目錄、微型假模型檔及 Python 模擬的 CLI，會檢查固定文本、離線參數、UTF-8、兩種 WAV 編碼、失敗續跑及參考聲限制。不能據此推斷真實推理速度、音質或演出表現。
