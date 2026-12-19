# orca-workflow

用 Orca 的工作者執行 AI 代理任務的流程引擎。它負責派工給 AGY（Antigravity），接收工作者的回報並依格式驗收，再把結果交回 Pi 或命令列。

- 不需安裝任何 npm 套件，只要 Node.js。
- 主要工作者是 AGY（`antigravity`）；Copilot CLI（`copilot`）為實驗性支援。
- 主要宿主是 Pi，有完整支援；其他環境（例如 Claude Code）透過 CLI 使用。

> 目前版本只支援**單步、唯讀、`accept: "report"`** 的流程。多步驟、平行、寫入與人工審查已寫在 [SPEC.md](SPEC.md)，尚未實作。

## 需求

- Node.js 22 以上
- Orca，`orca` 指令可在 PATH 找到
- 要使用的代理已安裝在 Orca，例如 `antigravity`

## 安裝

### Pi

```bash
pi install git:github.com/smarkettsai-png/orca-workflow
```

裝好後在 Pi 執行 `/reload`。套件會被 clone 到 `~/.pi/agent/git/github.com/smarkettsai-png/orca-workflow`，Pi 載入其中的 `extensions/orca-workflow.js`，並提供 `OrcaAgent` 工具。之後可用 `pi update --extensions` 更新。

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

## CLI

以下以 `orca-workflow` 代表 `node <repo>/bin/orca-workflow.js`。除了 `--version`，每個指令都可以加 `--json`，輸出機器可讀的結果。

| 指令 | 用途 |
| --- | --- |
| `run <plan.json> [--workspace <path>]` | 送出流程，回傳 workflowId 與下一步指令 |
| `status <workflowId>` | 查看目前狀態與各步驟進度 |
| `result <workflowId> [--version <n>]` | 取得最終結果，預設為最新版本；取回不會刪除結果 |
| `list` | 列出所有流程 |
| `stop <workflowId> --yes` | 取消流程；沒加 `--yes` 只會提示確認指令 |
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
  "steps": [
    {
      "id": "task",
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
| `steps` | 非空陣列；目前只接受 1 個步驟 |
| `id` | 流程內唯一，不可包含路徑分隔字元 |
| `agent` | `antigravity` 或 `copilot` |
| `task` | 非空字串，內容必須能獨立執行 |
| `access` | 目前只接受 `read` |
| `accept` | 目前只接受 `report` |
| `requiredChecks` | 選填。列出檢查名稱，工作者回報中每一項都必須是 `passed` |

計畫檔裡出現未知欄位，會被直接拒絕。

## 結果與驗收

工作者完成時回報 `summary`、`evidence`、`checks`、`blockers`。驗收條件如下：

- `summary` 不可為空。
- `evidence` 至少一項。
- `requiredChecks` 列出的每一項都必須是 `passed`。
- `blockers` 必須為空。

流程最終狀態是 `succeeded`、`failed`、`cancelled` 或 `unknown` 其中之一。`unknown` 表示無法確認工作者的狀況，例如派工結果不明。

驗收只檢查回報格式，不檢查內容是否正確。主代理仍應自行抽查至少一項證據。

## 運作方式

1. `run` 或 `OrcaAgent` 驗證計畫檔，然後在 Orca 開一個協調者分頁。
2. 協調者建立 Orca Run，把任務派給工作者，並接收工作者的 `worker_done` 回報。
3. 協調者驗收結果並寫入結果檔，然後關閉自己的分頁。協調者如果異常結束，分頁會留著，方便查看錯誤。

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
