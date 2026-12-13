# A25　飯糰投影中斷與復原綵排

這個測試會啟動抽獎投影、兩個控制台、靜音預覽及隔壁工作區的 Studio。它會刻意令角色素材讀取失敗及中斷 WebGL。請在綵排環境執行，避免跟正式演出爭用圖像資源。

## 執行

需要已安裝相依套件的主專案及同層的 langcore-live2d-studio、Python Playwright 和本機 Edge 或 Playwright Chromium。從主專案根目錄執行下列 PowerShell 指令。測試用的靜態檔和報告各自放在 artifacts 下。

~~~powershell
npm --prefix product run build -- --output-path "$PWD/artifacts/e2e-static"
python e2e/rehearsal.py --suite rig --gpu software --out artifacts/rig-check
~~~

軟件渲染用於可重複觸發 WebGL 故障。在正式電腦綵排時可另跑一次，保留第二份報告。

~~~powershell
python e2e/rehearsal.py --suite rig --gpu d3d11 --normal --out artifacts/rig-check-d3d11
~~~

測試使用臨時目錄內帶有 synthetic.only 標記的虛構活動、測試音及即場產生的短 WebM。所有服務均在本機回環位址，瀏覽器使用獨立設定、假媒體及靜音輸出。這輪不啟動即時變聲服務，也不呼叫相機或咪高峰。測試結束會清理臨時活動。報告及截圖保留在指定輸出目錄。

## 驗收項目

| 操作 | 必須看到的結果 |
| --- | --- |
| 正常配對後重載主投影，攔截新頁首次載入飯糰的 rig.json | Studio 回報 rig-load-failed，主投影撤銷就緒並隱藏角色。解除模擬 503，再經 retry-rig 操作，收到第一個可見影格的 READY 後才顯示。 |
| 十次插播期間按暫停，隨即開應援扇 | 每次按次序收到 interrupted、stopped、configured。上一句的取消不能清走新扇，左手舉扇，右手持咪。 |
| 換雙螢光棒、頭帶，再回持咪 | 兩隻手只有指定姿勢。頭帶出現時高帽消失，除下頭帶後恢復高帽，舊道具全部移除。 |
| 倒數播放中在內嵌畫布觸發 WEBGL_lose_context，再恢復 | 控制台收到未就緒警告，角色隱藏。原本的演出模式和主音路保持不變。恢復後角色帶原有應援扇重新出現，投影音訊只完成一次。 |
| 另一段倒數途中開全屏影片 | 插播中斷，角色隱藏，內嵌頁收到暫停渲染指令。主投影影片解除靜音，預覽保持靜音。停片後原有內嵌頁恢復渲染，沒有自行續播倒數。 |
| 操作者明確切換至純舞台，再回手動模式 | 舊內嵌頁卸載，重新掛載後有新 READY 及後續渲染回報，只有一個 Studio 主投影。沒有自動接手、重播或開啟相機。 |

測試只用產品指令控制角色和播音。部件檢查用現有 AVATAR_STAGE_PING 讀取 visibleParts，並核對所有手臂、頭飾及道具。持咪對應飯糰原畫的 arm_R，並非獨立的咪高峰道具。WebGL 故障與恢復由瀏覽器擴展觸發，測試不會代發 READY 或模擬已播放回報。環境缺少此擴展會令測試失敗。

## 報告判讀

查看輸出目錄的 summary.json。完整通過時 success 為 true，metrics.rig 應有 10 次應援扇切換、12 個不同播音指令、12 次實際 Web Audio 音源啟動、1 個主持輸出連接及 1 次正常結束。其餘 11 次是測試刻意中斷的插播。程式同時比對每個播音編號、事件順序和播放回報，檢查預覽及控制台沒有主持音路。

可對照 rig-fan、rig-sticks、rig-headband、rig-microphone、rig-restored、rig-film 和 rig-remounted 的 PNG 截圖。若失敗，先查最後一步、失敗截圖及 browser.log。首次刻意阻擋素材時，瀏覽器日誌會有預期的 503。

部件清單是角色渲染器回報的可見設定，不能單靠清單判定遮擋、手持位置或流暢度。音路計數涵蓋瀏覽器內的主持輸出，影片聲音由獨立影片元素處理。仍須在演出機用實際投影及音響核對畫面、喇叭輸出及聲畫同步。
