# V03 / V04 驗證證據與覆蓋報告（`lock-worker`）

- **群組**：`lock-worker`（僅涵蓋 `V03.1`–`V03.6`、`V04.1`–`V04.6`）
- **同步 commit**：`f6447122e00f96416b4845fdadf98b5899f138d6`

本次同步後的結果見根目錄 EVIDENCE.md。下方舊版數據與反例保留供比較。

V04 新增成功後解鎖與 settled_live。成功、失敗兩條路徑分別驗證。V04 產生 13,502 個狀態，相異 7,332 個。另有 V04.6 成功路徑隔離變異。舊版 V04.4 follow-up 人工保留缺陷已修正，以下舊數字與反例供歷史比較。

## V04.6 Accepted Gate Repair `follow_up` 終端所有權轉移與安全清理擴充

本次僅更新 `.pi/skills/verify-orca-workflow/models/lock-worker/`（保留 40 項性質註冊表），對應已實作之 `src/orca/client.js`、`src/coordinator/window.js` 與 `src/coordinator/run.js` 修正：

- **TLA+ 模型（`V04WindowLifecycle.tla` / `.cfg`）**：
  - 新增 `w1Owner`、`w1Origin`、`w1PriorOwner`、`w1HandedOn`、`w1FollowUpValid` 狀態變數，以及 `FollowUpTransfer` 轉移（涵蓋 `agy_retained` 與 `user_kept_open` 保留終端從 `wk1` attempt 1 轉移至 `wk2` attempt 2，枚舉 `chainOk`、`handedOn` 與 `newOwner \in {"wk2", "wk1", "wk3"}`）。
  - 新增 `FollowUpChainOk` 與不變量 `V04_6_FollowUpOwnershipTransferSafe`（任何 `follow_up` 自動釋放必須同時滿足 `accepted`、鏈有效、`w1Owner = w1Worker`、`~w1HandedOn`、`w1Origin = w1PriorOwner`、異於當前 worker 且為 `agy_retained`）；同步將 `FollowUpChainOk`、`w1Owner = w1Worker` 與 `~w1HandedOn` 納入 `CanAutoReleaseRetained` 與 `EligibleRetained`，確保不安全情況 fail-closed 且維持 `V04_6_EligibleRetainedEventuallyCleaned`。
  - **TLC 實測**（TLC 2.19，`CHECK_DEADLOCK TRUE`）：
    - `V03WriteLock`：`947` 產生狀態、`436` 相異狀態、深度 `15`、0 死結、exit `0`。
    - `V04WindowLifecycle`：`63,962` 產生狀態、`36,162` 相異狀態、深度 `7`、0 死結、exit `0`（含 `V04_6_FollowUpOwnershipTransferSafe`）。
  - **非空洞性反事實驗證**：於暫存複本移除 `CanAutoReleaseRetained` 中的 `(w1PriorOwner = NULL \/ FollowUpChainOk)` 後，TLC 立即以 exit `12` 捕捉 `V04_6_FollowUpOwnershipTransferSafe` 違反。
- **生產 JS 探針與 `--proof` 隔離變異（`check.mjs`）**：
  - 修正既有 `proveAcceptedCleanup` 變異錨點以對應更新後的多行 `options` 物件（基線與變異皆通過）。
  - 新增 `realFollowUpShowPayload`（依真實 `ctx_599f15ea7522` 巢狀結構）與 `probeAcceptedFollowUpCleanup`：
    - `client` 邊界：驗證合法 `follow_up` 正規化（保留 `liveness: 'live'`、`isWorkerProvenEnded === false`、`priorOwnerDispatchIds`、`handedOnTo: null`），並確認 `7` 項不安全變體（`handedOnTo` 非空、`originDispatchId` 不符、`priorOwnerDispatchIds` 含當前 dispatch、`endpointIncarnation` 不符、`projection.resource.ownerDispatchId` 不符、`releaseRequestedAt` 非空、`terminal.orphaned === true`）皆省略 `settledRetained`。
    - `window` 邊界：驗證 `canReleaseAcceptedSettledRetainedWorker` 放行精確鏈並拒絕 `7` 項不符（未預期鏈、非 `follow_up` 證明、`followUpOf`、`originDispatchId`、`priorOwnerDispatchIds`、`handedOnTo`、`terminal`）。
    - `live` 邊界：完整 `runCoordinator` 雙階段 gate repair（`keptOpen: true` → gate 失敗 → `follow_up` → gate 通過）確認釋放 `ctx_599f15ea7522`、`window === 'released'`、`pendingCleanup === []`、寫鎖清空、記錄 `worker_released`、0 次 `worker-stop`、1 次 `worker-release`。
    - `takeover` 與 journal 防護：重複接管具冪等性（`worker-release` 僅 1 次），且 `6` 項不安全情境（`prev_task_mismatch`、`attempt_gap`、`root_not_kept_open`、`missing_step_accepted`、`manual_window_kept_open`、`cli_keep_open`）皆維持 `window === 'retained'`、0 次 `worker-release`／`worker-stop`。
  - 新增 `runFollowUpMutationProof`（3 項隔離 `src/` 單點語意變異，於 `--proof` 全數由專屬 `V04.6-follow-up` `AssertionError` 捕捉）：
    - `run_disable_follow_up_chain`（`coordinator/run.js`）：捕捉 `'retained' !== 'released'`。
    - `window_skip_chain_match`（`coordinator/window.js`）：捕捉 `true !== false`（未預期鏈時放行 `follow_up` 證明）。
    - `client_ignore_handed_on`（`orca/client.js`）：捕捉 `handedOnTo set must omit settledRetained`。
