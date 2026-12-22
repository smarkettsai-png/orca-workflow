# 驗證證據與涵蓋報告：recovery-delivery（V07 / V08）

- 群組：`recovery-delivery`
- 同步 commit：`ade8e59f1102b09913410645c76270b6f0b9d849`

本次同步後的結果見根目錄 EVIDENCE.md。下方舊版數據與反例保留供比較。

V07.2 修正後使用完整 Recovery.cfg，原不變量保留。TLC 產生 5,750 個狀態，相異 3,237 個，深度 33，exit 0。接管重驗訊息，只接受一次，gate 不重跑。以下保留 8545096 的歷史反例與舊設定，現行驗證已移除 RecoveryCore 與已知失敗例外。
- 驗證工具：Java 17（`openjdk version "17.0.20"` / Temurin-17.0.20+8）、TLC2 Version 2.19（`tla2tools.jar` via `TLA2TOOLS_JAR` 或 `~/.pi/tmp/tla-v1.7.4/tla2tools.jar`）、Node.js `v24.19.0`（零外部相依）
- 驗證範圍：`V07.1`–`V07.4`、`V08.1`–`V08.3`（僅限 `.pi/skills/verify-orca-workflow/models/recovery-delivery`；未修改任何產品程式碼）

## 執行命令

```powershell
# 基線驗證（TLC + 真實產品 JS 交錯驗證 + evidence.md 檢查）
node .pi/skills/verify-orca-workflow/models/recovery-delivery/check.mjs

# 完整證明驗證（含 7 個隔離變異複本殺傷測試與基線複查）
node .pi/skills/verify-orca-workflow/models/recovery-delivery/check.mjs --proof
```

## 性質與程式碼映射

| ID | 性質說明 | 對應模組／函式 | TLA+ 模型／不變量 | 狀態 |
| --- | --- | --- | --- | --- |
| V07.1 | Takeover 獨佔所有權與 generation fencing | `src/coordinator/takeover.js`（`checkOwnershipLive`, `checkTerminalStopped`, `startTakeoverCoordinator`）、`src/store/store.js`（`acquireOwnership`, `takeoverOwnership`, `updateOwnershipTerminal`, `releaseOwnership`）、`src/store/mutex.js`（`withFileMutex`） | `Recovery.tla` / `V07_1_ExclusiveOwnership` | passed |
| V07.2 | 重播一致重建（含 `gate_passed` 後 `step_accepted` 前當機、`control effect before receipt`、tail quarantine、replay gap） | `src/coordinator/run.js`（`applyEventToState`, `restoreControlReceipts`, `handleMessages`, `reconcilePendingIntents`） | `Recovery.tla` / `V07_2_ReplayConsistent` | **finding**（見 `FINDING-GATE-PASSED-SWALLOWS-MESSAGE`） |
| V07.3 | `dispatch_intent` 後當機不可重複派工 | `src/coordinator/run.js`（`dispatchReadySteps`, `reconcilePendingIntents`） | `Recovery.tla` / `V07_3_NoDuplicateDispatch` | passed |
| V07.4 | 結算中斷在復原下不得遺失或重複同版本結果 | `src/coordinator/run.js`（`settle`, `appendSettlement`, `restoreSettlementReceipts`, `recoverSettlement`）、`src/store/store.js`（`writeResult`） | `Recovery.tla` / `V07_4_SettlementNoLossNoDup` | passed（附非同版本觀察 `FINDING-UNKNOWN-TAKEOVER-NEW-VERSION`） |
| V08.1 | 結算完成前不得發送最終結果（含 `recovery vs delivery`、`stop vs delivery`） | `src/pi/extension.js`（`tick`）、`src/pi/delivery.js`（`deliverResult`） | `Delivery.tla` / `V08_1_NoDeliveryBeforeSettlement` | passed |
| V08.2 | 已確認結果版本絕不重送（含重載與 retry `v1 -> v2`） | `src/pi/delivery.js`（`getDeliveryState`, `deliverResult`）、`src/pi/extension.js`（`tick`, `watchWorkflow`） | `Delivery.tla` / `V08_2_ConfirmedNeverRedelivered` | passed |
| V08.3 | 中斷的發送絕不誤標為已確認（含拋錯與 `delivery-receipts.jsonl` 截斷尾行） | `src/pi/delivery.js`（`getDeliveryState`, `deliverResult`）、`src/store/files.js`（`readJsonlObjects`） | `Delivery.tla` / `V08_3_InterruptedNeverFalselyConfirmed` | passed |

## 模型邊界與假設（Tractable Bounds）

