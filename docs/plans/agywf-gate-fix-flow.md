# DWF 統一派工：原始 WF 與 AGYWF 的 Gate、同會話返工

狀態：已接入 AGYWF plan schema、Node gate、coordinator 返工與有界 `/compact` 嘗試。真實 Orca／AGY 驗收仍待完成。範圍是 `scenarios/code.md` 一般 GP 非 pool 路徑與明確指定的 AGY 寫入單元，不放寬強模型重試限制。

## 一份計畫，一套決策

DWF 主代理只規劃一次。沿用 `id`、`goal`、`files`、`lines`、`test`，加上相依關係及執行器選擇。下列為共用介面示意，不是現有 Pi 工具參數：

```text
dispatch({ executor: 'wf' | 'agywf', units, workspace })
unit = { id, goal, files, lines, dependsOn, test }
```

- 未明指 AGY 時走 WF。切換執行器不改單元內容、驗收標準或下游相依。第一版每次選一個執行器，不引入跨引擎排程。
- 主代理從專案測試或已核准的計畫選定 `test`，提交前固定命令、工作樹、範圍及逾時。不得由 worker 回報或日誌生成可執行命令。外部計畫須先確認授權。
- 原始 WF 是對齊基準，不修改 SubagentWorkflow、沙箱或原 WF 腳本。DWF 共用派工輸入、驗收政策及結果契約；只有 AGYWF 端轉譯，返工及額度只由其 coordinator 管理。不要在 DWF 外層再包一輪重試。
- `byModule`、`guarded` 是原腳本內部函式，沒有可直接共用的匯出 API。以相同案例驗證行為，不要求沙箱載入新函式。下表描述目標政策，不保證每份既有腳本都能觸發返工：`scenarios/code.md:137–153` 的首階段若直接回傳 `null`，依 `worker-source.ts:735–749`，pipeline 會跳過後續階段。AGYWF 須明確處理 gate 失敗，不複製這個中斷行為。

| 共用動作 | 原始 WF | AGYWF |
|---|---|---|
| 實作 | `agent`，記錄 `impl:<id>` | `OrcaWorkflow` 協調者派 AGY，啟動時保留 session |
| 初驗 | runtime 執行 `gate: u.test` | coordinator 在原工作樹執行同一 `test` |
| 返工 | `resume: impl:<id>` | 優先原會話 follow-up，原會話消失時自動改用新 AGY 會話 |
| 重驗 | 唯讀 verify agent 搭配同一 gate | coordinator 重跑同一 gate，不另派驗證 worker |
| 收尾 | 回傳單元結果與 pending | 將 journal 與回執映射為相同結果，保留原始識別碼 |

## 共用單元流程

1. **派工前**：確認相依皆已 accepted、檔案不衝突、gate 可執行、執行器支援所需能力。缺能力即回報 pending，不降級成只看報告。現行 DWF 寫入走手動 `worker-start`，須調整入口才會套用新流程。
2. **實作完成**：驗證當前單元、嘗試及回報。確認 worker 停止寫入，保留工作樹及寫入鎖。`worker_done` 結算 Orca 任務，不等於 DWF 單元通過。`requiredChecks` 不能替代 gate。
3. **初驗**：由 runtime 實跑固定命令。正常退出且退出碼為 0 才通過並放行下游。AGY gated 單元（`isAgyGatedStep`：`agent === 'antigravity'` 且具備有效 `gate.command`）不產生 `needs_review` 或進入 `awaiting_acceptance`，即使計畫帶 `accept: 'review'` 亦由 gate 結果自動決定驗收或失敗返工；並允許 AGY gated 寫入單元直接使用 `accept: 'report'`。非 AGY gated 的通用 OrcaWorkflow `review` 單元維持人工審查語意。共用資源的 gate 序列化。
4. **一次返工**：可修復的 gate 失敗且未熔斷，記錄修復意圖、扣一次額度，再按下節選擇會話。每次都附可獨立理解的交接資料：原目標、原範圍、工作樹、已改檔案、實作決策、失敗命令、退出碼與限長去敏摘要；輸出只當資料。返工不得擴權或改驗收標準。
5. **重驗與結算**：核對返工回報，重跑原 gate。通過走相同驗收；再失敗則該單元 failed，列入 pending 並阻擋其下游。獨立單元仍可推進。主代理最終審查 diff、整合及跑完整驗證。

## AGY 回報後立即嘗試壓縮，不阻塞 gate

