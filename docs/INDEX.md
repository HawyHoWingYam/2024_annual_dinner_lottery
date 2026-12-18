# 文件總覽｜按角色導航

## 快速入口（專案總覽與術語）

- [README-ZH_CN.MD](../README-ZH_CN.MD) — 簡體中文專案快速入門與環境安裝
- [README.MD](../README.MD) — 英文專案總覽與啟動說明
- [GLOSSARY.md](../GLOSSARY.md) — 系統專有名詞、領域術語與 2026 演出日關鍵概念表
- [CONTRIBUTING.md](../CONTRIBUTING.md) — 開發環境建置、四套 Python 3.12 虛擬環境、ADR 審查清單、PowerShell 5.1 與 PR 衛生規範
- [SECURITY.md](../SECURITY.md) — 本機迴路信任邊界、ADR 安全不變量、PDPO 三處清理與安全通報政策

## 演出操作員（Show Operator）

- [show-day-checklist.md](show-day-checklist.md) — 年會演出日主控 Go / No-Go 總核對清單（T−24h／T−2h／T−30m、急停階梯、PDPO 三處清理）
- [operator-card.md](operator-card.md) — 飯糰主持現場操作卡（急停、鍵盤鎖、三步變聲、鏡頭監察、音效）
- [start-show.md](start-show.md) — Windows 本機演出啟動（完整參數、Blackwell 雙環境、90 秒 PTX 預熱）
- [event-backup.md](event-backup.md) — 場次備份、隔離還原、即時 USB 鏡像與備用碟熱插拔
- [lottery-recovery.md](lottery-recovery.md) — 抽獎資料核對、雙控台競態與主檔復原
- [audio-recovery.md](audio-recovery.md) — 本機音庫回退、安裝鎖處理、Xiaomi 桌測橋接與演出日有線耳麥規則
- [rehearsal-room.md](rehearsal-room.md) — 飯糰主持離線綵排室入口與私人試演包
- [dress.md](dress.md) — A18 半小時連續綵排與實機轉場指引
- [shortcut-tests.md](shortcut-tests.md) — 主持快捷鍵、非文字輸入與正式抽獎鍵盤鎖驗證
- [pa-latency.md](pa-latency.md) — A07 現場咪高峰至 PA 的離線雙軌延遲量度
- [automatic-host.md](automatic-host.md) — 自動主持 20 句 AI 粵語綵排流程
- [showcase.md](showcase.md) — 錄製飯糰主持示範與換角／即時變聲短片

## 語音與 GPU 工程師（Voice / GPU Engineer）

- [voice-production.md](voice-production.md) — 粵語音庫製作、Blackwell GPU 批量合成、CTC 對齊與封裝核音
- [voice-origin.md](voice-origin.md) — 本機 AI 整句錄音 H3 來源核對與審計收據
- [voice-candidate.md](voice-candidate.md) — 選中 AI 全句導入獨立待核候選版本
- [voice-preview.md](voice-preview.md) — 飯糰離線試音室（70 組聲線／性格／情緒對照）
- [live-voice-blocks.md](live-voice-blocks.md) — LLVC 參考聲線分塊（416 樣本／26 ms）與延遲分析
- [meanvc-trial.md](meanvc-trial.md) — 角色即時音色轉換（MeanVC2／LLVC）本機試驗
- [whole-handoff.md](whole-handoff.md) — 飯糰接咪聲線對照、音量補償與靜音閘說明
- [audio-transport.md](audio-transport.md) — 本機語音傳輸、Web Audio 停止延遲與 `transport_probe.py`
- [demo-speech.md](demo-speech.md) — 隔離示範粵語人聲與 3A 示範備播
- [demo-whole.md](demo-whole.md) — 飯糰粵語 6 句／10 句全句試演包
- [demo-listening.md](demo-listening.md) — 飯糰逐句核音、長獎名與混語試聽
- [delivery-lab.md](delivery-lab.md) — 22 組粵語同稿演繹比較實驗室
- [expressive-pilot.md](expressive-pilot.md) — 本機 CPU 粵語整句表現力試音
- [expressive-comparison.md](expressive-comparison.md) — 全句粵語與節奏版試音比較
- [opening-readings.md](opening-readings.md) — 同一句開獎粵語的 70 種演繹對照
- [host-audition.md](host-audition.md) — 主持人私人試咪、響度配平與交接盲聽
- [listening.md](listening.md) — 飯糰五席獨立盲聽聆聽室

