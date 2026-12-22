---
name: orca-workflow
description: Submit and manage local multi-step or single-step agent workflows via orca-workflow (OrcaAgent, OrcaWorkflow, /orca-workflow, or CLI). Use when the user explicitly requests running work with antigravity or copilot through orca-workflow; do not trigger on negations, feature questions, documentation quotes, or requests for ordinary orchestration or Pi subagents.
---

# orca-workflow

Use `orca-workflow` to delegate explicit, self-contained tasks to local CLI workers managed by a dedicated Node.js coordinator and Orca Run. Only the user's explicit instruction or an approved plan selects an agent. Never substitute another agent silently when one is missing or lacks capability, and keep ordinary `orchestration` and Pi subagent routes unchanged when requested.

## When to use OrcaWorkflow vs OrcaAgent

- **`OrcaAgent`**: One standalone read-only step with automatic `report` acceptance. Parameters: `{ agent, task, workspace? }`.
- **`OrcaWorkflow`**: Multi-step DAG plans, parallel investigation, dependencies, write steps, or human `review` gates. Parameters: `{ plan, workspace? }`.
- Both tools validate through `submitWorkflow`, return immediately with a `workflowId`, and leave intermediate worker messages in the workflow's own Orca Run.
- **Do not poll.** The final aggregated result arrives later as a follow-up message in the submitting session (deduplicated by `workflowId` and result version).

## Writing a plan (version 1)

Pass a JSON object matching SPEC 4.1. Unknown fields are rejected.

```json
{
  "version": 1,
  "maxParallel": 2,
  "steps": [
    {
      "id": "config",
      "agent": "antigravity",
      "task": "Read-only investigation of configuration loading order. Cite files and line numbers.",
      "access": "read",
      "accept": "report"
    },
    {
      "id": "tests",
      "agent": "antigravity",
      "task": "Read-only investigation of configuration tests. List test files and names.",
      "access": "read",
      "accept": "report"
    },
    {
      "id": "summary",
      "agent": "antigravity",
      "dependsOn": ["config", "tests"],
      "task": "Combine both accepted reports and list missing test coverage with citations.",
      "access": "read",
      "accept": "review"
    }
  ]
}
```

### Field rules

- `version`: Must be `1`.
- `maxParallel`: Optional positive integer (defaults to `1`). Effective concurrency is capped by the environment limit.
- `steps`: Non-empty array of step objects.
  - `id`: Unique non-empty string within the workflow, ignoring letter case. It must be a valid Windows file name: no path separators, control characters or `<>:"|?*`, no trailing dot or space, and no reserved device name such as `con`.
  - `agent`: `"antigravity"` or `"copilot"` (`copilot` is experimental until verified in an approved environment).
  - `task`: Non-empty self-contained instructions. Workers do not see the parent prompt or skills.
  - `dependsOn`: Optional array of prerequisite step IDs (defaults to `[]`). Self-dependencies, missing IDs, and cycles are rejected. Downstream inputs are assembled in `dependsOn` order only after every dependency is accepted.
  - `access`: `"read"` or `"write"`.
  - `paths`: Required non-empty array of workspace-relative paths when `access` is `"write"`. Wildcards, absolute paths, parent escapes, and symlink escapes are rejected. Declarations do not create a filesystem sandbox; conflicting writes are serialized.
  - `accept`: `"report"` or `"review"`.
    - `report`: Passes automatically when Orca confirms success, source matches, `summary` and `evidence` are non-empty, `blockers` is empty, and all `requiredChecks` pass.
    - `review`: Stops at `awaiting_acceptance` after structural checks pass so a human can inspect evidence/changes and accept or reject with a reason. Generic write steps must use `review`.
    - AGY gated write steps are the exception. A step using `agent: "antigravity"` with a non-empty `gate.command` may use `accept: "report"` or legacy `accept: "review"`. `gate.command` may be a string for a portable command or an object with `windows` and/or `unix` command strings for platform-specific commands. The coordinator selects the command for its host platform and runs it in the workflow workspace after the worker report. A passing gate accepts the step automatically. A failing gate follows bounded repair/resume and retry flow, then settles the workflow as failed when the limit is reached. It does not enter `needs_review` or `awaiting_acceptance`, and it does not require Pi or a human to call `accept` or `reject`.
    - AGY gated write steps still require `paths`, and the gate command is a coordinator check rather than a worker `requiredChecks` entry. Use `unix` for Linux and other POSIX hosts, and `windows` for Windows commands such as `gradlew.bat`.
    - Set `gate.timeoutMs` to a positive integer in milliseconds to override the default timeout of 90 minutes (`5400000` ms).
  - Every non-AGY-gated `write` step must use `"review"`.
  - `requiredChecks`: Optional array of unique non-empty check names that must explicitly pass.

