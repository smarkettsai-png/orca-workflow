# V05 / V06 驗證證據與涵蓋範圍（gate-control）

- **群組**：`gate-control`
- **同步 commit**：`6d81514fa17942a10cf2ebc85db48329760e44ac`

本次同步後的結果見根目錄 EVIDENCE.md。下方舊版數據與反例保留供比較。
- **範疇**：僅涵蓋 `.pi/skills/verify-orca-workflow/models/gate-control`；未修改任何產品程式碼、未執行 Git 寫入、未安裝套件、未存取網路、未派送真實 worker。
- **執行命令**：
  - `node .pi/skills/verify-orca-workflow/models/gate-control/check.mjs`（基線驗證）
  - `node .pi/skills/verify-orca-workflow/models/gate-control/check.mjs --proof`（基線 + 11 項隔離變異證明 + 基線複驗）
- **JAR 解析順序**：優先 `TLA2TOOLS_JAR`，否則使用 `path.join(os.homedir(), '.pi', 'tmp', 'tla-v1.7.4', 'tla2tools.jar')`。
- **暫存目錄**：每次執行於 `path.join(os.homedir(), '.pi', 'tmp', 'verify-gate-control-<timestamp>-<rand>')` 建立唯一暫存目錄（含 TLC `-metadir`、fake Orca scenario/log、隔離 store 及變異副本），並於 `finally` 中清除。
- **工具版本**：
  - Node.js：`v24.19.0`
  - Java：`openjdk version "17.0.20" 2026-07-21`（Eclipse Adoptium Temurin 17）
  - TLC：`2.19 of 08 August 2024 (rev: 5a47802)`

## 一、檔案與函式對應

| 模組 | 關鍵函式／位置 | 對應性質 |
| --- | --- | --- |
| `src/plan/validate.js` | `isAgyGatedStep`、`validatePlan`（`559–574` 行：允許 `copilot` + `review` + `gate`） | V05.1、V05.5 |
| `src/accept/validate.js` | `validateReport`（`187` 行：`accept === 'review' && !isAgyGatedStep(step)` 回傳 `needs_review`） | V05.1、V05.2 |
| `src/gate/runner.js` | `resolveGateCommand`、`killProcessTree`（`22–55`）、`finishResult`（`64–78`）、`runGate`（`96–182`、`157–167` 逾時 `settled` 防護） | V05.1、V05.5、V05.6 |
| `src/coordinator/run.js` | `isNonRepairableGateError`（`59–61`）、`readUnhandledRequests`（`297–303`）、`writeReceipt`（`305–315`）、`dispatchGateFix`（`335–436`）、`tryReleaseFailedStepWriteLock`（`480–514`）、`handleStop`（`1219–1298`）、`handleRetry`（`1300–1370`）、`handleReply`（`1372–1418`）、`handleControlRequests`（`1420–1590`）、`dispatchReadySteps`（`1626–1668` 派工前平台檢查）、`matchesMessage`（`1900–1914`）、`handleMessages`（`1938–2185`）、`applyEventToState`（`2429–2607`）、`restoreControlReceipts`（`831–839`） | V05.1–V05.6、V06.1–V06.5 |
| `src/coordinator/window.js` | `canStopWorker`（`183` 行：拒絕 `retained` 視窗直接 stop）、`proveWorkerEnded`（`186–226`） | V05.6、V06.5 |
| `src/control/index.js` | `resultMatchesCurrentAttempt`（`322–330`）、`submitControl`（`660–662` 自動填入 `params.messageId`、`670–690` 終止狀態 retry 先接管） | V05.4、V06.3、V06.4、V06.5 |
| `src/store/store.js` | `createStore`（`events.jsonl`、`control-requests.jsonl`、`control-receipts.jsonl`、`snapshot.json`、`result-N.json` 持久化邊界） | V05.4、V06.1、V06.3–V06.5 |

## 二、TLA+ 模型與 TLC 結果

兩份模型均啟用完整交錯探索與死鎖偵測（未加 `-deadlock`；僅在真正終止狀態使用 `Terminated` self-loop）：

| 模型 | 邊界與常數 | 產生狀態數 | 不重複狀態數 | 最大深度 | 結果 |
| --- | --- | ---: | ---: | ---: | --- |
| `GateLifecycle.tla` / `.cfg` | `MaxAttempts = 2`, `MaxRepairs = 2`, `MaxRetries = 1`, `MaxTakeovers = 1`；`hostSupported \in {TRUE, FALSE}`；拆分 `AcquireAndIntent` → `WorkerStartOk` → `WorkerDoneStartGate` → `GateResolvePass/Fail/Timeout` → `GateLateCloseAfterTimeout` → `CommitGatePass` / `HandleGateFailStartRepair` / `HandleGateFailFixFailed` / `HandleGateFailExhausted` → `ReleaseFailedWorkerOk/Blocked`、`HandleStop*`、`HandleRetry`、`TakeoverReplay` | 915 | 456 | 18 | 通過（exit 0，0 死鎖） |
| `ControlRace.tla` / `.cfg` | `Slots = {1, 2}`、`ReqIds = {"r1", "r2"}`；涵蓋 5 種情境：`accept_reject`、`stop_retry_skip`、`reply_question`（含 `QuestionRotate`）、`stale_attempt_msg`（含 `DeliverOldAttemptMessage`）、`dup_req_id`；拆分 `HandleSlotApply/Reject` → `PersistReceipt` / `TakeoverRestoreReceipt` 持久化邊界 | 696 | 476 | 6 | 通過（exit 0，0 死鎖） |

