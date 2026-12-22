# verify-orca-workflow 涵蓋報告（V01–V08）

- **同步基準 commit**：`6d81514fa17942a10cf2ebc85db48329760e44ac`
- **性質總數**：**40 項相異性質**（`V01: 5`, `V02: 5`, `V03: 6`, `V04: 6`, `V05: 6`, `V06: 5`, `V07: 4`, `V08: 3`）
- **TLA+ 模型總數** 8 個，Recovery 使用完整設定。
- **子驗證目錄**：
  - `models/lifecycle-scheduler`（`V01`, `V02`）— [models/lifecycle-scheduler/EVIDENCE.md](models/lifecycle-scheduler/EVIDENCE.md)
  - `models/lock-worker`（`V03`, `V04`）— [models/lock-worker/EVIDENCE.md](models/lock-worker/EVIDENCE.md)
  - `models/gate-control`（`V05`, `V06`）— [models/gate-control/EVIDENCE.md](models/gate-control/EVIDENCE.md)
  - `models/recovery-delivery`（`V07`, `V08`）— [models/recovery-delivery/evidence.md](models/recovery-delivery/evidence.md)

## 1. 覆蓋的生產檔案（`COVERED_FILES`，16 個檔案）

`verify.mjs` 會對以下全部 16 個檔案執行 `git diff --name-only <SYNC_COMMIT>` 與 `git status --porcelain` 漂移檢查；若出現任何已提交或未提交變更，驗證器立即以 `STALE_SYNC` 失敗（exit `1`）：

- `src/accept/validate.js`
- `src/control/index.js`
- `src/coordinator/run.js`
- `src/coordinator/submit.js`
- `src/coordinator/takeover.js`
- `src/coordinator/window.js`
- `src/gate/runner.js`
- `src/pi/delivery.js`
- `src/pi/extension.js`
- `src/plan/paths.js`
- `src/plan/validate.js`
- `src/scheduler/schedule.js`
- `src/store/files.js`
- `src/store/mutex.js`
- `src/store/store.js`
- `src/store/write-lock.js`

## 2. 8 個真實 TLA+ 模型總覽

| Suite | 模型檔 | 設定檔 | 關鍵常數 / 邊界 | 涵蓋不變量／活性 | 死結檢查 |
| --- | --- | --- | --- | --- | --- |
| `lifecycle-scheduler` | `LifecycleControl.tla` | `LifecycleControl.cfg` | `Owners={o1,o2}`, `Steps={s1,s2}`, `MaxAttempt=2`, `MaxGen=3`, `MaxVersion=2` | `TypeOK`, `V01_1`–`V01_5` | 啟用 |
| `lifecycle-scheduler` | `SchedulerDag.tla` | `SchedulerDag.cfg` | `Steps={"s1","s2","s3"}`, `MaxParallel=2`, `MaxAttempt=2` | `TypeOK`, `V02_1`–`V02_5`, `NoDispatchWithUnknown` | 啟用 |
| `lock-worker` | `V03WriteLock.tla` | `V03WriteLock.cfg` | 2 workflows, 3 owners, 3 workers, 2 attempts, 3 paths | `TypeOK`, `V03_1`–`V03_5`, `V03_6`（`WF_vars`） | `CHECK_DEADLOCK TRUE` |
| `lock-worker` | `V04WindowLifecycle.tla` | `V04WindowLifecycle.cfg` | 2 workflows, 3 workers, 2 attempts, 3 ownership, 3 retained, 5 release modes | `TypeOK`, `V04_1`–`V04_5`, `V04_6`（`WF_vars`） | `CHECK_DEADLOCK TRUE` |
| `gate-control` | `GateLifecycle.tla` | `GateLifecycle.cfg` | `MaxAttempts=2`, `MaxRepairs=2`, `MaxRetries=1`, `MaxTakeovers=1` | `TypeOK`, `V05_1`–`V05_6`, `NoReleaseDuringRepair`, `UnknownKeepsLock`, `NoRepairAfterStop`, `AbortedGateOnlyStops` | 啟用 |
| `gate-control` | `ControlRace.tla` | `ControlRace.cfg` | `Slots={1,2}`, `ReqIds={"r1","r2"}`, 5 種競態情境 | `TypeOK`, `V06_1`–`V06_5` | 啟用 |
| `recovery-delivery` | `Recovery.tla` | `Recovery.cfg` | `Owners={"o1","o2"}`, `Versions={1,2}`, `MaxCrashes=2` | `TypeOK`, `V07_1`–`V07_4` | `CHECK_DEADLOCK TRUE` |
| `recovery-delivery` | `Delivery.tla` | `Delivery.cfg` | `Versions={1,2}`, `MaxCrashes=2` | `TypeOK`, `V08_1`–`V08_3`, `DroppedResultIsAnnounced` | `CHECK_DEADLOCK TRUE` |