## Accepting, controlling, and recovering

Open the interactive management screen in Pi with `/orca-workflow`. It lists all local workflows from the store (marking workflows submitted by the current session) and preserves history across Pi reloads.

- Keys per view:
  - **List view**: `Up`/`Down` (or `j`/`k`) move, `Enter` opens a workflow, `R` refreshes the list, `Esc` closes the screen without cancelling anything.
  - **Workflow view** (steps in dependency order): `Up`/`Down` (or `j`/`k`) move, `Enter` opens step details, `c` shows recent output, `o` focuses the worker tab (or shows the tab name / saved result if recycled), `p` pauses or resumes, `r` retries a confirmed failed step after showing old failure, affected downstream, and write paths, `s` skips after showing affected downstream, `x` stops after two confirmations naming the scope, `Esc` goes back to the list view.
  - **Details view**: `Up`/`Down` (or `j`/`k`) scroll, `a` accepts, `e` rejects (asks for reason), `q` replies (asks for text and sends the shown `question.messageId`), `r` retries (when available), `s` skips (when available), `c` shows recent output, `o` focuses the worker tab, `Esc` goes back to the workflow view.
  - **Output view**: `Up`/`Down` (or `j`/`k`) scroll, `r` refreshes output, `o` focuses the worker tab, `Esc` goes back.
  - **Focus view**: `Up`/`Down` (or `j`/`k`) scroll, `Esc` goes back.
  - **Confirm view**: `y` confirms, `n`/`Esc` cancels.
  - **Input view**: `Enter` submits, `Backspace` deletes, `Esc` cancels.
- Only actions currently permitted by `availableActions` are offered, and every control call passes the attempt shown on screen as `expectedAttempt`.
- If the coordinator exits while a workflow is running or paused, press `p` and confirm takeover with `y`. Orca checks the previous owner and terminal before starting a replacement. A refused takeover sends no resume request.
- The screen rechecks the selected failed worker in the background. `r` becomes available when Orca confirms the worker ended. A settled retry starts a replacement coordinator.
- For a native prompt marked `WAITING`, press `o` and answer in the worker tab. `q` only replies to a workflow question. When copying an `inspect` reply command, keep its `--message-id` and `--attempt` unchanged.
- Control status transitions from `request sent` to `applied` or `rejected: <reason>` once the coordinator writes a receipt.
- If a Pi session reloads, switches, or a delivery receipt is unconfirmed, results are preserved in the store and are never silently re-injected into another conversation; retrieve them explicitly with the CLI.

## CLI fallback commands

Resolve `<bin>` to the installed `orca-workflow` binary path (either `orca-workflow` on `PATH` or `node "<package-root>/bin/orca-workflow.js"`):

```text
<bin> doctor --json
<bin> run <plan-file.json> --json
<bin> list --json
<bin> status <workflowId> --json
<bin> result <workflowId> --json
<bin> inspect <workflowId> <stepId> --json
<bin> inspect <workflowId> <stepId> --accept --attempt <n> --yes --json
<bin> inspect <workflowId> <stepId> --reject "<reason>" --attempt <n> --yes --json
<bin> inspect <workflowId> <stepId> --reply "<text>" --message-id <messageId> --attempt <n> --yes --json
<bin> inspect <workflowId> <stepId> --keep-open --yes --json
<bin> inspect <workflowId> <stepId> --release --yes --json
<bin> pause <workflowId> --yes --json
<bin> resume <workflowId> --yes --json
<bin> retry <workflowId> <stepId> --attempt <n> --yes --json
<bin> skip <workflowId> <stepId> --attempt <n> --yes --json
<bin> stop <workflowId> --yes --json
```

All CLI commands support `--json`, emit structured JSON on stdout, write diagnostics to stderr, and never auto-confirm interactive actions. Reading `result` never consumes or deletes it.
