# Windows 驗收修復實作計畫

Revision: 2（回應 `D:/Claude/orca-workflow/docs/plans/20261220-windows-acceptance-repair-plan_review.md` Round 1）
需求來源：`D:/Claude/orca-workflow/docs/plans/20261220-windows-acceptance-repair-requirements.md`（以需求檔為準）

## 1. 根因判讀（依程式碼與實機 store 證據）

| 修復 | 證據 | 判讀 |
|---|---|---|
| R1 stop 未證明 | P05/P09 receipt 為 `applied` + `stop not proven`，`settled.reasons` 只有 `["stop not proven"]`，沒有 workerStop 錯誤（`C:/Users/smark/.pi/tmp/agy/orca-workflow/p05-win-20261220-100504/workflows/.../events.jsonl` seq 6） | `D:/Claude/orca-workflow/src/coordinator/window.js:155-157` 把 worker-show 例外吞成 `unproven`，`authorizedToStop=false`，所以 `D:/Claude/orca-workflow/src/coordinator/run.js:858` 沒有呼叫 `workerStop`。最可能的例外就是 R3 的 `terminal` 衝突（同一 Orca 1.4.314）。另外 `run.js:872-874` 在未證明時仍對 `awaiting_acceptance` 呼叫 `cancelStep`，違反 stop 結果規則。 |
| R2 takeover mismatch | P07 events seq 6→7→8：`takeover_initiated` 後 0.5 秒建立 terminal，1.1 秒即 `run_taken_over` | 新 coordinator 在 `D:/Claude/orca-workflow/src/coordinator/run.js:202-209` 以 `expectedGeneration` 執行 `takeoverOwnership`，寫入新 generation 與自己的 `terminal`。launcher 稍後在 `D:/Claude/orca-workflow/src/coordinator/takeover.js:270-274` 用舊 token 呼叫 `updateOwnershipTerminal`，在 `D:/Claude/orca-workflow/src/store/store.js:638-644` 得到 `OWNERSHIP_MISMATCH`。這是預期中的競態，不是安全問題。 |
| R3 worker-show terminal 衝突 | P03 `inspect --release` 回 `ORCA_INVALID_OUTPUT`（ticket 第 586 行） | `D:/Claude/orca-workflow/src/orca/client.js:349-357` 的 `values()` 把每個子紀錄的 raw `terminal` 直接放入 `agree()`；`agree()` 以 `isNonEmptyString` 驗證，所以非字串的 `terminal`（推測為物件）在比對前就被 reject。實際形狀尚未擷取，見第 3 節。 |

## 2. 共用契約（父代理在 fan-out 前寫入每份 brief）

### C1 worker-show handle 正規化規則（U1 擁有，U2 只消費）
1. 在呼叫 `agree('terminal', ...)` **之前**，先把每個來源正規化成 handle 字串或 `undefined`：
   - 字串來源：頂層 `terminal`、`assigneeHandle`、`assignee_handle`、`agentTerminalHandle`、`terminalHandle`（任何子紀錄）、`terminalResource.handle`，原值交給 `agree()`（非空字串檢查照舊）。
   - 任一子紀錄（含頂層）的 `terminal` 若是 plain object：有 `handle` 則取 `terminal.handle` 作為來源；沒有 `handle` 則為 `undefined`，不參與比對、不構成衝突。
   - `terminal` 為其他非字串型別（數字、陣列、布林）：仍視為無效並 reject。
2. 正規化後，任兩個不同 handle 字串、或 handle 不是非空字串，一律 reject（`ORCA_INVALID_OUTPUT`）。`dispatchId/taskId/runId/ownerDispatchId/terminalState` 規則不變。
3. 若真實輸出顯示衝突形狀不是物件情形，U1 依實際形狀調整第 1 點的來源清單，但第 2 點不得放寬，並在 return 說明實際形狀。

### C2 worker-show 共用 fixture（U1 建立，gate 後不可變）
- 名稱與邊界：
  - `D:/Claude/orca-workflow/test/fixtures/orca-worker-show-real.json`：真實 `worker-show --full --json` 的 `result` 物件原樣，加上頂層 metadata `{ "source": "captured" | "assumed", "orcaVersion": "1.4.314" }`。`source: "assumed"` 表示擷取失敗、依 C1 物件假設建立。
  - `D:/Claude/orca-workflow/test/helpers/worker-show-fixture.js`：唯一匯出 `realWorkerShow({ dispatchId, runId, taskId, terminal, ended })`，讀取上述 JSON，以 `structuredClone` 替換所有 identity 欄位，並依 `ended` 設定存活或已結束欄位。回傳值即 fake Orca 的 `result`。
