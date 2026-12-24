---
name: verify-orca-workflow
description: 以 TLA+ (TLC 2.19)、真實生產 JS 屬性檢查、隔離語意突變證明（--proof）與跨群組交錯驗證 orca-workflow 的 V01–V08 共 40 項正確性性質。當使用者要求執行形式驗證、重跑 verify-orca-workflow、稽核並發/當機恢復/寫鎖/門禁/通知投遞不變量、檢查同步 commit 漂移，或排查 TLC 反例 trace 時觸發；不要在一般任務派工、修改產品程式碼或無關文件問答時觸發。
---

# verify-orca-workflow

本 Skill 提供 `orca-workflow` 的可重複、零外部相依形式驗證與實作驗證套件，涵蓋 **V01–V08 共 40 項相異性質**（計數：`5, 5, 6, 6, 6, 5, 4, 3`）、**8 個真實 TLA+ 模型** 與 **12 項可執行跨群組交錯檢查**。

- **同步基準 commit**：`41de21d107bac64e972ab35dc6448bc019bf0080`
- **Skill 位置**：`.pi/skills/verify-orca-workflow/`（專案層級 Pi Skill 探索路徑，不需修改使用者設定）
- **相關文件與腳本**：
  - [coverage.md](coverage.md)：40 項性質、真實檔案／函式對應、8 個 TLA+ 模型與同步稽核清單
  - [interactions.md](interactions.md)：全部 28 組 `Vi×Vj` 互動矩陣、12 項跨群組交錯與高階競態
  - [EVIDENCE.md](EVIDENCE.md)：最新實測版本、TLC 狀態數、跨群組結果與真實基線 `FINDING` 彙整
  - [verify.mjs](verify.mjs)：統一可攜驗證入口（普通模式與 `--proof`）
  - [interactions.mjs](interactions.mjs)：12 項跨群組真實生產 JS 交錯驗證器

## 冷啟動前置條件

請於 repo 根目錄執行，並確認以下工具：

- **Node.js**：`>= 22`（本次實測 `v24.19.0`）
- **Java**：`17+`（本次實測 Temurin `openjdk version "17.0.20" 2026-07-21`）
- **TLC JAR**：`2.19`（`rev: 5a47802`），解析順序：
  1. 環境變數 `TLA2TOOLS_JAR`
  2. 預設路徑 `os.homedir()/.pi/tmp/tla-v1.7.4/tla2tools.jar`
- **暫存隔離**：所有 TLC `-metadir`、隔離 store、fake Orca 與突變副本皆建立於 `~/.pi/tmp/` 唯一暫存目錄，結束時自動清理。

## 重播命令（Repo 根目錄）

```powershell
# 1. 基線模式：工具與 Skill 完整性、同步漂移、4 個 suite（8 個 TLC 模型 + 40 項真實 JS 性質）+ 12 項跨群組交錯
node .pi/skills/verify-orca-workflow/verify.mjs

# 2. 完整證明模式（--proof）：額外驗證 40/40 項單點隔離語意突變皆被性質專屬斷言捕捉，排除語法/匯入假陽性並重跑基線
node .pi/skills/verify-orca-workflow/verify.mjs --proof

# 3. 單獨重跑各子群組（可加 --proof）
node .pi/skills/verify-orca-workflow/models/lifecycle-scheduler/check.mjs
node .pi/skills/verify-orca-workflow/models/lock-worker/check.mjs
node .pi/skills/verify-orca-workflow/models/gate-control/check.mjs
node .pi/skills/verify-orca-workflow/models/recovery-delivery/check.mjs

# 4. 單獨重跑 12 項跨群組交錯
node .pi/skills/verify-orca-workflow/interactions.mjs
```

如需指定自訂 JAR：

```powershell
$env:TLA2TOOLS_JAR = Join-Path $HOME '.pi/tmp/tla-v1.7.4/tla2tools.jar'
node .pi/skills/verify-orca-workflow/verify.mjs --proof
```

## 結果判讀與 Trace 分流（Triage）

`verify.mjs` 的 stdout 最後一行為單行 JSON 摘要，stderr 為精簡進度；結束碼規則如下：

| 狀態 (`status`) | Exit Code | 含義與處置 |
| --- | :---: | --- |
| `passed` | `0` | 所有檢查、TLC 模型、40 項性質（及 `--proof` 40/40 突變）、12 項跨群組交錯與同步基準皆通過，無基線 finding |
| `passed_with_findings` | `0` | 驗證器本身健康，但忠實保留並回報真實產品基線 `FINDING`（絕不弱化性質或偽造通過） |
| `failed` | `1` | 出現驗證缺口、遺漏性質/模型、`STALE_SYNC` 漂移、突變漏抓、語法/匯入假陽性、或非預期斷言失敗 |

