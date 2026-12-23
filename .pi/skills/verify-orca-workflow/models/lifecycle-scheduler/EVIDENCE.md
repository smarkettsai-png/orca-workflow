# lifecycle-scheduler 驗證證據與涵蓋報告（V01 / V02）

- **同步基準 Commit**：`0d5126ddd950dc9f9608bdf5e1e4e19cf93dda07`

本次同步後的結果見根目錄 EVIDENCE.md。下方舊版數據與反例保留供比較。
- **驗證範圍**：僅涵蓋 `V01`（V01.1–V01.5：協調器生命週期與控制）與 `V02`（V02.1–V02.5：DAG 排程與下游一致性）
- **驗證目錄**：`.pi/skills/verify-orca-workflow/models/lifecycle-scheduler`
- **整體狀態**：`passed`（baseline 10/10 通過、TLC 2/2 無錯誤無死結、`--proof` 變異 10/10 命中專屬斷言、baseline 重測 10/10 通過；另記錄 2 項真實程式碼行為觀察 / FINDING）

## 1. 執行命令與工具版本

### 執行命令

```powershell
node .pi/skills/verify-orca-workflow/models/lifecycle-scheduler/check.mjs --proof
```

- 執行位置為專案根目錄
- `tla2tools.jar` 解析順序：`process.env.TLA2TOOLS_JAR`，否則 `path.join(os.homedir(), '.pi', 'tmp', 'tla-v1.7.4', 'tla2tools.jar')`
- 暫存與 TLC metadir：每次執行建立於 `~/.pi/tmp/verify-lifecycle-scheduler-<pid>-<rand>`，結束時於 `finally` 清除，不污染 repo
- 結束碼：`0`（耗時約 19 秒）

### 工具版本

| 工具 | 版本 |
| --- | --- |
| Node.js | `v24.19.0` |
| Java | `openjdk version "17.0.20" 2026-07-21` |
| TLC | `TLC - provides model checking and simulation of TLA+ specifications - Version 2.19 of 08 August 2024` |
| Jar 路徑 | `~/.pi/tmp/tla-v1.7.4/tla2tools.jar` |

## 2. 性質 ID 與真實程式碼對應表

| 性質 ID | 性質說明 | 對應檔案與函式 |
| --- | --- | --- |
| `V01.1` | 單一有效協調器（acquire 互斥、alive 阻擋 takeover、generation CAS、過期 token release 拒絕） | `src/store/store.js`（`acquireOwnership`, `takeoverOwnership`, `releaseOwnership`, `updateOwnershipTerminal`）、`src/coordinator/takeover.js`（`checkOwnershipLive`, `checkTerminalStopped`, `startTakeoverCoordinator`）、`src/coordinator/run.js`（`runCoordinator` 啟動取得 ownership 與 `finally` 釋放） |
| `V01.2` | pause 生效後不再派發（含 pause/dispatch 競態探針） | `src/coordinator/run.js`（主迴圈 `if (!paused)`、`handleControlRequests` `pause` 分支、`dispatchReadySteps`） |
| `V01.3` | resume 不會重複派發進行中步驟 | `src/coordinator/run.js`（`handleControlRequests` `resume`、`dispatchReadySteps`、`reconcilePendingIntents`）、`src/scheduler/schedule.js`（`nextDispatchable` 僅挑選 `pending`）、`src/control/index.js`（`executeResume`） |
| `V01.4` | stop 不會重啟已取消工作 | `src/coordinator/run.js`（`handleStop`, `cancelUnfinishedSteps`, `handleRetry`）、`src/control/index.js`（`availableActions`） |
| `V01.5` | 每個 result version 唯一結算（不可變 `result-v.json` + 冪等 `settled` 回復） | `src/store/store.js`（`writeResult`）、`src/coordinator/run.js`（`settle`, `appendSettlement`, `recoverSettlement`） |
| `V02.1` | 派發前所有依賴必須皆已 `accepted` | `src/scheduler/schedule.js`（`nextDispatchable`）、`src/coordinator/run.js`（`dispatchReadySteps`） |
| `V02.2` | 同時佔用容量不超過 `min(floor(capacity), plan.maxParallel)` | `src/scheduler/schedule.js`（`usesCapacity`, `nextDispatchable`）、`src/coordinator/run.js`（`dispatchableSchedulerState`） |
| `V02.3` | 每個 `(stepId, attempt)` 不重複派發 | `src/coordinator/run.js`（`dispatchReadySteps` 遞增 `nextAttempt = st.attempt + 1`、`applyEventToState` `step_retried`） |
| `V02.4` | 失敗 / 跳過 / 取消傳播嚴格尊重 DAG 依賴（直接與傳遞阻塞、不影響無關步驟） | `src/scheduler/schedule.js`（`TERMINAL_BLOCKING_STATUSES`, `nextDispatchable`）、`src/plan/validate.js`（`topologicalSort` 確保 `plan.order` 為拓撲序） |
| `V02.5` | skip / retry 下游一致性（傳遞下游集合正確、skip 阻擋下游、retry 期間下游維持不可派發） | `src/control/index.js`（`affectedDownstream`）、`src/scheduler/schedule.js`（`nextDispatchable`）、`src/coordinator/run.js`（`handleControlRequests` `skip`、`handleRetry` 清除 `accepted[req.stepId]`） |

