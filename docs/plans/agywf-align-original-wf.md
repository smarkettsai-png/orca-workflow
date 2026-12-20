# AGYWF 對齊原版 SubagentWorkflow 計畫

## 目標

讓 AGYWF 的 Node/coordinator flow 沿用原版 SubagentWorkflow 的流程精神與結果語意。AGY 只替換 worker transport，不能引入人工 review 狀態或另一套 workflow 模型。

## 不變的設計基準

原版 flow 以固定流程完成整批工作，Node/runtime 負責狀態轉移與 gate，workflow script 決定既定的 resume/retry，最後 settle 後由 Pi 一次處理整體結果。

```text
worker completion
  -> report/schema validation
  -> Node gate
  -> gate pass: release downstream
  -> gate fail: failed result and bounded repair/resume flow
  -> retry limit: step failed
  -> workflow settles
  -> Pi reports the aggregate result once
```

AGYWF 不得把 worker 的中間結果轉成真人操作流程。

## 明確禁止

- 不新增或使用 AGY 專用的 `needs_review`
- 不把 AGY worker 結果停在 `awaiting_acceptance`
- 不要求 main agent 或真人執行 `accept`／`reject` 才能繼續
- 不修改原始 SubagentWorkflow runtime
- 不修改 Pi workflow list UI 或 status bar 來掩飾流程問題
- 不修改 `scenarios/code.md`
- AGY worker 不執行 Git commit、push 或其他 Git 寫入

## 必須保留

- 通用 OrcaWorkflow 原有的人工作業功能若屬原始契約，維持不變
- AGY workflow 使用原版 failure、resume、retry、gate、settle 語意
- gate 由 Node 在 workflow workspace 執行
- gate exit code 不是 0 時進入既定失敗／返工流程
- 每個 unit 的修復與重試上限
- worker_done、gate evidence、failure reason 與 bounded output
- write lock、terminal cleanup、post-stop proof 等既有安全行為

## 實作範圍

AGY worker 只能修改下列範圍內必要檔案，並新增或更新對應 regression tests。

- `src/accept/validate.js`
- `src/coordinator/run.js`
- `src/plan/validate.js`
- `src/scheduler/work-spec.js`
- 相關 coordinator／accept／scheduler tests
- 必要的 AGYWF 契約文件

如果目前程式沒有明確的 AGYWF 與通用 OrcaWorkflow 邊界，先使用既有入口與 plan 契約找出最小且可驗證的邊界。不得為了方便而改寫通用 workflow review 行為。

## 行為驗收

1. AGY worker 的正常 `worker_done` 經 Node 驗證後，gate 通過即可自動進入下一個 dependency step。
2. AGY gate 失敗會形成 failed result，並依既定上限進行一次 bounded repair/resume。
3. repair 後 gate 仍失敗時，step 與 workflow 會以 failed settle，不會進入 `awaiting_acceptance`。
4. AGY workflow 不會要求 Pi、main agent 或真人呼叫 `/orca-workflow`、accept 或 reject。
5. `needs_review` 不會出現在 AGYWF 的新 result 契約或 coordinator event sequence。
6. 原有通用 review workflow tests 維持通過。
7. 新 regression tests 以 public result、state transition、gate execution 與 final settlement 驗證行為。

## Gate

```text
npm test
```

## 主代理驗收

AGY 回報後，main agent 必須自行檢查實際 diff、focused tests、完整 `npm test` 結果，並對照原版 runtime 的 failure／resume／settle 行為。worker summary 不能單獨視為完成證據。
