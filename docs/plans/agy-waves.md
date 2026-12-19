# AGY 派工分波

本檔把 `execution-plan.md` 切成交給 AGY 工作者的單元。每個單元在獨立的
Orca `new-child` worktree 實作，主代理跑 gate、審查、提交並合併後移除該 worktree。

## 共用規則

- 只用 Node.js 內建模組，ESM，零 npm 執行期相依，LF 換行。
- 測試用 `node:test` 與 `node:assert/strict`，`npm test` 即 `node --test`。
- 每個測試在系統暫存目錄建立獨立 `ORCA_WORKFLOW_HOME`，不寫入倉庫與個人狀態。
- 工作者不做 Git 寫入；主代理審查後才在該 worktree 提交。
- Gate：`npm test` 結束碼 0、`git diff --check` 乾淨、pi-lens 對變更檔回報 0 個錯誤、
  `package.json` 無 `dependencies`。不過關就把失敗訊息送回同一個 Dispatch 修正。

## 模組與擁有者

| 路徑 | 內容 | 單元 |
|---|---|---|
| `bin/orca-workflow.js` | CLI 入口與命令分派 | W0 建骨架，W2 擴充 |
| `src/cli/output.js` | JSON 外殼與結束碼（決策 13） | W0 |
| `src/state/home.js` | 狀態根目錄解析（決策 10） | W0 |
| `src/orca/command.js` | Orca 執行檔解析與子程序呼叫 | W0 |
| `test/fake-orca/` | 假 Orca CLI（唯一測試接縫） | W0 |
| `test/helpers/` | 暫存 home、工作區、假 Orca 設定 | W0 |
| `src/plan/` | Plan 驗證、正規化 DAG、路徑規則（決策 2、3） | W1-A |
| `src/store/` | State Store 與 Journal（決策 10） | W1-B |
| `src/orca/` 其餘檔案 | Orca 介面操作與收據解析（決策 4） | W1-C |
| `src/scheduler/`、`src/accept/` | 排程器、工作規格與驗收器（決策 7、8） | W1-D |
| `src/coordinator/` | 提交、協調者、收件、狀態結算（決策 5、6、9） | W2-A |
| `src/cli/` 其餘檔案 | 11 個 CLI 命令（決策 13、14） | W2-B |
| `src/pi/` | Pi Adapter 與最終交付（決策 15、16） | W3 |

## 分波

1. **W0 地基**：單一工作者。完成上表 W0 列，`orca-workflow --version` 與
   `doctor --json` 透過假 Orca 可跑。
2. **W1 核心模組**：W1-A、W1-B、W1-C、W1-D 四個並行，皆只依賴 W0。
3. **W2 最小端到端**：W2-A 依賴 W1 全部；W2-B 依賴 W1-B、W1-C 與 W2-A 的協調者啟動介面。
   退出條件：用假 Orca 跑完單步 `run`→`status`→`result`。
4. **W3 Pi 體驗**：依賴 W2。之後的 DAG 控制、復原與其他宿主依 `execution-plan.md`
   Phase 3、4 再切。

## Phase 3 分波

W0–W3 完成 Phase 2。Phase 3 依 `execution-plan.md` Implementation Order 第 3 項，
先做 DAG、依賴輸入與 `review`，再做控制、等待、重試、復原，最後接 Pi。
單元刻意切大，每波兩個並行單元，各自在 `new-child` worktree 實作。

