# Windows acceptance repair requirements

## Goal
Repair the code defects exposed by the real Windows P01–P11 acceptance run, then execute focused tests and the full project validation through SubagentWorkflow. Preserve the existing uncommitted acceptance ticket changes.

## Scope
1. Fix stop handling so an accepted stop is only settled as cancelled when worker termination and cleanup are proven. Preserve explicit `unknown` and `pendingCleanup` when proof is unavailable. Add regression coverage for the observed P05/P09 behavior.
2. Fix takeover coordinator ownership-terminal persistence so a successful `resume --yes` does not emit an avoidable `Ownership generation mismatch` after ownership has already been transferred. Preserve ownership safety and stale-owner rejection. Add regression coverage.
3. Fix `worker-show` parsing or release-path handling for real Orca output where the `terminal` field is conflicting or duplicated, while retaining identity and safety checks. Add regression coverage for `inspect --release`.
4. Run focused tests for each repair and full `npm test`, `git diff --check`, and inspect the final diff. Do not push.

## Constraints
- Use the existing architecture and smallest safe changes.
- Do not modify workflow list UI.
- Workers must not perform Git writes or commit.
- Do not overwrite or revert the existing uncommitted `docs/acceptance/windows-p01-p11-ticket.md` changes.
- Keep fake-Orca tests as unit/regression tests only. Real Windows evidence remains documented as evidence, not replaced by tests.
- Linux P01–P11 remains unverified.

## Known evidence
- `src/coordinator/run.js:825-895` handles stop requests. It calls `proveWorkerEnded`, `workerStop`, and returns `unknown` with `pendingCleanup` when proof fails.
- `src/coordinator/window.js:136-158` defines `proveWorkerEnded` and currently catches worker-show errors into an unproven result.
- `src/coordinator/run.js:751-754` defines strict `stopProven`.
- `src/store/store.js:615-649` defines `updateOwnershipTerminal` and rejects generation mismatches.
- `src/coordinator/takeover.js:116-355` starts takeover and calls `updateOwnershipTerminal` at line 271.
- `src/orca/client.js:362-409` parses worker-show and enforces agreeing identity and terminal fields.
- `src/cli/commands/inspect.js:244-294` performs release after worker-show identity and ended checks.
- Existing tests include `test/coordinator-run.test.js`, `test/coordinator-dag.test.js`, `test/coordinator-w5-recovery.test.js`, `test/coordinator-w5-a1-regressions.test.js`, `test/store-w5-recovery.test.js`, `test/cli-control.test.js`, and `test/orca-client.test.js`.

## Completion
The workflow must return focused gates passing for every repair unit, then the parent must run full `npm test`, `git diff --check`, review the actual diff, and report any remaining limitation. No claim of complete Windows or dual-platform Phase 3 acceptance is allowed.