- **`Recovery.tla` + `Recovery.cfg`**：`Owners = {"o1", "o2"}`、`Versions = {1, 2}`、`MaxCrashes = 2`、`MaxGen = 4`、`CHECK_DEADLOCK TRUE`。
  - 明確切分非同步與持久化邊界：`TakeoverReadCheck -> TakeoverCommit`、`WriteDispatchIntent -> OrcaWorkerStart -> WriteDispatched`、`RecordWorkerDone -> PassGate -> AcceptAfterGate`、`RequestPause -> ApplyPauseEffect -> WritePauseReceipt`、`SettleWriteResult -> SettleAppendEvent -> SettleRestoreReceipts -> SettleWriteSnapshot`。
  - 假設單一 workflow、單一步驟（兩版本 retry `v1 -> v2`）；`owner.takeover.lock` 具原子互斥語義。
- **`Delivery.tla` + `Delivery.cfg`**：`Versions = {1, 2}`、`MaxCrashes = 2`、`CHECK_DEADLOCK TRUE`。
  - 明確切分：`RequestStop`、`WriteResult -> AppendSettledEvent -> WriteSettledSnapshot`（中間可發生 `CrashCoordBeforeSnapshot` / `RecoverCoord`）、`RetryFromFailed`（`afterVersion = 1`）、`ExtReload`、`DeliverStartIntent -> DeliverSendOk / DeliverSendThrowBefore / DeliverSendThrowAfter / DeliverCrashBeforeSend / DeliverCrashAfterSend -> DeliverConfirmReceipt / DeliverTruncateDeliveredReceipt`。
  - 假設 `deliverResult` 在單一 Node.js 事件迴圈內同步執行，跨行程同時共用同一個 `sessionId` 不在 `Delivery.tla` 互斥保證範圍（見限制章節）。

## TLC 檢查統計

| 模型／設定 | 結果 | 產生狀態 | 相異狀態 | 深度 | 耗時 | Exit Code |
| --- | --- | ---: | ---: | ---: | --- | ---: |
| `Recovery.tla` + `Recovery.cfg` | 違反 `V07_2_ReplayConsistent`（已知產品缺陷） | 706 | 465 | 11 | 00s | 12 |
| `Recovery.tla` + `RecoveryCore.cfg`（排除 `V07_2_ReplayConsistent`，保留 `CHECK_DEADLOCK TRUE`） | 通過（無錯誤、無死結） | 6744 | 3817 | 34 | 01s | 0 |
| `Delivery.tla` + `Delivery.cfg` | 通過（無錯誤、無死結） | 6038 | 1822 | 20 | 00s | 0 |

## 變異證明（`--proof`）

| 變異 ID | 目標性質 | 變異檔案 | 單一語義變異 | 結果 | 捕獲斷言 |
| --- | --- | --- | --- | --- | --- |
| `M_V07_1_ignore_generation` | V07.1 | `src/store/store.js` | 停用 `takeoverOwnership` 的 `generation` 不符檢查 | killed | `[V07.1] takeoverOwnership with wrong expectedGeneration must fail` |
| `M_V07_2_skip_restore_control_receipts` | V07.2 | `src/coordinator/run.js` | `restoreControlReceipts` 直接提早返回，略過控制回執重建 | killed | `[V07.2] paused control effect must not be re-applied: expected 1, got 2` |
| `M_V07_3_redispatch_zero_match` | V07.3 | `src/coordinator/run.js` | `reconcilePendingIntents` 在 0 筆配對時重新呼叫 `orca.workerStart` | killed | `[V07.3] zero-match: takeover must not duplicate worker-start: expected 0, got 1` |
| `M_V07_4_drop_current_result_recovery` | V07.4 | `src/coordinator/run.js` | `recoverSettlement` 移除 `!currentResult` 條件，忽略已寫入的 `result-N.json` | killed | `[V07.4] after-writeResult: recovered status attempt 1: expected "cancelled", got "unknown"` |
| `M_V08_1_deliver_before_settled_snapshot` | V08.1 | `src/pi/extension.js` | `tick` 只檢查 `latestResult !== null`，忽略 `snapshot.status` 是否已結算 | killed | `[V08.1] extension must not deliver while snapshot is stopping even if result-1.json exists: expected 0, got 1` |
| `M_V08_2_ignore_delivered_receipt` | V08.2 | `src/pi/delivery.js` | `getDeliveryState` 將 `'delivered'` 誤回傳為 `'pending'` | killed | `[V08.2] second v1 call must return already: expected "already", got "delivered"` |
| `M_V08_3_confirm_after_send_error` | V08.3 | `src/pi/delivery.js` | `deliverResult` 在 `send()` 拋錯後移除 `return 'unconfirmed'`，誤落入附加 `'delivered'` | killed | `[V08.3] throwing send must return unconfirmed: expected "unconfirmed", got "delivered"` |

## 真實基線發現（Genuine Findings，與 Verifier 失敗明確區分）

> 以下問題皆為未修改產品程式碼下之真實基線行為，**未弱化性質且未修改產品**；`check.mjs` 以 `status: "passed_with_findings"`（exit code `0`）區分真實 FINDING 與驗證器故障（驗證器故障、漏抓變異或缺漏證據一律 exit code `1`）。