- 消費者：U1 的 parser 與 `inspect --release` 測試、U2 的 stop 測試，三者都必須經由 `realWorkerShow()` 產生 worker-show 回應，不得自行手寫相同形狀。
- 不可變 gate：U1 gate 通過後，父代理記錄 `git hash-object test/fixtures/orca-worker-show-real.json test/helpers/worker-show-fixture.js`；U2 完成後再次比對，雜湊不同即判 U2 失敗。U2 brief 明列兩檔為 do-not-touch。
- helper 欄位契約：`realWorkerShow()` 必須保留與現有 `src/coordinator/window.js:56-85` predicates 相容的欄位。live fixture 固定使用 `state: "running"`、`liveness: "running"`、`terminalState: "open"`、`owned: true`、`retained: false`、`keptOpen: false`、`observation: { exactWorker: true }`。ended fixture 固定使用 `state: "completed"`、`liveness: "ended"`、`terminalState: "released"`、`owned: false`、`retained: false`、`keptOpen: false`、`observation: { exactWorker: true }`。helper 只替換 dispatch／task／run／terminal identity，保留其他真實或 assumed 形狀欄位。
- 串接 gate（parent-only，第 5 節步驟 3）驗證 parser → stop proof → release 共用同一份 immutable fixture。

### C3 stop 結果與 reasons 規則（U2 擁有）
1. 只有 `proveWorkerEnded().ended === true`（第一次或第二次取證）或 `stopProven(workerStop 回傳)` 才能 `cancelStep` 並 `releaseStepWriteLock`。其他情況（含 `awaiting_acceptance`）保留原狀態與 write lock，加入 `pendingCleanup`，workflow `unknown`。
2. 每個 step 的錯誤序列固定順序：`[proof1.error, workerStopError, proof2.error]`，略過 `undefined`，以完全相同字串去重並保留第一次出現的位置。
3. `st.reasons = ['stop not proven', ...stepErrors]`。
4. workflow `settled.reasons = ['stop not proven', ...allErrors]`，`allErrors` 依 active steps 迭代順序串接各 step 的 `stepErrors`，再以相同字串去重。
5. receipt `reason` 維持 `'stop not proven'`（既有斷言不變）。
6. `proof.error` 只在 worker-show 拋例外時存在，內容為 `error.message`；身分不符仍回傳無 `error` 的 `unproven`。
7. 每個 step 最多：2 次 worker-show（stop 前 1 次、stop 後 1 次）與 1 次 `workerStop`。不輪詢、不重試 `workerStop`。第二次取證只在已嘗試 `workerStop`（未證明或拋錯）時執行；`authorizedToStop=false` 時不做第二次取證。

## 3. 父代理前置步驟（fan-out 前，唯讀）

1. 擷取真實輸出（唯讀命令）：`orca orchestration worker-show --dispatch ctx_27cfe6d880db --full --json`（P03 step-a）。本次命令成功但完整結果無法形成可重用的 coherent fixture，U1 已依 C1 建立 `source: "assumed"` fixture，並將此限制保留在回報。
2. 若命令失敗或結果不具可重用形狀，U1 依 C1 物件假設建立 fixture（`source: "assumed"`），並在 return 的 needs 標記「真實形狀待驗」。
3. 執行 `git status --short`，記錄 `docs/acceptance/windows-p01-p11-ticket.md` 已修改狀態；所有 worker brief 都把它列為 do-not-touch。

## 4. 實作單元

U1 與 U3 並行；U2 在 U1 gate 通過且父代理記錄 C2 雜湊後啟動。三個單元的擁有檔案互不重疊。

### U1 `orca-worker-show-terminal`（agentType: general-purpose）
- 擁有檔案：
  - `D:/Claude/orca-workflow/src/orca/client.js`（`readWorkerResult` 336-360），約 +12/-2 行
  - `D:/Claude/orca-workflow/test/fixtures/orca-worker-show-real.json`（新檔，C2），約 40-80 行（取決於真實輸出）
  - `D:/Claude/orca-workflow/test/helpers/worker-show-fixture.js`（新檔，C2），約 +25 行
  - `D:/Claude/orca-workflow/test/orca-w5-a2-client.test.js`，約 +45 行
  - `D:/Claude/orca-workflow/test/cli-control.test.js`（`inspect --release` 回歸），約 +45 行
