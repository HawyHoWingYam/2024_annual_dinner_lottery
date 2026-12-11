# 飯糰小店最終視覺資產與人物動畫規格

## 狀態

主舞台使用透明 WebP 店面與輕量化 `384 × 512` 透明 WebP **一男一女交替店員影格**（舊版 PNG 影格仍保留供分鏡／原型頁相容參考）。貨架和飯糰是 SVG；開獎時，Canvas 繪製飯糰雨，得主姓名由 HTML 顯示；右側前景另嵌入有界 `480 × 640` 透明 AI MC 主持副屏（`#avatarStageSlot`）。

## 核心決定

- **人物：** 主舞台使用 `product/src/worker/` 下的 `female-{walk,put,wave}-*.webp` 與 `male-{walk,put,wave}-*.webp` 透明 WebP 序列幀（`384 × 512`，統一可見高度 `426 px`、腳底基準 `y=490`，無需在 `put` 階段額外 CSS `scale` 補償）。三角色標準設定圖與提示詞見 `docs/character-sheets/`，由 `python scripts/build_worker_sprites.py` 從 `assets-src/workers/` 自動去背與腳底對齊生成。
- **場景：** 店鋪底圖固定不動。下一輪獎品預告牌（`#stagePrizeBoard`）精簡嵌於 `華御結 HANA-MUSUBI` 招牌下方奶油色牆面；中央貨架在底圖前升降，店員走在貨架前方，AI MC 停靠右側前景迎賓並以 20Hz `AVATAR_GAZE` 視線跟隨上架店員，屋頂艙門疊在深炭灰門楣上。
- **排隊補貨：** 六位店員（依 `restockCycles` 一女一男交替）手持飯糰由左向右排隊，隊伍逐步往右前進；最右側店員到達貨架後，先播放抬手放飯糰、再放下手的六格動作（第 05 張入架），接著切換為轉頭對觀眾微笑／眨眼揮手的八格離場動作（`*-wave-01..08.webp`），沿右側通道慢慢走出舞台。離場動畫與補貨週期分開運行，後續店員可以接續上架；右側離場隊伍保持與左側候補隊伍相近的間距。新店員從左側加入隊尾。
- **舊版 PNG 相容影格：** `anim-walk-01.png`–`anim-walk-08.png`、`anim-put-01.png`–`anim-put-06.png`、`anim-carry-01.png`–`anim-carry-08.png` 仍保留於 `product/src/worker/` 供 `storyboard/` 與 `stage-design-prototype.html` 參考。
- **換架：** 滿架向下完全離開展示區後，空架才由下方升入；貨架交換期間排隊店員停止移動，空架完全到位才恢復補貨。
- **抽獎流程：** 屋頂艙門開啟 → 大量無姓名飯糰從屋頂向上、向左右密集噴發並飛越畫面上緣消失 → 新一波飯糰從畫面上方進入，形成鋪滿全螢幕的密集飯糰雨 → 雨幕完全落下並消退 → 每位得獎者各有一顆飯糰先停穩 → 姓名最後顯示在飯糰中央。
- **姓名：** 不出現在待機飯糰或飯糰雨中；只在得主飯糰停穩後由 HTML 文字層呈現，不烘焙在圖片中。

## 資產目錄

### 人物 WebP（現行主舞台）與舊版 PNG

位置：`product/src/worker/`

現行主舞台統一採用 `384 × 512` 透明 RGBA WebP（人物可見高度統一 `426 px`，腳底基準統一對齊 `y=490`），較舊版 `1536 × 1536` PNG 節省約 85% 貼圖記憶體，且三組動作切換時無需 CSS 縮放補償：

