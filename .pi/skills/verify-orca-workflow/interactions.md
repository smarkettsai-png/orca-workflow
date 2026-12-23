# verify-orca-workflow 互動矩陣與跨群組交錯（28 對 + 12 項實測 + 高階競態）

- **同步基準 commit**：`18ecb2c071f988fe3f5fb061fa4141aa918dd1b9`
- **群組範圍**：`V01`–`V08`（共 `C(8,2) = 28` 對無序群組組合，全部映射至證據、非互動說明或明確缺口）
- **可執行跨群組驗證器**：[interactions.mjs](interactions.mjs)（涵蓋全部 12 項指定交錯，直接對真實 `src/` 模組執行）

## 1. 12 項可執行跨群組交錯檢查（`interactions.mjs`）

| 檢查 ID | 交錯名稱 | 涉及群組 | 實測驗證內容 | 結果類型 |
| --- | --- | --- | --- | --- |
| `pause-dispatch` | `pause/dispatch` | `V01 × V02` | `p1` `worker-start` 期間注入 `pause` 請求，驗證 `paused` 生效後 0 筆 `dispatch_intent` | 基線重現 `F-V01.2-PAUSE-DISPATCH-RACE`（同批 `p2` 先於 `paused` 派發） |
| `stop-done` | `stop/done` | `V01 × V04 × V06` | Case A：無法證明停止時 `stop` 結算 `unknown` 且保留寫鎖；Case B：`s1` 完成遇 `stop` 時 `s1` 維持接受、`s2` 取消且 `workerStarts=1` | `passed` |
| `ready-lock-loss` | `ready/lock loss` | `V02 × V03` | `b1` 依賴滿足但搶鎖失敗，驗證 `attempt=0`、`workerStarts=0` 延後重試，待持有者釋放後僅派發 1 次 | `passed` |
| `retained-next-writer` | `retained/next writer` | `V03 × V04` | `worker-release` 回傳 `retained` 時不解鎖不派發；改為 `released` 後回收、寫入 `worker_released` 並派發 | `passed` |
| `takeover-reclaim` | `takeover/reclaim` | `V03 × V07` | 持有者已終止但有活躍 takeover owner 持有 `owner.json` 時拒絶回收；owner 釋放後安全回收並派發 | `passed` |
| `release-repair` | `release/repair` | `V04 × V05` | 門禁失敗觸發 `gate_fix_dispatched` 修復期間驗證 `worker-release` 呼叫數為 `0`，attempt 2 通過門禁 | `passed` |
| `stale-message-retry` | `stale message/retry` | `V02 × V05 × V06` | Retry 後抵達舊 `dispatchId` 與舊 `attempt` 成功訊息，皆被 `message_ignored`，僅 attempt 2 有效訊息接受 | `passed` |
| `gate-failure-manual-retry` | `gate failure/manual retry` | `V01 × V05 × V06` | attempt 1 失敗 → 自動修復 attempt 2 失敗 → 手動 retry attempt 3 失敗，驗證 `gate_fix_dispatched=1`（額度不重置）、`gateRuns=3`、`result-1.json` 不可變 | `passed` |
| `gate-pass-crash-before-accepted` | `gate pass/crash before accepted` | `V05 × V07` | `gate_passed` 後且 `step_accepted` 前當機 | 接管後必須接受並成功結算 |
| `control-effect-crash-before-receipt` | `control effect/crash before receipt` | `V06 × V07` | `paused` 事件已寫入但收據未寫入即當機，接管後 `restoreControlReceipts` 補寫 1 筆 `applied` 且不重施 `paused` | `passed` |
| `settlement-recovery-delivery` | `settlement recovery/delivery` | `V07 × V08` | `result-1.json` 與 `settled` 已寫入但快照仍為 `running` 時 `tick()` 0 投遞；接管定案後僅投遞 1 次並轉為 `already` | `passed` |
| `stop-delivery` | `stop/delivery` | `V01 × V08` | `stopping` 狀態 0 投遞；轉為 `cancelled` 後僅投遞 1 次，且 `session_start` 重載後維持 `already` | `passed` |

## 2. 全部 28 組無序群組對映射表（`C(8,2) = 28`）

分類說明：**互動已測**（有可執行跨群組與/或 TLC 證據）、**已知發現**（實測重現基線缺陷）、**非互動／結構隔離**（責任正交，無共享可變競態）、**部分／明確缺口**（僅靜態或有限邊界覆蓋，已標記缺口）。

