# verify-orca-workflow 整合驗證證據報告

- **Skill**：`verify-orca-workflow`（`.pi/skills/verify-orca-workflow/`）

## 工作者停止通知不取代原提問 f6447122e00f96416b4845fdadf98b5899f138d6

- `node --test --test-concurrency=4`：632 項，631 通過，0 失敗，1 略過。
- `verify.mjs --proof`：exit 0。
- 測試在 `test/coordinator-worker-ended.test.js`。
- 未涵蓋：模型沒有提問期間的停止通知。

## 工作規格要求等待真正的回覆 1efc0afdacc50118eec294f79e16368027ab4d9c

- `node --test --test-concurrency=4`：631 項，630 通過，0 失敗，1 略過。
- `verify.mjs --proof`：exit 0。
- 測試在 `test/scheduler-work-spec.test.js`。
- 未涵蓋：模型不檢查規格文字；工作者是否遵守要靠真實 agy 實測。

## 停滯改為 15 分鐘並通知主代理 41de21d107bac64e972ab35dc6448bc019bf0080

- `node --test --test-concurrency=4`：631 項，630 通過，0 失敗，1 略過。
- `verify.mjs --proof`：exit 0。
- 測試在 `test/coordinator-w5-recovery.test.js`、`test/pi-workflow.test.js`。
- 未涵蓋：模型沒有停滯判斷與停滯通知；尚未以真實 agy 與 Pi 實測。

## 提問通知主代理、逾時判失敗 2ff85bcc0deb9eea36e2c9e1086a97abd0b38eb1

- `node --test --test-concurrency=4`：631 項，630 通過，0 失敗，1 略過。
- `verify.mjs --proof`：exit 0。
- 測試在 `test/coordinator-worker-ended.test.js`、`test/formal-controls.test.js`、`test/pi-workflow.test.js`。
- 未涵蓋：模型沒有提問逾時與通知主代理這兩條路徑；尚未以真實 agy 與 Pi 實測。

## escalation 立即判失敗 37bad8ff66d53c0f7c2f2efc43735cac14726875

- `node --test --test-concurrency=4`：627 項，626 通過，0 失敗，1 略過。預設並行數在機器忙碌時有 3 項行程／逾時測試失敗，單獨重跑通過。
- `verify.mjs --proof`：exit 0。
- 測試在 `test/coordinator-worker-ended.test.js`。
- 未涵蓋：模型沒有 escalation 這條路徑。

## 重載時載入新版 src 883309e7ff6933bfc0cd0983595f16bd922d3c43

- `npm test`：625 項，624 通過，0 失敗，1 略過。
- `verify.mjs --proof`：exit 0。
- 測試在 `test/pi-reload.test.js`；換回舊入口檔時會失敗。
- 未涵蓋：模型沒有擴充套件重載這條路徑。

## 新增 remove 指令 0d5126ddd950dc9f9608bdf5e1e4e19cf93dda07

- `npm test`：624 項，623 通過，0 失敗，1 略過。
- `verify.mjs --proof`：exit 0。
- 測試在 `test/cli-remove.test.js`；未結束、coordinator 存活、worker 未證明停止時都拒絕。
- 未涵蓋：模型沒有 `remove` 這條路徑。

## 釋放已關閉的 worker 718679354aafd0061e1112599ebe567482c7fc4a

- `npm test`：617 項，616 通過，0 失敗，1 略過。
- `verify.mjs --proof`：exit 0。
- 回歸測試在 `test/cli-release-closed.test.js`；借用、非自有、使用者保留、仍存活的 worker 維持拒絕。
- 未涵蓋：模型沒有 `inspect --release` 這條路徑。

## 接管時先等 Orca 回應 check 才派工 719caf6d4dcbd0ea9a6cd2466be4f8571598f1d0

- `npm test`：608 項，607 通過，0 失敗，1 略過。
- `verify.mjs --proof`：exit 0。V01.2 突變目標跟著新的派工條件更新。
- 修正前以 `test/formal-recovery.test.js` 重現：Orca 仍連不上時接管，發布了第 2 版 `unknown` 結果。
- 未涵蓋：模型沒有「接管後尚未成功 check」的狀態；未做實機測試。

