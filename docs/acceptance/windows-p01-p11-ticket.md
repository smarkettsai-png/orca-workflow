# Ticket：Windows P01–P11 實機驗收與 Orca Computer Use 輔助測試

## Summary

在隔離的 Windows 環境，以真實 Pi、Orca 與 AGY 執行 Phase 3 的 P01–P11 驗收。每個案例記錄版本、Shell、workflow、Run、Task、Dispatch、預期、實際結果與清理證據。

Orca Computer Use 可用於輔助觀察及操作 Orca、Pi 或其他 Windows 應用程式的可見介面。它不能取代 workflow CLI 狀態證據、模型請求計數或內部故障注入測試。

## 已知驗收差異：管理畫面包含已完成 workflow

### 現象

目前 `/orca-workflow` 管理畫面會列出隔離 store 中的所有有效 workflow，包含 `succeeded`、`failed`、`cancelled` 與仍在執行中的項目。截圖若顯示多筆且全部已完成，與目前實作一致。

原版 workflow 的預期體驗是主列表主要顯示仍在工作的 workflow。已完成 workflow 通常不應與 active workflow 混在同一個主要列表中。

### 目前證據

- `src/pi/screen.js` 的 `loadListRows()` 直接讀取 `store.listWorkflows()`，目前沒有依終態過濾
- `src/store/store.js` 的 `listWorkflows()` 會列出所有有效 workflow 目錄，並依建立時間排序
- `[*]` 或 `[ ]` 只表示 workflow 是否由目前 Pi session 建立，不表示是否仍在工作
- `skills/orca-workflow/SKILL.md` 目前描述管理畫面會列出所有 local workflows 並保留 reload 後的歷史

### 本次驗收判定

- 這是已知的 UI 行為差異，不在本輪驗收期間修正
- 驗收時記錄實際列表內容，不把已完成項目出現在列表中判定為 workflow state failure
- P01–P11 仍依 CLI 的 workflow、Run、Task、Dispatch、receipt、result 與資源回收證據判定
- 若案例要求只顯示 active workflow，該項記為 `PARTIAL`，並引用本節作為差異證據
- 不因這項 UI 差異重跑已完成案例或修改實機狀態

### 後續一次性修復方向

1. 讓主列表預設只顯示非終態 workflow
2. 保留 CLI `list`、`status` 與 `result` 讀取歷史 workflow 的能力
3. 對尚未確認交付的已完成 workflow 保留明確的待處理提示，避免結果遺失
4. 另提供歷史 workflow 入口或篩選，讓使用者仍可查看已完成、失敗與取消的 workflow
5. 新增 UI 測試，涵蓋 active、succeeded、failed、cancelled 與未確認交付項目的排序及可見性

本修復排在本輪 Windows P01–P11 實機驗收之後集中處理。當前驗收不修改相關程式碼。

## Scope

- 平台：Windows
- 版本：執行當天重新記錄
- 真實元件：Pi、Orca、AGY `antigravity`
- 案例：P01–P11
- 狀態：每個案例獨立使用新的隔離目錄
- 不包含：Linux 驗收、Claude Code 驗收、Copilot 公司環境驗收

## Preconditions

### 工具與版本

在 Git Bash 執行：

```bash
export REPO=/d/Claude/orca-workflow
export BIN="$REPO/bin/orca-workflow.js"
export ACCEPTANCE_HOME="$HOME/.pi/tmp/agy/orca-workflow/acceptance-win-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$ACCEPTANCE_HOME/evidence"
export ORCA_WORKFLOW_HOME="$ACCEPTANCE_HOME"

printf 'date=%s\n' "$(date -Iseconds)"
printf 'shell=%s\n' "$SHELL"
printf 'node='; node --version
printf 'orca='; orca --version
printf 'pi='; pi --version
printf 'agy='; agy --version
printf 'workflow='; node "$BIN" --version
printf 'ORCA_WORKFLOW_HOME=%s\n' "$ORCA_WORKFLOW_HOME"
node "$BIN" doctor --agent antigravity --json
```

