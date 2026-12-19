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
  - `id`: Unique non-empty string within the workflow, containing no path separators.
  - `agent`: `"antigravity"` or `"copilot"` (`copilot` is experimental until verified in an approved environment).
  - `task`: Non-empty self-contained instructions. Workers do not see the parent prompt or skills.
  - `dependsOn`: Optional array of prerequisite step IDs (defaults to `[]`). Self-dependencies, missing IDs, and cycles are rejected. Downstream inputs are assembled in `dependsOn` order only after every dependency is accepted.
  - `access`: `"read"` or `"write"`.
  - `paths`: Required non-empty array of workspace-relative paths when `access` is `"write"`. Wildcards, absolute paths, parent escapes, and symlink escapes are rejected. Declarations do not create a filesystem sandbox; conflicting writes are serialized.
  - `accept`: `"report"` or `"review"`.
    - `report`: Passes automatically when Orca confirms success, source matches, `summary` and `evidence` are non-empty, `blockers` is empty, and all `requiredChecks` pass.
    - `review`: Stops at `awaiting_acceptance` after structural checks pass so a human can inspect evidence/changes and accept or reject with a reason. Every `"write"` step must use `"review"`.
  - `requiredChecks`: Optional array of unique non-empty check names that must explicitly pass.

## Accepting, controlling, and recovering

Open the interactive management screen in Pi with `/orca-workflow`. It lists all local workflows from the store (marking workflows submitted by the current session) and preserves history across Pi reloads.

- Inside the list view: `Up`/`Down` move, `Enter` opens a workflow, `Esc` closes the screen without cancelling anything.
- Inside a workflow view (steps in dependency order): `Enter` opens step details (spec file, evidence, checks, timeline, and available actions: accept `a`, reject `e` with reason, reply `q` with text), `c` shows recent output, `o` focuses the worker tab (or shows the tab name / saved result if recycled), `p` pauses or resumes, `r` retries a confirmed failed step after showing old failure, affected downstream, and write paths, `s` skips after showing affected downstream, `x` stops after two confirmations naming the scope, `Esc` goes back.
- Only actions currently permitted by `availableActions` are offered, and every control call passes the attempt shown on screen as `expectedAttempt`.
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
<bin> inspect <workflowId> <stepId> --reply "<text>" --attempt <n> --yes --json
<bin> pause <workflowId> --yes --json
<bin> resume <workflowId> --yes --json
<bin> retry <workflowId> <stepId> --attempt <n> --yes --json
<bin> skip <workflowId> <stepId> --attempt <n> --yes --json
<bin> stop <workflowId> --yes --json
```

All CLI commands support `--json`, emit structured JSON on stdout, write diagnostics to stderr, and never auto-confirm interactive actions. Reading `result` never consumes or deletes it.