- 工作：
  1. 建立 C2 fixture 與 helper。
  2. 先寫失敗測試：`realWorkerShow({ ended: true })` 交給 `client.workerShow`，目前拋 `ORCA_INVALID_OUTPUT`。
  3. 依 C1 在 `agree('terminal', ...)` 之前正規化 handle 來源（修改 `client.js:350-357`）。
  4. 新增 parser 案例：
     - `terminal` 為有 `handle` 的物件且與其他 handle 相同 → 通過，`result.terminal` 等於該 handle。
     - `terminal` 為無 `handle` 的物件 → 通過，不構成衝突。
     - `terminal.handle` 與 `dispatch.assigneeHandle` 不同 → reject。
     - `terminal` 為數字 → reject。
  5. 保留 `D:/Claude/orca-workflow/test/orca-w5-a2-client.test.js:62-72` 五個既有拒絕案例。
  6. `inspect --release` 回歸（`realWorkerShow({ ended: true })`）：release 成功並呼叫一次 `worker-release`；同形狀但 handle 改為 `term_other` 時回 `IDENTITY_UNPROVEN` 或 `ORCA_INVALID_OUTPUT`，且 `worker-release` 呼叫數為 0。不改 `D:/Claude/orca-workflow/src/cli/commands/inspect.js`，除非測試證明解析修正後仍失敗（此時回報 needs）。
- Done-when：`node --test test/orca-w5-a2-client.test.js test/orca-client.test.js test/cli-control.test.js` 退出碼 0。
- 依賴：第 3 節步驟 1-2。

### U2 `stop-proof`（agentType: general-purpose）
- 擁有檔案：
  - `D:/Claude/orca-workflow/src/coordinator/window.js`（`proveWorkerEnded` catch，155-157），約 +1/-1 行
  - `D:/Claude/orca-workflow/src/coordinator/run.js`（只限 `handleStop` 825-895）
  - `D:/Claude/orca-workflow/test/coordinator-run.test.js`
  - `D:/Claude/orca-workflow/test/coordinator-dag.test.js`（只限 stop 相關測試：1225-1260、1263-1360、1686 起的 proven-stop 測試；其他測試不得修改）
- 預估（依狀態分支計算）：

  | 分支 | `run.js` 變更 |
  |---|---|
  | `awaiting_acceptance` 未證明：刪除 `cancelStep(st, 'stop not proven')` | -3 |
  | proof1 error 收集 | +2 |
  | workerStop 未證明或拋錯 → 第二次取證，ended 則取消並釋放 lock | +9 |
  | C3 step 與 workflow reasons 合併、去重 | +6 |
  | 小計 | 約 +17/-5 |

  測試：`coordinator-run.test.js` 五個情境約 +160 行；`coordinator-dag.test.js` per-step 斷言約 +25 行。U2 總計約 210 行，仍是一個單元。
- 工作：
  1. 先寫失敗測試（第 3 點），再改程式。
  2. 依 C3 修改 `window.js` catch（`{ ...unproven, error: error.message }`）與 `handleStop`。其他 `proveWorkerEnded` 呼叫端（`D:/Claude/orca-workflow/src/control/index.js:215`、`run.js:282`、`run.js:1202`）忽略多出的欄位，行為不變。
  3. `coordinator-run.test.js` 回歸情境，worker-show 一律由 `realWorkerShow()` 產生：
     - P05/P09：worker 存活，`worker-stop` 回 `closed_agent_terminal` → workflow `cancelled`，receipt `applied`，step `cancelled`，`reasons` 不含 `stop not proven`。
     - 無法證明：worker-show 持續回傳無效輸出 → `unknown`，`pendingCleanup` 含該 dispatch，`st.reasons` 等於 `['stop not proven', <worker-show 錯誤訊息>]`，`worker-stop` 呼叫數 0。
     - 兩種錯誤同時存在：第一次 worker-show 可解析且可停止，`worker-stop` 拋錯，第二次 worker-show 拋錯 → `reasons` 依 C3 順序為 `['stop not proven', <stop 錯誤>, <第二次 show 錯誤>]`；兩個錯誤字串相同時只出現一次。
     - stop 未證明但第二次取證顯示已結束 → `cancelled`，write lock 已釋放，`worker-stop` 呼叫數 1。
     - `awaiting_acceptance` 且 `lockHeld`、stop 未證明 → workflow `unknown`，step 狀態仍為 `awaiting_acceptance`（不是 `cancelled`），`pendingCleanup` 含該 dispatch，write lock 未釋放。
  4. `coordinator-dag.test.js` 1263 測試新增 per-step 安全斷言：
     - `result.steps.a`：`cancelled`、`window === 'released'`。
     - `result.steps.b`：`running`、`reasons[0] === 'stop not proven'`、`reasons` 含 `Still alive.` 相關訊息（用 `assert.match`）、`window !== 'released'`。
     - `pendingCleanup` 的 dispatch 集合恰好等於未證明 step 的集合（`['ctx_hb']`）。
     - `worker-stop` 呼叫數仍為 2（沒有重試）；`ctx_hb` 在最後一次 `worker-stop` 之後最多 1 次 worker-show（第二次取證，不輪詢）。
     - 保留既有 receipt 斷言（1350-1353）。
  5. 1686 proven-stop 測試必須維持通過（proven 時 `awaiting_acceptance` 仍取消）。
  6. 不得修改 C2 兩個檔案；若需要新形狀，回報 needs。