| 檔案 | 用途 |
|---|---|
| `female-walk-01.webp`–`female-walk-08.webp` | 女店員手持飯糰連續步行影格（卡其報童帽、側馬尾、`HANA` 名牌、牛仔圍裙與牛仔褲） |
| `female-put-01.webp`–`female-put-06.webp` | 女店員上架六連格；第 05 張將飯糰加入貨架 |
| `female-wave-01.webp`–`female-wave-08.webp` | 女店員轉頭微笑／眨眼向觀眾揮手向右離場影格 |
| `male-walk-01.webp`–`male-walk-08.webp` | 男店員手持飯糰連續步行影格（卡其報童帽、圓框眼鏡、`HANA` 名牌、牛仔圍裙與炭黑長褲） |
| `male-put-01.webp`–`male-put-06.webp` | 男店員上架六連格；第 05 張將飯糰加入貨架 |
| `male-wave-01.webp`–`male-wave-08.webp` | 男店員轉頭微笑向觀眾揮手向右離場影格 |
| `anim-walk-*.png` / `anim-put-*.png` / `anim-carry-*.png` | 舊版單一店員 PNG 影格，保留供分鏡頁與素材原型頁相容引用 |

### 序列幀裁切與尺寸基準

- 現行男女店員三組動作網格（`assets-src/workers/{female,male}_{walk,put,wave}_grid.png`）由 `python scripts/build_worker_sprites.py` 自動執行綠幕漫水去背、消綠邊與連通域腳底對齊。
- 全部 44 張輸出皆為透明 RGBA、`384 × 512` WebP 畫布，可見人物高度統一 `426 px`，腳底統一落在 `y=490`；三組姿勢切換時無需任何 CSS `scale` 補償，主體位置穩定不跳動。
- 上架六連格動作依序為：01 手持飯糰、02 舉起、03 舉過頭、04 伸手送出飯糰、05 放開飯糰並收手、06 手臂自然放下。程式在第 05 張顯示時將飯糰加入貨架，隨後切換為轉頭向觀眾微笑／眨眼揮手的八格離場序列（`*-wave-01..08.webp`）。

目前沒有以 `01.png`–`08.png`、`11.png`–`14.png` 或 `21.png`–`24.png` 命名的實際動畫檔案；這些編號只出現在較早的視覺規格草稿中。
### 店面底圖與 SVG 物件

位置：`product/src/img/`

- `onigiri-plain.svg`：無姓名飯糰；用於貨架與得主飯糰。
- `onigiri-rain.svg`：與標準飯糰造型一致的無陰影濾鏡版本；專供大量移動的揭曉噴發與雨幕使用，避免每顆動畫粒子重複套用 SVG 陰影濾鏡。
- `onigiri-shelf.svg`：三層滿載展示架參考圖；主舞台由空架加上動態飯糰呈現補貨進度。
- `onigiri-shelf-empty.svg`：三層空架；目前補貨與換架動畫使用此 SVG。
- `onigiri-shopfront.webp`：華御結待機店面，底圖來自 `doc/店鋪待機.jpg`，右側固定陳列取自 `doc/右側商品層架.jpg`。店外透明；滿載商品架不參與中央貨架的升降。桌機版將獎項和抽獎操作放在舞台下方，讓整組店面依可用寬高等比放大。
- `onigiri-shopfront.svg`、`onigiri.svg`、`onigiri-half.svg`、`shop-background.svg`：舊視覺或原型參考素材，不是目前待機底圖。

舊員工 SVG（例如 `worker-teal.svg`、`worker-coral.svg`、`worker-master.svg`）已移除，不應重新加入人物流程。

## 主舞台人物動畫

實作位置：`product/src/lottery/index.js`

### 動畫流程