## Live2D 骨架與動捕（Live2D Rig / Mocap）

- [rig-rehearsal.md](rig-rehearsal.md) — 飯糰主持 v2／v2.1 離線重製與確定性雜湊驗收
- [rig-recovery.md](rig-recovery.md) — A25 飯糰投影中斷與 WebGL 復原綵排
- [pose-panel.md](pose-panel.md) — A10 飯糰動作辨識盲測與姿勢擷取
- [detector-fixtures.md](detector-fixtures.md) — 飯糰面捕與動捕三種隔離合成測試
- [character-sheets/README.md](character-sheets/README.md) — 年會角色標準設定圖與熱替換規範
  - [飯糰主持](character-sheets/onigiri_mc_sheet.png) · [女店員](character-sheets/staff_female_sheet.png) · [男店員](character-sheets/staff_male_sheet.png)

## 獨立互動與雲端競賽（Interaction / Cloud）

- [interaction/README.md](../interaction/README.md) — 獨立互動服務（`127.0.0.1:18890`）與 Cloudflare Free 競賽架構、快速啟動、安全防護及 PDPO 清理指南
- [interaction/cloud/README.md](../interaction/cloud/README.md) — Cloudflare Workers Free 單一 SQLite DO 部署、密鑰與 `REQUIRE_WS_ORIGIN="1"` 當值手冊
- [operator-interaction-runbook.md](../interaction/docs/operator-interaction-runbook.md) — 年會互動控台（`:18890`）、B3 PA 試聲、單機三道閘與 PDPO 三處清理
- [p0a-test-checklist.md](../interaction/docs/p0a-test-checklist.md) — P0A 硬閘口：Mentimeter Basic 真機試玩與 Score500 核對表
- [p0b-runbook.md](../interaction/docs/p0b-runbook.md) — P0B 驗收：Cloudflare Free 單一 SQLite RaceRoom DO 700 人壓測手冊
- [adr/0004-isolated-interaction-and-cloud-race.md](adr/0004-isolated-interaction-and-cloud-race.md) — ADR-0004：獨立互動服務與雲端競賽隔離架構

## 開發者、效能基準與 CI（Developer / CI）

- [ci.md](ci.md) — GitHub Actions 四項自動檢查（Node 22/24、Chromium 舞台與控制台、Interaction Node 24、Windows 2025 PS 5.1）與本地乾淨副本重現
- [e2e-matrix.md](e2e-matrix.md) — 本機離線綵排測試清單（6／27／33／41 項矩陣與獨立套件）
- [soak-test.md](soak-test.md) — 六種飯糰主持模式長時間負荷綵排與單機遮擋測試
- [console-load.md](console-load.md) — A09 單、雙控制台投影幀率與焦點負荷對照
- [machine-report.md](machine-report.md) — 演出電腦同負載匿名比較報告
- [container-rehearsal.md](container-rehearsal.md) — Docker 容器隔離綵排說明

## 架構決策紀錄（ADR 0001–0004）

- [adr/0001-separate-display-label-from-eligibility-tier.md](adr/0001-separate-display-label-from-eligibility-tier.md) — 舞台對外中性呈現（A/B 模型）與內部資格層級分離
- [adr/0002-uniform-ticket-draw-with-quota-caps-and-void-redraw.md](adr/0002-uniform-ticket-draw-with-quota-caps-and-void-redraw.md) — 合資格票券均等抽籤、動態 FT Safeguard 與作廢回補
- [adr/0003-dual-repo-aimc-live2d-and-multilingual-tts.md](adr/0003-dual-repo-aimc-live2d-and-multilingual-tts.md) — 雙倉庫隔離整合 Live2D 飯糰主持與多語離線語音
- [adr/0004-isolated-interaction-and-cloud-race.md](adr/0004-isolated-interaction-and-cloud-race.md) — 獨立互動服務與 Cloudflare 單一 SQLite DO 六隊競賽