### Isolation

- 在所有終端設定相同的 `ORCA_WORKFLOW_HOME`
- 每個 P 案例使用新的 `acceptance-win-*` 目錄
- 不使用主代理狀態目錄
- 不使用既有 workflow、Run、Task 或 Dispatch
- 不重跑歷史的 `run_5153fe877600`
- 不重送歷史的 `retry --yes`

### Pi

從隔離狀態啟動 Pi：

```bash
ORCA_WORKFLOW_HOME="$ORCA_WORKFLOW_HOME" pi
```

在 Pi 執行 `/orca-workflow`，確認管理畫面可以開啟，再按 `Esc` 返回。

### 必留欄位

```text
案例：
日期：
平台：Windows
Shell：
Node：
Orca：
Pi：
AGY：
ORCA_WORKFLOW_HOME：
workflowId：
runId：
taskId：
原始 Dispatch：
重試 Dispatch：
預期：
實際：
結果：PASS / FAIL / PARTIAL / BLOCKED
清理：
證據檔案或畫面：
```

## Orca Computer Use 查證結果

### 本機能力

已查證：

```bash
orca --version
orca skills list --json
orca computer capabilities --json
orca computer list-apps --json
orca computer get-app-state --app Orca --query "Orca" --max-elements 20 --json
```

本機結果：

- Orca：`1.4.314`
- Skill：`orca-computer-use`
- Provider：`orca-computer-use-windows`
- Provider version：`1.0.0`
- Accessibility tree：可用
- App list：可用
- Window list：可用
- Click：可用
- Literal text input：可用
- Key press、hotkey、paste、scroll、drag、set value：可用
- Screenshot：動作結果會附帶 screenshot
- OCR：不可用
- Background input：不可用
- 原生 menus、dialogs、dock、menubar：不可用
- 將視窗帶到前景需要 `--restore-window`，這會取得使用者鍵盤與滑鼠

### 可用命令

```bash
orca computer capabilities --json
orca computer permissions --json
orca computer list-apps --json
orca computer list-windows --app Orca --json
orca computer get-app-state --app Orca --json
orca computer wait --app Orca --text "<text>" --json
orca computer click --app Orca --element-index <index> --json
orca computer type-text --app Orca --text "<literal text>" --json
orca computer paste-text --app Orca --text "<literal text>" --json
orca computer press-key --app Orca --key Escape --json
orca computer hotkey --app Orca --keys "Ctrl+L" --json
```

每次操作後必須使用新回傳的 accessibility tree。`element-index` 會因為畫面重繪、切換、滾動或延遲而失效，不可沿用舊 index。

### Computer Use 使用界線

適合：

- 觀察 Orca、Pi、terminal tab 是否可見
- 讀取 accessibility tree
- 輔助按下 Pi 的管理畫面快捷鍵
- 輔助切換、滾動、輸入與記錄畫面
- 取得操作後的 screenshot 作為畫面證據

不能取代：

- `orca-workflow status/result/inspect` 的狀態證據
- workflow、Run、Task、Dispatch 與 terminal 的身分核對
- Pi 主代理模型請求計數
- worker receipt、event journal 與結果版本核對
- P08 的內部故障注入
- Linux 平台驗收

### 權限

若 `capabilities` 顯示權限不足，由使用者在 Windows 完成：

```bash
orca computer permissions --id accessibility --json
orca computer permissions --id screenshots --json
```

權限設定完成後重新執行：

```bash
orca computer capabilities --json
orca computer list-apps --json
orca computer get-app-state --app Orca --json
```

## Execution

### P01：全新部署與單步任務

1. 建立只有一個 `antigravity` read-only step 的計畫
2. 從 Pi 的 `OrcaAgent` 提交
3. 開啟 `/orca-workflow`
4. 確認 worker tab、step、attempt 與 workflow 狀態
5. 使用 CLI 查詢：