###  tractable 邊界與模型假設
- `GateLifecycle` 採單一 AGY gated 寫入步驟、`MaxAttempts = 2` 與 `MaxRepairs = 2`，足以涵蓋「初驗失敗 → 自動修復一次（仍受生產碼 `gateFixes < 1` 限制）」、「`dispatchGateFix` 拋錯 → 手動 retry」、「timeout 與晚到 `close(0)`」、「stop 與 gate／repair 交錯」、「takeover 保留 `gateFixes` 與 `oldDispatches`」；`RequestRetry` 在模型內受 `attempt < MaxAttempts` 限制。實際 JS harness 另外驗證了 `attempt 1 失敗 → 自動修復 attempt 2 失敗 → 手動 retry attempt 3 仍不重設修復額度`。
- `ControlRace` 採 2 個並行控制槽位與 `handledReqIds` 逐筆去重邊界，涵蓋 `eventWritten` 與 `receiptWritten` 之間的崩潰接管補寫收據（`restoreControlReceipts`）；同批 `pause` 重複 `requestId` 的實作差異另以 FINDING-03 直接在真實 JS 探測並記錄。
- `ControlRace` 以 `stopProvenOk \in {TRUE, FALSE}` 與 `workerEndedProven \in {TRUE, FALSE}` 抽象 `proveWorkerEnded` / `workerStop` 回應。

## 三、11 項性質基線與變異證明結果（`--proof`）

| ID | 性質說明 | 基線真實 JS 結果 | 隔離變異目標與內容 | 變異捕獲證據 |
| --- | --- | --- | --- | --- |
| V05.1 | Gated 驗收必須通過 Node gate | 通過（`status=failed, gate_failed=2`） | `src/coordinator/run.js`: 停用 `if (!gateResult.passed)` | `PROPERTY_VIOLATION:V05.1`（exit 1） |
| V05.2 | Worker 成功與偽造 check 不可繞過 Node gate | 通過（`markerExists=true, status=failed`） | `src/coordinator/run.js`: 若 worker 宣稱 `node-gate=passed` 即略過執行 | `PROPERTY_VIOLATION:V05.2`（exit 1） |
| V05.3 | 自動修復上限（含 retry／takeover 不重置） | 通過（`gateFixes=1, totalGateRuns=3`） | `src/coordinator/run.js`: `st.gateFixes >= 1` 放寬為 `>= 2` | `PROPERTY_VIOLATION:V05.3`（exit 1） |
| V05.4 | Retry 不重用舊 attempt 成功狀態／結果 | 通過（`retryAttempt=3, summaryCleared=true`） | `src/control/index.js`: `resultMatchesCurrentAttempt` 改為 `return true;` | `PROPERTY_VIOLATION:V05.4`（exit 1） |
| V05.5 | 不支援主機平台於派工前失敗 | 通過（`workerStarts=0, attempt=0`） | `src/coordinator/run.js`: 停用派工前 `resolveGateCommand` 檢查 | `PROPERTY_VIOLATION:V05.5`（exit 1） |
| V05.6 | Timeout／stop／repair 交錯無假成功、repair 中不釋放 worker | 通過（`timedPassed=false, sawFix=true, status=unknown`） | `src/gate/runner.js`: `passed: timedOut \|\| exitCode === 0` | `PROPERTY_VIOLATION:V05.6`（exit 1） |
| V06.1 | 重複控制 `requestId` 無重複副作用 | 通過（`pausedReapplied=0, receipts=1`） | `src/coordinator/run.js`: `readUnhandledRequests` 移除 `!handledRequestIds.has` | `PROPERTY_VIOLATION:V06.1`（exit 1） |
| V06.2 | 舊 attempt／舊 dispatch 訊息隔離 | 通過（`ignored=m_old_disp,m_stale_att, acceptedBy=m_valid_2`） | `src/coordinator/run.js`: `matchesMessage` 忽略 `payload.attempt` 比對 | `PROPERTY_VIOLATION:V06.2`（exit 1） |
| V06.3 | Reply 必須符合目前 pending 問題 | 通過（`stale=rejected, valid=applied, replyCalls=1`） | `src/coordinator/run.js`: `handleReply` 停用 `messageId` 比對 | `PROPERTY_VIOLATION:V06.3`（exit 1） |
| V06.4 | Accept／reject 競態僅有一個結果 | 通過（正反順序皆 `1 applied / 1 rejected`） | `src/coordinator/run.js`: `reject` 移除 `st.status !== 'awaiting_acceptance'` 檢查 | `PROPERTY_VIOLATION:V06.4`（exit 1） |
| V06.5 | Stop／retry／skip 競態轉換合法且 fail-closed | 通過（未證實 stop 拒 skip、stop→retry 合法） | `src/coordinator/run.js`: `handleSkip` 略過 `proof.ended \|\| stopProven` 檢查 | `PROPERTY_VIOLATION:V06.5`（exit 1） |