> 補充追蹤：`src/coordinator/submit.js`（`submitWorkflow`）負責建立不可變 `plan.json` / `source.json`、初始 `starting` 快照與建立協調器終端，實際執行權移交至 `runCoordinator`。

## 3. TLA+ 模型檢查結果（TLC 2.19）

| 模型 / 設定 | 狀態數（generated / distinct） | 最大深度 | 死結 | 結果 | 檢驗不變量 |
| --- | --- | --- | --- | --- | --- |
| `LifecycleControl.tla` / `LifecycleControl.cfg` | `735,915` / `307,649`（佇列剩餘 `0`） | `32` | 無 | `ok=true`（0 錯誤） | `TypeOK`, `V01_1_OneEffectiveCoordinator`, `V01_2_NoDispatchAfterPause`, `V01_3_ResumeNoDuplicateActive`, `V01_4_StopNeverRestartsCancelled`, `V01_5_UniqueSettlementPerVersion` |
| `SchedulerDag.tla` / `SchedulerDag.cfg` | `13,786` / `3,016`（佇列剩餘 `0`） | `25` | 無 | `ok=true`（0 錯誤） | `TypeOK`, `V02_1_DepsSatisfiedBeforeDispatch`, `V02_2_CapacityRespected`, `V02_3_NoDuplicateDispatchPerAttempt`, `V02_4_FailurePropagationRespectsDeps`, `V02_5_SkipRetryDownstreamConsistent` |

### 可處理邊界（Tractable Bounds）與模型假設

1. **`LifecycleControl`**：
   - `Owners = {o1, o2}`、`Steps = {s1, s2}`、`MaxAttempt = 2`、`MaxGen = 3`、`MaxVersion = 2`
   - 拆分非同步與持久化邊界：`dispatch_intent` → `workerStart` 完成（`inFlight`）、`QueuePause` → `ApplyPause`（保留 pause/dispatch 競態交錯，觀察變數 `pauseQueuedRaceCount`）、`OwnerCrash` → `Takeover` → `AdoptIntent` / `UnresolvedIntent`、`writeResult(v)` → `AppendSettledEvent(v)` → `FinalizeSnapshot`（含崩潰後 `recoverSettlement`）。
   - 假設：協調器遵循 fail-stop（`checkOwnershipLive` + `checkTerminalStopped` 判定死亡後不會再寫入）；`takeover` 原子 CAS 對應 `owner.takeover.lock` + `expectedGeneration`。
   - 為避免達有限上界產生假死結，`OwnerCrash` 僅在 `ownerRec.gen < MaxGen` 啟用、`RetryAfterSettle` 僅在 `settledVersion < MaxVersion` 且 `ownerRec.gen < MaxGen` 啟用；終態釋放 ownership 後以 `Done` stutter。
   - 多 workflow 隔離：生命週期檔案（`owner.json`、`events.jsonl`、`snapshot.json`、`result-v.json`）皆以 `workflowId` 目錄隔離，因此模型聚焦於單一 workflow 的雙 owner 競態與交錯。
2. **`SchedulerDag`**：
   - `Steps = {"s1", "s2", "s3"}`、`MaxParallel = 2`、`MaxAttempt = 2`，`Init` 非確定性選擇 `dagMode \in {"chain", "fan"}`（`chain`：`s1 -> s2 -> s3`；`fan`：`s1 -> s2` 與獨立 `s3`）以及 `capacity \in {1, 2}`。
   - 涵蓋 `waiting_human`（`live = TRUE/FALSE`）、`awaiting_acceptance`、`accepted`、`failed`、`skipped`、`cancelled` 狀態轉移與 retry 重置。
   - 假設：`plan.order` 已由 `validatePlan` 排序為拓撲序。

## 4. 真實生產程式碼驗證結果（`check.mjs`）