```bash
node "$BIN" status <workflowId> --json
node "$BIN" result <workflowId> --json
node "$BIN" result <workflowId> --json
```

Pass：

- 單一 AGY worker 可見
- workflow `succeeded`
- `summary` 非空
- `evidence` 至少一項
- `blockers` 為空
- Pi 只收到一次最終結果
- CLI 兩次取回相同結果
- coordinator 與 worker 依規則退出或回收
- 沒有無關 Run 或 terminal 被改動

### P02：共存與隔離

分別在 Pi 閒置、Pi 正在處理普通模型請求、Pi 正在輸入未送出文字時提交 workflow。

記錄：

- workflow 結果是否進入正確對話
- 普通模型回覆是否完整
- 未送出文字是否保持原樣
- 主代理模型請求計數

Pass：

- 三種 Pi 狀態都不誤收
- 未送出輸入不消失、不改寫、不插入結果
- workflow 只交付一次
- workflow 中間事件引發的主代理模型請求為 `0`
- 普通 orchestration Run 不受影響

### P03：平行與彙整

使用兩個平行 read-only step 及一個依賴兩者的 summary step。讓其中一個工作延遲，確認逆序完成。

記錄：

- `maxParallel`
- 各 step 的 started、settled、attempt、Dispatch
- summary 啟動時間
- 最終結果版本

Pass：

- 平行數不超過 `maxParallel`
- 兩個工作可以逆序完成
- summary 等兩者完成後才啟動
- summary 只執行一次
- 彙整輸入依 `dependsOn` 順序綁定
- 重複完成通知不產生第二次 summary
- 最終結果只交付一次

重複通知的故障注入由自動化證據補充：

```bash
node --test test/coordinator-dag.test.js test/scheduler-schedule.test.js
```

### P04：人工等待與恢復

#### Review gate

1. 使用 `accept: "review"` 的 read-only step
2. 等待 workflow 進入 `awaiting_acceptance`
3. 在 Pi 開啟 Details
4. 讀取 summary、evidence、checks、blockers
5. 接受或拒絕一次

CLI 查詢：

```bash
node "$BIN" inspect <workflowId> review --json
node "$BIN" inspect <workflowId> review --accept --attempt <n> --yes --json
```

#### 原生 worker prompt

1. 使用安全的唯讀任務觸發真實 Orca prompt
2. 記錄 workflow、step、attempt、Dispatch
3. 用 Computer Use 或 Pi 管理畫面聚焦對應 worker tab
4. 在正確的 worker tab 回答
5. 確認原 Dispatch 繼續執行

Pass：

- workflow question 與原生 prompt 可區分
- `q` 只處理 workflow question
- `o` 或 Computer Use 會聚焦正確 worker tab
- 回答後使用原 Dispatch
- 沒有第二次派工
- 其他工作不被錯誤停止
- 無法確認身分時不自動 stop 或 retry

### P05：Pi 操作

使用足夠長的隔離 workflow，逐項測試：

- list、workflow、details、output view
- `Up`、`Down`、`j`、`k`
- `Enter`
- `c` 輸出
- `o` worker focus
- `p` pause/resume
- `s` skip
- `r` retry
- `x` stop
- `Esc` 返回
- 普通輸入、`Esc` 與其他 Pi 快捷鍵

Computer Use 可以輔助：

```bash
orca computer get-app-state --app Orca --json
orca computer wait --app Orca --text "<workflow text>" --json
orca computer press-key --app Orca --key Escape --json
orca computer press-key --app Orca --key Up --json
orca computer press-key --app Orca --key Down --json
orca computer press-key --app Orca --key Return --json
```

Pass：

- 所有目前允許的控制操作都可用
- retry 只在 worker 結束證據完整時出現
- retry 使用新 attempt
- skip 顯示所有受影響下游
- stop 需要兩次確認
- `Esc` 不會取消 workflow
- 不會關閉無關 terminal
- output、details、attempt、status 顯示正確

