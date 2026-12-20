# Windows 驗收修復計畫審查

## Round 1

Verdict: revise

- [R1-HIGH] `src/coordinator/run.js:873-881` 在 stop 未證明時仍對 `awaiting_acceptance` 呼叫 `cancelStep`。這直接違反需求的「只有 ended 或 stopProven 才能 cancelStep」。修正 U2 明確移除這條取消路徑，並測試該狀態仍為 `unknown`、含 `pendingCleanup`。
- [R1-HIGH] U2 的 done-when 執行 `test/coordinator-dag.test.js`，但 ownership 明確禁止修改該檔，且計畫只允許 coordinator-run 測試更新。若既有深比對因新錯誤原因失敗，計畫只能回報 needs，無法達成自身 gate。把必要的 DAG 回歸測試納入 U2 ownership，或從 focused gate 移出並由 parent 明確負責修復。
- [R1-HIGH] `src/orca/client.js:347-358` 的 `values()` 會把所有子紀錄的 raw `terminal` 放入 `agree()`，因此 plain-object terminal 會先被判 invalid，尚未到達計畫要求的 `.handle` 正規化。U1 brief 必須指定先正規化 handle 型來源，再做一致性比對，並涵蓋無 handle 物件不構成衝突。
- [R1-MEDIUM] `src/coordinator/window.js:148-158` 目前吞掉 worker-show 例外。U2 雖要求保留 `error`，但未指定第二次取證失敗時如何合併 proof error、workerStop error 與 receipt reasons。固定可觀察的 reasons 契約，並測試兩種錯誤同時存在的情況。
- [R1-MEDIUM] `src/coordinator/takeover.js:269-274` 的修正條件需驗證 owner generation 已被新 coordinator 取代，且 terminal 精確等於本次建立的 handle。測試應同時斷言未覆寫 owner.json，並覆蓋 owner 已消失或 terminal 不同時仍輸出警告。
- [R1-MEDIUM] `test/coordinator-dag.test.js:1263-1353` 現有多 dispatch stop gate 只證明整體 unknown 與 pending cleanup，沒有驗證每個未證明 step 的狀態安全。新增 per-step 斷言，避免 R1 修復只通過 aggregate result。
- [R1-MEDIUM] contract 的 parser → stop → inspect --release 跨模組契約分散在三個 focused gate，沒有單一 gate 驗證真實形狀解析後可被 stop proof 與 release 共用。新增 parent-only 串接檢查，或在 U1/U2 fixture 中明確共用同一份 immutable fixture。correctness 在本計畫與需求中沒有可核對的定義或測試對應，請補上名稱、邊界與 gate。
- [R1-LOW] U2 預估約 +12/-2 行，但還包含第二次 worker-show、錯誤原因合併與三組回歸， sizing 偏小。把預估改為依狀態分支計算，並保留只重試一次、不得輪詢的限制。

Evidence: baseline focused gates all passed, U1 36/36, U2 34/34, U3 77/77. No source or test files were modified. `docs/acceptance/windows-p01-p11-ticket.md` remains modified and must stay outside all worker ownership. Existing plan dependency U1 → U2 is sound, U1/U3 parallelism is safe, and the real-output fallback risk is documented.

Required before dispatch: apply the seven fixes above, then rerun the three focused commands, `npm test`, `git diff --check`, and inspect the actual diff. Linux P01–P11 and real Windows P03/P05/P07/P09 remain unverified.

### Planner response (Revision 2)

- R1-HIGH (awaiting_acceptance cancel): fixed: plan §1 R1 row, §2 C3 point 1, §4 U2 sizing row 1 and work 3 (fifth scenario), work 5.
- R1-HIGH (DAG gate ownership): fixed: §4 U2 owned files now include `test/coordinator-dag.test.js` limited to stop tests 1225-1260, 1263-1360, 1686; §5 step 4 checks the range.
- R1-HIGH (normalize before agree): fixed: §2 C1 point 1 (normalize every `terminal` source before `agree()`, handle-less object does not conflict, other non-strings reject); §4 U1 work 3-4.
- R1-MEDIUM (merged stop-error reasons): fixed: §2 C3 points 2-6 (fixed order proof1/stop/proof2, exact-string dedupe, step and workflow reasons, receipt unchanged); §4 U2 work 3 third scenario.
- R1-MEDIUM (takeover generation/terminal tests): fixed: §4 U3 work 2 (four conditions), work 3 (race reproduction), work 4 (owner.json byte-equality, owner gone, different terminal, no-race).
- R1-MEDIUM (per-step DAG assertions): fixed: §4 U2 work 4.
- R1-MEDIUM (cross-module fixture contract): fixed: §2 C2 (name, boundary, consumers, immutable hash gate) and §5 steps 1-3 (hash check plus parent chain gate). The undefined name in this issue has no definition in the requirements or plan; C2 is now the single named contract for it.
- R1-LOW (U2 sizing): fixed. §4 U2 now has branch-based sizing and explicit one-stop/at-most-two-show limits.

