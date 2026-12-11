# Spec Delta

## Purpose

定義年度聚餐抽獎核心規則引擎的 A/B 獎項與細項配發模型、跨組別配額上限、動態正職大獎保留機制、均等抽籤與槽位保留式作廢回補行為，確保抽獎結果公平、無死鎖且可完整稽核。

## ADDED Requirements

### Requirement: 獎項支援抽獎主題與細項獎品並由最末列抽至第一列
系統 SHALL 支援 A/B 獎項模型，每個獎項定義唯一 `prize_id`、舞台待機標籤 `label`、抽獎主題 A（`item_name`）、可選細項獎品 B（`sub_items`，支援 `品名:數量|品名:數量`、單一品名或留空）、內部資格層級 `tier`、總名額 `count` 與單次抽出數 `draw_count`。預設抽獎順序 MUST 由最後一列抽回第一列，單次抽出人數 MUST 為 `min(draw_count, count - 有效已中獎人數)`。

#### Scenario: 依序由最末列獎項開始抽取並配發細項獎品
- **WHEN** 系統載入多列獎項設定且尚無中獎紀錄，最末列獎項包含 `sub_items` 設定
- **THEN** 系統預設選取最末列未抽完獎項作為下一輪抽出項目，依規則分配各得獎者對應之 `subItem`，並於達 `count` 名有效得獎者後自動前進至前一列

#### Scenario: 剩餘名額少於單次抽出數
- **WHEN** 某獎項設定 `draw_count` 為 5，但目前僅剩 2 個待抽名額（例如前次作廢後補抽）
- **THEN** 本次開獎只抽出 2 位得獎者，不得超出該獎項 `count` 上限

### Requirement: 一人一獎與資格旗標過濾
系統 SHALL 僅將 `eligible` 為有效（`Y`）且尚未擁有有效中獎紀錄（`VALID`）或作廢紀錄（`VOIDED`）的抽獎券納入候選池，確保每位參加者於整場活動中至多中獎一次。

#### Scenario: 排除資格為否與已中獎或已作廢之參加者
- **WHEN** 執行抽獎時名單內含 `eligible=N`、已中其他獎項者或曾被標記為 `VOIDED` 的參加者
- **THEN** 上述所有抽獎券均不會被納入該輪候選池，也不會重複中獎

### Requirement: 參加者組別依內部資格層級與配額上限篩選
系統 SHALL 依每位參加者的 `group` 與 `role` 對應所屬參加者組別（Participant Pool），並依據 `pool_quotas.csv` 的 `allowed_tiers` 與 `winner_quota` 篩選候選池；當某組別的有效中獎人數達到其 `winner_quota` 時，該組別 MUST 立即停止參與後續抽獎。

#### Scenario: PT 與 Guest 僅能參與 Small 與 Medium 獎項
- **WHEN** 抽出 `tier` 為 `Large` 或 `Grand` 的獎項
- **THEN** `allowed_tiers` 不包含該層級的組別（例如 `Factory PT`、`Shop PT`、`Office PT`、`Guest`）完全不進入候選池

#### Scenario: 組別達配額上限後立即關池
- **WHEN** `Guest` 組別的有效中獎人數已達設定的 `winner_quota`（例如 9 名）
- **THEN** 即使後續仍有 `Small` 或 `Medium` 獎項且尚有未中獎之 `Guest`，`Guest` 組別的所有票券皆不再進入候選池

### Requirement: 動態正職大獎保留機制
在抽取 `Small` 或 `Medium` 層級獎項的每一個名額前，系統 MUST 驗證全體正職（FT）組別的剩餘可用配額總和是否大於目前所有尚未抽出的 `Large` 與 `Grand` 獎項名額總和；若剩餘正職配額已等於該保留門檻，系統 MUST 暫停正職組別參與 `Small` 與 `Medium` 抽獎，直到進入 `Large` 或 `Grand` 獎項時再開放正職組別。

