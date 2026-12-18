# 抽獎自動檢查

[Lottery checks 工作流程](../.github/workflows/lottery-ci.yml) 在推送到 `master`，或開立、更新及重開拉取請求時執行。同一拉取請求或分支的新執行會取消正在跑的舊一輪。工作流程及每項工作均明確只要求 `contents: read`，取出程式碼後不保留 Git 登入資料，亦不發表留言或上傳截圖、報告和建置檔。

## 工作與資料範圍

工作流程共有四項工作。Tests and build 在 Node.js 22 和 24 各跑一次，合計執行五次。Tests and build、Stage and Admin in Chromium 和 Interaction tests 均在 Ubuntu 24.04 上執行，前兩項各限時 15 分鐘，第三項限時 10 分鐘。Xiaomi bridge on Windows PowerShell 5.1 在 Windows Server 2025 上執行，限時 10 分鐘。

前三項工作依各自取出的 `package-lock.json` 快取 npm 套件。Chromium 工作另依 `server/scripts/requirements-audition.txt` 快取 pip 套件。Xiaomi 工作毋須安裝套件，亦不啟用快取。四項工作均按各自的清單稀疏取出檔案，略過實際參加者、頒獎名單、錄音、影片及活動結果。

| 工作 | 環境 | 核對內容 |
| --- | --- | --- |
| Tests and build | Node.js 22、24 各一次 | [建立測試資料](../server/testing/prepareCiData.cjs)，依鎖檔安裝套件，核對 Docker 設定、`.dockerignore` 和 `.gitignore` 的排除規則及語音和骨架（rig）相依套件的鎖定版本，執行伺服器、前端測試及正式建置 |
| Stage and Admin in Chromium | Node.js 24、Python 3.12、Playwright 1.58.0 | 獨立建置網頁，核對啟動器及場次備份、GPU 即時變聲及修訂、GPU 語音渲染及嘴形對齊、飯糰主持骨架（rig）。執行 `e2e/harness_hardening.test.cjs`、`scripts/test_rehearsal_helpers.py` 和 `scripts/test_rig_verify_hardening.py`，並靜態核對雲端的 `interaction/cloud/public/_headers`。另執行 Python 測試、合成雙軌延遲、動作盲測工具、[接咪對照](whole-handoff.md)、[同稿語音比較](delivery-lab.md)、[試咪台、響度配平和私人盲聽](host-audition.md)、離線綵排包和[變聲狀態合併](live-voice-blocks.md)的純邏輯測試、合成音聽評、[匿名電腦比較頁](machine-report.md)、[長句聽寫](demo-listening.md)的純離線邏輯、逐句核音和用途改動測試及下列八組 Chromium 綵排 |
| Interaction tests | Node.js 24 | 建立測試資料，依鎖檔安裝套件，核對參加者名冊、圖卡、問答、抽獎、競賽及計分，另執行 `npm --prefix interaction/cloud test` 核對雲端競賽邏輯 |
| Xiaomi bridge on Windows PowerShell 5.1 | Windows Server 2025、Node.js 24、Windows PowerShell 5.1 | 透過 `e2e/xiaomi_bridge.test.cjs` 核對 `scripts/start-xiaomi-bridge.ps1`、`e2e/xiaomi_a08_qualify.test.cjs` 核對 `scripts/qualify-xiaomi-a08.ps1`、`e2e/show_day_preflight.test.cjs` 核對 `scripts/show-day-preflight.ps1`，以及 `e2e/launcher_wrapper.test.cjs` 核對 `start-with-aimc.ps1` |

Tests and build 和 Interaction tests 均只從 `server/data` 取出兩份不含個人資料的樣本，分別為獎項 `prizes.csv` 及配額 `pool_quotas.csv`。`prepareCiData.cjs` 要求 `server/data` 只有這兩份檔案，再產生 700 名虛構參加者和三組頒獎名單。遇到其他檔案會中止。請在全新副本重試，保留原工作目錄所有資料。

