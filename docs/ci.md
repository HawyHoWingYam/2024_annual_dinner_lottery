# 抽獎自動檢查

[Lottery checks](../.github/workflows/lottery-ci.yml) 在推送 `feat/issue-5-onigiri-mc-v2` 或開立、更新及重開拉取請求時執行。工作只要求 `contents: read`。不保留 Git 登入資料，不發表留言，亦不會上傳截圖、測試報告或建置成果。

| 工作 | 執行環境 | 檢查範圍 |
| --- | --- | --- |
| Tests and build | Ubuntu 24.04，Node.js 22 和 24 各一次 | 按鎖檔安裝依賴、伺服器測試、前端測試、兩頁正式建置 |
| Stage and Admin | Ubuntu 24.04，Node.js 24，Python 3.12，Playwright 1.58.0 | 重新建置，啟動獨立抽獎服務，以無介面的 Chromium 開啟主投影和控制台，核對雙控台、無聲預覽、十人開抽、跨頁、WebM 實播、跳播、四角、全屏、急停、語音失效、名單變動、頁面重載及服務重啟 |

## 測試資料

兩項工作均使用 [GitHub 稀疏取出](https://github.com/actions/checkout#sparse-checkout)，略過參加者名單、頒獎名單、既有音檔、影片以及抽獎快取。單元測試沿用 `prizes.csv` 和 `pool_quotas.csv` 的非個人資料樣本。測試工具 `server/testing/prepareCiData.cjs` 只在 `server/data` 僅含這兩份檔案時建立 700 名虛構參加者及三組表揚名單。任何額外檔案都會令工具停下，避免覆蓋本機資料。

瀏覽器工作獨立使用 `e2e/show-server.cjs` 產生測試名單、聲音及臨時快取。指定 `--suite stage` 後毋須 Studio、變聲服務、真人錄音、相機或咪高峰。[Playwright 瀏覽器與系統依賴](https://playwright.dev/python/docs/ci) 需事先安裝。測試不能驗證真機音質、投影效能或收音延遲。

## 在乾淨副本重現

以下指令供 Linux Bash 使用。從包含這次改動的 Git 提交開始。每次都建立全新臨時副本，直接用目前工作區的 `HEAD` 不會帶入尚未提交的檔案。避免在演出機的工作目錄執行 `npm ci` 或改動實際名單。

```bash
set -euo pipefail
scratch="$(mktemp -d)"
git archive --format=tar HEAD product ':(glob)server/*.js' \
  ':(glob)server/package*.json' ':(glob)server/scripts/*.js' ':(glob)server/scripts/*.cjs' server/testing \
  server/data/prizes.csv server/data/pool_quotas.csv \
  e2e/rehearsal.py e2e/stage_cases.py e2e/show-server.cjs | tar -x -C "$scratch"
cd "$scratch"
node server/testing/prepareCiData.cjs
npm --prefix server ci --ignore-scripts --no-audit --no-fund
npm --prefix product ci --ignore-scripts --no-audit --no-fund
npm --prefix server test
npm --prefix product test
npm --prefix product run build -- --output-path "$PWD/artifacts/e2e-static"
```

在 Node.js 22 和 24 下各執行一次。再從 Node.js 24 這份臨時副本執行以下瀏覽器測試。系統若缺少 Chromium 依賴，請在可安裝套件的隔離 Ubuntu 環境使用工作流程內的 `--with-deps` 選項。

```bash
python3.12 -m venv .venv
source .venv/bin/activate
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.browsers"
python -m pip install playwright==1.58.0
python -m playwright install chromium
python e2e/rehearsal.py --suite stage --out artifacts/ci
python e2e/rehearsal.py --suite video --normal --out artifacts/ci-video
python e2e/rehearsal.py --suite recovery --out artifacts/ci-recovery
```

建置結果在 `artifacts/e2e-static/`，本機瀏覽器核對結果在 `artifacts/ci/summary.json`。若遇到找不到模組或圖片，先檢查相關檔案有否提交和列入工作流程的取出清單。若 `npm ci` 失敗，檢查鎖檔及安裝環境能否讀取 npm registry 和 SheetJS 套件來源。