- **完整執行結果**：`node .pi/skills/verify-orca-workflow/models/lock-worker/check.mjs --proof` 耗時 `85s`（低於 `240s` 門檻），exit `0`，`status: "passed"`、`findings: []`、12/12 標準性質與 12/12 標準變異全數通過，3/3 `follow_up` 隔離變異全數捕捉，突變後完成基線複查。
- **驗證環境**：Node `v24.19.0`、Java `openjdk version "17.0.20" 2026-07-21`、TLC `2.19 of 08 August 2024 (rev: 5a47802)`、`gitHead: c4e7d64c3aa85c1daa4caecfd41eeaf5c256a9f3`。
- **注意**：原 `lock-worker` 基線紀錄中的 3 項舊 `FINDING`（`V03.3`、`V03.5`、`V04.4`）於本輪基線實測均為 0 筆（`findings: []`），以下舊版段落保留作歷史比較。
- **驗證範圍**：`.pi/skills/verify-orca-workflow/models/lock-worker`（未修改任何產品程式碼）
- **最終狀態**：`passed_with_findings`（驗證器健康、12/12 性質通過基線守護檢查、12/12 突變被性質專屬斷言捕捉、另檢出 3 項真實基線 `FINDING`）

## 1. 執行命令與工具版本

從儲存庫根目錄執行：

```powershell
# 基線驗證（TLC 兩個模型 + 真實生產 JS 交錯驗證 + 基線 FINDINGS 探測）
node .pi/skills/verify-orca-workflow/models/lock-worker/check.mjs

# 含突變證明（上述全部 + 12 項隔離副本語意突變捕捉 + 基線複查）
node .pi/skills/verify-orca-workflow/models/lock-worker/check.mjs --proof
```

環境版本（實測）：

- **Node.js**：`v24.19.0`
- **Java**：`openjdk version "17.0.20" 2026-07-21`（Temurin-17.0.20+8）
- **TLC**：`TLC2 Version 2.19 of 08 August 2024 (rev: 5a47802)`
- **JAR 解析**：`process.env.TLA2TOOLS_JAR` 或 `os.homedir()/.pi/tmp/tla-v1.7.4/tla2tools.jar`
- **暫存隔離**：`os.homedir()/.pi/tmp/lock-worker-verify-<id>`（含 TLC `-metadir`），結束後於 `finally` 清除

## 2. 性質與實作檔案／函式對應