所有 11 項變異均為語法合法的單點修改，於 `~/.pi/tmp/` 獨立 `src/` 副本中執行，並已排除 `SyntaxError`、`ERR_MODULE_NOT_FOUND`、`ERR_INVALID_MODULE`、`ReferenceError`；全部捕獲後已重跑基線驗證通過。

## 四、基線 Findings（未弱化性質、未修改產品）

以下皆為在真實產品基線上實際重現（或靜態邊界確認）之發現，已與驗證器錯誤區分並於 `check.mjs` JSON 輸出 `findings` 陣列中保留：

| ID | 關聯性質 | 嚴重度 | 類型 | 位置 | 最短反例 | 實際危害 |
| --- | --- | --- | --- | --- | --- | --- |
| FINDING-01 | V05.6 | medium | runtime | `src/coordinator/run.js:59-61,2124-2130` | `gate timeoutMs=40` → `gate_failed(timedOut=true)` → `gate_fix_dispatched count=1`, `finalStatus=failed` | `ETIMEDOUT` 未列於 `isNonRepairableGateError()`，逾時會觸發一次非必要 AGY 自動修復（與 `docs/plans/agywf-gate-fix-flow.md:55` 政策不一致）；不造成假成功。 |
| FINDING-02 | V05.1 | medium | runtime | `src/plan/validate.js:559-574`; `src/accept/validate.js:187`; `src/coordinator/run.js:1463-1492` | `agent="copilot", accept="review", gate(exit 9)` → `verdict=needs_review` → 人工 `accept` → `status=succeeded, gateExecuted=false` | 非 AGY 的 `review` 步驟即使明確宣告 `gate`，人工 `accept` 仍可在未執行 gate 的情況下接受。AGY gated 步驟不受影響。 |
| FINDING-03 | V06.1 | low | runtime | `src/coordinator/run.js:297-303,1420-1458` | 同一輪 `control-requests.jsonl` 含兩筆相同 `requestId=req_same` 的 `pause` → `paused` 事件=2、`control-receipts`=1 | Journal 稽核紀錄出現重複 `paused` 事件；收據日誌仍去重且 `paused` 狀態具冪等性。 |
| FINDING-04 | V05.4 | low | runtime | `src/coordinator/run.js:1327-1350,2576-2607` | attempt 1/2 gate 失敗（exitCode=3）→ 手動 retry → attempt 3 因無效 JSON 失敗於 `runGate` 前 → `result.steps.edit.gate.exitCode=3` | `handleRetry` 與 `applyEventToState(step_retried)` 未清除 `st.gate`，可能誤導維運者檢視重試結果；不會造成錯誤驗收。 |
| FINDING-05 | V06.3 | low | runtime | `src/coordinator/run.js:1388-1394` | 直接寫入 `control-requests.jsonl` 的 `reply` 省略 `params.messageId`（此時 pending=`q2`）→ `receipt=applied` | 若繞過 `submitControl` 直接寫入未帶 `messageId` 的回覆，問題輪替後會回覆到新問題；標準 CLI/API 經由 `submitControl` 皆會帶入 `messageId`。 |
| FINDING-06 | V05.6 | low | static | `src/gate/runner.js:22-55,157-167` | Windows 逾時呼叫 `killer.unref()` 後立即 `finish({ exitCode: null, error: ETIMEDOUT })` | 慢退出的 gate 子行程可能短暫與後續修復 worker 重疊；因 `settled=true` 忽略晚到 `close(0)`，不造成假成功。 |

## 五、限制與未涵蓋項目

- 未測試真實 Orca runtime、`orca.compact` 互動式終端壓縮、跨行程檔案鎖競爭與真實 OS 崩潰斷電。
- `handleReply` 在 `await orca.reply(...)` 成功後至 `appendEvent('question_replied')` 寫入前的崩潰視窗屬於外部 RPC 與本地 journal 之兩階段限制，本驗證未注入跨行程 SIGKILL。
- `dispatchReadySteps` 僅以 `resolveGateCommand` 檢查 `gate.command`，若外部繞過 `validatePlan` 篡改 `plan.json` 中的 `gate.timeoutMs` 為非法值，錯誤會於派工後 `runGate` 執行時才被拒絕。