| # | 群組對 | 分類 | 互動說明 | 證據 / 缺口 |
| ---: | --- | --- | --- | --- |
| 1 | `V01×V02` | 互動已測 + 已知發現 | `pause` / `resume` / `stop` 與 `dispatchReadySteps`、容量與依賴選取交錯 | `pause-dispatch`（重現 `F-V01.2-PAUSE-DISPATCH-RACE`）；`LifecycleControl.tla` + `SchedulerDag.tla` |
| 2 | `V01×V03` | 互動已測 | `stop` / `cancel` 與寫鎖保留或釋放（未證明 `stop` 不得解鎖） | `stop-done`（Case A 驗證鎖保留）；`V03WriteLock.tla` |
| 3 | `V01×V04` | 互動已測 | `stop` 與活躍/保留 worker 停止證明及 `worker_done` 競態 | `stop-done`；`V04WindowLifecycle.tla` |
| 4 | `V01×V05` | 互動已測 | `stop` / 手動 `retry` / 結算版本與門禁修復額度跨版本保持 | `gate-failure-manual-retry`；`GateLifecycle.tla` |
| 5 | `V01×V06` | 互動已測 | 控制請求（`pause`/`resume`/`stop`/`retry`）去重、狀態機合法性與 `receipt` 寫入 | `gate-failure-manual-retry`、`stop-done`、`LifecycleControl.tla`、`ControlRace.tla` |
| 6 | `V01×V07` | 互動已測 | 單一有效協調器與當機 takeover 獨佔 ownership、generation fencing 與結算回復 | `models/lifecycle-scheduler/check.mjs`（V01.1, V01.5）+ `models/recovery-delivery/check.mjs`（V07.1, V07.4）；另有 `F-V01.1-NO-STORE-FENCING` 與 `FINDING-UNKNOWN-TAKEOVER-NEW-VERSION` |
| 7 | `V01×V08` | 互動已測 | `stopping` / `cancelled` 與最終結果通知投遞時機、重載不重送 | `stop-delivery`；`Delivery.tla` |
| 8 | `V02×V03` | 互動已測 | DAG 依賴就緒但寫鎖衝突／遺失，不得推進 `attempt` 或派工 | `ready-lock-loss`；`SchedulerDag.tla`、`V03WriteLock.tla` |
| 9 | `V02×V04` | 非互動／間接耦合 | 排程器只看 `status`/`accepted`/容量，不直接操作保留視窗；間接透過 V03 鎖回收銜接 | 無直接共享狀態；間接由 `ready-lock-loss` + `retained-next-writer` 銜接 |
| 10 | `V02×V05` | 互動已測 | 門禁失敗阻止下游依賴（維持非 `accepted`）；retry 重置 `accepted[stepId]` 與遞增 `attempt` | `stale-message-retry`、`models/lifecycle-scheduler/check.mjs`（V02.5）、`GateLifecycle.tla` |
| 11 | `V02×V06` | 互動已測 | `skip`/`retry` 與下游阻塞集合、舊 `attempt` 訊息隔離 | `stale-message-retry`、`models/lifecycle-scheduler/check.mjs`（V02.3, V02.5） |
| 12 | `V02×V07` | 互動已測（有缺口） | `dispatch_intent` 與接管重播不重複派工；**缺口**：`dispatchGateFix` 的接手路徑未納入 `Recovery.tla` | `models/recovery-delivery/check.mjs`（V07.3）；`Recovery.tla`；缺口：`src/coordinator/run.js:315` |
| 13 | `V02×V08` | 非互動／結構隔離 | 通知層僅讀取最終 `snapshot.status` 與 `result-N.json`，不參與 DAG 排程 | 正交模組邊界（`src/scheduler/schedule.js` vs `src/pi/delivery.js`） |
| 14 | `V03×V04` | 互動已測 + 已知發現 | 保留視窗釋放成功前不得解鎖；`window_kept_open` 阻止回收 | `retained-next-writer`；`V03WriteLock.tla` + `V04WindowLifecycle.tla`；基線發現 `FINDING-V04.4-FOLLOWUP-KEPT-OPEN` |
| 15 | `V03×V05` | 互動已測（部分） | Gated write 步驟在門禁修復期間持續持有寫鎖，僅於通過或失敗且釋放後解鎖 | `release-repair`；**缺口**：Windows `taskkill` unref（`FINDING-06`）可能導致慢退出門禁子行程短暫與修復 worker 重疊 |
| 16 | `V03×V06` | 互動已測（有發現） | `stop` / `retry` / `skip` 對寫鎖釋放與過期釋放圍欄之影響 | `stop-done`、`models/lock-worker/check.mjs`（V03.3, V03.5）；基線發現 `FINDING-V03.3-PRIMITIVE-OWNER`、`FINDING-V03.5-PRIMITIVE-FENCE` |
| 17 | `V03×V07` | 互動已測 | 活躍 takeover owner 持有 `owner.json` 時阻止其他 workflow 回收其寫鎖 | `takeover-reclaim`；`V03WriteLock.tla` |
| 18 | `V03×V08` | 非互動／結構隔離 | 寫鎖僅限工作區編輯互斥，通知投遞僅讀結果檔與 `delivery-receipts.jsonl` | 正交模組邊界（`src/store/write-lock.js` vs `src/pi/delivery.js`） |
| 19 | `V04×V05` | 互動已測 | 門禁修復（`dispatchGateFix`）交接期間不得誤釋放保留視窗；AGY gated 失敗後依保留資格清理 | `release-repair`、`retained-next-writer`；`GateLifecycle.tla`（`NoReleaseDuringRepair`） |
| 20 | `V04×V06` | 互動已測 | `stop` / `skip` 須先通過 `proveWorkerEnded` / `canStopWorker`（拒絕未證明、借用或使用者保留的終端；workflow 自動保留的可停止） | `stop-done`、`models/gate-control/check.mjs`（V06.5）、`ControlRace.tla` |
| 21 | `V04×V07` | 部分覆蓋／明確缺口 | `reclaimStoppedWriter` 讀取 `holderEvents` 若 `tailCorrupt` 則保守拒絕釋放保留視窗；**缺口**：未以獨立 TLA+ 模型窮舉 `quarantineEventsTail` 與 `worker_released` 雙階段崩潰交錯 | 靜態確認 `src/coordinator/run.js:560`（`allowReleaseRetained = !tailCorrupt && ...`）；缺口：無獨立雙崩潰實測 |
| 22 | `V04×V08` | 非互動／結構隔離 | 視窗釋放與否不直接阻擋通知投遞（通知僅依賴最終 `snapshot.status` 與 `result-N.json`） | 正交模組邊界（`src/coordinator/window.js` vs `src/pi/delivery.js`） |
| 23 | `V05×V06` | 互動已測 + 已知發現 | 門禁失敗與手動 retry / 舊訊息隔離 / `accept` 繞過檢查 | `stale-message-retry`、`gate-failure-manual-retry`、`models/gate-control/check.mjs`；基線發現 `FINDING-02`（copilot review+gate）、`FINDING-04`（retry 未清 `st.gate`） |
| 24 | `V05×V07` | 互動已測 | 通過 gate 後當機接管。`dispatchGateFix` 的接手路徑未納入 `Recovery.tla` | `gate-pass-crash-before-accepted` |
| 25 | `V05×V08` | 非互動／間接耦合 | 門禁結果先寫入 `step_failed`/`step_accepted` 再透過 `settle()` 寫 `result-N.json`，通知僅在定案後觸發 | 間接由 `gate-failure-manual-retry`（version 遞增）+ `settlement-recovery-delivery` 涵蓋 |
| 26 | `V06×V07` | 互動已測（有缺口） | 控制效果已寫入事件但收據未寫入即當機，接管補寫收據不重施；**缺口**：`handleReply` 外部 `orca.reply` 與本地事件寫入間無法復原 | `control-effect-crash-before-receipt`；`Recovery.tla`；缺口：`src/coordinator/run.js:1275` |
| 27 | `V06×V08` | 非互動／間接耦合 | `retry` / `accept` / `reject` 透過 `settle()` 與 `afterVersion` 影響後續通知（新版本 `v2` 才重送） | `models/recovery-delivery/check.mjs`（V08.2 retry `v1 -> v2`）；`Delivery.tla` |
| 28 | `V07×V08` | 互動已測 | 結算中斷（`result-1.json` 已存、快照未定案）期間不得投遞；接管定案後僅投遞 1 次 | `settlement-recovery-delivery`；`Recovery.tla` + `Delivery.tla` |

