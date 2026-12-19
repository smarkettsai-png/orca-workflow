import path from 'node:path';
import { validateReport } from '../accept/index.js';
import { OrcaError, createOrcaClient } from '../orca/client.js';
import { resolveOrcaArgv } from '../orca/command.js';
import { buildWorkSpec } from '../scheduler/index.js';
import { resolveHome } from '../state/home.js';
import { createStore } from '../store/index.js';
import { ensureDir, writeFileAtomic } from '../store/files.js';

const MAX_CONSECUTIVE_CHECK_ERRORS = 3;
const FENCED_JSON_PATTERN = /```json[ \t]*\r?\n([\s\S]*?)```/gi;
const CLOSED_TERMINAL_ACTION = 'closed_agent_terminal';

function normalizeHandle(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function parseReport(body) {
  if (typeof body !== 'string') {
    return null;
  }
  const trimmed = body.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const matches = [...body.matchAll(FENCED_JSON_PATTERN)];
    if (matches.length === 0) {
      return null;
    }
    const lastBlock = matches[matches.length - 1][1].trim();
    try {
      return JSON.parse(lastBlock);
    } catch {
      return null;
    }
  }
}

function buildPendingCleanup(dispatchId, hint) {
  return [{ dispatchId, hint }];
}

export async function runCoordinator({
  workflowId,
  home,
  env = process.env,
  checkTimeoutMs = 5000,
} = {}) {
  const resolvedHome = path.resolve(home ?? resolveHome(env));
  const store = createStore(resolvedHome);
  const handle = normalizeHandle(env?.ORCA_TERMINAL_HANDLE);
  const owner = `coordinator:${process.pid}@${handle ?? 'missing'}`;
  const token = store.acquireOwnership(workflowId, { owner });

  try {
    const plan = store.readPlan(workflowId);
    if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
      throw new Error(`Workflow "${workflowId}" has no valid plan.`);
    }
    const source = store.readSource(workflowId);
    const step = plan.steps[0];

    let runId = null;
    let attempt = 0;
    let dispatchId = null;
    let taskId = null;
    let stepStatus = 'pending';
    let stepReason = null;
    let workflowStatus = 'starting';
    const seenMessageIds = new Set();
    const handledRequestIds = new Set();
    let consecutiveCheckErrors = 0;

    const existingReceipts = store.readControlReceipts(workflowId).receipts;
    for (const receipt of existingReceipts) {
      if (typeof receipt.requestId === 'string') {
        handledRequestIds.add(receipt.requestId);
      }
    }

    function readUnhandledRequests() {
      const { requests } = store.readControlRequests(workflowId);
      return requests.filter(
        (req) => typeof req.requestId === 'string' && !handledRequestIds.has(req.requestId),
      );
    }

    function snapshotFor(status) {
      return {
        status,
        runId,
        coordinatorTerminal: handle,
        steps: {
          [step.id]: {
            status: stepStatus,
            attempt,
            dispatchId,
            taskId,
            reason: stepReason,
          },
        },
      };
    }

    function settle({
      status,
      verdict = null,
      stepReasons = [],
      summary = null,
      evidence = [],
      reasons = [],
      pendingCleanup = [],
    }) {
      workflowStatus = status;
      const result = store.writeResult(workflowId, {
        status,
        steps: {
          [step.id]: {
            status: stepStatus,
            attempt,
            dispatchId,
            taskId,
            verdict,
            reasons: stepReasons,
            summary,
            evidence,
          },
        },
        reasons,
        pendingCleanup,
        deliveries: [],
      });

      const settledEvent = {
        type: 'settled',
        stepId: step.id,
        attempt,
        payload: {
          status,
          reasons,
          pendingCleanup,
        },
      };
      if (runId !== null) {
        settledEvent.runId = runId;
      }
      if (taskId !== null) {
        settledEvent.taskId = taskId;
      }
      if (dispatchId !== null) {
        settledEvent.dispatchId = dispatchId;
      }
      store.appendEvent(workflowId, settledEvent);
      store.writeSnapshot(workflowId, snapshotFor(status));
      return { workflowId, status, runId, result };
    }

    function answerUnsupported(req) {
      handledRequestIds.add(req.requestId);
      store.appendControlReceipt(workflowId, {
        requestId: req.requestId,
        action: req.action,
        outcome: 'rejected',
        reason: `Unsupported action "${req.action}".`,
      });
    }

    function cancelQueuedStops(pendingRequests, reason) {
      let stopped = false;
      for (const req of pendingRequests) {
        if (req.action === 'stop') {
          handledRequestIds.add(req.requestId);
          store.appendControlReceipt(workflowId, {
            requestId: req.requestId,
            action: req.action,
            outcome: 'applied',
            reason: null,
          });
          stopped = true;
        } else {
          answerUnsupported(req);
        }
      }
      if (stopped) {
        stepStatus = 'cancelled';
        stepReason = reason;
        return settle({
          status: 'cancelled',
          reasons: [reason],
        });
      }
      return null;
    }

    if (!handle) {
      stepStatus = 'failed';
      stepReason = 'Coordinator terminal handle (ORCA_TERMINAL_HANDLE) is missing.';
      return settle({
        status: 'failed',
        stepReasons: [stepReason],
        reasons: [stepReason],
      });
    }

    if (source?.submitterTerminal && handle === source.submitterTerminal) {
      stepStatus = 'failed';
      stepReason = 'Coordinator terminal handle matches submitter terminal handle.';
      return settle({
        status: 'failed',
        stepReasons: [stepReason],
        reasons: [stepReason],
      });
    }

    const preBindCancel = cancelQueuedStops(readUnhandledRequests(), 'Stopped before run binding.');
    if (preBindCancel !== null) {
      return preBindCancel;
    }

    let orca;
    try {
      const argv = resolveOrcaArgv(env);
      orca = createOrcaClient({ argv, cwd: source?.workspaceRoot, env });
    } catch (error) {
      stepStatus = 'failed';
      stepReason = error.message;
      return settle({
        status: 'failed',
        stepReasons: [stepReason],
        reasons: [stepReason],
      });
    }

    let createdRun;
    try {
      createdRun = await orca.runCreate({ objective: `orca-workflow ${workflowId}` });
    } catch (error) {
      stepStatus = 'failed';
      stepReason = error.message;
      return settle({
        status: 'failed',
        stepReasons: [stepReason],
        reasons: [stepReason],
      });
    }
    runId = createdRun.runId;

    let currentRun;
    try {
      currentRun = await orca.runCurrent();
    } catch (error) {
      stepStatus = 'failed';
      stepReason = error.message;
      return settle({
        status: 'failed',
        stepReasons: [stepReason],
        reasons: [stepReason],
      });
    }

    if (currentRun.runId !== runId) {
      const mismatch = `binding mismatch: expected ${runId}, got ${currentRun.runId}`;
      stepStatus = 'failed';
      stepReason = mismatch;
      return settle({
        status: 'failed',
        stepReasons: [mismatch],
        reasons: [mismatch],
      });
    }

    store.appendEvent(workflowId, {
      type: 'run_bound',
      runId,
      payload: { runId, coordinatorTerminal: handle },
    });
    workflowStatus = 'running';
    store.writeSnapshot(workflowId, snapshotFor(workflowStatus));

    const preDispatchCancel = cancelQueuedStops(
      readUnhandledRequests(),
      'Stopped before worker dispatch.',
    );
    if (preDispatchCancel !== null) {
      return preDispatchCancel;
    }

    attempt = 1;
    const specPath = path.join(resolvedHome, 'specs', workflowId, `${step.id}-${attempt}.md`);
    ensureDir(path.dirname(specPath));
    const specContent = buildWorkSpec(step, [], { workflowId, attempt });
    writeFileAtomic(specPath, specContent);

    const workerName = `${workflowId}-${step.id}`;
    stepStatus = 'dispatching';
    store.appendEvent(workflowId, {
      type: 'dispatch_intent',
      runId,
      stepId: step.id,
      attempt,
      agent: step.agent,
      payload: { specFile: specPath, name: workerName },
    });

    let started;
    try {
      started = await orca.workerStart({
        worktree: 'current',
        agent: step.agent,
        specFile: specPath,
        run: runId,
        name: workerName,
      });
    } catch (error) {
      stepReason = error.message;
      store.appendEvent(workflowId, {
        type: 'dispatch_failed',
        runId,
        stepId: step.id,
        attempt,
        agent: step.agent,
        payload: { message: error.message, code: error.code ?? null },
      });
      return settle({
        status: 'unknown',
        stepReasons: [error.message],
        reasons: [error.message],
        pendingCleanup: buildPendingCleanup(null, 'orca orchestration worker-list --json'),
      });
    }

    dispatchId = started.dispatchId;
    taskId = started.taskId;
    stepStatus = 'running';
    stepReason = null;
    store.appendEvent(workflowId, {
      type: 'dispatched',
      runId,
      stepId: step.id,
      attempt,
      taskId,
      dispatchId,
      agent: started.agent ?? step.agent,
      payload: {
        dispatchId,
        taskId,
        terminal: started.terminal ?? null,
        workspace: started.workspace ?? null,
        agent: started.agent ?? step.agent,
      },
    });
    store.writeSnapshot(workflowId, snapshotFor(workflowStatus));

    while (true) {
      let messages;
      try {
        messages = await orca.check({
          run: runId,
          terminal: handle,
          wait: true,
          timeoutMs: checkTimeoutMs,
        });
        consecutiveCheckErrors = 0;
      } catch (error) {
        if (!(error instanceof OrcaError)) {
          throw error;
        }
        consecutiveCheckErrors += 1;
        store.appendEvent(workflowId, {
          type: 'check_error',
          runId,
          stepId: step.id,
          attempt,
          taskId,
          dispatchId,
          payload: {
            message: error.message,
            code: error.code,
            count: consecutiveCheckErrors,
          },
        });
        if (consecutiveCheckErrors >= MAX_CONSECUTIVE_CHECK_ERRORS) {
          stepReason = error.message;
          return settle({
            status: 'unknown',
            stepReasons: [error.message],
            reasons: [error.message],
            pendingCleanup: buildPendingCleanup(
              dispatchId,
              `orca orchestration worker-show --dispatch ${dispatchId} --json`,
            ),
          });
        }
        messages = [];
      }

      for (const message of messages) {
        if (message?.malformed === true) {
          store.appendEvent(workflowId, {
            type: 'message_ignored',
            runId,
            payload: { reason: 'malformed message', raw: message.raw },
          });
          continue;
        }

        if (seenMessageIds.has(message.id)) {
          continue;
        }
        seenMessageIds.add(message.id);

        const msgDispatchId = message.payload?.dispatchId;
        const msgTaskId = message.payload?.taskId;
        const msgEvent = {
          type: 'message',
          runId,
          messageId: message.id,
          payload: message,
        };
        if (typeof msgTaskId === 'string') {
          msgEvent.taskId = msgTaskId;
        }
        if (typeof msgDispatchId === 'string') {
          msgEvent.dispatchId = msgDispatchId;
        }
        store.appendEvent(workflowId, msgEvent);

        if (msgDispatchId !== dispatchId) {
          const ignoredEvent = {
            type: 'message_ignored',
            runId,
            messageId: message.id,
            payload: {
              reason: 'dispatchId mismatch',
              expectedDispatchId: dispatchId,
              actualDispatchId: msgDispatchId ?? null,
            },
          };
          if (typeof msgDispatchId === 'string') {
            ignoredEvent.dispatchId = msgDispatchId;
          }
          store.appendEvent(workflowId, ignoredEvent);
          continue;
        }

        if (message.type === 'question' || message.type === 'escalation') {
          stepStatus = 'waiting_human';
          workflowStatus = 'waiting';
          store.writeSnapshot(workflowId, snapshotFor(workflowStatus));
          process.stdout.write(
            `Workflow ${workflowId} step ${step.id} is waiting (${message.type}). Open the worker tab for dispatch ${dispatchId}.\n`,
          );
          continue;
        }

        if (message.type === 'worker_done') {
          const receipt = { type: message.type, ...(message.payload ?? {}) };
          const report = parseReport(message.body);
          const validation = validateReport(step, receipt, report, { dispatchId });
          const summary = typeof report?.summary === 'string' ? report.summary : null;
          const evidence = Array.isArray(report?.evidence) ? report.evidence : [];

          if (validation.verdict === 'passed') {
            stepStatus = 'accepted';
            stepReason = null;
            return settle({
              status: 'succeeded',
              verdict: validation.verdict,
              summary,
              evidence,
            });
          }

          stepStatus = 'failed';
          stepReason = validation.reasons.join('; ');
          return settle({
            status: 'failed',
            verdict: validation.verdict,
            stepReasons: validation.reasons,
            summary,
            evidence,
            reasons: validation.reasons,
          });
        }
      }

      const pendingRequests = readUnhandledRequests();
      for (const req of pendingRequests) {
        if (req.action !== 'stop') {
          answerUnsupported(req);
          continue;
        }

        handledRequestIds.add(req.requestId);
        workflowStatus = 'stopping';
        store.writeSnapshot(workflowId, snapshotFor(workflowStatus));

        let stopResult;
        try {
          stopResult = await orca.workerStop({ dispatch: dispatchId });
        } catch (error) {
          stepReason = 'stop not proven';
          store.appendControlReceipt(workflowId, {
            requestId: req.requestId,
            action: req.action,
            outcome: 'applied',
            reason: 'stop not proven',
          });
          return settle({
            status: 'unknown',
            stepReasons: ['stop not proven', error.message],
            reasons: ['stop not proven', error.message],
            pendingCleanup: buildPendingCleanup(
              dispatchId,
              `orca orchestration worker-show --dispatch ${dispatchId} --json`,
            ),
          });
        }

        if (stopResult.processAction === CLOSED_TERMINAL_ACTION) {
          stepStatus = 'cancelled';
          stepReason = 'Stopped by user request.';
          store.appendControlReceipt(workflowId, {
            requestId: req.requestId,
            action: req.action,
            outcome: 'applied',
            reason: null,
          });
          return settle({
            status: 'cancelled',
            reasons: ['Stopped by user request.'],
          });
        }

        stepReason = 'stop not proven';
        store.appendControlReceipt(workflowId, {
          requestId: req.requestId,
          action: req.action,
          outcome: 'applied',
          reason: 'stop not proven',
        });
        return settle({
          status: 'unknown',
          stepReasons: ['stop not proven'],
          reasons: ['stop not proven'],
          pendingCleanup: buildPendingCleanup(
            dispatchId,
            `orca orchestration worker-show --dispatch ${dispatchId} --json`,
          ),
        });
      }
    }
  } finally {
    try {
      store.releaseOwnership(workflowId, token);
    } catch (error) {
      process.stderr.write(
        `Failed to release ownership for "${workflowId}": ${error.message}\n`,
      );
    }
  }
}
