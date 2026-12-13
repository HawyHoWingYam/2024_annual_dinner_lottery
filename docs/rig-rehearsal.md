# 飯糰主持 v2 離線重製演練

舞台只需 Studio 現有的角色包。下列流程供美術人員在獨立目錄核對原圖和重建角色，整個過程不會安裝或替換舞台素材。依據為 Studio 版本 `29b822f` 的 `onigiri_mc`，校驗清單在 `scripts/onigiri_mc_manifest.json`。

## 在專案根目錄建立私人備份

已驗證的環境是 Windows x64、CPython 3.11.5、NumPy 2.1.3 和 Pillow 12.2.0。可在專用 Python 環境內執行 `python -m pip install -r scripts/requirements-rig.txt`，離線電腦直接按下一節使用已有備份。請保留原圖於本機私人目錄 `aimc/` 或 `aimc/layers/`。若兩處都有同名圖層，程式優先讀取後者。

```powershell
$dest = "artifacts/onigiri-sources-$(Get-Date -Format yyyyMMdd-HHmmss)"
python -B scripts/build_onigiri_mc_rig.py --input-root aimc --output-root $dest --reference-root ../langcore-live2d-studio --backup-sources
if ($LASTEXITCODE -ne 0) { throw "重建校驗失敗，請保留現行舞台版本。" }
Get-Content "$dest/verified-rig.json" -Raw | ConvertFrom-Json | Select-Object verified, referenceStudio, referenceChecked, toolchain
```

輸出必須使用全新的目錄，放在原圖和 Studio 以外。加入 `--qa` 可在同一輸出目錄檢查部件總覽。省略 `--backup-sources` 只會重建和驗證。若未帶 Studio 到現場，可省略 `--reference-root`，這時仍會核對清單，但報告的 `referenceChecked` 會是 `false`。

* `private-backup/aimc/` 包含 35 個有編號的原始 PNG 圖層。`private-backup/scripts/` 保存重建腳本、版本清單及 Python 套件版本。`private-backup/source-pivots.json` 保存原圖定位、眼口中心及各部件支點。
* `public/characters/onigiri_mc/` 包含 65 個部件、頭像和 `rig.json`。`src/characters/onigiri_mc/pack.json` 是相配的角色描述，包括 15 件道具。兩個目錄屬於同一版本。
* `verified-rig.json` 只會在所有核對通過後生成。PNG 比較檔案的 SHA-256，JSON 比較排序後的內容，以免換行和縮排造成誤報。程式亦逐一比較支點、角色定位及道具與部件的對應。

原始圖層、備份、部件總覽和重建成品均應保存在私人位置。請勿加入 Git、公開發佈、放入網站或打包進容器。日常演出不會讀取這個備份。

## 從已有備份完全離線重建

本機 `artifacts/onigiri-sources-20261214/private-backup/` 額外備有 Windows x64、CPython 3.11 適用的兩個 wheel 和附 SHA-256 的安裝清單。一般 `--backup-sources` 不會下載 Python 套件。如需在另一部同規格電腦演練，請一併保存這個 `wheels/` 子目錄及相符的 Python 安裝環境。

```powershell
$kit = (Resolve-Path "artifacts/onigiri-sources-20261214/private-backup").Path
$work = Join-Path $env:TEMP ("onigiri-rig-" + [guid]::NewGuid().ToString("N"))
python -m venv "$work/env"
if ($LASTEXITCODE -ne 0) { throw "未能建立專用 Python 環境。" }
$py = Join-Path $work "env/Scripts/python.exe"
& $py -m pip --isolated --disable-pip-version-check install --no-index --find-links "$kit/wheels" --require-hashes -r "$kit/wheels/requirements-win64.txt"
if ($LASTEXITCODE -ne 0) { throw "離線套件安裝失敗，請核對 Python 版本及套件雜湊。" }
& $py -B "$kit/scripts/build_onigiri_mc_rig.py" --input-root "$kit/aimc" --output-root "$work/pack" --reference-root ../langcore-live2d-studio
if ($LASTEXITCODE -ne 0) { throw "私人副本未通過重建校驗。" }
Get-Content "$work/pack/verified-rig.json" -Raw | ConvertFrom-Json | Select-Object verified, referenceStudio, referenceChecked, toolchain
```

若原圖缺失、任何檔案的內容不符或支點改變，請查閱錯誤列出的名稱，用已知良好的備份在另一個新目錄再試。請勿以失敗輸出更新清單或替換現行角色。有意重繪的版本需要獨立核對支點、口型、遮擋和投影，再建立新清單。

## 回歸測試

在備有私人原圖及相鄰 Studio 的開發環境中執行 `python -B scripts/test_onigiri_mc_rig.py -v`。測試以臨時目錄核對重製、從私人副本再建和拒絕異常輸入或不安全輸出。版本一致只證明素材可重建。改動渲染、動作或表情時，仍要另作舞台實測。