## 3. 高階競態（3-way / 4-way）風險與覆蓋狀態

| 高階競態組合 | 關鍵危害 | 目前證據 / 明確缺口 |
| --- | --- | --- |
| `V01 × V02 × V07`（`pause × dispatch × crash`） | `pause` 請求寫入期間同批派發 `p2` 且隨後當機，接管重播需同時還原 `paused` 與 `p2` `dispatch_intent` | 分別已覆蓋 `pause-dispatch` 與 `Recovery.tla` `V07.3`；**明確缺口**：尚未建置單一 3-way 實測結合同批 `p2` 派發＋當機接管 |
| `V01 × V04 × V05 × V06`（`stop × gate_fix × retained_release × stale_msg`） | 修復中遇 `stop`、保留視窗拒絕關閉且舊 attempt 訊息晚到 | `GateLifecycle.tla` 涵蓋 `stop × gate × repair`；`stop-done` 與 `stale-message-retry` 分段覆蓋；**明確缺口**：4-way 單一劇本未窮舉 |
| `V02 × V05 × V06 × V08`（`retry × stale_message × gate_budget × v2_delivery`） | retry 後舊 attempt 成功訊息不得誤讓 `v2` 提早成功並投遞 | `stale-message-retry` + `gate-failure-manual-retry` + `Delivery.tla` `v1 -> v2` 驗證覆蓋 |
| `V03 × V04 × V07`（`takeover × retained × reclaim`） | 舊 workflow 終止但保留視窗未釋放，同時發生 takeover 與跨 workflow 搶鎖 | `takeover-reclaim` 與 `retained-next-writer` 分別驗證；`V03WriteLock.tla` 含 `takeover` 介入後 fail-closed |
| `V05 × V07 × V08` | 接管恢復已通過 gate 的工作後交付結果 | 已驗證接管與結算，尚未串接同一案例的真實 Pi 交付 |
