# P0A 硬閘口｜Menti Basic 真機試玩（10 分鐘）

只用測試代號。將原檔、欄位對照、答案及報告放在受限資料夾，勿上載到 Git。CLI 的 GO 只代表欄位可用，未核對名單，亦未放行 P2。

## 0–2 分鐘｜開場

- [ ] 用正式 Basic 帳戶另開測試簡報。先放一題固定選項暖場投票（不計分），再放三題 Quiz Competition → Select Answer，全部開 Time-based，每題 20 秒。隱藏或刪除 Leaderboard。
- [ ] 記下 Session、題序、正確選項（例如 A、B、C）及每部手機的作答紀錄。準備兩至三部真手機，分開瀏覽器工作階段。

## 2–5 分鐘｜試答及重連

- [ ] 甲輸入有效暱稱 `583723`，第一題立即答對。鎖屏後解鎖，返回原連結，檢查暱稱及累計分。第二題答對，第三題等倒數剩餘少於 0.5 秒才按正確答案，記下有否獲接納及實得分。
- [ ] 乙輸入錯碼 `583726`，依次答錯、漏答、答對。核對錯答及漏答各得零分，錯碼須被隔離。
- [ ] 另開一輪測重複暱稱，甲及乙都輸入 `583723`，刻意取得不同分數。記下平台有否改名或拒收。若匯出兩筆同碼，兩筆都應標為 DUPLICATE_CODE。每輪分開匯出，勿混合場次。

## 5–8 分鐘｜匯出及重播

- [ ] 記低封題時間，在 Results → Export results → Spreadsheet (XLSX) 按匯出，量度按掣至下載完成、下載完成至解析完成、封題至可揭榜三段時間。等下載完成才用原檔，勿用 Excel 另存。
- [ ] 在專案根目錄執行 `npm --prefix interaction run p0a -- --help` 查看參數及結束碼。成功（GO、NEEDS_MAPPING、`--help`、`--dry-run`）為 `0`，NO_GO 為 `2`，參數、檔案或 JSON 錯誤為 `1`。加上 `--json`，出錯時會輸出 `{ ok: false, error }`。
- [ ] 正式檢查前先用 `--dry-run` 核對參數、原檔是否可讀、兩份 JSON 是否物件，以及 `--out` 有否與輸入檔同名同路徑。預檢不會解析 XLSX 或寫入報告。未有欄位對照或答案時可略去相應參數，需要文字摘要可略去 `--json`。

```powershell
npm --prefix interaction run p0a -- "<path.xlsx>" --dry-run --questions 3 --mapping mapping.json --answer-key answers.json --out report.json --json
```

- [ ] 執行以下指令。第一行快速看欄位，第二行按三條正式題檢查並保留報告。

```powershell
npm --prefix interaction run p0a -- "<path.xlsx>"
npm --prefix interaction run p0a -- "<path.xlsx>" --questions 3 --out report.json
```

- [ ] 逐表核對 Session、穩定參加者鍵、暱稱、原始總分 S、答對題數 C 或逐題答案。重連前後須為同一人。跨表只按完全相同的鍵配對，切勿按行序。
- [ ] 如需對照，將報告內的 `mappingTemplate` 另存為 `mapping.json`，核實欄名及剔除暖場題。無 C 時用實際題欄名及匯出答案文字填寫 `answers.json`，例如 `{"Q1":"A","Q2":"B","Q3":"C"}`。只加所需參數。

```powershell
npm --prefix interaction run p0a -- "<path.xlsx>" --questions 3 --mapping mapping.json --answer-key answers.json --no-redact --out replay.json
```

只在私人電腦用 `--no-redact`。報告會顯示未遮蓋的樣本及 `rowChecks`，可按原始行號查閱 C、S、換算分或隔離原因。切勿投影。

## 8–10 分鐘｜人手覆核及裁決

- [ ] 每題獲接納的正確答案應得 500–1,000 原始分。逐人手算 C、S，核對整數範圍 `0 ≤ C ≤ 3`、`500C ≤ S ≤ 1000C`。不能從 S 反推 C。預設 W=15 時，顯示分為 `(35000C + 15S) / 500`。逐行對照原檔及手算表，再以相同參數重跑，核對 SHA-256、隔離原因及人數。保存兩次結果及手算表。
- [ ] 封題至揭榜目標 20–45 秒。演練到 45 秒仍未就緒即轉過場，保留原 Session、題表及規則，交指定裁決人按預告期限處理。另以 700 人匯出檔驗證約 0.2 秒解析目標。

| 判斷 | 行動 |
| --- | --- |
| GO，且真機配對、計分、例外處理及重播全數吻合 | 保存證據，確認 P0A 通過才開發 P2。 |
| NEEDS_MAPPING、未有答案、檢查待完成或有未解釋差異 | 暫停放行，修正對照或補測後重跑。 |
| NO_GO，或開賽前仍無法核實 | 停止 P2，賽前改用 Menti 原生 Time-based 末頁 Top 10 榮譽榜。私下核對暱稱，只公布有效代號。取消本機換算及前 50 名抽籤，未另批獎項只作表揚。賽後不可轉制。 |