## 六、P0 修復擴充驗證（Orca `--retry-of` 前提條件與 settled takeover）

本次擴充維持既有 40 項性質登錄表（`gate-control` 仍為 `V05.1`–`V05.6`、`V06.1`–`V06.5` 共 11 項）。

### 1. 擴充範圍與模型對應

| 檔案 | 擴充內容 |
| --- | --- |
| `GateLifecycle.tla` | 新增 `dispatchOutcome`、`completedDispatches`、`failedDispatches`、`retryMode`、`retryOfDispatch` 狀態變數與 `WorkerFailed` 轉換；於 `HandleRetry` 模型化 Orca 真實前提條件（`worker_done` 成功＋門禁失敗或 `currentDispatch = 0` → `retryMode = "fresh_task"`、`retryOfDispatch = 0`；真實失敗派工 → `retryMode = "retry_of"`、`retryOfDispatch = currentDispatch`）；於 `WorkerStartOk` 加入 `--retry-of` 僅限 `failedDispatches` 且不在 `completedDispatches` 之前提；擴充 `TakeoverReplay` 涵蓋 `wfStatus = "failed"` 之 settled takeover 與 `stepStatus = "pending"` 重試待派工接管；擴充 `V05_4_NoReuseOfOldSuccessOnRetry` 不變量並於 `TypeOK` 檢查 `completedDispatches \cap failedDispatches = {}`。 |
| `property-harness.mjs` | 擴充 `runV05_4`：(1) 於既有 settled takeover 重試流程（`ctx_1` → 修復 `ctx_2` → `worker_done` 成功但門禁失敗 → `status=failed` → `takeover: true` 重試）加入嚴格 fake Orca 契約，拒絕 `--retry-of ctx_2`（回傳 `dispatch_completed`），並以專屬斷言 `FRESH_RETRY_PRECONDITION` 驗證重試必須改走新任務（無 `--retry-of`／`--task`、具 `--spec-file`、`step_retried` 與 `dispatch_intent` 持久化 `retryMode: "fresh_task"`、新 `dispatchId/taskId` 為 `ctx_3/task_3`）；(2) 新增真實失敗派工對照（`worker_done` 為無效 JSON、無 `gate_failed` → settled takeover 重試），以 `GENUINE_RETRY_PRECONDITION` 驗證仍保留 `--retry-of ctx_1 --task task_1` 且不含 `--spec-file`。 |
| `check.mjs` | 保留既有 11 項變異不變，新增第 12 項隔離變異 `V05.4-fresh-retry-precondition`（停用 `src/coordinator/run.js` 之 `hasProvenCompletedGateFailure` 令其直接回傳 `false`），並支援 per-mutation `expectedMarker`（`PROPERTY_VIOLATION:V05.4: FRESH_RETRY_PRECONDITION:`）與 `name`；`properties['V05.4'].mutationCaught` 要求該 ID 下所有變異皆被捕獲。 |

### 2. 本機實測結果（`node .pi/skills/verify-orca-workflow/models/gate-control/check.mjs --proof`）

- **工具版本**：Node.js `v24.19.0`、Java `openjdk version "17.0.20" 2026-07-21`、TLC `2.19 of 08 August 2024 (rev: 5a47802)`。
- **整體結果**：`status: "passed"`、exit `0`、`findings: []`、耗時 `39s`（含基線、12 項隔離變異與變異後基線複驗）。
- **TLC 模型檢查**（預設啟用死結檢查）：
  - `GateLifecycle`：`1462` states generated、`706` distinct states、`0` states left、depth `18`、exit `0`（原為 `915 / 456`、depth `18`）。
  - `ControlRace`：`696` states generated、`476` distinct states、`0` states left、depth `6`、exit `0`。
- **性質與變異證明**：
  - 既有 11 項性質全數 `passed`，既有 11 項標準變異全數 `caught: true`。
  - `V05.4` 基線：`retryAttempt=3, summaryCleared=true, freshRetryNoRetryOf=true, genuineRetryUsesRetryOf=true`。
  - 新增隔離變異 `V05.4-fresh-retry-precondition`：`exitCode: 1`、`caught: true`、`marker: "PROPERTY_VIOLATION:V05.4: FRESH_RETRY_PRECONDITION:"`（明確由專屬斷言捕獲，非語法／模組錯誤或逾時）。

### 3. 限制

- 本群組未重複執行 `verify.mjs --proof`（因產品 `src/coordinator/run.js` 尚未更新 `SYNC_COMMIT`，由父層統一處理 sync hash 與跨群組驗證）。
- 未執行真實 Orca runtime 端對端驗證。
