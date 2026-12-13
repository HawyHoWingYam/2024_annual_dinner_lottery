# 實際人像偵測回歸

原有[整機長測](soak-test.md)以活動圖案維持 720p30 視訊和工作量。此項另用固定參考相片檢查真正的正向偵測與消失。測試只讀公開素材，透過 Chromium 的本機檔案攝影機提供畫面，不開啟電腦鏡頭和實體咪。相片不會送到抽獎伺服器，投影和 Studio 的偵測程式照常執行。

## 重跑

在主庫根目錄執行。需要[瀏覽器測試環境](ci.md)、最新前端建置、配對 Studio、本地模型與 FFmpeg。若 PATH 沒有 FFmpeg，測試亦接受 `artifacts/capture-deps` 的 `imageio-ffmpeg`。每次只建立一份約 498 MB 的臨時 Y4M。首次取用素材才需要連網。

```powershell
python -B -X utf8 e2e/landmarks.py --fetch
python -B -X utf8 e2e/landmarks.py --dist artifacts/e2e-static --out artifacts/detect-01
```

已備妥素材時可略過第一行。重跑請用新目錄，可加 `--mode face`、`--mode upper` 或 `--mode full` 單獨驗一項。輸入來自 [MediaPipe 測試素材清單](https://github.com/google-ai-edge/mediapipe/blob/master/third_party/external_files.bzl)及[官方偵測測試](https://github.com/google-ai-edge/mediapipe/blob/master/mediapipe/tasks/python/test/vision/holistic_landmarker_test.py)。下載器鎖定儲存版本，逐檔核對 SHA-256。相片只供本機測試，請勿連同工具提交或發佈。

| 模式 | 輸入 | 必須見到的訊號 |
| --- | --- | --- |
| 面捕 | `portrait.jpg` | 面部。不可沿用手腳及身體訊號 |
| 上半身 | `male_full_height_hands.jpg`，取原圖 `(18,38)` 起 600 × 580 區域，保留頭、軀幹、雙肘、雙手 | 身體、左手和右手 |
| 全身 | `pose.jpg` | 身體、左腳和右腳 |

**構圖影響結果。** 首次把整張直幅全身相縮入 720p 橫幅，82 次狀態回報中見到軀幹 66 次，雙手各 0 次。改用上述上半身取景，錄到 29 次軀幹及雙手同時有效。測試沒有放寬辨識門檻。開場前應按實際模式讓雙手有足夠像素並保持在鏡頭內。該相片的人物戴口罩，不能用它判斷面部追蹤準確度。全身案例也只驗證軀幹與兩腳，三個案例沒有證明所有關節同時可用。

## 失去追蹤

1. 首 9 秒以 1280 × 720、30 fps 重複同一張相片。取得多幀新鮮資料，確認瀏覽器的工作執行緒實際處理影格。
2. 跟隨約 3 秒黑畫面。後台須警告，原模式維持，沒有自動開咪。舊資料不能視作新追蹤。
3. 再次見到人物時仍要等候操作員確認。按重連後，應沿用原有視訊串流，監察通道重新有效。若可見面部，另測校正。最後由操作員選回無鏡頭模式。

每個模式的 `channels.json` 記錄訊號時序，`summary.json` 保留測試結論。相片能覆核偵測、消失、重現及手動恢復。真人移動時的左右方向、腳步重心、遮擋、環境光與端到端延遲需另作現場驗收。