## gate 中停止改為釋放已結算的 worker ead8a6484cca31c6336ea59cd235db7de8a3e874

- `npm test`：606 項，605 通過，0 失敗，1 略過。
- `verify.mjs --proof`：exit 0。V06.5 突變目標改指向合併後的停止結果判斷。
- 實機通過（隔離 home，workflow `20261223t054750282z-0000-64dd5a67a107`）：gate 執行中停止，流程與步驟為 `cancelled`，寫入鎖 1 → 0，gate 程序樹與 worker 分頁皆結束。
- 模型未涵蓋：`worker-release` 作為停止證明（只有 `test/coordinator-gate.test.js` 與上述實機）。

## 被擋步驟顯示與回報格式重送 c2f5a4ac6289b648b5241d07694cbeccc72cb42a

- `npm test`：603 項，602 通過，0 失敗，1 略過。
- `verify.mjs --proof`：exit 0。`checkStaleMessageRetry` 原用無法解析的回報製造失敗，新行為會先要求重送，改用非空 `blockers`。
- 實機通過：pi-subagents 清單優先取得 `↓`；agy 退出而 shell 仍開著時步驟約 13 秒內判定失敗；寫入鎖等滿 600 秒後逾時、不派工、可重試。
- 實機失敗（當時）：在 AGY gated 步驟的 gate 執行中按停止，流程停在 `unknown`（`stop not proven`），寫入鎖未釋放。已於下節 `ead8a64` 修正。
- 模型未涵蓋：回報格式重送（只有 `test/coordinator-report-repair.test.js`）。

## 階段分組、單行摘要與雙欄彈窗 18ecb2c071f988fe3f5fb061fa4141aa918dd1b9

- `npm test`：584 項，583 通過，0 失敗，1 略過。首次完整執行有 1 項重試逾時測試失敗，單獨與完整重跑皆通過。
- `verify.mjs --proof`：40/40 性質、40/40 突變、12/12 交錯。
- 實機（拋棄式 Pi 同時載入 pi-subagents、真實 Orca、三步驟兩階段的 agy 流程）：單行摘要、`↓` 聚焦、`Enter` 開彈窗、左右欄切換、`↵` 跳到 agy 分頁、`x` 停止步驟皆如預期。
- 未測試：pi-subagents 正在顯示自己的清單時的按鍵優先權（只有自動測試），以及實機上的第二階段執行畫面。

## Pi 內嵌列表與外部停止偵測 6d81514fa17942a10cf2ebc85db48329760e44ac

Windows 本機執行 `npm test`：578 項，577 通過，0 失敗，1 項僅限 Unix 而略過。`node .pi/skills/verify-orca-workflow/verify.mjs --proof` exit 0，8 個模型、40/40 項性質、40/40 項性質的變異驗證與 12/12 組交錯通過，findings 0、errors 0。

- CPU 滿載時曾偶發失敗：`npm test` 兩次各 1 項計時測試，`--proof` 一次 V05.3 基線複驗。單獨或完整重跑後皆通過。
- 真實 Pi 1.11.0 搭配暫存資料已確認：列表顯示、鍵盤移動、停止確認、`stopping` 轉為 `stopped`、點選步驟與流程。停止回條由測試腳本寫入。
- 工作者在流程外結束的偵測只由 `test/coordinator-worker-ended.test.js` 檢查，未納入模型。
- 以一筆真實的已停止 Dispatch 確認結束證明成立。

真實 Orca 與兩個唯讀 agy 的實測（拋棄式 Pi、暫存資料）：

- 在列表點選步驟後，Orca 的 `activeTabId` 由原分頁變成該工作者的分頁。
- 關閉 agy 分頁後立即為 `waiting_human`，約 17 秒後步驟為 `failed`，列表顯示 `stopped`，另一個步驟繼續執行。
- 外部 `worker-stop` 後約 16 秒步驟為 `failed`，流程結算為 `failed`，協調者分頁自動關閉。此時 Pi 已關閉，只核對了儲存的狀態。

