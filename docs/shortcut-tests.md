# 主持快捷鍵綵排

在主專案根目錄用 PowerShell 執行以下指令。需要已安裝相依套件的主專案及同層的 langcore-live2d-studio、Python Playwright 及本機 Edge 或 Playwright Chromium。

~~~powershell
npm --prefix product run build -- --output-path "$PWD/artifacts/e2e-static"
python e2e/rehearsal.py --suite shortcuts --gpu software --out artifacts/shortcut-check
~~~

套件只使用本機臨時測試資料、測試音及合成短片。瀏覽器以靜音及假媒體裝置啟動，毋須啟動變聲服務。測試先開一個控制台和主投影，再加入第二個控制台和靜音預覽。切勿把測試指向正式活動。

## 操作對照

在控制台或主投影按住 Shift，再按下表的實體字母鍵。先把焦點移出輸入欄。預覽頁沒有操作權。

| 按鍵 | 用途 | 測試辨認的指令 |
| --- | --- | --- |
| Shift+W | 歡迎 | welcome |
| Shift+C | 倒數 | countdown |
| Shift+H | 恭喜 | congrats |
| Shift+F | 邀請上台領獎合照 | claim_remind |
| Shift+V | 播放重抽提示 | void_redraw |
| Shift+A | 加碼打氣 | bonus_hype |
| Shift+L | 聆聽，專注表情 | listening |
| Shift+I | 引導名單，開心表情 | introduce |
| Shift+N | 點頭，專注表情 | name_nod |
| Shift+O | 合照，左手比心、右手持咪 | photo |

**Shift+V 只會播提示音。** 作廢及重抽仍要分開操作。測試監察瀏覽器有否送出抽獎或修改結果的請求，並核對結果紀錄、目前輪次、下一輪編號、已選獎項及資料版本均保持不變。

## 檢查流程

1. 在單控台、第二控台及主投影各試六張聲卡。每組首四段播放期間依次觸發四個手勢，核對伺服器收到的表情和道具、內嵌 Studio 收到的動作關鍵幀，以及投影回報的同一句播音編號。
2. 在兩個控制台及主投影分別檢查文字欄、長文字欄、選單、可編輯內容、輸入法合成、鍵碼 229、重複按鍵、欠 Shift、額外 Ctrl、Alt、Meta 和已攔截的按鍵。另在預覽頁試全部快捷鍵。這些操作都不應發出主持命令。
3. 長按及連按歡迎鍵，另一控制台亦按同一鍵，再雙擊倒數聲卡按鈕。每組只應播一次。重複請求可以被伺服器拒絕，不能形成另一段播放。
4. 自動讀兩個虛構名字。第一個名字播放期間按合照手勢，從第二控制台排入上台提示，再從投影重按同一聲卡。必須先完整讀完第一人，再插播一次，最後讀完第二人。插播不會改動讀名位置。
5. 全屏影片或純舞台期間，聲卡和手勢都應停用。返回手動模式播放加碼聲卡，再由第二控台按 Shift+X。主投影須確認停聲，按快捷鍵不能自行恢復。操作員在控制台按「恢復至待命」後仍應靜音，直至另按恭喜聲卡。

## 驗證引導方向及雙人交接

`Shift+I` 會按實際站位望向名單。測試從可見角色範圍和投影尺寸獨立算出目標方向，逐幀核對視線、頭部側傾、身體轉向及原有動作時間。左右兩側及名單位置另由 `introduce` 驗證。雙台次序測試 `races` 另有合成咪高峰及本機變聲器要求，參閱[測試矩陣](e2e-matrix.md)。

```powershell
python -B -X utf8 e2e/programme.py --case shortcuts introduce races --dist artifacts/e2e-static --out artifacts/key-check-01
```

- 在姓名或聲卡播放途中要求接手或手動聲卡。兩台及主投影不能靠翻頁或開抽跳過當句。已接通咪高峰後可以正常開抽。
- 將舊聲卡及接手要求延遲至急停及恢復後才送達。舊操作不可播音、開咪、交回另一個工作階段或取消較新的聲線選擇。
- 在 3A 備播連讀兩人期間，主投影誤按接手，另一台重選備播，再要求切回自動。當句結束前翻頁會被擋。兩個名字各播一次，待操作員核對後再繼續。

## 查看報告

檢查輸出目錄內 summary.json 的 success 及 metrics.shortcuts。預期結果如下。

| 項目 | 預期 |
| --- | --- |
| ignored | 360 個模擬無效鍵盤事件 |
| matrix | 三個操作位置各完成 W、C、H、F、V、A |
| gesturesDuringSpeech | 12 次播放期間的手勢核對 |
| staticPoseRelease | 先用後台按「拿筷子吃飯」再「雙手待機」，然後「Q彈律動舞」再「主持標配」。在 Studio 實際繪製時確認前一個動作有出現。換姿勢 350 毫秒後直到原有後段節拍，不再見碗、咀嚼、抬腳或抬帽。 |
| starts、sourceStarts | 各 25 次，各自核對播放編號及主音路 Web Audio 音源數 |
| ended、cancelled、names | 24 次正常播畢、1 次刻意急停、2 個名字讀完 |
| lotteryWrites | 0 次抽獎或修改結果 |

測試用瀏覽器事件模擬輸入法及系統保留組合鍵。真正的 Windows 鍵盤配置、輸入法攔截、擴音器輸出和現場人物動畫觀感仍須在演出機確認。