瀏覽器工作使用 [show-server.cjs](../e2e/show-server.cjs) 在系統臨時目錄另建虛構場次及測試音庫。八組測試均不啟動 Studio 或變聲服務，沒有實體相機、咪高峰或私人錄音需求。

| 套件 | 核對內容 | 本機報告目錄 |
| --- | --- | --- |
| `stage` | 減少動態效果。主投影解鎖、兩個控制台、靜音預覽、十人抽獎、變更投影解析度及頒獎翻頁 | `artifacts/ci` |
| `stage --normal` | 完整動畫再測同一流程，確認縮放後短名維持目標字級，文字在飯糰斜邊之內 | `artifacts/ci-normal` |
| `video --normal` | 合成 WebM、跳播、角落與全屏切換、急停及只顯示名單 | `artifacts/ci-video` |
| `recovery` | 音檔失效、名單更改、回應遺失、投影重載、服務重啟和手動重顯 | `artifacts/ci-recovery` |
| `meter_continuity` | 模擬慢速讀取效能計數器，保持主投影心跳，另阻塞本機路由核對失聯撤銷權限 | `artifacts/ci-meter` |
| `control_focus` | 輸入時快捷鍵暫停、急停按掣、兩台同步角色與獨立的裝置及讀名位置草稿 | `artifacts/ci-control-focus` |
| `console_load --stage-only` | 從後台開獨立投影，單雙控台輪詢、切換、急停、讀檔及復原。CI 核對功能，無頭機效能和焦點資訊只供診斷 | `artifacts/ci-console` |
| `concurrency` | 雙控台同時操作時的過期指令、資料匯入、作廢、重設及全屏影片保護 | `artifacts/ci-concurrency` |

## 從乾淨副本重現

前三組指令使用 Linux Bash，第四組使用 Windows 上的 Git Bash。請在包含本次改動的 Git 專案根目錄執行。每組都只取出 `HEAD` 已提交的內容，在獨立臨時目錄按需要安裝套件並執行測試。先核對 `node --version`。未提交或未列入工作流程的檔案不會出現在副本。

### 伺服器、前端及建置

在 Node.js 22 和 24 各執行一次。

```bash
(
  set -euo pipefail
  work="$(mktemp -d)"
  echo "$work"
  git archive --format=tar HEAD product ':(glob)server/*.js' server/assets/sfx \
    ':(glob)server/package*.json' ':(glob)server/scripts/*.js' \
    ':(glob)server/scripts/*.cjs' server/testing \
    server/data/prizes.csv server/data/pool_quotas.csv \
    Dockerfile docker-compose.yml .dockerignore .gitignore scripts/requirements-rig.txt \
    ':(glob)server/scripts/requirements-voice*.txt' | tar -x -C "$work"
  cd "$work"
  node server/testing/prepareCiData.cjs
  npm --prefix server ci --ignore-scripts --no-audit --no-fund
  npm --prefix product ci --ignore-scripts --no-audit --no-fund
  npm --prefix server test
  npm --prefix product test
  npm --prefix product run build -- --output-path "$PWD/artifacts/e2e-static"
)
```

### Chromium 工作

切換至 Node.js 24，準備 Python 3.12、venv、`ffmpeg` 及 Chromium 系統相依套件。以下步驟把瀏覽器下載到該次臨時目錄。GitHub 執行器會用 `python -m playwright install --with-deps chromium` 同時安裝系統套件。如需完全照做，請使用可安裝系統套件的隔離 Ubuntu 環境。