### 常見錯誤分流

1. **`STALE_SYNC`**：被覆蓋的 `src/` 檔案相對 `41de21d107bac64e972ab35dc6448bc019bf0080` 有已提交或未提交變更。請依下方「同步更新流程」先審查差異，再決定是否更新模型、驗證器與 `SYNC_COMMIT`。
2. **TLC 反例（如 `Recovery.cfg` exit `12`）**：
   - 先檢查 `violatedInvariant` 與 `shortestTrace`（例如 `S1:Initial -> ... -> S11:TakeoverReplay`）。
   - V07.2 已修復。接管時應重驗 `worker_done`，只重用相同訊息、run、step、attempt、task 與 dispatch 的成功 gate。必須只接受一次，不能再次執行 gate。
   - `Recovery.cfg` 必須通過全部不變量。出現 `V07_2_ReplayConsistent` 反例即驗證失敗。保留 TLC 預設死結檢查，勿傳入 `-deadlock`。
3. **突變證明假陽性 / 漏抓（`--proof`）**：
   - 若出現 `SyntaxError`、`ERR_MODULE_NOT_FOUND`、`ERR_INVALID_MODULE`、`ReferenceError` 或 `Cannot find module`，代表突變因建置/語法壞掉而非性質斷言被抓到，視為失敗（exit `1`）。
   - 若 `mutations.caught < 40`，檢查 `errors` 內標記的 `propertyId`，不可藉由放寬斷言掩蓋。
4. **跨群組交錯失敗**：單獨執行 `node .pi/skills/verify-orca-workflow/interactions.mjs` 查看失敗 ID 的 `error` 訊息，區分真實產品回歸與測試前置條件異常。
5. **手動對單一模型查看完整 TLC trace**：
   ```powershell
   $meta = Join-Path $HOME ".pi/tmp/tlc-debug-$(Get-Random)"
   java -cp (Join-Path $HOME ".pi/tmp/tla-v1.7.4/tla2tools.jar") tlc2.TLC -workers 1 -metadir $meta -config .pi/skills/verify-orca-workflow/models/recovery-delivery/Recovery.cfg .pi/skills/verify-orca-workflow/models/recovery-delivery/Recovery.tla
   Remove-Item -Recurse -Force $meta
   ```

## 同步更新流程（審閱前禁止直接改 commit）

覆蓋的生產檔案清單權威定義在 `verify.mjs` 的 `COVERED_FILES` 與 [coverage.md](coverage.md)。更新基準 commit 前，必須先比對**已提交差異與未提交工作樹變更**：

```powershell
# 1. 檢查自同步基準以來的已提交與工作樹差異
git diff --stat 41de21d107bac64e972ab35dc6448bc019bf0080 -- src/accept/validate.js src/control/index.js src/coordinator/ src/gate/runner.js src/pi/delivery.js src/pi/extension.js src/plan/paths.js src/plan/validate.js src/scheduler/schedule.js src/store/
# 2. 檢查未提交變更（含 staged / unstaged / untracked）
git status --porcelain -- src/accept/validate.js src/control/index.js src/coordinator/ src/gate/runner.js src/pi/delivery.js src/pi/extension.js src/plan/paths.js src/plan/validate.js src/scheduler/schedule.js src/store/
```

僅在人工／Agent **審查差異、更新受影響模型與斷言、並實跑 `verify.mjs --proof` 通過後**，才可同步更新 `verify.mjs`、各 `models/*/check.mjs`、`coverage.md` 與 `EVIDENCE.md` 內的 `SYNC_COMMIT`。

## 邊界與限制

- 本套件**不修改任何產品程式碼**、不寫入 Git、不存取網路、不安裝套件、不派送真實 worker。
- TLA+ 模型皆採有限狀態邊界（例如 2–3 steps、2 owners/workflows、有限 attempts/generations/versions），不模擬 OS 斷電、`fsync` 重排、符號連結競態或真實 Orca runtime。
- `dispatchGateFix` 的接手路徑（未納入 `Recovery.tla`）、`handleReply`（外部 RPC 與本地 journal 間視窗）及跨行程同 `sessionId` 的 `deliverResult` TOCTOU 為已知邊界缺口，詳見 [coverage.md](coverage.md) 與 [interactions.md](interactions.md)。