所有 10 項性質皆直接匯入並執行 repo 內真實 `src/` 模組（透過 `ORCA_WORKFLOW_ORCA_ARGV` 指向 scratch 目錄下的 portable `fake-orca.mjs`，無真實 worker 派發、無網路）：

| 性質 ID | Baseline | Recheck | 驗證內容 |
| --- | --- | --- | --- |
| `V01.1` | `passed` | `passed` | `acquireOwnership` 互斥、`checkOwnershipLive`、`takeoverOwnership` generation CAS、過期 token `releaseOwnership` 拒絕 |
| `V01.2` | `passed` | `passed` | `paused` 事件生效後（含 `s1` 完成後）`s2` 不派發 + pause/dispatch 競態探針 |
| `V01.3` | `passed` | `passed` | 進行中步驟 `s1` 經 `pause` / `resume` 後僅有 1 次 `worker-start` |
| `V01.4` | `passed` | `passed` | `stop` 取消執行中與待執行步驟、`availableActions` 禁止 `resume` / `retry`、協調器拒絕針對 `cancelled` 步驟的 `retry` 請求且 0 次重啟 |
| `V01.5` | `passed` | `passed` | `result-1.json` 不可變覆寫拋出 `IMMUTABLE_FILE_EXISTS`、`settled` 事件已寫入但快照未 finalized 時 takeover 回復不重複產生 `settled(v=1)` 或 `result-2.json` |
| `V02.1` | `passed` | `passed` | 窮舉 `2,187` 組 3 步驟 DAG（chain / fan / diamond × 9 狀態）驗證 `nextDispatchable` |
| `V02.2` | `passed` | `passed` | 窮舉 `8,748` 組 `maxParallel ∈ {1,2,3}` × `capacity ∈ {0,1,2,3}` × 9 狀態組合驗證 `ready.length <= max(0, limit - used)` |
| `V02.3` | `passed` | `passed` | 真實 `runCoordinator` 失敗 → takeover `retry` → 繼續執行 `s2`，驗證 `(stepId, attempt)` `dispatch_intent` 唯一（`s1:1`, `s1:2`, `s2:1`） |
| `V02.4` | `passed` | `passed` | 窮舉 `2,187` 組 3 步驟 DAG 驗證直接與傳遞阻塞集合精確一致且不影響無關步驟 |
| `V02.5` | `passed` | `passed` | `affectedDownstream` 傳遞閉包、真實 `runCoordinator` `skip` 阻擋下游且 0 派發、retry 重置後僅根步驟 `ready` |

## 5. 變異證明矩陣（`--proof`）

每項變異皆複製 `src/` 至獨立暫存目錄、僅套用單一語義變異、通過 `node --check` 語法檢查後，僅執行對應性質驗證器並確認以專屬 `PropertyError` 斷言碼捕獲：

| 性質 ID | 變異檔案 | 變異說明 | 結果 | 捕獲斷言碼與訊息 |
| --- | --- | --- | --- | --- |
| `V01.1` | `src/store/store.js` | 停用 `takeoverOwnership` 的 `expectedGeneration` 比對 | `caught` | `ASSERTION_V01_1`: `takeoverOwnership with stale expectedGeneration must throw OWNERSHIP_HELD.` |
| `V01.2` | `src/coordinator/run.js` | 移除主迴圈 `dispatchReadySteps()` 前的 `if (!paused)` 檢查 | `caught` | `ASSERTION_V01_2`: `No dispatch_intent allowed after pause takes effect (found 1).` |
| `V01.3` | `src/scheduler/schedule.js` | 允許 `running` 步驟再次被 `nextDispatchable` 選為 `ready` | `caught` | `ASSERTION_V01_3`: `Active step s1 was re-dispatched around pause/resume (worker-start count=2).` |
| `V01.4` | `src/coordinator/run.js` | 允許 `handleRetry` 接受 `cancelled` 步驟 | `caught` | `ASSERTION_V01_4`: `Coordinator must reject retry on cancelled step (got applied, status=succeeded).` |
| `V01.5` | `src/coordinator/run.js` | `recoverSettlement` 忽略既有 `settled` 事件（`let settled = null;`） | `caught` | `ASSERTION_V01_5`: `Expected exactly 1 settled event for version 1, found 2.` |
| `V02.1` | `src/scheduler/schedule.js` | 將 `running` 依賴視為已滿足 | `caught` | `ASSERTION_V02_1`: `Plan chain: step s2 ready while dependency s1 is running.` |
| `V02.2` | `src/scheduler/schedule.js` | 計算 `free` 時忽略已佔用容量 `used` | `caught` | `ASSERTION_V02_2`: `Capacity exceeded: maxParallel=1 cap=1 used=1 ready=["s1"] states=[pending,pending,dispatching].` |
| `V02.3` | `src/coordinator/run.js` | `dispatchReadySteps` 重用前一 `attempt` 編號 | `caught` | `ASSERTION_V02_3`: `Duplicate dispatch_intent for (s1:1).` |
| `V02.4` | `src/scheduler/schedule.js` | 停用 `TERMINAL_BLOCKING_STATUSES` 阻塞判斷 | `caught` | `ASSERTION_V02_4`: `Plan chain: step s3 should be blocked for states [pending,failed,pending].` |
| `V02.5` | `src/control/index.js` | 截斷 `affectedDownstream` 的傳遞遍歷 | `caught` | `ASSERTION_V02_5`: `affectedDownstream(s1) expected [s2,s3], got [].` |