## Round 2

Verdict: revise

- [R2-1 HIGH] R1 stop-safety issue fixed. Section §2 C3.1 and U2 work 3/5 now preserve `awaiting_acceptance`, write lock, `unknown`, and `pendingCleanup` when unproven. Evidence `src/coordinator/run.js:852-881` still has the old unsafe branch until implementation, so the brief must keep the deletion as an acceptance assertion.
- [R2-2 FIXED] R1 DAG ownership issue fixed. U2 explicitly owns only stop ranges in `test/coordinator-dag.test.js`, and §5.4 checks the fence. No further change.
- [R2-3 FIXED] R1 parser normalization issue fixed. C1 requires normalization before `agree()` and rejects non-object non-strings. U1 cases cover handled objects, handle-less objects, mismatched handles, and numbers.
- [R2-4 FIXED] R1 reasons issue fixed. C3.2-.6 gives proof1/stop/proof2 order, exact-string dedupe, step/workflow aggregation, and stable receipt text. U2 must assert returned unproven worker-stop output does not silently lose any exposed error field.
- [R2-5 FIXED] R1 takeover safety coverage fixed. U3 lists generation, terminal, missing-owner, different-terminal, no-race, and byte-preservation assertions without changing `store.js`.
- [R2-6 FIXED] R1 per-step DAG coverage fixed. U2 work 4 now checks cancelled versus still-running steps, windows, reasons, cleanup set, and call count.
- [R2-7 MEDIUM] R1 cross-module issue is only partially fixed. C2 and §5.1-.3 define and hash `contract`, but planner response and Revision 2 still leave `correctness` undefined with no section, owner, or gate. Add its exact contract and acceptance check, or explicitly record it as out of scope with a justified rebuttal.
- [R2-8 FIXED] R1 sizing issue fixed by the §4 U2 table and 210-line estimate. The larger unit remains coherent because all changes stay in the stop state machine and its focused tests.
- [R2-9 HIGH] U3 work 3 remains timing-dependent. It relies on `setImmediate` polling while a spawned fake terminal process races the launcher, and §6 only says to report needs if Windows is unstable. That cannot establish a deterministic done-when gate. Add a file barrier or spawned coordinator script that takes over and signals readiness before fake `terminal create` returns, then assert the exact race deterministically.
- [R2-10 MEDIUM] C2 helper contract is underspecified for the existing parser/window predicates. `src/coordinator/window.js:56-85` requires coherent liveness, terminalState, observation, and ownership fields, while C2 only says “replace all identity fields” and “set live/ended fields.” Enumerate the fields and expected live/ended values in the helper contract so U1 and U2 cannot create self-invalid fixtures.

Coverage: all eight source/test paths used for this review had `no_recorded_issue` with metadata match under best-effort index coverage. Existing focused tests were not rerun in Round 2. Before dispatch, resolve R2-7 and R2-9, then run the three unit gates, the C2 hash gate, the parent串接 gate, `npm test`, `git diff --check`, and inspect the actual diff.

### Parent-applied (no re-review)
- R2-7: fixed in plan §2 C2 and §5 by defining `correctness` as an undefined placeholder with no project source, requirement, owner, or gate, and explicitly placing it out of scope. The actual cross-module contract is C2, with its own owner and hash/chain gates.
- R2-9: fixed in plan §4 U3 work 3 by replacing `setImmediate` polling and timing windows with a barrier file that gates fake terminal creation, followed by explicit ownership-generation and terminal assertions.
- R2-10: fixed in plan §2 C2 by enumerating the live and ended fields required by `src/coordinator/window.js:56-85`.

Parent decision: the plan is dispatchable. Round 2's remaining R2-1 and R2-4 items are implementation acceptance assertions already present in U2's scope. The acceptance ticket remains outside all worker ownership.