## 3. 全部 40 項性質與真實程式碼映射

> 函式名稱為定位依據。行號沿用 8545096 的索引，V07.2 已按修復版本更新。

### V01：協調器生命週期與控制（5 項）

| ID | 性質說明 | 對應生產檔案與函式 | TLA+ 對應 |
| --- | --- | --- | --- |
| `V01.1` | 單一有效協調器（acquire 互斥、generation CAS、過期 token 拒釋放） | `src/store/store.js`（`acquireOwnership:536`, `takeoverOwnership:583`, `updateOwnershipTerminal:615`, `releaseOwnership:651`）、`src/coordinator/takeover.js`（`checkOwnershipLive:41`, `checkTerminalStopped:64`, `startTakeoverCoordinator:116`）、`src/coordinator/run.js`（`runCoordinator:200`） | `LifecycleControl.tla`: `V01_1_OneEffectiveCoordinator` |
| `V01.2` | `pause` 生效後不再派發 | `src/coordinator/run.js`（`handleControlRequests:1334`, `dispatchReadySteps:1584`） | `LifecycleControl.tla`: `V01_2_NoDispatchAfterPause` |
| `V01.3` | `resume` 不重複派發進行中步驟 | `src/coordinator/run.js`（`handleControlRequests:1334`, `dispatchReadySteps:1584`, `reconcilePendingIntents:2629`）、`src/scheduler/schedule.js`（`nextDispatchable:95`）、`src/control/index.js`（`executeResume:265`） | `LifecycleControl.tla`: `V01_3_ResumeNoDuplicateActive` |
| `V01.4` | `stop` 不會重啟已取消工作 | `src/coordinator/run.js`（`handleStop:1107`, `cancelUnfinishedSteps:1024`, `handleRetry:1196`）、`src/control/index.js`（`availableActions:375`） | `LifecycleControl.tla`: `V01_4_StopNeverRestartsCancelled` |
| `V01.5` | 每個 result version 唯一結算 | `src/store/store.js`（`writeResult:317`）、`src/coordinator/run.js`（`settle:740`, `appendSettlement:804`, `recoverSettlement:2789`） | `LifecycleControl.tla`: `V01_5_UniqueSettlementPerVersion` |

### V02：DAG 排程與下游一致性（5 項）

| ID | 性質說明 | 對應生產檔案與函式 | TLA+ 對應 |
| --- | --- | --- | --- |
| `V02.1` | 派發前所有依賴皆已 `accepted` | `src/scheduler/schedule.js`（`nextDispatchable:95`）、`src/coordinator/run.js`（`dispatchReadySteps:1584`） | `SchedulerDag.tla`: `V02_1_DepsSatisfiedBeforeDispatch` |
| `V02.2` | 同時佔用容量不超過 `min(floor(capacity), maxParallel)` | `src/scheduler/schedule.js`（`usesCapacity:24`, `nextDispatchable:95`）、`src/coordinator/run.js`（`dispatchableSchedulerState:860`） | `SchedulerDag.tla`: `V02_2_CapacityRespected` |
| `V02.3` | 每個 `(stepId, attempt)` 不重複派發 | `src/coordinator/run.js`（`dispatchReadySteps:1584`, `applyEventToState:2362`） | `SchedulerDag.tla`: `V02_3_NoDuplicateDispatchPerAttempt` |
| `V02.4` | 失敗／跳過／取消嚴格沿 DAG 依賴傳播 | `src/scheduler/schedule.js`（`nextDispatchable:95`）、`src/plan/validate.js`（`topologicalSort:180`） | `SchedulerDag.tla`: `V02_4_FailurePropagationRespectsDeps` |
| `V02.5` | `skip` / `retry` 下游一致性 | `src/control/index.js`（`affectedDownstream:420`）、`src/scheduler/schedule.js`（`nextDispatchable:95`）、`src/coordinator/run.js`（`handleRetry:1196`, `handleControlRequests:1334`） | `SchedulerDag.tla`: `V02_5_SkipRetryDownstreamConsistent` |