| ID | 性質摘要 | 對應生產程式碼 | TLA+ 對應 | 狀態 |
| --- | --- | --- | --- | --- |
| `V03.1` | 重疊路徑寫入互斥 | `src/store/write-lock.js` (`acquire`, `withLocks`), `src/store/mutex.js` (`withFileMutex`, `tryClaim`), `src/plan/paths.js` (`absolutePathsOverlap`) | `V03WriteLock.tla`: `V03_1_ExclusiveOverlapping` | 通過（含雙進程搶鎖競爭僅 1 勝出） |
| `V03.2` | 祖先／子孫路徑衝突 | `src/plan/paths.js` (`absolutePathsOverlap`), `src/store/write-lock.js` (`acquire`, `sameWorkspace`) | `V03WriteLock.tla`: `V03_2_AncestorDescendantConflict` | 通過（`win32` 不分大小寫、`linux` 區分大小寫） |
| `V03.3` | 非擁有者不得解鎖 | `src/store/store.js` (`acquireOwnership`, `releaseOwnership`), `src/coordinator/run.js` (`reclaimStoppedWriter`), `src/store/write-lock.js` (`modifyHolder`, `release`) | `V03WriteLock.tla`: `V03_3_NonOwnerCannotUnlock` | 協調器層通過；**基線原語層有 `FINDING-V03.3-PRIMITIVE-OWNER`** |
| `V03.4` | worker 仍存活或不明時不得回收 | `src/coordinator/run.js` (`reclaimStoppedWriter`), `src/coordinator/window.js` (`proveWorkerEnded`) | `V03WriteLock.tla`: `V03_4_NoReclaimWhileLive` | 通過（`alive`、`unverifiable` 均拒絕回收） |
| `V03.5` | 過期釋放不得解鎖新擁有者 | `src/coordinator/run.js` (`reclaimStoppedWriter`, `releasePreIntentWriteLock`), `src/store/write-lock.js` (`modifyHolder`, `release`) | `V03WriteLock.tla`: `V03_5_StaleReleaseCannotUnlockNewOwner` | 協調器層快照圍欄通過；**基線原語層有 `FINDING-V03.5-PRIMITIVE-FENCE`** |
| `V03.6` | 公平執行且符合安全回收條件時，等待寫入者最終取得鎖 | `src/coordinator/run.js` (`reclaimStoppedWriter`, dispatch loop) | `V03WriteLock.tla`: `V03_6_WaitingWriterAcquires`（含 `WF_vars`） | 通過 |
| `V04.1` | 必須符合 worker 身分（`runId`/`taskId`/`dispatchId`/`terminal`） | `src/coordinator/window.js` (`verifyWorkerIdentity`, `proveWorkerEnded`) | `V04WindowLifecycle.tla`: `V04_1_IdentityMatch` | 通過 |
| `V04.2` | 存活或不確定狀態不得判定已結束 | `src/coordinator/window.js` (`isWorkerProvenEnded`, `proveWorkerEnded`) | `V04WindowLifecycle.tla`: `V04_2_LiveOrUncertainNeverProvenEnded` | 通過 |
| `V04.3` | 借用或非自有 worker 不得自動釋放 | `src/coordinator/window.js` (`hasOwnershipVeto`, `canReleaseRetainedWorker`), `src/coordinator/run.js` (`reclaimStoppedWriter`) | `V04WindowLifecycle.tla`: `V04_3_NoBorrowedOrUnownedAutoRelease` | 通過 |
| `V04.4` | 尊重 `window_kept_open` | `src/coordinator/run.js` (`isWorkflowRetainedDispatch`) | `V04WindowLifecycle.tla`: `V04_4_RespectWindowKeptOpen` | 直接比對通過；**`follow_up` 邊界有 `FINDING-V04.4-FOLLOWUP-KEPT-OPEN`** |
| `V04.5` | 必要釋放成功前不得解鎖 | `src/coordinator/run.js` (`releaseRetainedWorker`, `reclaimStoppedWriter`, `tryReleaseFailedStepWriteLock`, `handleStop`) | `V04WindowLifecycle.tla`: `V04_5_NoUnlockBeforeRequiredRelease` | 通過（含 `state=retained`、釋放拋錯後 recheck `alive`、未證明 `stop`） |
| `V04.6` | 公平可用釋放條件下，符合資格的保留 worker 最終完成清理 | `src/coordinator/run.js` (`reclaimStoppedWriter`, `releaseRetainedWorker`) | `V04WindowLifecycle.tla`: `V04_6_EligibleRetainedEventuallyCleaned`（含 `WF_vars`） | 通過（含直接釋放與 `dispatch_gone` + recheck 已釋放競態） |

## 3. TLA+ 模型檢查結果（TLC BFS 窮舉）

兩個模型皆拆分真實非同步與持久化邊界（`mutex`、快照讀寫、`owner.json`、`proveWorkerEnded`、`workerRelease`、`writeLocks.release`），並以 `CHECK_DEADLOCK TRUE` 檢查死結（僅於合法完成或 fail-closed 停止態允許 stuttering）。

| 模型 | 邊界設定 | 生成狀態數 | 相異狀態數 | 深度 | 死結 | 不變量／活性結果 | TLC Exit |
| --- | --- | ---: | ---: | ---: | --- | --- | ---: |
| `V03WriteLock` | 2 workflows（`w1`, `w2`）、3 owners（`c1`, `c2`, `tk`）、3 workers（`wk1`, `wk2`, `wk3`）、2 attempts、3 paths（`dir`, `dir/a`, `other`） | 947 | 436 | 15 | 無 | `TypeOK`、`V03_1`–`V03_5`、`V03_6` 全數通過 | `0` |
| `V04WindowLifecycle` | 2 workflows（`w1`, `w2`）、3 workers（`wk1`, `wk2`, `wk3`）、2 attempts、3 ownership、3 retained kinds、3 liveness、5 release modes | 4,742 | 2,232 | 6 | 無 | `TypeOK`、`V04_1`–`V04_5`、`V04_6` 全數通過 | `0` |

