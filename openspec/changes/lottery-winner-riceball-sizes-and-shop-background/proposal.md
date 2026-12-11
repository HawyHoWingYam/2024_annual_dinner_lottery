# Proposal

## Why

目前開獎揭曉中的得獎飯糰卡片沒有依本次得獎人數設定尺寸，10 人時也沒有固定的 5×2 呈現方式；新的待機店鋪背景雖已接入程式，仍需確認透明邊緣與貨架、店員、屋頂機關在舞台上的對位。這項變更讓待機補貨與得獎揭曉的視覺都能符合活動設計，且不改變抽獎結果或資料格式。

## What Changes

- 以 `doc/店鋪待機.jpg` 製作的透明背景店鋪圖作為舞台待機底圖，校準屋頂機關、動態貨架與補貨員基線，並確認桌機畫面不裁切、不互相遮擋。
- 得獎揭曉卡片依實際得獎人數 1、2、3、4、5 或 10 人，套用六種飯糰顯示尺寸；10 人固定以 5×2 排列。其他人數沿用自適應版面。
- 更新過時的舞台素材說明，並加入尺寸分類的測試及待機舞台的視覺驗收。
- 不改變抽獎演算法、得獎名單儲存格式、獎項設定或飯糰雨粒子的隨機尺寸。

## Capabilities

### New Capabilities

- `lottery-stage`: 抽獎待機舞台的店鋪背景及補貨動畫圖層配置。
- `winner-reveal`: 得獎揭曉卡片依得獎人數採用合適的飯糰尺寸與排列。

### Modified Capabilities

- None.

## Impact

- 前端：`product/src/lottery/index.js`、`product/src/lottery/index.css`、`product/src/img/onigiri-shopfront.webp`。
- 測試：`product/src/lottery/` 下與揭曉顯示分類相關的測試；待機背景以桌機畫面確認。
- 文件：`product/src/lottery/WORKER-PNG-ANIMATION.md` 中仍引用舊店鋪背景的說明。
- 無新增 API、套件或後端資料格式。