```bash
(
  set -euo pipefail
  work="$(mktemp -d)"
  echo "$work"
  git archive --format=tar HEAD product ':(glob)server/*.js' server/assets/sfx \
    ':(glob)server/package*.json' server/testing server/scripts/eventPaths.cjs \
    server/scripts/eventBackup.cjs server/scripts/recover-lottery.js server/scripts/startShow.cjs \
    server/scripts/requirements-voice.txt server/scripts/requirements-voice-gpu.txt start-show.ps1 \
    start-with-aimc.ps1 ':(glob)server/scripts/listening*.cjs' scripts/build_onigiri_mc_rig.py \
    scripts/test_onigiri_mc_rig.py scripts/onigiri_mc_manifest.json \
    scripts/onigiri_mc_v21_manifest.json scripts/requirements-rig.txt scripts/pa_latency.py \
    scripts/test_pa_latency.py scripts/pose_panel.py scripts/pose_panel.html \
    scripts/rehearsal_films.py scripts/rehearsal_preview.py scripts/rehearsal_room.py \
    scripts/rehearsal_room.html scripts/test_pose_panel.py ':(glob)server/scripts/host_*.py' \
    ':(glob)server/scripts/host_*.js' ':(glob)server/scripts/host_*.cjs' \
    ':(glob)server/scripts/host_*.html' ':(glob)e2e/host_*.test.cjs' server/scripts/cosy_pilot.py \
    server/scripts/delivery_lab.py server/scripts/delivery_lab.html \
    server/scripts/opening_readings.py server/scripts/opening_compare.py \
    server/scripts/opening_listen.html server/scripts/expressive_challenge.py \
    server/scripts/expressive_pilot.py server/scripts/expressive_compare.py \
    server/scripts/demo_listening.py server/scripts/timbre_probe.py \
    server/scripts/test_timbre_probe.py server/scripts/llvc_blocks.py server/scripts/llvc_state.py \
    server/scripts/test_llvc_state.py server/scripts/live_voice.py server/scripts/rvc_engine.py \
    server/scripts/test_gpu_live_voice.py server/scripts/test_live_voice_revision.py \
    server/scripts/whole_handoff.py server/scripts/whole_handoff.html \
    server/scripts/test_whole_handoff.py ':(glob)server/scripts/meanvc*.py' \
    server/scripts/meanvc_compare.html ':(glob)server/scripts/test_meanvc*.py' \
    server/scripts/pilot_mix.py server/scripts/requirements-audition.txt \
    server/scripts/render_voice.py server/scripts/test_render_voice.py \
    server/scripts/render_voice_gpu.py server/scripts/test_render_voice_gpu.py \
    server/scripts/align_visemes.py server/scripts/test_align_visemes.py \
    server/scripts/voice_pack.js server/scripts/prebake_tts.js ':(glob)e2e/*.py' e2e/machine_report.html ':(glob)e2e/*.js' \
    e2e/show-server.cjs e2e/console_load_server.cjs e2e/launcher.test.cjs \
    server/scripts/requirements-voice-blackwell-cu128.txt scripts/build_worker_sprites.py \
    scripts/test_rehearsal_helpers.py scripts/test_rig_verify_hardening.py \
    interaction/cloud/public/_headers e2e/harness_hardening.test.cjs | tar -x -C "$work"
  cd "$work"
  npm --prefix server ci --ignore-scripts --no-audit --no-fund
  npm --prefix product ci --ignore-scripts --no-audit --no-fund
  python3.12 -m venv .venv
  source .venv/bin/activate
  export PLAYWRIGHT_BROWSERS_PATH="$PWD/.browsers"
  python -m pip install playwright==1.58.0 -r server/scripts/requirements-audition.txt Pillow==12.2.0 websockets==15.0.1 onnxruntime==1.23.2
  python -m playwright install chromium
  npm --prefix product run build -- --output-path "$PWD/artifacts/e2e-static"
  node --test e2e/host_*.test.cjs
  node --test e2e/launcher.test.cjs
  node --test e2e/harness_hardening.test.cjs
  ONIGIRI_HOST_PAIRS_DSP=1 python -B -m unittest discover -s e2e -p "*test*.py"
  python -B -m unittest discover -s server/scripts -p "test_meanvc*.py"
  python -B -X utf8 -m unittest server/scripts/test_gpu_live_voice.py server/scripts/test_live_voice_revision.py
  python -B server/scripts/test_timbre_probe.py
  python -B server/scripts/test_llvc_state.py
  python -B server/scripts/test_whole_handoff.py
  ONIGIRI_RENDER_BRIDGE_TEST=1 python -B -X utf8 server/scripts/test_render_voice.py
  ONIGIRI_RENDER_BRIDGE_TEST=1 python -B -X utf8 -m unittest server/scripts/test_render_voice_gpu.py server/scripts/test_align_visemes.py
  python -B scripts/test_onigiri_mc_rig.py
  python -B scripts/test_pa_latency.py
  python -B scripts/test_pose_panel.py
  python -B -X utf8 -m unittest scripts/test_rehearsal_helpers.py scripts/test_rig_verify_hardening.py
  python -B e2e/listening_test.py
  python -B -X utf8 e2e/host_panel_smoke.py
  python -B -X utf8 e2e/machine_report_browser.py
  python -B -X utf8 e2e/review_browser.py
  python e2e/rehearsal.py --suite stage --out artifacts/ci
  python e2e/rehearsal.py --suite stage --normal --out artifacts/ci-normal
  python e2e/rehearsal.py --suite video --normal --out artifacts/ci-video
  python e2e/rehearsal.py --suite recovery --out artifacts/ci-recovery
  python e2e/rehearsal.py --suite concurrency --out artifacts/ci-concurrency
  python -B -X utf8 e2e/meter_continuity.py --out artifacts/ci-meter
  python -B -X utf8 e2e/control_focus.py --out artifacts/ci-control-focus
  python -B -X utf8 e2e/console_load.py --stage-only --out artifacts/ci-console
)
```