非空洞性檢查（反事實驗證）：

- 移除 `V03WriteLock` 中 `WF_vars(ReclaimCommit)` 後，TLC 立即回報 `Temporal properties were violated`（exit `13`）。
- 移除 `V04WindowLifecycle` 中 `WF_vars(ReleaseRetained)` 後，TLC 立即回報 `Temporal properties were violated`（exit `13`）。

公平性與活性邊界說明：

- `V03_6_WaitingWriterAcquires` 在 `WF_vars`（取得鎖、阻塞、回收三階段、釋放擁有權、worker 退出）及「安全回收條件持續成立或無重疊鎖」前提下成立；若 `takeover` 合法介入並將 `w1` 置於 `unknown`／`uncertain`，系統須 fail-closed 保持鎖定，該情境不屬安全回收條件。
- `V04_6_EligibleRetainedEventuallyCleaned` 在 `WF_vars(ProveFailedOrReclaim)`、`WF_vars(ReleaseRetained)`、`WF_vars(UnlockW1)`、`WF_vars(W2Acquire)`、`WF_vars(W2Finish)` 且 `releaseMode \in {"ok", "gone_ended"}` 前提下成立。

## 4. 真實基線 `FINDING`（與驗證器失敗明確區分）

本次未修改產品程式碼、亦未弱化任何性質。以下 3 項為對實際生產程式碼執行探測時所重現之真實缺口（`check.mjs` 以 `status: "passed_with_findings"` 忠實回報）：

### `FINDING-V03.3-PRIMITIVE-OWNER`（`V03.3`，中度）

- **位置**：`src/store/write-lock.js:236-260`（`modifyHolder`, `release`）
- **現象**：`writeLocks.release()` 僅比對 `(workflowId, stepId, sameWorkspace)`，完全忽略 `owner` 欄位。
- **最短反例**：`acquire({ workflowId: 'wf-f1', stepId: 'edit', owner: 'owner-A' })` → `release({ workflowId: 'wf-f1', stepId: 'edit', owner: 'intruder-B' })` → 回傳 `{ released: true }`，鎖檔被刪除。
- **危害**：任何得知 `(workflowId, stepId, workspaceRoot)` 的呼叫端可繞過擁有權檢查刪除使用中的寫鎖。（協調器層 `reclaimStoppedWriter` 透過 `store.acquireOwnership` 防護，故協調器層 `V03.3` 測試通過。）

### `FINDING-V03.5-PRIMITIVE-FENCE`（`V03.5`，中度）

- **位置**：`src/store/write-lock.js:236-260`；`src/coordinator/run.js:595-599, 1007-1022`
- **現象**：`writeLocks.release()` 忽略 `attempt`、`dispatchId`、`key` 圍欄權杖；且 `releasePreIntentWriteLock` 在 file mutex 之外驗證 `attempt`/`dispatchId` 後直接呼叫無圍欄的 `releaseStepWriteLock`。
- **最短反例**：`acquire(attempt=1, dispatchId='ctx_old')` → 更新／重新取得為 `attempt=2, dispatchId='ctx_new'` → `release(attempt=1, dispatchId='ctx_old')` → 回傳 `{ released: true }`，新 attempt 的鎖檔被刪除。
- **危害**：對同一 `(workflowId, stepId)` 的延遲／過期解鎖呼叫可誤刪新擁有者的鎖檔。（協調器層 `reclaimStoppedWriter` 透過 `latest.lastSeq`、`dispatchId`、`attempt` 快照比對防護。）

### `FINDING-V04.4-FOLLOWUP-KEPT-OPEN`（`V04.4`，中度）

- **位置**：`src/coordinator/run.js:457-484`（`isWorkflowRetainedDispatch`）
- **現象**：檢查 `window_kept_open` 時僅比對 `(!ev.dispatchId || ev.dispatchId === dispatchId)`，未沿 `gate_fix_dispatched`（`mode: 'follow_up'`）的 `previousDispatchId` 繼承保留標記。
- **最短反例**：`dispatched(ctx_fu_1, keptOpen: true)` → `window_kept_open(ctx_fu_1)` → `gate_fix_dispatched(mode: 'follow_up', previousDispatchId: 'ctx_fu_1', dispatchId: 'ctx_fu_2')` → 步驟失敗 → 下一位寫入者呼叫 `worker-release` 釋放 `ctx_fu_2`。
- **危害**：若操作者以 `window_kept_open` 釘選某保留視窗，後續在同一視窗派送的 `follow_up` gate-fix 失敗時，可能仍會遭到自動釋放。（直接比對同一 `dispatchId` 或省略 `dispatchId` 的 `window_kept_open` 測試通過。）