### P06：驗收失敗

使用四個新 workflow，分別驗證：

1. 缺少 evidence
2. required check 失敗
3. review reject
4. agent mismatch

Review reject 命令：

```bash
node "$BIN" inspect <workflowId> review --reject "Windows acceptance rejection test" --attempt <n> --yes --json
```

Pass：

- 四種失敗都不能成為成功
- 下游不得誤執行
- failure reason 被保存
- 不會自動換代理
- 不會無條件重派
- workflow 不得回報整體 `succeeded`

### P07：意外退出

建立新的長時間 workflow。

#### Pi 中斷

1. 記錄 workflow、Run、Task、Dispatch
2. 確認 worker 執行中
3. `/reload` 或關閉 Pi
4. 重新啟動相同隔離狀態的 Pi
5. 開啟 `/orca-workflow`
6. 核對原 Run、Task、Dispatch、terminal 與 ownership
7. 只有所有身分一致時才確認 takeover

#### Coordinator 中斷

1. 從專用 terminal 啟動 workflow
2. worker 執行中按 `Ctrl+C`
3. 不關閉其他 terminal
4. 從 Pi 查看 takeover
5. 核對所有身分後才確認 takeover

Pass：

- 兩種中斷都能找到原 workflow
- 身分完整才 takeover
- 身分不明時保留資源並停止自動動作
- 已成功 step 不重跑
- 不誤殺其他 terminal
- 不建立第二個活躍 coordinator

### P08：提交與收件中斷

需要四種受控故障注入：

1. start receipt 遺失
2. `worker_done` 收到後尚未落盤
3. 同時 takeover
4. 舊 Dispatch 晚到

P08 的故障點不是公開 CLI 選項。不要直接修改事件日誌，不要重送歷史 retry。使用自動化測試補充故障注入證據：

```bash
node --test \
  test/coordinator-w5-recovery.test.js \
  test/store-w5-recovery.test.js \
  test/orca-w5-client.test.js \
  test/orca-w5-a2-client.test.js \
  test/control-refresh.test.js
```

再對新的隔離 workflow 以 CLI 核對：

```bash
node "$BIN" status <workflowId> --json
node "$BIN" result <workflowId> --json
node "$BIN" list --json
```

Pass：

- 不重複派工
- 不誤殺 worker
- 不覆寫新 attempt 的結果
- 晚到通知被隔離
- 只有一個 takeover 成功
- `worker_done`、settled、result version 可以對應

### P09：取消與回收

分別執行：

1. 正常完成
2. 保留視窗
3. worker 失聯
4. 身分不明
5. 使用者取消

取消命令：

```bash
node "$BIN" stop <workflowId> --yes --json
```

Pass：

- 正常完成會成功並正常回收
- 保留視窗保留並顯示原因
- 失聯狀態不盲目重派
- 身分不明時不誤殺
- 取消只停止目標 workflow
- 無關 terminal 不受影響
- 所有資源狀態可由 status、inspect 或 Orca 查詢核對

### P10：跨平台與資料邊界

以真實 worker 傳遞以下資料：

```text
繁體中文
空白路徑
"double quote"
'single quote'
多行內容
$(echo SHOULD_NOT_RUN)
`echo SHOULD_NOT_RUN`
& whoami
```

另測：

```bash
node "$BIN" doctor --agent definitely-missing-agent --json
```

Pass：

- 中文、空白、引號與多行內容保持原樣
- `$()`、反引號與 `&` 不被執行
- 越界路徑被拒絕或明確失敗
- 缺少代理不會默默換成 `antigravity`
- 不受信任 worker 輸出不會變成 Shell 命令
- 沒有憑證或無關環境內容外洩

### P11：結果交付

分別驗證：

