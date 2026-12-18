# 飯糰主持 v2 離線重製演練

舞台只需 Studio 現有的角色包。下列流程供美術人員在獨立目錄核對原圖和重建角色，整個過程不會安裝或替換舞台素材。兩版均保留 `rig.json` 的 `schema: 2` 和 `pack.json` 的 `id: "onigiri_mc"`。Studio 只供唯讀比對，請勿將其 AGPL 程式碼複製到主庫。

| 重製選項 | 角色版本 | 校驗清單 | `productDigestMode` |
| --- | --- | --- | --- |
| 預設 `--profile v2` | `version: "2.0.0"` | `scripts/onigiri_mc_manifest.json` | `raw-sha256` |
| 候選 `--profile v2.1` | `version: "2.1.0"` | `scripts/onigiri_mc_v21_manifest.json` | `rgba-sha256-v1` |

正式基準沿用 Studio `29b822f` 的 v2。v2.1 統一手臂比例，把肩蓋往後收，加入握位 `gripAnchor`。試做時請改用新輸出目錄，並只指定相符的候選參照包，手上只有 v2 時請省略 `--reference-root`。

## 在專案根目錄建立私人備份

Windows x64 現用 Python 3.12。可啟用 `artifacts\voice-gpu-py312`（NumPy 2.5.5、Pillow 13.0.0），或另建專用環境執行 `python -m pip install -r scripts/requirements-rig.txt`（固定 NumPy 2.1.3、Pillow 12.2.0）。請保留原圖於本機私人目錄 `aimc/` 或 `aimc/layers/`。若兩處都有同名圖層，程式優先讀取後者。

```powershell
$dest = "artifacts/onigiri-sources-$(Get-Date -Format yyyyMMdd-HHmmss)"
python -B -X utf8 scripts/build_onigiri_mc_rig.py --profile v2 --input-root aimc --output-root $dest --reference-root ../langcore-live2d-studio --backup-sources
if ($LASTEXITCODE -ne 0) { throw "重建校驗失敗，請保留現行舞台版本。" }
Get-Content "$dest/verified-rig.json" -Raw -Encoding UTF8 | ConvertFrom-Json | Select-Object verified, profile, productDigestMode, pngVerification, referenceStudio, referenceChecked, toolchain
```

輸出必須使用全新的目錄，放在原圖和 Studio 以外。加入 `--qa` 可在同一輸出目錄檢查部件總覽。省略 `--backup-sources` 只會重建和驗證。若未帶 Studio 到現場，可省略 `--reference-root`，這時仍會核對清單，但報告的 `referenceChecked` 會是 `false`。

* `private-backup/aimc/` 包含 35 個有編號的原始 PNG 圖層。`private-backup/scripts/` 保存重建腳本、版本清單及 Python 套件版本。`private-backup/source-pivots.json` 保存原圖定位、眼口中心及各部件支點。
* `public/characters/onigiri_mc/` 包含 65 個部件、頭像和 `rig.json`。`src/characters/onigiri_mc/pack.json` 是相配的角色描述，包括 15 件道具。兩個目錄屬於同一版本。
* `verified-rig.json` 只會在所有核對通過後生成。先看 `verified`、`profile`，再核對清單的摘要模式 `productDigestMode` 和實際核對方式 `pngVerification`。`referenceStudio` 是清單記載的版本，有否實際比對看 `referenceChecked`。請連同 `toolchain` 保存。

`resize_lanczos` 先將色彩乘以透明度，再用 `LANCZOS` 先橫後直縮放，避免 Pillow 13.0.0 對高身裁圖先直後橫造成捨入差異。Pillow 12.2、12.3 和 13.0 的 68 項成品均可對齊。

`product_fingerprints` 核對角色識別碼、結構版本、65 個部件和 15 件道具的對應。每張 PNG 都要通過檔頭、逐段 CRC-32 和 `IEND` 檢查，結尾不可有多餘位元組。影像須為 RGBA，不能全透明，部件尺寸須吻合 `rig.json` 的 `bounds`（`w`、`h`），頭像則按畫布尺寸核對。JSON 按鍵排序、規範化後計算 SHA-256，另核對支點及角色定位。

* v2 比較 PNG 原檔 SHA-256。跨系統重壓令檔案不同時，只有指定並通過清單核對的 `--reference-root` 才可作準。JSON 仍須吻合，每張 PNG 解碼後的 RGBA 必須逐值相同，報告會列出 `rgba-exact-vs-reference`。
* v2.1 直接對尺寸標頭及解碼後的 RGBA 像素計算 SHA-256，不受作業系統或 zlib 壓縮差異影響。

原始圖層、備份、部件總覽和重建成品均應保存在私人位置。請勿加入 Git、公開發佈、放入網站或打包進容器。日常演出不會讀取這個備份。

## 從已有備份完全離線重建

以下只重演歷史快照。`artifacts/onigiri-sources-20261214/private-backup/` 備有 Windows x64、CPython 3.11 適用的兩個 wheel 和附 SHA-256 的安裝清單。這批 wheel 不適用於 Python 3.12。一般 `--backup-sources` 不會下載 Python 套件。如需在另一部同規格電腦演練，請一併保存這個 `wheels/` 子目錄及相符的 Python 安裝環境。

```powershell
$kit = (Resolve-Path "artifacts/onigiri-sources-20261214/private-backup").Path
$work = Join-Path $env:TEMP ("onigiri-rig-" + [guid]::NewGuid().ToString("N"))
py -3.11 -m venv "$work/env"
if ($LASTEXITCODE -ne 0) { throw "未能建立專用 Python 環境。" }
$py = Join-Path $work "env/Scripts/python.exe"
& $py -m pip --isolated --disable-pip-version-check install --no-index --find-links "$kit/wheels" --require-hashes -r "$kit/wheels/requirements-win64.txt"
if ($LASTEXITCODE -ne 0) { throw "離線套件安裝失敗，請核對 Python 版本及套件雜湊。" }
& $py -B -X utf8 "$kit/scripts/build_onigiri_mc_rig.py" --input-root "$kit/aimc" --output-root "$work/pack" --reference-root ../langcore-live2d-studio
if ($LASTEXITCODE -ne 0) { throw "私人副本未通過重建校驗。" }
Get-Content "$work/pack/verified-rig.json" -Raw | ConvertFrom-Json | Select-Object verified, referenceStudio, referenceChecked, toolchain
```

若原圖缺失、任何檔案的內容不符或支點改變，請查閱錯誤列出的名稱，用已知良好的備份在另一個新目錄再試。請勿以失敗輸出更新清單或替換現行角色。有意重繪的版本需要獨立核對支點、口型、遮擋和投影，再建立新清單。

## 回歸測試

在 Python 3.12 製作環境先測角色，再跑整組測試。隔離工作樹沒有 `aimc/` 時，可將 `$env:ONIGIRI_RIG_SOURCE_DIR` 設為私人原圖目錄的完整路徑。涉及 Studio 的比對另需相鄰的 Studio。

```powershell
python -B -X utf8 scripts/test_onigiri_mc_rig.py -v
python -B -X utf8 -m unittest discover -s scripts -p "test_*.py"
```

測試以臨時目錄核對重製、從私人副本再建和拒絕異常輸入或不安全輸出。版本一致只證明素材可重建。改動渲染、動作或表情時，仍要另作舞台實測。