未測試在保留的 shell 中只退出 agy，也未在使用者日常使用的 Pi 上測試。

## 短標題、停止 gate 與防卡住 ade8e59f1102b09913410645c76270b6f0b9d849

Windows 本機執行 `npm test`：529 項，528 通過，0 失敗，1 項僅限 Unix 而略過。`node .pi/skills/verify-orca-workflow/verify.mjs --proof` exit 0，8 個模型、40/40 項性質、40/40 項性質的變異驗證與 12/12 組交錯通過，findings 0、errors 0。

- `GateLifecycle` 新增 `aborted` 階段：有效停止會中斷執行中的 gate，之後只能取消或轉為 unknown；gate 通過時若已有停止要求，該次通過不採計。
- 新增 `AbortedGateOnlyStops`。讓中斷的 gate 走失敗流程後，此性質產生反例。
- 保留終端的證明函式移到 `src/coordinator/window.js`，相關變異改指向該檔案；其餘變異只更新比對文字。
- 等鎖 10 分鐘上限、Orca 重啟重試、送出時重試、`inspect --release` 與標題規則只由 `npm test` 檢查，未納入模型。

未在真實 Pi 停止 gate，也未以新版協調器經歷真實 Orca 重啟。

## agy 收尾等待與回報文字隔離 965f1bf0a6bd73ef88bc82bc049db5b967347932

Windows 本機執行 `npm test`：491 項，490 通過，0 失敗，1 項僅限 Unix 而略過。`node .pi/skills/verify-orca-workflow/verify.mjs --proof` exit 0，8 個模型、40/40 項性質、40/40 項性質的變異驗證與 12/12 組交錯通過，findings 0、errors 0。

- 真實 Orca 取樣（工作流 `20261222t095601794z-0000-60eb537dd2ea`）：`ctx_73a36b53786f` 在 `worker_done` 後約 27 秒，`projection.stage.activity` 才由 `working` 變為 `done`，其餘釋放條件已先成立。
- 60 秒共用等待上限與結果訊息的資料區塊只由 `npm test` 檢查，未納入模型；模型未修改。

未以新版協調器在真實 Orca 上驗證等待後的自動釋放。

## 使用者可觸及問題的修復 822e0284e21d483095df2f5045f5f3a3ea9d77e5

Windows 本機執行 `npm test`：482 項，481 通過，0 失敗，1 項僅限 Unix 而略過。`node .pi/skills/verify-orca-workflow/verify.mjs --proof` exit 0，8 個模型、40/40 項性質、40/40 項性質的變異驗證與 12/12 組交錯通過，findings 0、errors 0。

- `V04WindowLifecycle` 的停止條件改為允許 workflow 自動保留的終端，使用者保留、借用或非自有者仍不得停止。
- `V04_3`、`V04_4` 同時約束停止；移除使用者保留的保護後，`V04_4_RespectWindowKeptOpen` 產生反例。
- 同一 workflow 內等待寫鎖、gate 結束後的輸出寬限、送出結果不明與 CLI 重試後的送達只由 `npm test` 檢查，未納入模型。

未執行真實 Pi 與真實 Orca 的停止及送達。

## 接手、延後修復與 Pi 送達確認 5f8bd551b42c4e9e86c4348f4043755d62a11305

Windows 本機執行 `npm test`：435 項，434 通過，0 失敗，1 項僅限 Unix 而略過。`node .pi/skills/verify-orca-workflow/verify.mjs --proof` exit 0，8 個模型、40/40 項性質、40/40 項性質的變異驗證與 12/12 組交錯通過，findings 0、errors 0。

