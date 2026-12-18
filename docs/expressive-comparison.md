# 全句粵語與節奏版試音比較

把同一把設定聲線、同一段公開稿的原版、節奏版及一至四個全句版本放在一起，先盲聽，再看版本。適合製作人快速挑選要進一步覆聽的演繹。試聽筆記與[五人盲聽評審](listening.md)及[音庫核准](voice-production.md)分開，不能匯入作正式票或啟用音庫。

## 最快開始

在專案根目錄開啟 PowerShell。沿用 [offline_audio_utils.py](../server/scripts/offline_audio_utils.py) 的 Python 3.12、NumPy、SciPy、SoundFile、pyloudnorm 環境。本機已有 `artifacts/voice-tools/` 時工具會自動使用。製作需要 Node.js 讀取選定的公開稿，不用開伺服器、咪高峰、攝影機或 AI 模型。所有檔案都留在本機，不會安裝套件或下載素材。

先從[全句試音成功紀錄](expressive-pilot.md)取得一個或多個 `take` 目錄名，以真正名稱取代例中的 `TAKE_ID`。一條全句試音已可建立三版本對照。

```powershell
$tool = "server/scripts/expressive_compare.py"
$one = "artifacts/expressive-pilot/TAKE_ID/raw.wav"
$out = "artifacts/expressive-compare-01"

python -B -X utf8 $tool --take "全句 42=$one" --out $out
if ($LASTEXITCODE -ne 0) { throw "未能建立比較頁，請查看上方提示" }
python -B -X utf8 $tool --verify $out
```

核對成功後，用 Edge 或 Chromium 直接開啟 `artifacts/expressive-compare-01/review.html`。頁面已內嵌配平後的 WAV，毋須在瀏覽器重新揀選資料夾。請保留同目錄的 `metrics.json` 以便日後重驗。

多個版本可重複指定 `--take`。程式依照 `run.json` 的聲線和場景分組，標籤由你決定。同組標籤不可重複，建議註明種子或導演語差異。每次選一個新輸出目錄。

```powershell
$two = "artifacts/expressive-pilot/SECOND_TAKE_ID/raw.wav"
$three = "artifacts/expressive-pilot/ANOTHER_TAKE_ID/raw.wav"
python -B -X utf8 $tool --take "全句 42=$one" --take "全句 43=$two" --take "另一聲線=$three" --out artifacts/expressive-compare-02
```

`--take` 預設從 `artifacts/voice-pilot-v1` 取同一組的 `matched` 原版和 `takes` 節奏版。可加 `--pilot artifacts/其他公開節奏試音目錄`，目錄須保留兩把聲共六組的 `jobs.json`、`metrics.json`。工具會核對全句錄音的完成狀態、提示稿、模型版本紀錄、錄音摘要及同組兩個比較檔的 SHA-256。參考聲版本會記錄 `anchorSha256`。這些資料能找出錯檔，無法判斷實際咬字、聲線一致性或權利歸屬。

## 新增合照和補抽

`--take` 可同時指定五句各兩把聲，最多十組。前三句繼續與原版及節奏版對照。`claim_remind` 和 `void_redraw` 沒有同稿原版，另取 `demo-speech-v1` 中同一聲線、同一「元氣」性格的「自然」和「興奮」兩個節奏版。頁面揭曉時會標明兩種情緒。這兩句會核對固定示範音庫的 SHA-256、稿件、聲線、用途、音檔及全句參考來源，不接受 `--pilot` 替換這些示範檔。自備清單仍只支援原有三句。

```powershell
# 同一聲線的兩個擴充場景示例。要建立十句版，另加其餘八組 --take
python -B -X utf8 server/scripts/expressive_compare.py --take "邀請=artifacts/expressive-pilot/PHOTO_TAKE/raw.wav" --take "轉折=artifacts/expressive-pilot/REDRAW_TAKE/raw.wav" --out artifacts/photo-comparison
python -B -X utf8 server/scripts/expressive_compare.py --verify artifacts/photo-comparison
```

同一場景有多個版本時，請使用不同的短標籤。比較頁及選擇清單都留在本機。`--verify` 會再次量度成品。製作人明確選取的全句才可放入[待核工作](voice-candidate.md)。

## 怎樣聽