- Done-when：`node --test test/coordinator-run.test.js test/coordinator-dag.test.js` 退出碼 0。
- 依賴：U1 gate 通過，父代理已記錄 C2 雜湊。

### U3 `takeover-ownership-terminal`（agentType: general-purpose）
- 擁有檔案：
  - `D:/Claude/orca-workflow/src/coordinator/takeover.js`（270-274），約 +7/-1 行
  - `D:/Claude/orca-workflow/test/coordinator-w5-recovery.test.js`，約 +90 行
- 工作：
  1. 不改 `store.updateOwnershipTerminal`（generation 檢查保持嚴格）。
  2. `takeover.js:272` catch 的靜默條件必須同時成立：
     - `error.code === 'OWNERSHIP_MISMATCH'`
     - `const current = store.readOwnership(workflowId)` 不為 `null`
     - `current.generation !== token.generation`（已被新 generation 取代）
     - `current.terminal === coordinatorTerminal`（嚴格相等於本次建立的 handle）
     其他情況照舊寫 stderr。catch 內不寫任何檔案。
  3. 競態重現方法：建立可控的 fake terminal barrier。測試先啟動 launcher 並等待 owner.json 出現 `owner: takeover:<...>`，接著由測試建立一個 barrier file，fake terminal-create process 只在讀到該 barrier file 後才回傳新 terminal handle。測試隨即以 `store.takeoverOwnership()` 模擬新 coordinator，確認新 generation 與同一 terminal handle 已寫入 owner.json，再建立 barrier file 讓 launcher 返回。不得使用 `setImmediate`、固定 sleep 或時間窗口作為正確性條件。若現有 fake terminal runner 無法接受 barrier，U3 只可在自己擁有的 `test/coordinator-w5-recovery.test.js` 內建立最小替身，不得修改共用 `test/helpers/fake-orca.js`。
  4. 回歸測試：
     - 新 coordinator 先完成接手：`resume` 成功；stderr 不含 `Ownership generation mismatch`；owner.json 的 generation 不等於 launcher token generation 且 `terminal` 等於新 handle；launcher 步驟前後 owner.json 位元組內容完全相同。
     - ownership 已消失（模擬時改為 `releaseOwnership`）：stderr 仍含 `Could not record takeover terminal`；owner.json 不存在。
     - ownership 被不同 terminal 取得（`terminal: 'term_other'`）：stderr 仍含警告；owner.json 位元組內容未被 launcher 改變。
     - 無競態（launcher 先寫）：owner.json `terminal` 等於新 handle、generation 等於 launcher token；stderr 無警告。
  5. 既有 stale-owner 拒絕（`D:/Claude/orca-workflow/test/store-w5-recovery.test.js:228`、`D:/Claude/orca-workflow/test/store-ownership.test.js:58,75`）不變。
  6. 若第 3 點的輪詢時間窗口在 Windows 上不穩定，回報 needs，不得修改共用的 `test/helpers/fake-orca.js`。
- Done-when：`node --test test/coordinator-w5-recovery.test.js test/coordinator-w5-a1-regressions.test.js test/store-w5-recovery.test.js test/store-ownership.test.js` 退出碼 0。
- 依賴：無，可與 U1 並行。