### 1. `FINDING-GATE-PASSED-SWALLOWS-MESSAGE`（高風險，V07.2）

- 位置：`src/coordinator/run.js:2196`、`src/coordinator/run.js:2768`、`src/coordinator/run.js:2949`
- 根因：當 `worker_done` 通過報告驗證與 Node gate 時，程式先寫入 `type: 'message'`，再寫入**帶有 `messageId: message.id`** 的 `type: 'gate_passed'`（第 2196 行）。若於寫入 `step_accepted` 前當機，takeover 重播在第 2949 行因 `ev.type !== 'message' && ev.messageId` 將該 `messageId` 加入 `appliedMessageIds`。隨後 `reconcilePendingIntents` 在第 2768 行以 `!appliedMessageIds.has(message.id)` 跳過原本的 `worker_done` 訊息，而 `applyEventToState` 對 `gate_passed` 不會推進 `st.status`。
- 最短反例（TLC 11 步）：
  `S1:Initial -> S2:WriteDispatchIntent -> S3:OrcaWorkerStart -> S4:WriteDispatched -> S5:RecordWorkerDone -> S6:PassGate -> S7:CrashOwner -> S8:StopCrashedTerminal -> S9:TakeoverReadCheck -> S10:TakeoverCommit -> S11:TakeoverReplay`
  此時 `stepPhase = "gate_passed"`、`replayDone = TRUE`、`msgAppliedId = <<TRUE, FALSE>>`、`replayedStep = "running"`，違反 `V07_2_ReplayConsistent`。
- 真實 JS 重現結果：`status=unknown`、`stepStatus=running`、`stepAccepted=false`、`gateRunsAfterTakeover=0`（步驟卡在 `running`，連環 `check_error` 後誤結算為 `unknown`）。
- 危害：已通過 Node gate 的成功步驟於當機接管後遺失完成訊號，workflow 誤落為 `unknown` 且需人工介入。

### 2. `FINDING-UNKNOWN-TAKEOVER-NEW-VERSION`（中風險，V07.4 相關觀察）

- 位置：`src/coordinator/run.js:2813-2817`
- 現象：當 workflow 已完整結算（`snapshot.lastSeq >= settled.seq`）為非 `stop` 所致的 `unknown`（例如 `dispatch_failed` 或 `intent_unresolved`，無 `stop` receipt）時，再度執行 `runCoordinator({ takeover: true })` 會因 `recoverSettlement` 第 2814 行回傳 `null` 而重新進入 `evaluateWorkflow()` 並呼叫 `settle()`，產生內容狀態相同的 `result-2.json`（同版本 `result-1.json` 保持不可變且未遺失，未違反 V07.4 同版本唯一性，但造成版本號膨脹與額外 `settled` 事件）。
- 真實 JS 重現結果：`result1Status=unknown`、`result2Status=unknown`、`outVersion=2`。
- 危害：若上層消費端以版本號遞增判斷新結果（如 Pi 通知／重送邏輯），重複接管已終態的 non-stop `unknown` workflow 可能產生多餘版本與通知。

## 限制與未涵蓋項目

1. `src/coordinator/run.js:352-414`（`dispatchGateFix`）：門禁失敗後的修正派工未先寫入 `dispatch_intent`，僅在完成後寫入 `gate_fix_dispatched`；未納入 `Recovery.tla`。
2. `src/coordinator/run.js:1369-1391`（`handleReply`）：外部 `orca.reply` 副作用發生在寫入 `question_replied` 事件之前；若於其間當機，`restoreControlReceipts` 無法得知外部回覆已送出。
3. `src/pi/delivery.js`：同一 Node.js 行程內 `deliverResult` 為同步函式，不會自我交錯；但 `getDeliveryState` 與 `appendDeliveryReceipt('intent')` 之間無跨行程檔案鎖，若兩個獨立行程同時共用完全相同的 `sessionId` 並呼叫 `deliverResult`，理論上存在 TOCTOU 競態。
4. `Delivery.tla` 未涵蓋 `stop` 觸發 `unknown`（`stop not proven`）與多次連續 `session_start` 重載的組合；真實 JS 測試已涵蓋 `stop` 期間 `result-1.json` 先寫入、`snapshot` 滯留 `'stopping'` 與 `recovery` 後再結算的競態。
5. `RecoveryCore.cfg` 係由 `check.mjs` 於 `~/.pi/tmp/...` 唯一暫存目錄動態產生（從 `Recovery.cfg` 移除已知缺陷 `V07_2_ReplayConsistent`），以驗證剩餘不變量在完整狀態空間均成立且無死結。
6. 所有 TLC `-metadir`、隔離 store、fake Orca 與變異複本皆建立於 `~/.pi/tmp/` 唯一暫存目錄，並於 `finally` 清理。
