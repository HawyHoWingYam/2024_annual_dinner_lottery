# 年會角色標準設定圖與熱替換規範（Character Master Sheets）

本目錄保存百農社／華御結年度聚餐舞台的三套標準角色設定圖：

1. **`onigiri_mc_sheet.png` — AI MC（無頸 3D 飯糰吉祥物）**
   - 造型特徵：立體米粒三角飯糰身、斜戴黑金小禮帽附圓形飯糰徽章、金色領結、海苔紋黑金西裝外套配 `"AI MC"` 名牌、白手套（右手持 `"Good Food Brighter People"` 麥克風、左手揮手致意）、短黑皮鞋，含正面、側面、4 組表情與 3 件年會專屬道具。
   - 拆件來源：`assets-src/onigiri_mc/parts_chroma_sheet.png`，由 `python scripts/build_onigiri_mc_rig.py` 自動去背、合成 Stencil 五官並封裝至相鄰倉庫 `../langcore-live2d-studio/public/characters/onigiri_mc/`。

2. **`staff_female_sheet.png` — 華御結女店員（Q 版待機補貨員）**
   - 造型特徵：卡其色報童帽、深棕側馬尾、白短袖 T 恤（左胸紅色華御結圓形三角標誌、右胸乾淨 `"HANA"` 名牌）、深藍牛仔短圍裙、牛仔長褲、白球鞋。
   - 動畫來源：`assets-src/workers/female_{walk,put,wave}_grid.png`，由 `python scripts/build_worker_sprites.py` 自動去背消溢色、對齊腳底基準線（`y = 490`）並瘦身為 `384×512` 透明 WebP 序列幀（`product/src/worker/female-*.webp`）。

3. **`staff_male_sheet.png` — 華御結男店員（Q 版待機補貨員）**
   - 造型特徵：卡其色報童帽、俐落短黑髮、圓框黑眼鏡、白短袖 T 恤（紅標誌＋乾淨 `"HANA"` 名牌）、深藍牛仔短圍裙、炭黑長褲、白球鞋。
   - 動畫來源：`assets-src/workers/male_{walk,put,wave}_grid.png`，同樣由 `python scripts/build_worker_sprites.py` 輸出至 `product/src/worker/male-*.webp`。

## 外部熱替換流程
若需以手繪或外部工具微調任何動作圖或部件圖，只需以相同純綠幕（`#00FF00`）網格覆蓋 `assets-src/` 下對應 PNG，再執行：
```powershell
python scripts/build_worker_sprites.py
python scripts/build_onigiri_mc_rig.py
```