### 互動測試

切換至 Node.js 24。

```bash
(
  set -euo pipefail
  work="$(mktemp -d)"
  echo "$work"
  git archive --format=tar HEAD interaction \
    server/testing/prepareCiData.cjs \
    server/data/prizes.csv server/data/pool_quotas.csv | tar -x -C "$work"
  cd "$work"
  node server/testing/prepareCiData.cjs
  npm --prefix interaction ci --ignore-scripts --no-audit --no-fund
  npm --prefix interaction test
  npm --prefix interaction/cloud test
)
```

### Xiaomi 橋接腳本（Windows）

請在備有 Windows PowerShell 5.1 和 Node.js 24 的 Windows 電腦上開啟 Git Bash，執行以下指令。

```bash
(
  set -euo pipefail
  work="$(mktemp -d)"
  echo "$work"
  git archive --format=tar HEAD e2e/xiaomi_bridge.test.cjs \
    scripts/start-xiaomi-bridge.ps1 \
    e2e/xiaomi_a08_qualify.test.cjs scripts/qualify-xiaomi-a08.ps1 \
    e2e/show_day_preflight.test.cjs scripts/show-day-preflight.ps1 \
    interaction/audio/manifest.json e2e/launcher_wrapper.test.cjs start-with-aimc.ps1 | tar -x -C "$work"
  cd "$work"
  node --test e2e/xiaomi_bridge.test.cjs e2e/xiaomi_a08_qualify.test.cjs e2e/show_day_preflight.test.cjs e2e/launcher_wrapper.test.cjs
)
```

## 查看結果與限制

Linux 工作會自動略過只適用於 Windows 的測試。CI 亦會略過需要本機模型或私人骨架（rig）的測試。`xiaomi` 工作以模擬方式核對預定執行的指令，並確認啟動前檢查能在全新執行器上指出哪些條件尚未就緒。測試毋須以 USB 接駁實體手機，亦毋須安裝 OBS 或 VB-Cable。

在終端輸出的臨時目錄內，先看對應套件的 `summary.json`，再按最後一個步驟查 `browser.log` 和失敗截圖。若出現找不到模組或圖片，核對該檔案已提交並列入相應工作的取出清單。若安裝失敗，核對鎖檔及套件來源能否連線。

[快捷鍵與播音](shortcut-tests.md)、[角色中斷復原](rig-recovery.md) 和 [完整綵排](dress.md) 另需本機環境。合成聽評數據只用來檢查介面及匯入邏輯。粵語聽感、真人接手、相機校準、實體投影和音響延遲仍須逐項在演出機確認。