### V03：跨 workflow 寫鎖與回收（6 項）

| ID | 性質說明 | 對應生產檔案與函式 | TLA+ 對應 |
| --- | --- | --- | --- |
| `V03.1` | 重疊路徑寫入互斥 | `src/store/write-lock.js`（`createWriteLockManager:123`）、`src/store/mutex.js`（`tryClaim:62`, `withFileMutex:82`）、`src/plan/paths.js`（`absolutePathsOverlap:30`） | `V03WriteLock.tla`: `V03_1_ExclusiveOverlapping` |
| `V03.2` | 祖先／子孫路徑衝突 | `src/plan/paths.js`（`absolutePathsOverlap:30`）、`src/store/write-lock.js`（`sameWorkspace:114`, `createWriteLockManager:123`） | `V03WriteLock.tla`: `V03_2_AncestorDescendantConflict` |
| `V03.3` | 非擁有者不得解鎖 | `src/store/store.js`（`acquireOwnership:536`, `releaseOwnership:651`）、`src/coordinator/run.js`（`reclaimStoppedWriter:544`）、`src/store/write-lock.js`（`createWriteLockManager:123`） | `V03WriteLock.tla`: `V03_3_NonOwnerCannotUnlock` |
| `V03.4` | worker 存活或不明時不得回收 | `src/coordinator/run.js`（`reclaimStoppedWriter:544`）、`src/coordinator/window.js`（`proveWorkerEnded:191`） | `V03WriteLock.tla`: `V03_4_NoReclaimWhileLive` |
| `V03.5` | 過期釋放不得解鎖新擁有者 | `src/coordinator/run.js`（`reclaimStoppedWriter:544`, `releasePreIntentWriteLock:1007`）、`src/store/write-lock.js`（`createWriteLockManager:123`） | `V03WriteLock.tla`: `V03_5_StaleReleaseCannotUnlockNewOwner` |
| `V03.6` | 公平安全回收條件下等待寫入者最終取得鎖 | `src/coordinator/run.js`（`reclaimStoppedWriter:544`, `dispatchReadySteps:1584`） | `V03WriteLock.tla`: `V03_6_WaitingWriterAcquires` |

### V04：保留視窗生命週期與清理（6 項）

| ID | 性質說明 | 對應生產檔案與函式 | TLA+ 對應 |
| --- | --- | --- | --- |
| `V04.1` | 嚴格核對 worker 身分（`runId`/`taskId`/`dispatchId`/`terminal`） | `src/coordinator/window.js`（`verifyWorkerIdentity:165`, `proveWorkerEnded:191`） | `V04WindowLifecycle.tla`: `V04_1_IdentityMatch` |
| `V04.2` | 存活或不確定狀態不得判定已結束 | `src/coordinator/window.js`（`isWorkerProvenEnded:65`, `proveWorkerEnded:191`） | `V04WindowLifecycle.tla`: `V04_2_LiveOrUncertainNeverProvenEnded` |
| `V04.3` | 借用或非自有 worker 不得自動釋放 | `src/coordinator/window.js`（`hasOwnershipVeto:107`, `canReleaseRetainedWorker:130`）、`src/coordinator/run.js`（`reclaimStoppedWriter:544`） | `V04WindowLifecycle.tla`: `V04_3_NoBorrowedOrUnownedAutoRelease` |
| `V04.4` | 尊重 `window_kept_open`（自動釋放與停止） | `src/coordinator/window.js`（`isWorkflowRetainedDispatch`）、`src/coordinator/run.js`（`canAllowAutoKeptOpenForStop`） | `V04WindowLifecycle.tla`: `V04_4_RespectWindowKeptOpen` |
| `V04.5` | 必要釋放成功前不得解鎖 | `src/coordinator/run.js`（`releaseRetainedWorker:486`, `tryReleaseFailedStepWriteLock:505`, `reclaimStoppedWriter:544`, `handleStop:1107`） | `V04WindowLifecycle.tla`: `V04_5_NoUnlockBeforeRequiredRelease` |
| `V04.6` | 公平釋放條件下符合資格的保留 worker 最終完成清理 | `src/coordinator/run.js`（`reclaimStoppedWriter:544`, `releaseRetainedWorker:486`） | `V04WindowLifecycle.tla`: `V04_6_EligibleRetainedEventuallyCleaned` |