### 所有單元共同規則（寫入每份 brief）
- 5S：只改擁有檔案；先寫會失敗的回歸測試再修；不新增註解；不加抽象層或選項；保留既有錯誤處理。
- 禁止：Git 寫入、commit、push；修改 `docs/acceptance/windows-p01-p11-ticket.md`；修改 workflow list UI；修改其他單元檔案或 `test/helpers/fake-orca.js`。
- Fake Orca 只作單元回歸，不得宣稱取代實機證據。
- Return：變更檔案、done-when 命令與退出碼、needs（含未擷取真實形狀、需改非擁有檔案）。

## 5. 父代理整合與驗證（parent-only）

1. U1 gate 後：檢視 U1 diff，記錄 C2 兩檔的 `git hash-object`。
2. U2 完成後：重算 C2 雜湊並比對，不同即退回 U2。
3. 串接 gate（parser → stop → release，共用 C2）：`node --test test/orca-w5-a2-client.test.js test/cli-control.test.js test/coordinator-run.test.js test/coordinator-dag.test.js`，退出碼 0。
4. 逐單元檢視實際 diff（`git diff -- <owned files>` 與 `git status --short` 中的新檔），確認無越界檔案，且 `coordinator-dag.test.js` 變更只落在第 4 節 U2 允許的測試範圍。
5. 重跑 U3 done-when，記錄退出碼。
6. `npm test`（= `node --test "test/**/*.test.js"`），記錄通過與失敗數。
7. `git diff --check`，退出碼 0。
8. `git status --short` 確認 ticket 檔仍是原本的未提交修改、未被覆寫。
9. 不 push。回報限制：實機 Windows P03/P05/P07/P09 尚未重跑；C2 若為 `assumed`，R3 真實形狀未驗；Linux P01–P11 未驗；不得宣稱 Phase 3 雙平台完成。

## 6. 風險

| 風險 | 影響 | 對策 |
|---|---|---|
| 真實 worker-show 形狀無法擷取 | U1 修錯位置，實機仍失敗 | 第 3 節步驟 1；fixture 標記 `assumed`，父代理列為限制，實機重跑 P03 `inspect --release` 驗證 |
| 放寬 terminal 比對造成身分誤判 | 釋放或停止錯誤 terminal | C1 第 2 點不得放寬；U1 保留五個既有拒絕案例並新增兩個拒絕案例 |
| P05/P09 根因不只是解析錯誤（例如 `processAction` 不是 `closed_agent_terminal`） | U2 修正後實機仍 `unknown` | C3 讓 `reasons` 帶出實際錯誤；第二次取證涵蓋自行結束；殘餘情況列為實機重跑項目 |
| 移除 `awaiting_acceptance` 未證明取消後，留下持有 lock 的 step | 之後的 resume/cleanup 需處理 | 這是需求要求的保守行為；`pendingCleanup` 含該 dispatch，U2 測試鎖定 |
| U3 deterministic takeover barrier | U3 | launcher、新 coordinator、owner generation 與 terminal handle 的先後順序由 barrier file 決定 | U3 focused gate |
| takeover 靜默條件過寬 | 掩蓋真實所有權搶奪 | 四個條件同時成立才靜默；catch 不寫檔；三個負向測試 |

## 7. 5S 檢查（計畫範圍）

- 規則擁有者唯一：terminal 身分 → `client.js`（C1）；共用形狀 → C2 fixture；stop 結果 → `run.js handleStop`（C3）；ownership 安全 → `store.js`（不改）。
- 已計畫但尚未執行的檢查：第 4 節 done-when、第 5 節整合命令。本計畫撰寫時未執行任何測試。
- 無新依賴、無資料遷移。新增的 `worker-show-fixture.js` 是測試 helper，用途是讓三個消費者共用同一形狀（C2）。

### Critical Files for Implementation
- `D:/Claude/orca-workflow/src/orca/client.js` — `readWorkerResult` 349-357 在 `agree()` 前未正規化 handle，是 terminal 衝突與 P05/P09 取證失敗的共同根因
- `D:/Claude/orca-workflow/src/coordinator/run.js` — `handleStop` 825-895 決定 `cancelled` 或 `unknown` + `pendingCleanup`，含需移除的 `awaiting_acceptance` 取消
- `D:/Claude/orca-workflow/test/helpers/worker-show-fixture.js` — C2 共用 fixture，串接 parser、stop、release 三個 gate
- `D:/Claude/orca-workflow/src/coordinator/takeover.js` — 270-274 是 `Ownership generation mismatch` 訊息來源
- `D:/Claude/orca-workflow/test/coordinator-dag.test.js` — 1263-1353 多 dispatch stop 的 per-step 安全斷言