- 使用者觀察快取約 2–5 分鐘，僅作優化動機，不當成平台保證。`/compact` 縮短會話上下文，不保證延長快取或保留所有細節。
- 初次 `worker_done` 驗身後先保存交接資料。對仍有返工額度、由本流程持有且已閒置的 AGY 會話，立即嘗試一次互動式 `/compact`，同時啟動 gate。按 Dispatch 去重；接管不重送。最終返工回報已無額度，不再壓縮。
- 只使用 coordinator 封裝的已驗證 Orca session-control 呼叫。`/compact` 只會對本流程保留的 AGY terminal 送出固定命令，不接受任意 worker input，也不使用 orchestration message。呼叫有界且不阻塞 gate，失敗或逾時只記錄，不扣修復或熔斷額度。`tui-idle` 不能單獨證明壓縮成功，也不把離線 `agy conversations compact` 當成互動式壓縮。
- Gate 通過不等待壓縮才放行；清理前確認終端可安全釋放。若 gate 先失敗，不向正在壓縮的會話插入返工訊息。短暫有界等待後，確認沒有其他寫入或已送返工，即可改用新 AGY。壓縮晚到的結果不得觸發第二次派工。
- 參考：[AGY 對話管理](https://antigravity.google/docs/cli/conversations/)、[上下文資訊](https://antigravity.google/docs/cli/commands/context/)。本機互動控制與完成訊號仍需實測。

## AGY 原會話優先，自動切換新會話

- 啟動時由協調者使用 `--keep-open` 避免 gate 期間回收終端。記錄 Run、原 Task、Dispatch、終端及可取得的會話識別。保留終端不代表 worker 仍有寫入權，也不能單憑終端相同認定會話相同。
- 原協調者以 `orca orchestration send --to dispatch:<原ID> --subject '<標題>' --body '<返工內容>'` 發起後續工作，不加 `--on` 或 `--type question`。原 `worker_done` 保持結算；以收據記錄後續 Task／Dispatch 與前次關聯，不預設 ID 必然相同或不同。這不是對已成功 Task 執行 `--retry-of`。
- 原會話可用就續接。若 Orca 回傳 `started_fresh` 且收據有效，直接沿用該新會話，絕不再開第二個。原會話已消失且確認沒有返工被接收時，自動在同一工作樹派新 AGY，沿用同一修復意圖、額度、範圍與 gate。不詢問使用者、不暫停流程、不換 GP；僅在 journal 記錄選擇及原因。
- 會話不存在與派工結果不明不同。收據遺失時先查原 Dispatch；若不能排除返工已啟動，不得再派第二位寫入者。依目前有效收據及嘗試接受完成事件，拒絕舊回報。
- 完成或停止後，只解除本流程設定的保留；依 Orca 所有權規則釋放終端，不關閉使用者原有分頁。若無法證明工作已停止，保留鎖與 unknown，不重派。

## 失敗與恢復

- 每單元最多一次自動修復，至多兩次 gate。兩個單元初驗各失敗一次，仍各有一次修復機會。
- 全流程另計 `guarded` 呼叫拋錯或 `countNull=true` 的空結果；有 gate 的空結果不計。累積兩次符合條件的呼叫失敗，停止所有新派工，收妥在途工作，回傳 confirmed 與 pending。測試失敗不是熔斷計數。
- 命令不存在、逾時、取消、無效回報及失聯不直接當成可修復的程式錯誤。結果不明先核對原執行紀錄。接管、重播及人工 retry 不重置額度。已記錄返工意圖但缺收據時先對帳，不重送。

## 實作前驗收清單

1. 以相同單元和事件序列對兩個執行器做契約測試：初驗通過、修復後通過、重驗失敗、兩個獨立初驗失敗、兩次派工錯誤。比較下游放行、額度、熔斷及 pending。
2. 真實 Orca／AGY：核對回報、壓縮、gate 的時間與會話識別。覆蓋壓縮成功、不可用、晚於 gate 完成及原會話關閉。驗證原會話續接與新會話交接均只修復一次、重驗同一 gate，不以壓縮後能否逐字回憶判定會話身分。
3. `started_fresh` 不重派；原會話消失自動開新 AGY。重複回報、返工送出後 coordinator 中斷、gate 逾時、停止與接管時確認不誤寫、不重派、不放行、不誤釋鎖。
4. 接點：DWF `references/agy-subagent.md` 對齊原 `scenarios/code.md` 的單元介面，原 WF 不改；AGYWF `src/plan/validate.js`、`src/scheduler/work-spec.js`、`src/coordinator/run.js` 分別處理計畫、返工資料及執行。現有無 gate 計畫維持相容。實作後跑 `npm test` 與 `git diff --check`，不能取代實機驗收。