### V05：Node 門禁與自動修復（6 項）

| ID | 性質說明 | 對應生產檔案與函式 | TLA+ 對應 |
| --- | --- | --- | --- |
| `V05.1` | Gated 驗收必須通過 Node gate | `src/plan/validate.js`（`isAgyGatedStep:102`, `validatePlan:226`）、`src/accept/validate.js`（`validateReport:168`）、`src/gate/runner.js`（`runGate:94`）、`src/coordinator/run.js`（`handleMessages:1937`） | `GateLifecycle.tla`: `V05_1_GatedAcceptanceRequiresPassingGate` |
| `V05.2` | Worker 成功與偽造 check 不可繞過 Node gate | `src/accept/validate.js`（`validateReport:168`）、`src/coordinator/run.js`（`handleMessages:1937`） | `GateLifecycle.tla`: `V05_2_WorkerSuccessCannotBypassGate` |
| `V05.3` | 自動修復上限（含 retry／takeover 不重置） | `src/coordinator/run.js`（`dispatchGateFix:315`, `handleMessages:1937`） | `GateLifecycle.tla`: `V05_3_RepairBound` |
| `V05.4` | Retry 不重用舊 attempt 成功狀態／結果 | `src/control/index.js`（`resultMatchesCurrentAttempt:327`）、`src/coordinator/run.js`（`handleRetry:1196`, `applyEventToState:2362`） | `GateLifecycle.tla`: `V05_4_NoReuseOfOldSuccessOnRetry` |
| `V05.5` | 不支援主機平台於派工前失敗 | `src/gate/runner.js`（`resolveGateCommand:5`）、`src/coordinator/run.js`（`dispatchReadySteps:1584`） | `GateLifecycle.tla`: `V05_5_UnsupportedHostFailsBeforeDispatch` |
| `V05.6` | Timeout／stop／repair 交錯無假成功、repair 中不釋放 worker | `src/gate/runner.js`（`killProcessTree:22`, `finishResult:63`, `runGate:94`）、`src/coordinator/run.js`（`isNonRepairableGateError:61`, `dispatchGateFix:315`, `handleStop:1107`） | `GateLifecycle.tla`: `V05_6_NoFalseSuccessOnTimeoutStopRepair`, `NoReleaseDuringRepair` |

### V06：控制競態與訊息隔離（5 項）

| ID | 性質說明 | 對應生產檔案與函式 | TLA+ 對應 |
| --- | --- | --- | --- |
| `V06.1` | 重複控制 `requestId` 無重複副作用 | `src/coordinator/run.js`（`readUnhandledRequests:275`, `writeReceipt:282`, `restoreControlReceipts:824`, `handleControlRequests:1334`） | `ControlRace.tla`: `V06_1_NoDuplicateControlSideEffects` |
| `V06.2` | 舊 attempt／舊 dispatch 訊息隔離 | `src/coordinator/run.js`（`matchesMessageRun:1905`, `matchesMessage:1911`, `handleMessages:1937`） | `ControlRace.tla`: `V06_2_StaleAttemptMessagesIsolated` |
| `V06.3` | Reply 必須符合目前 pending 問題 | `src/coordinator/run.js`（`handleReply:1275`）、`src/control/index.js`（`submitControl:536`） | `ControlRace.tla`: `V06_3_ReplyMatchesPendingQuestion` |
| `V06.4` | Accept／reject 競態僅有一個結果 | `src/coordinator/run.js`（`handleControlRequests:1334`） | `ControlRace.tla`: `V06_4_AcceptRejectRaceOneOutcome` |
| `V06.5` | Stop／retry／skip 競態轉換合法且 fail-closed | `src/coordinator/run.js`（`handleStop:1107`, `handleRetry:1196`, `handleControlRequests:1334`）、`src/coordinator/window.js`（`canStopWorker:182`, `proveWorkerEnded:191`）、`src/control/index.js`（`submitControl:536`） | `ControlRace.tla`: `V06_5_StopRetrySkipRaceLegal` |

### V07：當機接管與狀態重播（4 項）