## 6. 發現（FINDINGS）與風險評估

以下兩項皆為**真實生產程式碼觀察（FINDING）**，而非 verifier 錯誤；依任務要求保留並如實回報，未弱化性質且未修改產品程式碼：

### `F-V01.1-NO-STORE-FENCING`（`V01.1` / `low` / `architectural_assumption`）

- **位置**：`src/store/store.js`（`appendEvent`, `writeSnapshot`, `writeResult`）
- **摘要**：`store.appendEvent`、`writeSnapshot`、`writeResult` 不驗證 ownership generation token，因此單一有效協調器依賴 `checkOwnershipLive`（PID）與 `checkTerminalStopped` 的 fail-stop 假設。
- **最短反例**：`tok1` 已被 `tok2` 透過 `takeoverOwnership` 取代後，未持有 `tok2` 的呼叫端仍成功寫入 `event seq=2`。
- **危害**：若舊協調器行程在 PID / terminal 被誤判死亡後仍存活或恢復執行，仍可能寫入過期事件、快照或結果。

### `F-V01.2-PAUSE-DISPATCH-RACE`（`V01.2` / `warning` / `async_race_window`）

- **位置**：`src/coordinator/run.js`（`dispatchReadySteps`、主迴圈 `if (!paused)`）
- **摘要**：`pause` 請求在 `dispatchReadySteps()` 非同步等待 `p1` `worker-start` 期間寫入 `control-requests.jsonl` 後，同批已就緒的 `p2` 仍會在同一迴圈內被派發；必須等 `dispatchReadySteps()` 返回並進入下一輪 `handleControlRequests()` 寫入 `paused` 事件後，才停止後續派發。
- **最短反例**：2 個平行步驟（`maxParallel: 2`）執行中，於 `p1` `worker-start` 期間寫入 `req_pause_race` → `p2` `dispatch_intent` 於 `seq=5` 寫入 → `paused` 事件於 `seq=7` 才生效（`paused` 之後派發數 = `0`）。
- **危害**：使用者送出 `pause` 請求後，已在同批 `dispatchReadySteps()` 就緒的步驟仍可能多派發一個或多個 worker，增加額外成本與副作用；但在 `pause` 正式生效（`paused` 事件與回執落盤）後不會再派發。若要求「請求持久化後立即停止後續派發」，需在 `dispatchReadySteps()` 每筆 `dispatch_intent` 前重讀控制請求。

## 7. 程式碼靜態追蹤備註與驗證限制

1. **已取消工作流內的既有 `failed` 步驟**：`src/control/index.js` 的 `availableActions` 在 `workflowStatus === 'cancelled'` 時，對狀態為 `failed`（且已證明結束）的步驟仍會回傳 `['retry']`；已被設為 `cancelled` 的步驟不會被重啟，但同一工作流內的失敗步驟理論上可透過 retry 觸發 takeover。
2. **AGY gate fix 路徑**：`src/coordinator/run.js` 的 `dispatchGateFix` 會在 `orca.send` / `orca.workerStart` 成功後才遞增 `st.attempt`，且未先寫入 `dispatch_intent`；本組驗證聚焦非 gate-fix 的一般排程、pause/resume/stop 與 takeover 路徑。
3. **拓撲順序前提**：`src/scheduler/schedule.js` 的 `nextDispatchable` 採單趟前向掃描 `plan.order`，依賴 `src/plan/validate.js` 的 `topologicalSort` 確保拓撲順序；若外部呼叫端繞過 `validatePlan` 傳入非拓撲順序的 `plan.order`，傳遞阻塞訊息可能遺漏（仍不會把未接受依賴的步驟放入 `ready`）。
4. **未涵蓋範圍**：跨 workflow write-lock 互斥矩陣（屬 V03）、OS 層級 PID 重用 / 斷電 fsync 損毀、真實 Orca runtime 與外部 worker 行為。