- `SchedulerDag` 新增 `unknown` 步驟與 `NoDispatchWithUnknown`。
- `GateLifecycle` 新增停止後不修復、延後修復時接手、結果不明保留寫鎖，以及 `NoRepairAfterStop`、`UnknownKeepsLock`。
- `Delivery` 將送出與確認分開，新增佇列遭清空、排隊時離開 Pi、逾時後才確認，以及 `DroppedResultIsAnnounced`。
- 分別移除停止、unknown 與丟棄提示的保護後，`NoRepairAfterStop`、`NoDispatchWithUnknown`、`DroppedResultIsAnnounced` 均產生反例。
- 假 Orca 的修復回應改為 `follow_up`，假 Pi 改由 `message_end` 確認送達。

未執行真實 Pi 按 Esc 與真實 Orca 接手。

## Gate 重試與修復後關窗 0f033a89e3ff762e7c7c316336a5683c7dffbf67

Windows 工作區執行 `npm test` 通過 390/390。`node .pi/skills/verify-orca-workflow/verify.mjs --proof` 耗時 167.3 秒，exit 0，8 個模型、40/40 項性質、40/40 項性質的變異驗證與 12/12 組交錯通過，findings 0、errors 0。V05.4 增加 1 個重試變異，V04.6 增加 3 個所有權轉移變異，總表按性質 ID 去重。

Windows 實機工作流 `20261221t154138682z-0000-6972af9c854c` 同時驗證兩個舊反例。

- `repairprobe` 在同一個終端由 `ctx_5186138d303a` 轉交 `ctx_08d44bfa2d0c`。第二次 gate 通過，協調器自動釋放現任持有者。
- `retryprobe` 首次 gate 刻意逾時，v1 為 failed，保留 1 個失敗終端。核對所有權、無人工保留及已完成證據後，手動正常釋放 `ctx_0beac3e683d8`，再要求重試。接管後使用 `fresh_task` 從 `task_9b408e39be6a` 改派 `task_a36d4eb92490`，第二次 gate 通過，協調器自動釋放 `ctx_3390bfb57dfc`。
- v2 為 succeeded，`pendingCleanup` 為空。兩個成功的第二次派工均由 `worker-show` 確認 released，工作區終端清單已無這次測試的終端。此測試未驗證自動釋放失敗終端。

## 形式驗證修復 a88ea38bd56e2e12603a437610cfd7d25d053d94

Windows 本機完整驗證通過。`npm test` 通過 380/380。`node .pi/skills/verify-orca-workflow/verify.mjs --proof` 耗時 160.9 秒，exit 0，狀態 `passed`。8 個 TLC 模型均 exit 0，性質 40/40，變異 40/40，交錯 12/12，findings 0，errors 0。

OrcaWorkflow `20261221t135715078z-0000-fd0f910883e2` 五步皆通過。兩個終端由 coordinator 釋放，三個終端身分變更且已不在清單，仍列入 pendingCleanup。這次派工由修復前的工作區版本啟動。

本輪基準為 11 項 finding。原始紀錄與反例保留於下方。Windows 逾時改用隔離程序模擬主程序先結束、taskkill 延後完成，舊實作回傳 early，修復後回傳 awaited。V01.1 仍嘗試無權杖寫入，只接受明確的 OWNERSHIP_MISMATCH 拒絕。V01.2 的變異模擬暫停狀態遭忽略，涵蓋主迴圈與同批派工的兩層保護。

## AGY 成功清理驗收 ddbcc4be4cb660b4c94d326ba50f1c823efcff0d

完整 `verify.mjs --proof` 耗時 162.5 秒，exit 0，`passed_with_findings`。8 個模型通過、40 項性質執行、40/40 個標準變異被抓到，另通過成功清理專項變異。交錯案例 11 通過、1 項既有觀察、0 失敗，合計 11 項待判讀。

Windows，Orca 1.4.316，AGY 1.6.1。修復派工 ctx_a980600a28d7，返工 ctx_cb6cb15dc6dc。五輪真實 gated write 的自動釋放數依序為 0、0、4、5、5。最後一輪 20261221t130357645z-0000-890c276ba74e 的 events.jsonl 第 29–33 行各有一筆 worker_released，第 34 行 succeeded 且 pendingCleanup 為空。5 個 worker-show 全為 released，terminal list 已找不到原視窗。npm test 通過 348/348。