| 單元 | 內容 | 擁有的檔案 | 依賴 |
|---|---|---|---|
| W4-A | 協調者跑完整 DAG：並行上限、依賴輸入、寫入步驟、`review`、流程內寫入衝突序列化；協調者處理 `stop`、`pause`、`resume`、`accept`、`reject`、`skip` | `src/coordinator/`、`src/scheduler/`、`src/accept/`、`src/plan/`、`src/store/` 與其測試 | W3 |
| W4-B | 共用控制介面 `src/control/`；CLI 補齊 `pause`、`resume`、`retry`、`skip`、`inspect`，`stop` 改用共用介面 | `src/control/`、`src/cli/`、`bin/orca-workflow.js` 與其測試 | W3 |
| W5-A | 重試（新嘗試、新結果版本）、協調者中斷後的接管與重播、意圖無收據的核對、回覆 `question`、停滯診斷、視窗保留與釋放、跨流程寫入互斥 | `src/coordinator/`、`src/orca/`、`src/store/` 與其測試；CLI 只改 `resume`、`retry` | W4-A、W4-B |
| W5-B | `OrcaWorkflow` 工具、`/orca-workflow` 管理畫面與按鍵、多步驟進度、通用 Skill | `src/pi/`、`extensions/`、`skills/orca-workflow/`、`package.json` 的 `pi` 欄位 | W4-A、W4-B |

DWF 路由由主代理更新；P01–P11 的兩平台實機驗收由使用者執行。

### W4 共用契約

- 步驟狀態沿用 `src/scheduler/schedule.js` 的 `STEP_STATUSES`。流程狀態為
  `starting`、`running`、`waiting`、`paused`、`stopping`、`succeeded`、`failed`、`cancelled`、`unknown`。
- 快照：`{ status, runId, coordinatorTerminal, paused, steps: { <id>: { status, attempt, dispatchId, taskId, reason, verdict, summary, evidence, specFile } } }`，
  `lastSeq` 由 store 寫入。
- 控制要求：`{ requestId, action, stepId, expectedAttempt, snapshotSeq, params }`。
  `action` 為 `stop`、`pause`、`resume`、`retry`、`skip`、`accept`、`reject`、`reply`；
  流程層操作的 `stepId` 與 `expectedAttempt` 為 `null`；`reject` 的 `params.reason`、`reply` 的 `params.text` 必填。
- 控制回條：`{ requestId, action, outcome: 'applied' | 'rejected', reason }`。
  `expectedAttempt` 不等於目前嘗試時回 `rejected`，理由為 `stale attempt`。
  W4 的協調者對 `retry`、`reply` 回 `rejected`，理由為 `not supported yet`，W5-A 補上。

### W5 共用契約

W5-A 擁有 `src/coordinator/`、`src/orca/`、`src/store/`、`src/control/`、`src/cli/`、`bin/`；W5-B 擁有 `src/pi/`、`extensions/`、`skills/`、`package.json` 的 `pi` 欄位。W5-B 只呼叫下列介面，不改它們的實作。

- 快照的步驟另加：`startedAt`、`endedAt`（ISO 字串或 `null`）、`lastActivityAt`、`stalled`（布林）、
  `question`（`{ messageId, text }` 或 `null`）、`window`（`open`、`retained`、`released`、`recycled`、`unknown`）、
  `attempts`（舊嘗試清單，每筆 `{ attempt, dispatchId, status, reason }`）、`terminal`（目前嘗試的工作者終端或 `null`）。流程另加 `startedAt`。
- Orca 用戶端另加：`workerRead({ dispatchId, maxBytes })` → `{ text }`；`terminalSwitch({ terminal })`；
  `workerKeepOpen({ dispatchId })`；`runUse({ runId })`；`reply({ messageId, text })`。失敗一律丟 `OrcaError`。
- 控制介面：`availableActions` 對已確認結束的失敗步驟提供 `retry`，對 `waiting_human` 且有 `question` 的步驟提供 `reply`。
  `submitControl` 一律回傳 Promise，呼叫端都要 `await`。對已結算流程的 `retry` 會先依 W5-A 的接管流程啟動新協調者，再寫入要求。
  `reply` 未帶 `params.messageId` 時，`submitControl` 以快照中的 `question.messageId` 補上。
  W5-B 的畫面與 CLI 呼叫同一組 `availableActions`、`submitControl`、`controlOutcome`、`describeStep`、`affectedDownstream`。

真實 Orca、AGY 與 Pi 的 P01–P11 實機驗證由使用者執行，不交給工作者。
Linux 上的 AGY 執行檔名稱待查，Phase 1 的 Linux 部分暫緩。
