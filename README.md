# orca-workflow

用 Orca 的工作者執行 AI 代理任務的流程引擎。它負責派工給 AGY（Antigravity），接收工作者的回報並依格式驗收，再把結果交回 Pi 或命令列。

- 不需安裝任何 npm 套件，只要 Node.js。
- 主要工作者是 AGY（`antigravity`）；Copilot CLI（`copilot`）為實驗性支援。
- 主要宿主是 Pi，整合功能已實作；正式雙平台 P01–P11 驗收完成前，不宣稱完整平台支援。Claude Code 可使用共用 Skill 和 CLI，正式驗收仍列在 Phase 4。

## 能做到什麼

**適合的用途**：把一件唯讀的調查或分析交給 AGY 去做，主代理繼續處理其他工作，等結果自動送回來。例如：

- 「讀遍 `src/`，列出所有讀取設定的地方與行號。」
- 「比對 SPEC.md 與測試，列出哪些驗收案例還沒有測試。」
- 「檢查這個模組的錯誤處理，回報有風險的位置。」

### 目前做得到

| 功能 | 說明 |
| --- | --- |
| 派工給 AGY | 在 Orca 開一個看得到的工作者分頁，由 AGY 執行任務 |
| 結果自動送回 Pi | 流程結束時以 follow-up 訊息送回原對話並喚醒主代理，不打斷使用者正在輸入的內容 |
| 只送一次、不送錯對話 | 依流程 ID 與結果版本去重；Pi 重載或換對話後改為顯示取回提示 |
| 依格式驗收 | 檢查摘要、證據、必要檢查與阻塞項，不合格就判 `failed`，不會回報成功 |
| 查進度與取回 | 隨時用 CLI 查狀態、取結果；結果保留歷史版本，取回不會刪除 |
| 取消 | `stop` 停止進行中的流程與工作者 |
| 自動收分頁 | 流程結束後關閉協調者分頁；異常結束時保留分頁供查錯 |
| 不限宿主 | Pi 以外的環境（例如 Claude Code）可直接呼叫 CLI 送出與取回 |

### 開發進度

首版的完整範圍寫在 [SPEC.md](SPEC.md)，實作順序見 [docs/plans/execution-plan.md](docs/plans/execution-plan.md)。W0–W5 的主要程式實作已完成，正式平台驗收仍在進行。

| 階段 | 內容 | 狀態 |
| --- | --- | --- |
| Phase 1 | 平台可行性 | Windows 探針完成；Linux 待驗 |
| Phase 2 | 單步唯讀流程、7 個 CLI 指令、`OrcaAgent`、結果送回 Pi | 實作完成；正式雙平台案例待驗 |
| Phase 3 | 多步驟與平行、依賴與彙整、寫入工作與人工審查（`review`）、`pause`／`resume`／`retry`／`skip`／`inspect`、`OrcaWorkflow` 工具、`/orca-workflow` 管理畫面、人工等待、復原 | 實作完成；P01–P11 雙平台矩陣待驗 |
| Phase 4 | Claude Code 專用 Skill、Copilot CLI 契約測試 | 待驗 |

目前計畫支援多步驟、寫入與控制操作。正式驗收狀態見 [P01–P11 實機驗收矩陣](docs/acceptance/p01-p11.md)。

不論哪個階段，驗收都只檢查回報格式，不判斷內容對錯。

## 需求

- Node.js 22.15 以上（執行測試需要 22.18 以上）
- Orca，`orca` 指令可在 PATH 找到
- 要使用的代理已安裝在 Orca，例如 `antigravity`

## 安裝

### Pi

```bash
pi install git:github.com/smarkettsai-png/orca-workflow
```

裝好後在 Pi 執行 `/reload`。套件會被 clone 到 `~/.pi/agent/git/github.com/smarkettsai-png/orca-workflow`，Pi 載入其中的 `extensions/orca-workflow.ts`，並提供 `OrcaAgent` 工具。之後可用 `pi update --extensions` 更新，再執行 `/reload` 就會載入新版。從入口檔還是 `extensions/orca-workflow.js` 的舊版更新時，要重開 Pi 一次。

### 只用 CLI

```bash
git clone https://github.com/smarkettsai-png/orca-workflow
node orca-workflow/bin/orca-workflow.js doctor --agent antigravity --json
```