V04.6 增加已接受且已解鎖的派工。settled_live 指任務已完成、能力已撤銷、身分和所有權相符、無等待操作的自動保留終端。原失敗清理變異仍保留，額外在隔離副本關閉成功清理能力，要求五個終端的回歸測試抓到錯誤。

## P0 修復後的基準 d0f8f03dd5065b2de0884596f22f03eafe264f89

`npm test` 通過 338/338。`verify.mjs`（57.9 秒）與 `verify.mjs --proof`（107.6 秒）皆 exit 0，狀態為 `passed_with_findings`。8 個 TLC 模型全數通過。Recovery 產生 5,750 個狀態，其中 3,237 個相異，深度 33。40 項性質均已執行，40 個隔離變異均被抓到。12 項交錯中 11 項通過，另 1 項為 pause 生效前派工的觀察。合計仍有 12 筆其他紀錄。

V07.2 現在必須通過完整 Recovery 設定。原本的跨模型測試替身缺少 inbox，可能在重播前就失敗。已補上回應，並要求步驟 accepted、工作流 succeeded。

## 修復前的歷史紀錄

- **同步基準 commit**：`85450967f69d541e2d5ab6131437a2fc8abd59e3`
- **工作樹狀態**：`HEAD = 85450967f69d541e2d5ab6131437a2fc8abd59e3`；僅新增 `.pi/`，**16 個覆蓋生產檔案零漂移、零未提交變更**，未修改產品程式碼、未執行 Git 寫入、未存取網路、未安裝套件、未派送真實 worker。
- **整體狀態** `passed_with_findings`。兩種模式皆 exit `0`，代表驗證程序完成。V07.2 仍有反例。
- **複驗修正** 初版 Recovery 與 Delivery 執行器使用了會停用死結檢查的 `-deadlock`。移除後以 TLC 2.19 預設死結檢查重跑。

## 1. 工具版本與執行摘要

| 工具 | 實測版本 / 路徑 |
| --- | --- |
| Node.js | `v24.19.0` |
| Java | `openjdk version "17.0.20" 2026-07-21`（Temurin 17） |
| TLC | `TLC - provides model checking and simulation of TLA+ specifications - Version 2.19 of 08 August 2024` |
| `tla2tools.jar` | `~/.pi/tmp/tla-v1.7.4/tla2tools.jar`（可透過 `TLA2TOOLS_JAR` 覆寫） |

| 模式 | 命令（Repo 根目錄） | Exit Code | 狀態 | 耗時 |
| --- | --- | :---: | --- | ---: |
| 基線模式 | `node .pi/skills/verify-orca-workflow/verify.mjs` | `0` | `passed_with_findings` | `59.1s` |
| 證明模式 | `node .pi/skills/verify-orca-workflow/verify.mjs --proof` | `0` | `passed_with_findings` | `109.6s` |

## 2. 完整性、Skill 探索與同步稽核

- **`skillIntegrity`**：`ok: true`、`frontmatterOk: true`（`name: verify-orca-workflow` + 含觸發條件之 `description`）、`modelsFound: 8`、`pairsCovered: 28`（`errors: []`）。
- **探索方式**：採專案層級標準路徑 `.pi/skills/verify-orca-workflow/SKILL.md`，**未修改任何使用者設定或 `package.json`**。
- **`syncStatus`**：`ok: true`、`coveredFileCount: 16`、`driftedFiles: []`、`uncommittedFiles: []`。
- **性質計數（`propertyCounts`）**：`V01: 5`、`V02: 5`、`V03: 6`、`V04: 6`、`V05: 6`、`V06: 5`、`V07: 4`、`V08: 3` → **`total: 40`**（無遺漏、無重複、無多餘）。
- **突變證明（`--proof`）**：**`40 / 40`** 全部捕捉，`falsePositives: []`（無 `SyntaxError`、`ERR_MODULE_NOT_FOUND`、`ERR_INVALID_MODULE`、`ReferenceError` 或 `Cannot find module` 假陽性），各子套件均完成突變後基線複驗。