#### Scenario: FT 達 Small/Medium 保留門檻時自動關池
- **WHEN** 全體 FT 總配額為 163、尚未抽出的 `Large + Grand` 總名額為 15，且 FT 於 `Small` 與 `Medium` 已累計抽出 148 位有效得獎者
- **THEN** 剩餘的 `Small` 與 `Medium` 名額僅從尚有配額的非 FT 組別抽出，保留 15 個 FT 配額供後續 `Large` 與 `Grand` 獎項使用

#### Scenario: 動態因應獎項數量或補抽變化
- **WHEN** 管理員於未開獎前調整 `Large` 與 `Grand` 總名額，或於開獎後作廢一位 `Large` 得獎者使未抽出大獎名額增加
- **THEN** 系統即時依「當前尚未抽出的 `Large + Grand` 名額總和」重新計算 FT 保留門檻，不依賴固定寫死數值

### Requirement: 合資格票券均等隨機抽籤
系統 SHALL 針對每一個待抽名額，從所有同時滿足資格旗標、未中獎未作廢、組別允許當前 `tier`、組別配額未滿且不違反動態 `FT Safeguard` 的抽獎券中，以 1:1 完全均等機率隨機抽出一位得獎者，並於抽出後立即更新該組別剩餘配額再進行下一名額抽選。

#### Scenario: 同批次多位抽選即時扣減組別配額
- **WHEN** 某組別僅剩 1 個配額，而當前獎項一次抽出 10 位得獎者
- **THEN** 該組別在本批次內至多抽出 1 位得獎者，抽出該位後即從該批次剩餘名額的候選池中移除

### Requirement: 作廢回補與細項獎品槽位保留稽核
當系統對一位有效得獎者執行作廢（Void）時，系統 MUST 保留原始中獎紀錄並標記為 `VOIDED`（附作廢時間）、永久排除該參加者不再入池、將其所屬組別已用配額減 1，並保留重開該筆紀錄原屬之細項獎品（`subItem`）槽位供後續補抽。補抽時 SHALL 沿用同一套規則引擎並優先填補被作廢的細項槽位；若極小組別可用人數少於剩餘配額，系統 MUST 以實際可用人數為上限且不得鎖死抽獎。

#### Scenario: 單筆與多筆作廢後精準重開原細項獎品補抽
- **WHEN** 某混合細項獎項已抽出得獎者，控台將中得「迪士尼門票 2 張」的缺席者標記作廢
- **THEN** 該筆紀錄標記為 `VOIDED` 且不再入池、原組別配額退回 1 名、該獎項剩餘待抽名額加 1，下一次補抽時將為替補得獎者精準配發「迪士尼門票 2 張」

#### Scenario: 極小組別因缺席導致可用人數不足配額
- **WHEN** 某組別原本僅有 4 人且配額為 2，其中 3 人陸續被標記作廢而僅剩 1 位未中獎可抽者
- **THEN** 系統自動將該組實質可再中獎數上限降為 1 並回報配額缺口警示，剩餘獎項仍可由其他尚有配額與人選之組別順利完成抽選

### Requirement: 設定檔數學健康檢查
系統 SHALL 在載入或上傳 `participants.csv`、`prizes.csv`、`pool_quotas.csv` 時執行完整性與數學一致性檢核，至少檢查：`ticket_no` 唯一性、`sub_items` 格式合法且混合項目數量總和等於該獎項 `count`、參加者皆對應已定義組別、每組 `eligible=Y` 人數大於等於其 `winner_quota`、總配額大於等於總獎數、全體 FT 配額大於等於 `Large + Grand` 名額，以及 `Small + Medium` 可用配額一致性。

#### Scenario: 健康檢查發現配額不足以涵蓋大獎
- **WHEN** 上傳的設定檔中 `Large + Grand` 總名額為 20，但全體 FT 組別配額總和僅為 15
- **THEN** 健康檢查回傳失敗狀態與明確錯誤項目說明，阻擋套用此設定檔