`doctor` 會檢查 Orca 能否執行，以及指定的代理是否已安裝。

## 在 Pi 使用：OrcaAgent

`OrcaAgent` 一次送出一個唯讀任務：

| 參數 | 必填 | 說明 |
| --- | --- | --- |
| `agent` | 是 | 代理 ID，例如 `antigravity` |
| `title` | 是 | 簡短單行標題，去頭尾空白後 1 到 60 個字元（Unicode code points），不可含控制字元 |
| `task` | 是 | 能獨立執行的任務說明，寫清目標、相關事實、可讀範圍與完成條件 |
| `workspace` | 否 | 工作區的絕對路徑，預設為 Pi 的目前目錄 |

- `task` 不需要寫回報格式，套件會自動附上。
- 送出後工具立即回傳 workflowId。主代理不需要輪詢；流程結束時，結果會以 follow-up 訊息送回同一個 Pi 對話，而且只送一次。
- Pi 重新載入或切換對話後，未送達的結果不會被送進其他對話，而是顯示一則提示，附上可取回結果的指令。
- `OrcaAgent` 是延遲載入的工具，平時不在 Pi 的初始工具清單裡。主代理可先用 `search_tools({ names: ['OrcaAgent'] })` 載入它，或用 `call_tool` 直接呼叫。

結果訊息範例：

```text
orca-workflow <workflowId> (v1): succeeded
step task: passed
  summary: ...
  evidence: SPEC.md#L321: ...
Full result: node "<安裝目錄>/bin/orca-workflow.js" result <workflowId> --json
```

## 在 Pi 管理流程：行內清單

目前工作階段的流程會出現在 Pi 編輯器下方。每個流程各佔一列，顯示進度、目前階段、待回覆或驗收提示與耗時。流程結束後，該列會再停留 10 秒。

1. 在空白編輯器按 `↓` 進入清單，按 `↑`／`↓` 選取流程，再按 `Enter` 開啟雙欄檢視。`Esc` 回到編輯器。Pi 全螢幕模式也可點選流程。若 pi-subagents 的清單正處理按鍵，請用滑鼠或 `/orca-workflow`。
2. 在檢視中用 `←`／`→` 切換階段與代理欄，`↑`／`↓` 選取。選取代理時按 `Enter` 開啟其 Orca 分頁。
3. 在代理欄按 `x` 停止該步驟，在階段欄按 `x` 停止整個流程。按 `y` 確認、`n` 取消。依賴已停止步驟的工作會被跳過，確認時會顯示受影響的步驟數。
4. 按 `m` 開啟管理畫面，可回覆、驗收、退回或重試。要查看已結束或其他工作階段的流程，執行 `/orca-workflow`。

協調者分頁會在 Orca 背景執行，流程結束後才關閉。操作流程時請保留該分頁。

## CLI

以下以 `orca-workflow` 代表 `node <repo>/bin/orca-workflow.js`。除了 `--version`，每個指令都可以加 `--json`，輸出機器可讀的結果。

| 指令 | 用途 |
| --- | --- |
| `run <plan.json> [--workspace <path>]` | 送出流程，回傳 workflowId 與下一步指令 |
| `status <workflowId>` | 查看目前狀態與各步驟進度 |
| `result <workflowId> [--version <n>]` | 取得最終結果，預設為最新版本；取回不會刪除結果 |
| `list` | 列出所有流程 |
| `stop <workflowId> --yes` | 取消流程；沒加 `--yes` 只會提示確認指令 |
| `remove <workflowId> --yes` | 把已結束（含 `unknown`）的流程移出清單並釋放它的寫入鎖。流程、coordinator 或 worker 仍在執行時會拒絕；紀錄移到資料目錄的 `removed/<workflowId>/`，不會刪除 |
| `doctor [--agent <name>]` | 檢查 Orca 與代理是否可用 |
| `--version` | 顯示版本 |

```bash
orca-workflow run plan.json --workspace D:/my-project --json
orca-workflow status <workflowId> --json
orca-workflow result <workflowId> --json
```

## 計畫檔格式