| ID | 性質說明 | 對應生產檔案與函式 | TLA+ 對應 |
| --- | --- | --- | --- |
| `V07.1` | Takeover 獨佔所有權與 generation fencing | `src/coordinator/takeover.js`（`checkOwnershipLive:41`, `checkTerminalStopped:64`, `startTakeoverCoordinator:116`）、`src/store/store.js`（`acquireOwnership:536`, `takeoverOwnership:583`, `updateOwnershipTerminal:615`, `releaseOwnership:651`）、`src/store/mutex.js`（`withFileMutex:82`） | `Recovery.tla`: `V07_1_ExclusiveOwnership` |
| `V07.2` | 重播一致重建（含 `gate_passed`、`control effect before receipt`、tail quarantine、replay gap） | `src/coordinator/run.js`（`applyEventToState:2368`, `restoreControlReceipts:825`, `handleMessages:1938`, `reconcilePendingIntents:2635`）、`src/store/store.js`（`quarantineEventsTail:276`） | `Recovery.tla`: `V07_2_ReplayConsistent`（完整檢查，不允許例外） |
| `V07.3` | `dispatch_intent` 後當機不可重複派工 | `src/coordinator/run.js`（`dispatchReadySteps:1584`, `reconcilePendingIntents:2629`） | `Recovery.tla`: `V07_3_NoDuplicateDispatch` |
| `V07.4` | 結算中斷在復原下不得遺失或重複同版本結果 | `src/coordinator/run.js`（`settle:740`, `appendSettlement:804`, `restoreSettlementReceipts:818`, `recoverSettlement:2789`）、`src/store/store.js`（`writeResult:317`） | `Recovery.tla`: `V07_4_SettlementNoLossNoDup` |

### V08：結果通知投遞（3 項）

| ID | 性質說明 | 對應生產檔案與函式 | TLA+ 對應 |
| --- | --- | --- | --- |
| `V08.1` | 結算完成前不得發送最終結果 | `src/pi/extension.js`（`tick:177`）、`src/pi/delivery.js`（`deliverResult:20`） | `Delivery.tla`: `V08_1_NoDeliveryBeforeSettlement` |
| `V08.2` | 已確認結果版本絕不重送 | `src/pi/delivery.js`（`getDeliveryState:3`, `deliverResult:20`）、`src/pi/extension.js`（`watchWorkflow:113`, `tick:177`） | `Delivery.tla`: `V08_2_ConfirmedNeverRedelivered` |
| `V08.3` | 中斷的發送絕不誤標為已確認 | `src/pi/delivery.js`（`getDeliveryState:3`, `deliverResult:20`）、`src/store/files.js`（`readJsonlObjects:189`） | `Delivery.tla`: `V08_3_InterruptedNeverFalselyConfirmed` |

> 補充追蹤：`src/coordinator/submit.js`（`submitWorkflow:144`）負責初始化不可變 `plan.json`/`source.json` 與初始快照；納入 `COVERED_FILES` 漂移監控。

## 4. 同步稽核規則（Review-Before-Sync）

更新 `SYNC_COMMIT` 前必須完成以下步驟。

1. 執行 `git diff --name-only <SYNC_COMMIT> -- <COVERED_FILES>` 與 `git status --porcelain -- <COVERED_FILES>`（包含 staged、unstaged 與 untracked）。
2. 人工／Agent 審查每個變更檔案是否影響上述 40 項性質、8 個 TLA+ 模型或 12 項跨群組交錯。
3. 更新對應 `.tla`/`.cfg`/`check.mjs`/`interactions.mjs` 與文件後，執行 `node .pi/skills/verify-orca-workflow/verify.mjs --proof` 確認通過。
4. 確認 `git status` 無意外修改產品檔案或遺留 `~/.pi/tmp` 暫存後，才更新 `SYNC_COMMIT`。

## 5. 已知限制與未涵蓋邊界

- TLA+ 模型採有限狀態上界，未模擬 OS 崩潰斷電、`fsync` 重排、符號連結競態、Windows PID 重用或真實 Orca runtime。
- `dispatchGateFix` 派工前會寫入 `gate_fix_intent`，接手時據此判定結果不明；此路徑由 `test/coordinator-gate.test.js` 與 `test/coordinator-w5-a1-regressions.test.js` 檢查，未納入 `Recovery.tla`。
- `src/coordinator/run.js:1275`（`handleReply`）外部 `orca.reply` 發生於寫入 `question_replied` 之前，其間當機無法由本地日誌反推。
- `src/pi/delivery.js` 假設同一 `sessionId` 不會由兩個獨立行程並發呼叫 `deliverResult`（缺乏跨行程檔案鎖）。
- P0 修復前的紀錄與修復後驗收分列於 [EVIDENCE.md](./EVIDENCE.md)。