1. 建立空貨架，使用 `onigiri-shelf-empty.svg`；飯糰以 `onigiri-plain.svg` 逐顆疊加，容量為三層、每層十顆。
2. 六位店員（一女一男交替）手持飯糰由左向右排成一列；最右側一位是即將上架的店員。
3. 店員走向展示架時，整列其他店員也緩緩往右移動補位；手持飯糰依性別使用 `female-walk-01..08.webp` 或 `male-walk-01..08.webp` 影格。
4. 店員抵達貨架後依序播放 `*-put-01.webp`–`*-put-06.webp`：舉起飯糰、伸手至貨架；第 05 張呈現放開飯糰並收手，此時才將飯糰加入貨架；第 06 張為收尾姿勢。接著切換轉頭對觀眾微笑／眨眼揮手的 `*-wave-01..08.webp` 影格，以穩定步速沿右側通道走到舞台外後才移除。離場動畫獨立運行，後續店員可接續上架，離場間距維持與候補隊列相近。新店員從畫面左側加入隊尾。
5. 三十個空位補滿後，隊列在貨架交換期間停住；滿載貨架必須先完全向下退出，空架再由下向上到位，之後才恢復隊列並繼續上架。
6. 抽獎期間暫停補貨時間軸，打開屋頂艙門，無姓名飯糰從艙口向上、向左右密集噴發並飛出畫面上緣；噴發飯糰消失後，再讓另一批飯糰從上方進入，形成鋪滿全螢幕的密集落雨。
7. 等所有雨滴落下、雨幕消退後，依 `winners.length` 建立得主飯糰；先讓飯糰停穩，再逐一顯示姓名。獎項名稱可在飯糰下方顯示，姓名本身保持在飯糰米白區中央。
8. 桌機按本次實際得獎人數顯示飯糰卡片：1、2、3、4、5 人每人數一種尺寸，10 人使用最小尺寸分成兩列、每列五位。其他人數沿用自適應排列；人數不影響飯糰雨。
9. 揭曉動畫結束後清除臨時飯糰，恢復店員補貨循環。

### 重要實作規則

- WebP / PNG 的透明背景由瀏覽器直接保留，不要用 CSS `mix-blend-mode` 或背景色去背。
- 主舞台人物影格實際動作：`*-walk-*` 是雙手捧飯糰步行，`*-put-*` 是上架六連格（第 05 張入架），`*-wave-*` 是放完後轉頭對觀眾微笑／眨眼揮手向右離場。
- 店員隊伍前進或補位時，使用持飯糰影格，以 12 幀／秒循環播放；抵達貨架後依序播放六張上架影格（全組已於建置期統一對齊 `426 px` 高度與 `y=490` 腳底基準，無需 CSS `scale` 放大）。第 05 張呈現放開飯糰並收手，此時才新增貨架飯糰；第 06 張後切換揮手離場影格，同樣以 12 幀／秒循環向右離場。完全離開舞台後才移除。每位店員的離場動畫與補貨週期分開，讓右側形成間距接近候補隊列的連續人流；抽獎和貨架交換期間，候補隊伍及尚未離場的店員都要暫停。
- 飯糰雨分為兩段：先由屋頂艙口迅速噴出大量飯糰，沿緊密交錯的扇面向上、向左右持續約 2 秒；噴發飯糰逐顆越過畫面上緣並消失，不在螢幕頂端停留，也不折返下落。接著由畫面上方另起密集雨幕，以均勻交錯的隊列從上到下鋪滿全畫面，持續約 2 秒。雨幕完全消退、得主飯糰停穩前不得顯示姓名。
- 大量飛行飯糰由單一 Canvas 繪製，不建立數百個各自動畫的 DOM 元素；噴發與落雨使用不帶 SVG 陰影濾鏡的 `onigiri-rain.svg`，每顆以單次 Canvas 仿射矩陣設定位置、縮放與旋轉，避免逐粒 `save`／`restore` 狀態堆疊，並只更新目前活動中的粒子階段。粒子密度不因效能優化而降低。
- **調整揭曉時間：** 在 `product/src/lottery/animationConfig.cjs` 修改 `roofBurstDuration`（屋頂持續噴發秒數）與 `fullScreenRainDuration`（全螢幕落雨秒數）。預設各為 2 秒；這是建置時設定，修改後重新執行 `npm --prefix product run build`；不在抽獎頁面顯示操作設定，避免活動中誤觸。若瀏覽器啟用減少動態效果，程式會自動縮短這兩段動畫。
- 貨架容量以 `logisticsModel.cjs` 的 `SLOT_COUNT` 為準，必須和三層各十個位置一致。
- 抽獎結果持久化仍由既有 `/saveData` 與 `/saveLotteryResults` 流程處理；改動畫不可改動抽獎模型或得獎者名單。