```json
{
  "version": 1,
  "title": "列出 P01–P11 驗收項目",
  "steps": [
    {
      "id": "task",
      "title": "整理 P01–P11 標題與行號",
      "agent": "antigravity",
      "task": "讀 SPEC.md，列出 P01 到 P11 的標題與行號。不修改任何檔案。",
      "access": "read",
      "accept": "report"
    }
  ]
}
```

| 欄位 | 規則 |
| --- | --- |
| `version` | 固定為 `1` |
| `title` | 計畫根欄位與每個步驟皆必填；單行字串，去頭尾空白後 1 到 60 個 Unicode code points，不可含控制字元 |
| `phase` | 步驟選填，格式同 `title`。Pi 依標籤首次出現的順序分組，未標記步驟歸入 `Other`。全部省略時依相依深度顯示 `Stage 1`、`Stage 2` 等。排程依據為 `dependsOn` 與 `maxParallel` |
| `steps` | 非空陣列；Phase 3 前只接受 1 個步驟 |
| `id` | 流程內唯一，不可包含路徑分隔字元 |
| `agent` | `antigravity` 或 `copilot` |
| `task` | 非空字串，內容必須能獨立執行 |
| `access` | `read` 或 `write`；Phase 3 前只接受 `read` |
| `accept` | `report` 或 `review`，寫入一律要 `review`；Phase 3 前只接受 `report` |
| `requiredChecks` | 選填。列出檢查名稱，工作者回報中每一項都必須是 `passed` |

計畫檔裡出現未知欄位，會被直接拒絕。

## 結果與驗收

工作者完成時回報 `summary`、`evidence`、`checks`、`blockers`。驗收條件如下：

- `summary` 不可為空。
- `evidence` 至少一項。
- `requiredChecks` 列出的每一項都必須是 `passed`。
- `blockers` 必須為空。

流程最終狀態是 `succeeded`、`failed`、`cancelled` 或 `unknown` 其中之一。`unknown` 表示無法確認工作者的狀況，例如派工結果不明。

驗收只檢查回報格式，不檢查內容是否正確。主代理仍應自行抽查至少一項證據。若工作者收據確認成功且來源相符，但回報內容無法解析或缺少／錯型必要欄位（無阻塞項且無必要檢查失敗），協調者會要求同一位工作者重送一次正確格式的回報；若仍不合格或無法確認送達，則失敗並註明已嘗試重送。

## 運作方式

1. `run` 或 `OrcaAgent` 驗證計畫檔，然後在 Orca 開一個協調者分頁。
2. 協調者建立 Orca Run，把任務派給工作者，並接收工作者的 `worker_done` 回報。
3. 協調者驗收結果並寫入結果檔，然後關閉自己的分頁。協調者如果異常結束，分頁會留著，方便查看錯誤。

流程保留的失敗工作者分頁不會在流程失敗當下立刻關閉，方便除錯；只在後續步驟需要同一個寫入鎖，或使用者執行 `inspect --release` 時才會以相同的已結束／已定案證明回收（使用者要求保留、借用、未持有或無法驗證的分頁仍會被保護）。若寫入鎖持有者已結束或擁有者已不在，連續等待滿 10 分鐘（暫停期間不計入，換持有者時歸零）仍無法回收時，等待中的步驟會直接標記失敗並保持可重試，原因會附上持有者流程、步驟與對應的 `inspect` 指令；仍在執行中的持有者不會逾時，鎖檔也不會被強制刪除。遇到 Orca 重啟、重新啟動、連線被拒或尚未就緒等暫時性錯誤時，協調者會持續重試 `check` 最長 10 分鐘（僅記錄開始與恢復／逾時事件，期間仍會處理停止請求，也不會重複派工），送出時的唯讀代理查詢最多重試 60 秒且不重試任何建立呼叫；其他 `check` 錯誤仍維持連續 3 次即以 `unknown` 結束。

工作者不做 Git 寫入。流程資料存在本機：

| 平台 | 位置 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\orca-workflow` |
| 其他平台 | `$XDG_STATE_HOME/orca-workflow`；沒有設定時為 `~/.local/state/orca-workflow` |

## 開發

```bash
npm test
```

測試使用假的 Orca 執行檔，不會啟動真的代理。完整設計與驗收案例見 [SPEC.md](SPEC.md)。