## 5. `--proof` 12 項隔離語意突變驗證結果

每項突變皆於暫存目錄中複製完整 `src/` 後套用單一語意突變，確認 ESM 載入成功（非語法或匯入錯誤）後執行相同性質檢查，確認被對應性質 ID 的 `AssertionError` 捕捉，隨即刪除暫存副本，並於最後重新驗證基線：

| ID | 突變檔案 | 語意突變 | 捕捉斷言 | 結果 |
| --- | --- | --- | --- | --- |
| `V03.1` | `plan/paths.js` | `absolutePathsOverlap` 對相同路徑回傳 `false` | `V03.1: second overlapping writer must be refused` | 已捕捉 |
| `V03.2` | `plan/paths.js` | `absolutePathsOverlap` 略過祖先／子孫前綴比對 | `V03.2: win32 descendant path must conflict with ancestor lock` | 已捕捉 |
| `V03.3` | `store/store.js` | `acquireOwnership` 以 `writeFileAtomic` 覆寫既有 `owner.json` | `Missing expected exception: V03.3: acquireOwnership must reject non-owner while owner.json is held` | 已捕捉 |
| `V03.4` | `coordinator/run.js` | `reclaimStoppedWriter` 略過 `proveWorkerEnded` 拒絕分支 | `V03.4: lock must stay held while worker liveness is alive` | 已捕捉 |
| `V03.5` | `coordinator/run.js` | `reclaimStoppedWriter` 略過 `lastSeq`/`dispatchId`/`attempt` 過期檢查 | `V03.5: stale reclaim proof must not unlock after snapshot/attempt/dispatch changed` | 已捕捉 |
| `V03.6` | `coordinator/run.js` | `dispatchReadySteps` 停用 `reclaimStoppedWriter` 呼叫 | `V03.6: waiting writer must reclaim stopped holder, acquire, and succeed`（`'cancelled' !== 'succeeded'`） | 已捕捉 |
| `V04.1` | `coordinator/window.js` | `verifyWorkerIdentity` 略過 `runId` 比對 | `V04.1: runId mismatch must fail` | 已捕捉 |
| `V04.2` | `coordinator/window.js` | `isWorkerProvenEnded` 移除 `alive`/`unverifiable`/`unknown` 否決 | `V04.2: liveness=alive must never be proven ended even with terminalState=released` | 已捕捉 |
| `V04.3` | `coordinator/window.js` | `hasOwnershipVeto` 略過 `owned === false` 與 `borrowed === true` | `V04.3: owned:false must not be auto-releasable` | 已捕捉 |
| `V04.4` | `coordinator/run.js` | `isWorkflowRetainedDispatch` 忽略 `window_kept_open` 事件 | `V04.4: window_kept_open must prevent auto-release` | 已捕捉 |
| `V04.5` | `coordinator/run.js` | `reclaimStoppedWriter` 在 `releaseResult.released === false` 時仍繼續解鎖 | `V04.5: lock must stay held when worker-release returns state=retained` | 已捕捉 |
| `V04.6` | `coordinator/run.js` | `reclaimStoppedWriter` 略過呼叫 `releaseRetainedWorker` | `V04.6: eligible retained worker must be cleaned and next writer must succeed`（`'cancelled' !== 'succeeded'`） | 已捕捉 |

## 6. 限制與已知邊界

- TLA+ 模型為有限狀態抽象（2 workflows、3 owners、3 workers、2 attempts），並未模擬作業系統崩潰、硬碟損毀、`fsync` 重排、符號連結競態或超過 2 層 `mutex` 復原深度。
- `V03.1` 雙進程競爭僅測 2 個並發 Node 子行程；Windows 上 `renameSyncWithRetry` 的實際重試時序未在模型內展開。
- `stop` vs `worker_done` 競態於 TLA+ 完整交錯；真實生產 JS 驗證已涵蓋未證明 `stop`（鎖保留、`status: unknown`），以及 `worker-release` `dispatch_gone` 後 recheck 分別為 `alive`／`released` 的雙向結果。
- `FINDING-V03.3-PRIMITIVE-OWNER`、`FINDING-V03.5-PRIMITIVE-FENCE` 與 `FINDING-V04.4-FOLLOWUP-KEPT-OPEN` 為基線真實行為，依任務規定僅記錄而不修改產品程式碼；相關修正須由後續獨立任務評估與處理。