1. Pi 閒置
2. Pi 正在處理普通模型請求
3. Pi reload
4. Pi 切換到另一個對話
5. 重複完成事件

操作：

- 提交 workflow
- 在完成前執行 `/reload` 或切換對話
- 重新開啟 `/orca-workflow`
- 找到原 workflow
- 確認結果仍存在
- 從原對話或 CLI 明確取回

CLI：

```bash
node "$BIN" result <workflowId> --json
node "$BIN" result <workflowId> --json
```

Pass：

- 結果只進入正確對話
- reload 後不遺失
- 切換對話後不錯投
- 未確認交付時不靜默丟失
- 明確取回能取得完整結果
- 重複事件不產生第二次交付
- 正常路徑只交付一次

## Acceptance Matrix

| 案例 | Windows Pass 必要證據 | Computer Use 輔助 | 狀態 |
| --- | --- | --- | --- |
| P01 | 真實單步、一次結果、兩種分頁退出、CLI result | 可觀察 Orca/Pi 視窗 | 待執行 |
| P02 | 閒置、忙碌、輸入三狀態，主代理模型請求為 0 | 可觀察輸入焦點 | 待執行 |
| P03 | 真實平行、逆序、依賴彙整、一次整合 | 可觀察多個 worker tab | 待執行 |
| P04 | question/native prompt 區分、原 Dispatch 恢復、無重派 | accessibility tree、按鍵、聚焦 | 待執行 |
| P05 | 進度、輸出、控制、快捷鍵、取消 | 按鍵、畫面 tree、screenshots | 待執行 |
| P06 | 四種失敗均阻擋成功與下游 | 觀察管理畫面錯誤 | 待執行 |
| P07 | Pi/coordinator 中斷、ownership 核對、安全 takeover | 觀察 tab 與窗口 | 待執行 |
| P08 | 四種受控故障注入及資源收據 | 只做視覺資源觀察 | 部分可用 |
| P09 | 完成、保留、失聯、身分不明、取消資源矩陣 | 觀察窗口和 terminal | 待執行 |
| P10 | 資料邊界、Shell、編碼、無默默降級 | 不適用於主要證據 | 待執行 |
| P11 | reload、切換、重複事件、一次交付 | 觀察 Pi/Orca UI | 待執行 |

## Overall Windows Pass

Windows Phase 3 只有在以下條件全部滿足後才可標記通過：

1. P01–P11 每列都有 Windows 判定
2. P07–P09 的故障注入缺口已完成或明確標記為阻塞
3. P01–P06、P10、P11 有真實 Pi、Orca、AGY 證據
4. 每列都有版本、Run、Task、Dispatch、預期、實際與清理證據
5. 沒有錯誤結果被標記為成功
6. 沒有錯誤對話收到結果
7. 沒有誤殺無關 terminal
8. 沒有重複派工或重複最終交付
9. 隔離目錄外沒有未授權資料寫入
10. Linux 未完成前，不宣稱整體 Phase 3 雙平台通過

## Related Files

- `SPEC.md` §8.2
- `docs/plans/execution-plan.md` §8、§9、Further Notes
- `docs/acceptance/p01-p11.md`
- `skills/orca-workflow/SKILL.md`
- `C:/Users/smark/.agents/skills/orca-cli/SKILL.md`

## Definition of Done

- [ ] Windows 版本與隔離目錄已記錄
- [ ] P01 已判定
- [ ] P02 已判定
- [ ] P03 已判定
- [ ] P04 已判定
- [ ] P05 已判定
- [ ] P06 已判定
- [ ] P07 已判定
- [ ] P08 已判定
- [ ] P09 已判定
- [ ] P10 已判定
- [ ] P11 已判定
- [ ] 每個案例有去識別證據
- [ ] 未將自動化測試當作 Windows 實機證據
- [ ] 未將 Computer Use 輔助觀察當作完整 workflow 證據
- [ ] Linux 缺口仍明確標記