## 關鍵幀 SVG

位置：`product/src/lottery/storyboard/`

### 已改用 PNG 人物的分鏡

| 關鍵幀 | 參考人物資產 |
|---|---|
| `01-idle-queue.svg` | `anim-walk-01.png`–`anim-walk-08.png` 手持飯糰列隊 |
| `02-approach-shelf.svg` | 手持飯糰影格，靠近空位 |
| `03-place-riceball.svg` | `anim-put-01.png`–`anim-put-06.png` 上架動作六連格（裁切與尺寸規格見上節） |
| `04-continue-walking.svg` | `anim-carry-01.png`–`anim-carry-08.png` 空手離場影格 |
| `05-rack-full.svg` | 店員暫停補貨，讓出滿架視線 |
| `08-restock-resumes.svg` | 手持飯糰影格重新開始補貨 |
| `09-roof-opens.svg` | 屋頂出貨口打開，飯糰雨開始前的參考畫面 |

### 不需要人物 PNG 的分鏡

- `06-full-rack-lowers.svg`：只表現滿架向下退出。
- `07-empty-rack-rises.svg`：只表現空架上升、滿架下降。
- `10-rice-rain-fullscreen.svg`：飯糰雨遮滿全畫面。
- `11-winners-settle.svg`：得獎飯糰停在中央，尚未顯示姓名。
- `12-names-reveal.svg`：姓名顯示在得獎飯糰中央。

分鏡頁：`product/src/lottery/storyboard/index.html`

## 素材總覽頁

檔案：`product/src/lottery/stage-design-prototype.html`

此頁展示：

- 飯糰與滿／空貨架 SVG。
- 現行華御結店面 WebP，以及舊版舞台背景 SVG 參考。
- `anim-walk-01.png`–`anim-walk-08.png` 手持飯糰步行影格。
- `anim-carry-01.png`–`anim-carry-08.png` 空手向右步行影格。

此頁只是素材總覽；主舞台會用六位店員形成佇列，隊首逐一上架並沿右側通道離場，新店員從左側加入隊尾。

## Build 複製規則

`product/webpack.config.js` 會把下列內容複製到 `product/dist/`：

```text
src/img       → dist/img
src/worker    → dist/worker
src/lottery/stage-design-prototype.html → dist/lottery/stage-design-prototype.html
src/lottery/storyboard                  → dist/lottery/storyboard
```

如果新增或替換人物影格，必須確認檔案仍位於 `src/worker/`，不需要修改 Webpack 設定。

## 重新生成店員序列幀的提示詞與管線規格

詳見 `docs/character-sheets/README.md`。生成或熱替換影格時，必須遵守：

- 以 `docs/character-sheets/staff_female_sheet.png` 與 `staff_male_sheet.png` 為角色一致性基準（修正胸口名牌為乾淨 `HANA` 樣式）。
- 原始綠幕網格圖存放於 `assets-src/workers/{female,male}_{walk,put,wave}_grid.png`，執行 `python scripts/build_worker_sprites.py` 自動去背並對齊輸出 `384 × 512` 透明 WebP（人物高度 `426 px`、腳底 `y=490`）。
- 不要白底、棋盤格、地板、文字、編號、格線或浮水印；不要裁切頭、手、腳或報童帽。
- `walk` 組（8 格）只生成雙手捧住同款飯糰的連續步行影格；`put` 組（6 格）保留抬手放置飯糰（第 5 格離手）的連續動作；`wave` 組（8 格）生成放下飯糰後轉頭對觀眾微笑／眨眼揮手向右離場的步行影格。

