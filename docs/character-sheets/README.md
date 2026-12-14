# 年會角色標準設定圖與熱替換規範（Character Master Sheets）

本目錄保存百農社／華御結年度聚餐舞台的三套標準角色設定圖：

1. **`onigiri_mc_sheet.png` — AI MC（無頸 3D 飯糰吉祥物）**
   - 造型特徵：立體米粒三角飯糰身、斜戴黑金小禮帽附圓形飯糰徽章、金色領結、海苔紋黑金西裝外套配 `"AI MC"` 名牌、白手套（右手持 `"Good Food Brighter People"` 麥克風、左手揮手致意）、短黑皮鞋，含正面、側面、4 組表情與 3 件年會專屬道具。
   - 現用 v2 角色由私人 `aimc/` 目錄內的 35 張編號 RGBA 圖層製成。腳本會在獨立目錄重製，並核對檔案和各部件支點。詳見[離線重製與還原](../rig-rehearsal.md)。

2. **`staff_female_sheet.png` — 華御結女店員（Q 版待機補貨員）**
   - 造型特徵：卡其色報童帽、深棕側馬尾、白短袖 T 恤（左胸紅色華御結圓形三角標誌、右胸乾淨 `"HANA"` 名牌）、深藍牛仔短圍裙、牛仔長褲、白球鞋。
   - 動畫來源：`assets-src/workers/female_{walk,put,wave}_grid.png`，由 `python scripts/build_worker_sprites.py` 自動去背消溢色、對齊腳底基準線（`y = 490`）並瘦身為 `384×512` 透明 WebP 序列幀（`product/src/worker/female-*.webp`）。

3. **`staff_male_sheet.png` — 華御結男店員（Q 版待機補貨員）**
   - 造型特徵：卡其色報童帽、俐落短黑髮、圓框黑眼鏡、白短袖 T 恤（紅標誌＋乾淨 `"HANA"` 名牌）、深藍牛仔短圍裙、炭黑長褲、白球鞋。
   - 動畫來源：`assets-src/workers/male_{walk,put,wave}_grid.png`，同樣由 `python scripts/build_worker_sprites.py` 輸出至 `product/src/worker/male-*.webp`。

## 店員圖格及飯糰重製
店員使用純綠幕（`#00FF00`）圖格。更新店員專用的 `assets-src/workers/` 素材後，可重建店員序列。

```powershell
python scripts/build_worker_sprites.py
```

飯糰使用已對位的透明圖層。以下指令從原圖重製一套獨立副本，並唯讀比對相鄰 Studio。輸出目錄必須尚未建立。重新繪製任何部件後須另行審核和建立新版本的核對清單。

```powershell
python scripts/build_onigiri_mc_rig.py --input-root aimc --output-root artifacts/rig-check --reference-root ../langcore-live2d-studio
```