1. 調低耳機音量，再用相同音量聽完整組。選女聲或男聲，再選倒數、祝賀或加碼。未準備的組合會停用。
2. 預設隱藏版本，每次開頁會重新打亂次序。同一頁內切換場景可保留原有字母和筆記。按「順序試聽」，或按 A 至 F 單獨重播。Esc 停止。換段或切換組合會先停止原聲。
3. 每段完整播畢才開放四項獨立評分，1 分最低、5 分最高。再按已選分數可取消。抑揚頓挫看重音、倒數逐拍推進和提問後的停頓。感情投入聽祝賀和驚喜是否真誠。粵語自然度留意本地口語聲調。咬字清晰度留意數字、漏字、重複或截尾。
4. 建議先完成整組再按「顯示版本」。頁面會列出標籤、綜合響度和估算峰值。曾經顯示版本的組合會保留提示，重新隱藏也不會當作全程盲聽。
5. 按「匯出試音筆記」下載 JSON，可保留部分評分。**重新整理或關頁前記得匯出**，筆記只存於當頁記憶體。匯出檔列出 `comparisonId`、每段字母、配平音檔雜湊、播畢次數、分數和備註。未評項目留空。用 `labelsSeen` 和 `scoredAfterReveal` 區分曾否揭曉及揭曉後有否改分。未揭曉的組合不在筆記內顯示版本名，可按雜湊對照 `metrics.json`。

## 其他合成版本

也可按[聲音製作](voice-production.md)的做法，從 `render_voice_gpu.py` 的八個後端中選用合適的合成引擎，預先製作公開合成例句，再交給下列外部清單比較。現行製作流程的 Praat 音色處理只做一次，準備清單時毋須重做。

將已確認只含公開合成預設稿的音檔和 `examples.json` 放在 `artifacts/` 下獨立子目錄。用清單模式可比較其他引擎，不必模仿製作工具的資料夾或 `run.json`。檔名相對於清單目錄，不能使用網址、上層路徑或連結。請勿放入個人錄音、名單、活動稿或模型權重。清單的合成來源、聲線和場景由提供者確認。

例子假設三個合成例句已放在 `artifacts/compare-input-01/`。以下命令只會新增清單和輸出，不改音檔。

```powershell
$src = "artifacts/compare-input-01"
$files = @(
    @{ kind = "baseline"; label = "原版"; file = "old.wav" },
    @{ kind = "rhythm"; label = "節奏版"; file = "beats.wav" },
    @{ kind = "whole"; label = "全句 A"; file = "full.wav" }
)
foreach ($clip in $files) {
    $hash = Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $src $clip.file) -ErrorAction Stop
    $clip["sha256"] = $hash.Hash.ToLowerInvariant()
}
$groups = @(@{
    voiceId = "female_lively"
    scene = "countdown"
    text = "大家準備好未？三、二、一，開獎！"
    clips = $files
})
@{ schema = 1; synthetic = $true; groups = $groups } | ConvertTo-Json -Depth 6 |
    Out-File -FilePath "$src/examples.json" -Encoding utf8 -NoClobber -ErrorAction Stop

python -B -X utf8 server/scripts/expressive_compare.py --manifest "$src/examples.json" --out artifacts/expressive-compare-03
```

每個聲線 `female_lively` 或 `male_host` 與場景的配搭只出現一次。原稿必須與本機公開預設句完全相同。

| 場景 | 原稿 |
| --- | --- |
| `countdown` | 大家準備好未？三、二、一，開獎！ |
| `congrats` | 恭喜晒！掌聲鼓勵一下各位得獎同事！ |
| `bonus_hype` | 嘩！多謝特別加碼！全場掌聲同歡呼聲喺邊度呀？ |

可用本機 SoundFile 支援的 WAV、FLAC 或 MP3。每段 0.45 至 20 秒，單聲道或雙聲道，8 至 192 kHz。單一來源最大 24 MiB，整批配平後的音訊合計最大約 16 MiB。過大時按場景分開製作。靜音、內容重複、稿件不符或雜湊錯配會停止製作。

## 配平及覆驗

先轉為 24 kHz 單聲道，保持原有速度、音調、停頓和頭尾。使用既有綜合響度計逐段套用固定增益，目標為 −23 LUFS。以四倍重採樣估算真峰值，若其中一段需要額外餘量，整組共同衰減至估算峰值不高於 −1.5 dBTP，並預留 0.02 dB 量化餘量。轉為 PCM 16-bit 後重新量度，每段與該組目標相差不可超過 0.1 LU。不同組的實際目標可能略有差異，請在同組內比較。

`metrics.json` 包含來源摘要、原取樣率、聲道數、轉為單聲道後的響度、增益、共同衰減量、成品時長、響度、估算峰值和雜湊。另有頁面雜湊及批次識別碼。`--verify` 僅需輸出資料夾及製作端量度套件，會檢查頁面、量度紀錄和每段內嵌音訊，再量度配平成品。雜湊用來發現意外改動，不能證明作者身分。

```powershell
python -B -X utf8 e2e/expressive_compare_test.py -v
```

隔離測試只用暫存合成短音及模擬頁面，缺少混音套件時會列為略過。測試結果不代表真人評分或模型音質。