## 3. 8 個真實 TLA+ 模型檢查統計（含動態 `RecoveryCore`）

| Suite | 模型 | 產生狀態 / 相異狀態 | 深度（基線 / proof） | Exit Code | 結果 |
| --- | --- | ---: | :---: | :---: | --- |
| `lifecycle-scheduler` | `LifecycleControl.tla` | `735,915 / 307,649` | `32 / 32` | `0` | `ok`（0 死結） |
| `lifecycle-scheduler` | `SchedulerDag.tla` | `13,786 / 3,016` | `25 / 24` | `0` | `ok`（0 死結） |
| `lock-worker` | `V03WriteLock` | `947 / 436` | `15 / 15` | `0` | `ok`（0 死結） |
| `lock-worker` | `V04WindowLifecycle` | `4,742 / 2,232` | `6 / 6` | `0` | `ok`（0 死結） |
| `gate-control` | `GateLifecycle` | `915 / 456` | `18 / 18` | `0` | `ok`（0 死結） |
| `gate-control` | `ControlRace` | `696 / 476` | `6 / 6` | `0` | `ok`（0 死結） |
| `recovery-delivery` | `Recovery`（`Recovery.cfg`） | `706 / 465` | `11 / 11` | `12` | 已知基線反例：`V07_2_ReplayConsistent` |
| `recovery-delivery` | `RecoveryCore`（排除 `V07_2`，保留死結檢查） | `6,744 / 3,817` | `34 / 35` | `0` | `ok`（0 死結） |
| `recovery-delivery` | `Delivery` | `6,038 / 1,822` | `20 / 20` | `0` | `ok`（0 死結） |

> `SchedulerDag.tla` 與 `RecoveryCore` 深度隨多執行緒 BFS 探索排程在 `24/25` 與 `34/35` 之間浮動，產生與相異狀態數完全一致且無錯誤、無死結。

## 4. 12 項跨群組交錯實測結果（`interactions.mjs`）

`10 passed`、`2 findings`、`0 failed`（總計 `12 / 12`）：

- **`passed`（10 項）**：`stop-done`、`ready-lock-loss`、`retained-next-writer`、`takeover-reclaim`、`release-repair`、`stale-message-retry`、`gate-failure-manual-retry`、`control-effect-crash-before-receipt`、`settlement-recovery-delivery`、`stop-delivery`。
- **`finding`（2 項，基線真實問題重現）**：
  - `pause-dispatch` → 重現 `F-V01.2-PAUSE-DISPATCH-RACE`（`paused` 後 0 次派發，但同批 `p2` 先於 `paused` 生效前派發）。
  - `gate-pass-crash-before-accepted` → 重現 `FINDING-GATE-PASSED-SWALLOWS-MESSAGE`（高風險，接管後卡在 `running` 並誤結算為 `unknown`）。

## 5. 基線證據（14 筆，合併後 13 項待判讀）

驗證器以 ID 和性質編號去重。表中前兩筆分別是同一個 V07.2 問題的 TLC 反例與 JS 重現。其餘紀錄含時序觀察與介面假設，例如 `paused` 生效前派工並未違反生效後禁止派工的性質。請依可達路徑及契約判讀，勿將筆數當成已確認的缺陷數。

> 以下皆為未修改產品程式碼之真實基線發現，**非驗證器錯誤**；完整最短反例與危害分析見各子群組報告。

