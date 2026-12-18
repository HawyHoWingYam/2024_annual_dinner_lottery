# 同一句粵語，聽飯糰點樣演繹

以下係製作及試聽流程。新一批完整音檔要在本機另行生成。現成綵排繼續用 [20 句 AI 主持](automatic-host.md)。

**先試「元氣」的興奮、緊張、感動三個版本。** 製成後，在附加此批次的[綵排室](rehearsal-room.md)選「聽飯糰 70 種開獎演繹」，或直接在本機開 `artifacts/opening-lab-01/index.html`。不用開直播、鏡頭或咪高峰。這一批只有虛構開獎稿，未經核音。

> 開獎喇！邊位咁好彩呢？

1. 選「情緒連聽」，先揀女聲和元氣。按一下自然取消預選，保留興奮，再依次加緊張和感動。按「連聽所選」。第一句有沒有帶起現場氣氛？第二句有沒有等台下反應的空間？「呢」字聽起來像真的在發問嗎？
2. 換男聲，保持順序重聽一次。再固定聲線及情緒，試親切和沉穩。切換聲線、性格或試聽方式即停，隨時可按 Esc。
3. 用「估情緒」聽一段，先憑耳朵判斷，再揭曉。用「同稿盲聽」比較原節奏和新全句。每次洗牌都重新隨機決定次序。兩段各自由頭到尾播完才可揭曉。留意字調、呼吸、拖音、收尾和角色是否還是同一個。揭曉會標記處理過的重音和停頓。
4. 本頁不保存喜好，亦不會記作[五席核音](listening.md)。不能只憑音高範圍、波形、停頓長短或檔案不同就判定聽眾一定能分辨五種性格或七種情緒。

## 呢一批改咗啲咩

| 輸入 | 做法 |
| --- | --- |
| 同稿 | 原節奏取自示範獎 P3 的同角色錄音。新版本逐句用 VoxCPM2 合成，保留兩把聲各自的同一段 AI 參考。生成時可用不同標點引導停頓，畫面稿及正式比對文字不變。 |
| 性格 | 元氣、鬼馬、親切、沉穩、大方。控制說話習慣及節奏。 |
| 情緒 | 自然、開心、興奮、驚喜、緊張、感動、俏皮。獨立給每句演繹指示。鬼馬配俏皮同樣有效。 |
| 後製 | 以原句連續語音做細微音量起伏，保留粵語字調。只在可辨的氣口中心連續足夠安靜時修改空白，兩邊保留收音。接不上可靠的分句點就保留原句。兩版全部以同一響度目標、同一峰值上限製成。所以盲聽比較的是整體成品，不能單獨歸因於模型指令。 |
| 動作 | 解碼後估算「開獎喇」三個字和後面六個字之間的停頓，配合扇、眼神及嘴形。若「邊位」後另有長停頓，優先考慮約三分之一有聲時間的分句點。若無把握則保留原動作，嘴巴開合仍跟隨最終播出的音訊。 |
| 姓名 | 此批沒有姓名，亦不修改任何舊讀名。正式部門及姓名仍須逐一試聽。 |

## 重製合成試音

呢一批固定用 CPU 跑 VoxCPM2，沿用 Python 3.12 和 llama.cpp `b13171`，預設種子 `76`、3 條執行緒，每句上限 160 個 token。要用 Blackwell 工作站另製版本，可參閱[聲音製作](voice-production.md)的 `render_voice_gpu.py` 八個後端和 `align_visemes.py --backend ctc` 嘴形對齊做法。

沿用[同稿比較](delivery-lab.md)的本機工具、指定版本及兩段已驗證的合成聲音。先準備 `demo-speech-v1` 及 v3。無須真人錄音或上網。原始合成、試音和備選目錄均留在 `artifacts/`。同一批可以接續生成，已輸出的比較頁則不會覆寫。

~~~powershell
python -B -X utf8 server/scripts/opening_readings.py --group all --dry-run --out artifacts/opening-readings-03
python -B -X utf8 server/scripts/opening_readings.py --group axes --out artifacts/opening-readings-03
python -B -X utf8 server/scripts/opening_compare.py --recordings artifacts/opening-readings-03 --study axes --out artifacts/opening-study-01
python -B -X utf8 server/scripts/opening_readings.py --group all --out artifacts/opening-readings-03
python -B -X utf8 server/scripts/opening_compare.py --recordings artifacts/opening-readings-03 --out artifacts/opening-lab-01
python -B -X utf8 server/scripts/opening_compare.py --verify artifacts/opening-lab-01
if ($LASTEXITCODE -ne 0) { throw '試音來源與比較頁不符' }
~~~

`axes` 先做 22 組，涵蓋兩把聲在元氣下的完整七種情緒及自然情緒下的五種性格。`--study` 的試聽 WAV 只作檢查，不可用作替換。如「開」或「呢」聽不清，先以 `--only male_host/calm/tense --seed 31` 之類的單一選擇另合成，再用 `--pick male_host/calm/tense=31` 明確指定重製版本。核對會重新讀取原始錄音、合成記錄、兩段聲音參考、同稿對照，並重建頁面及度量。試聽機只需比較頁。若要把部分聲音交給核音員，請用[候選流程](voice-candidate.md)，不能把綵排包直接安裝到活動。

## 覆測

~~~powershell
python -B -X utf8 e2e/opening_browser.py --source artifacts/opening-lab-01 --out artifacts/opening-ui-01
python -B -X utf8 e2e/automatic_candidate.py --opening artifacts/opening-lab-01
~~~