## 桌機揭曉驗收（1440 × 900）

以虛構名單驗證，依序揭曉 1、2、3、4、5、10 位得主時，飯糰寬度為 405、330、272、226、194、152 px。10 位得主分成五欄兩列；設定抽 10 人但實得 3 人時是 272 px；6 人仍採自適應排列。一般動畫速度下也驗證了 30 顆滿架、換上空架、開獎及補貨恢復。

截圖：[待機](../../../artifacts/desktop-lottery/idle.png) · [1 人](../../../artifacts/desktop-lottery/winner-1.png) · [10 人](../../../artifacts/desktop-lottery/winners-10.png)。

## 驗證結果（2026-11-05）

- `npm --prefix product test`：7/7 通過；`npm --prefix product run build`：成功。Webpack 顯示既有的 Browserslist 資料過舊及大型 PNG 效能警告。
- 瀏覽器桌面測試（1627 × 954）使用攔截儲存 API 的虛構得主確認：屋頂噴發後由獨立飯糰雨接續、雨散後先顯示得主飯糰再顯示姓名，完成後清除 Canvas 並恢復補貨；減少動態效果路徑也完成完整揭曉。
- 瀏覽器已確認六位店員手持飯糰排隊，隊列往右補位；店員上架後切換空手影格往右離場。
- 已逐張核對六張 `anim-put-*` 與來源圖：動作順序為手持、舉起、舉高、伸手送出飯糰、放開飯糰並收手、手臂自然放下；飯糰在第 05 張加入貨架。裁切完整保留人物與手中飯糰，沒有相鄰格混入或獨立殘片。
- 六張上架影格統一為 560 × 640，人物可見高度約 524–527 px，腳底基準約 y=610；主舞台僅在上架動作期間放大上架 PNG，瀏覽器實測上架／步行畫面高度一致且腳底對齊。
- 瀏覽器已確認店員按 `anim-put-01` 至 `anim-put-06` 播放，接著切換空手行走影格；貨架計數只在第 05 張從 7 增至 8。
- 瀏覽器追蹤確認滿架到 30 顆時，隊列進入暫停；滿架移出後展示窗短暫為空，空架才升起，到位後隊列才恢復。
- 400 px 寬手機畫面實測文件寬度等於 viewport，沒有水平溢出；窄畫面中的店員列隊與補貨仍可見。
- 瀏覽器載入仍有 4 個既有獎品縮圖路徑 404（`iphone.png`、`ipad.png`、`giftcard.png`、`coffee.png`）；另有 `favicon.ico` 404，與店員動畫無關。

Build 目前有 5 張 PNG 超出 Webpack 建議的單檔大小門檻，屬效能警告而非打包失敗：`inspect-set-01.png`、`inspect-set-02.png`、`key_frames_set_01.png`、`key_frames_set_02.png` 與來源圖 `worker_put.png`。獎品縮圖 `iphone.png`、`ipad.png`、`giftcard.png`、`coffee.png` 和 `favicon.ico` 的 404 與人物動畫無關。

## 維護檢查清單

- [ ] 新人物影格放在 `product/src/worker/`。
- [ ] 編號仍屬於正確的三組之一。
- [ ] 新增或重製影格後，核對裁切未切掉人物、手或飯糰，未混入相鄰格或透明殘片，並確認動作順序、可見高度及腳底基準一致。
- [ ] 主舞台不再引用員工 SVG。
- [ ] 分鏡中的人物引用使用 `../../worker/*.png`。
- [ ] `npm --prefix product run build` 成功。
- [ ] `npm --prefix product test` 全部通過。
- [ ] 使用瀏覽器確認人物實際切換，而不是只看靜態檔案存在。