| Finding ID | 關聯性質 | 嚴重度 | 來源 | 摘要 |
| --- | --- | :---: | --- | --- |
| `FINDING-TLC-V07-2-GATE-PASSED` | `V07.2` | `high` | `recovery-delivery` | TLC 11 步最短反例確認 `gate_passed` 後 `step_accepted` 前當機接管違反 `V07_2_ReplayConsistent` |
| `FINDING-GATE-PASSED-SWALLOWS-MESSAGE` | `V07.2` | `high` | `recovery-delivery` + `interactions` | `src/coordinator/run.js:2196,2768,2949`：`gate_passed` 帶 `messageId` 導致接管重播吞掉 `worker_done`，誤結算為 `unknown` |
| `FINDING-V03.3-PRIMITIVE-OWNER` | `V03.3` | `medium` | `lock-worker` | `src/store/write-lock.js` 原語層 `release()` 忽略 `owner` 欄位（協調器層已以 ownership 防護） |
| `FINDING-V03.5-PRIMITIVE-FENCE` | `V03.5` | `medium` | `lock-worker` | `src/store/write-lock.js` 原語層 `release()` 忽略 `attempt`/`dispatchId`/`key` 圍欄 |
| `FINDING-V04.4-FOLLOWUP-KEPT-OPEN` | `V04.4` | `medium` | `lock-worker` | `src/coordinator/run.js:457` `isWorkflowRetainedDispatch` 未沿 `follow_up` 的 `previousDispatchId` 繼承 `window_kept_open` |
| `FINDING-01` | `V05.6` | `medium` | `gate-control` | `ETIMEDOUT` 未列於 `isNonRepairableGateError()`，逾時會觸發非必要 AGY 自動修復 |
| `FINDING-02` | `V05.1` | `medium` | `gate-control` | `copilot` + `review` + `gate` 步驟可經人工 `accept` 在未執行 gate 下通過 |
| `FINDING-UNKNOWN-TAKEOVER-NEW-VERSION` | `V07.4` | `medium` | `recovery-delivery` | 已定案 non-stop `unknown` 被重複 takeover 時會產生內容相同的 `result-2.json`（`result-1.json` 仍不可變） |
| `F-V01.2-PAUSE-DISPATCH-RACE` | `V01.2` | `warning` | `lifecycle-scheduler` + `interactions` | `pause` 請求於 `p1` `worker-start` 期間入列，同批 `p2` 仍在 `paused` 事件寫入前派發（`paused` 後為 0） |
| `F-V01.1-NO-STORE-FENCING` | `V01.1` | `low` | `lifecycle-scheduler` | `store.appendEvent`/`writeSnapshot`/`writeResult` 不驗證 ownership generation token，仰賴 fail-stop |
| `FINDING-03` | `V06.1` | `low` | `gate-control` | 同批 `control-requests.jsonl` 重複 `pause` `requestId` 產生 2 筆 `paused` 事件（收據仍去重為 1） |
| `FINDING-04` | `V05.4` | `low` | `gate-control` | `handleRetry` 與 `step_retried` 未清除舊 `st.gate` 中繼資料 |
| `FINDING-05` | `V06.3` | `low` | `gate-control` | 繞過 `submitControl` 直接寫入缺少 `params.messageId` 的 `reply` 會命中新問題 |
| `FINDING-06` | `V05.6` | `low` | `gate-control` | Windows 逾時 `taskkill` 呼叫 `unref()` 後立即結束 `runGate`（不造成假成功） |

## 6. 限制與未執行項目

- **未執行項目**：真實 Orca runtime 端對端派工、OS 斷電／`fsync` 重排、符號連結競態、跨行程同 `sessionId` 通知 TOCTOU、以及 `V01×V02×V07` / `V01×V04×V05×V06` 等單一高階組合劇本（詳見 [interactions.md](interactions.md)）。
- **複驗結果** 移除 `-deadlock` 後，基線耗時 58.8 秒，`--proof` 耗時 110.1 秒。兩者皆回報 `passed_with_findings`。40 個變異全部被捕捉，Recovery 仍回報 `V07_2_ReplayConsistent`（exit 12），其餘 8 次 TLC 執行均 exit 0。Pi 的 `loadSkills` 從專案根目錄找到此技能，未回報此技能的載入錯誤。
- **未修改產品程式碼**。修復後請依 [SKILL.md](./SKILL.md) 同步更新流程審查差異，重跑基線與 `verify.mjs --proof`。
