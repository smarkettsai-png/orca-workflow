import path from 'node:path';
import { validateReport } from '../accept/index.js';
import { OrcaError, createOrcaClient } from '../orca/client.js';
import { resolveOrcaArgv } from '../orca/command.js';
import { checkWritePaths, findWriteConflicts } from '../plan/index.js';
import { buildUpstreamInput, buildWorkSpec, nextDispatchable } from '../scheduler/index.js';
import { resolveHome } from '../state/home.js';
import { createStore } from '../store/index.js';
import { ensureDir, writeFileAtomic } from '../store/files.js';

const MAX_CONSECUTIVE_CHECK_ERRORS = 3;
const CONTROL_POLL_INTERVAL_MS = 50;
const FENCED_JSON_PATTERN = /```json[ \t]*\r?\n([\s\S]*?)```/gi;
const CLOSED_TERMINAL_ACTION = 'closed_agent_terminal';
const ACTIVE_STEP_STATUSES = new Set(['dispatching', 'running', 'waiting_human']);
const WRITE_HOLDING_STATUSES = new Set([
  'dispatching',
  'running',
  'waiting_human',
  'awaiting_acceptance',
]);
const SKIP_DIRECT_STATUSES = new Set(['pending', 'awaiting_acceptance', 'failed']);
const UNSUPPORTED_YET_ACTIONS = new Set(['retry', 'reply']);

function normalizeHandle(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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

function buildCleanupEntry(dispatchId) {
  if (dispatchId) {
    return {
      dispatchId,
      hint: `orca orchestration worker-show --dispatch ${dispatchId} --json`,
    };
  }
  return {
    dispatchId: null,
    hint: 'orca orchestration worker-list --json',
  };
}

function buildConflictMap(plan) {
  const map = new Map();
  for (const step of plan.steps) {
    map.set(step.id, new Set());
  }
  for (const conflict of findWriteConflicts(plan)) {
    map.get(conflict.a).add(conflict.b);
    map.get(conflict.b).add(conflict.a);
  }
  return map;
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
    const stepById = new Map();
    const stepStates = new Map();
    const conflictMap = buildConflictMap(plan);
    const accepted = {};
    const dispatchToStepId = new Map();

    for (const step of plan.steps) {
      stepById.set(step.id, step);
      stepStates.set(step.id, {
        status: 'pending',
        attempt: 0,
        dispatchId: null,
        taskId: null,
        reason: null,
        reasons: [],
        verdict: null,
        summary: null,
        evidence: [],
        specFile: null,
        attachments: undefined,
      });
    }

    let runId = null;
    let workflowStatus = 'starting';
    let paused = false;
    let orca = null;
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

    function writeReceipt(req, outcome, reason = null) {
      if (handledRequestIds.has(req.requestId)) {
        return;
      }
      handledRequestIds.add(req.requestId);
      store.appendControlReceipt(workflowId, {
        requestId: req.requestId,
        action: req.action,
        outcome,
        reason,
      });
    }

    function schedulerState() {
      const steps = {};
      for (const [id, st] of stepStates) {
        steps[id] = {
          status: st.status,
          attempt: st.attempt,
        };
      }
      return { steps };
    }

    function blockedMapFromSchedule(schedule) {
      const map = new Map();
      for (const entry of schedule.blocked) {
        map.set(entry.stepId, entry.reason);
      }
      return map;
    }

    function snapshotFor(status, blockedMap = new Map()) {
      const steps = {};
      for (const [id, st] of stepStates) {
        steps[id] = {
          status: st.status,
          attempt: st.attempt,
          dispatchId: st.dispatchId,
          taskId: st.taskId,
          reason: st.status === 'pending' && blockedMap.has(id) ? blockedMap.get(id) : st.reason,
          verdict: st.verdict,
          summary: st.summary,
          evidence: [...st.evidence],
          specFile: st.specFile,
        };
      }
      return {
        status,
        runId,
        coordinatorTerminal: handle,
        paused,
        steps,
      };
    }

    function writeNonTerminalSnapshot(status, blockedMap) {
      workflowStatus = status;
      const effectiveBlocked =
        blockedMap ?? blockedMapFromSchedule(nextDispatchable(plan, schedulerState(), plan.maxParallel));
      store.writeSnapshot(workflowId, snapshotFor(status, effectiveBlocked));
    }

    function buildFailureReasons(blockedMap) {
      const reasons = [];
      for (const [id, st] of stepStates) {
        if (st.status === 'failed') {
          if (st.reasons.length > 0) {
            reasons.push(`Step "${id}" failed: ${st.reasons.join('; ')}`);
          } else if (st.reason) {
            reasons.push(`Step "${id}" failed: ${st.reason}`);
          } else {
            reasons.push(`Step "${id}" failed.`);
          }
        } else if (st.status === 'skipped') {
          reasons.push(st.reason ? `Step "${id}" skipped: ${st.reason}` : `Step "${id}" skipped.`);
        } else if (st.status === 'cancelled') {
          reasons.push(
            st.reason ? `Step "${id}" cancelled: ${st.reason}` : `Step "${id}" cancelled.`,
          );
        } else if (st.status === 'pending' && blockedMap.has(id)) {
          reasons.push(`Step "${id}" blocked: ${blockedMap.get(id)}`);
        }
      }
      return reasons;
    }

    function rejectRemainingRequests(reason = 'workflow already settled') {
      for (const req of readUnhandledRequests()) {
        writeReceipt(req, 'rejected', reason);
      }
    }

    function settle({ status, reasons = null, pendingCleanup = [], receipts = [] }) {
      const schedule = nextDispatchable(plan, schedulerState(), plan.maxParallel);
      const blockedMap = blockedMapFromSchedule(schedule);
      workflowStatus = status;

      const resultSteps = {};
      for (const [id, st] of stepStates) {
        const stepReasons =
          st.status === 'pending' && blockedMap.has(id) ? [blockedMap.get(id)] : [...st.reasons];
        resultSteps[id] = {
          status: st.status,
          attempt: st.attempt,
          dispatchId: st.dispatchId,
          taskId: st.taskId,
          verdict: st.verdict,
          reasons: stepReasons,
          summary: st.summary,
          evidence: [...st.evidence],
        };
      }

      let finalReasons = reasons;
      if (finalReasons === null) {
        finalReasons = status === 'failed' ? buildFailureReasons(blockedMap) : [];
      }

      const result = store.writeResult(workflowId, {
        status,
        steps: resultSteps,
        reasons: finalReasons,
        pendingCleanup,
        deliveries: [],
      });

      const settledEvent = {
        type: 'settled',
        payload: {
          status,
          reasons: finalReasons,
          pendingCleanup,
        },
      };
      if (runId !== null) {
        settledEvent.runId = runId;
      }
      if (plan.steps.length === 1) {
        const onlyId = plan.steps[0].id;
        const only = stepStates.get(onlyId);
        settledEvent.stepId = onlyId;
        settledEvent.attempt = only.attempt;
        if (only.taskId !== null) {
          settledEvent.taskId = only.taskId;
        }
        if (only.dispatchId !== null) {
          settledEvent.dispatchId = only.dispatchId;
        }
      }
      store.appendEvent(workflowId, settledEvent);
      for (const entry of receipts) {
        writeReceipt(entry.req, entry.outcome, entry.reason);
      }
      rejectRemainingRequests('workflow already settled');
      store.writeSnapshot(workflowId, snapshotFor(status, blockedMap));
      return { workflowId, status, runId, result };
    }

    function failAllAndSettle(reason) {
      for (const st of stepStates.values()) {
        st.status = 'failed';
        st.reason = reason;
        st.reasons = [reason];
      }
      return settle({ status: 'failed', reasons: [reason] });
    }

    function hasActiveWriteConflict(stepId) {
      const peers = conflictMap.get(stepId);
      if (!peers) {
        return false;
      }
      for (const peerId of peers) {
        if (WRITE_HOLDING_STATUSES.has(stepStates.get(peerId).status)) {
          return true;
        }
      }
      return false;
    }

    function dispatchableSchedulerState() {
      const steps = {};
      for (const [id, st] of stepStates) {
        const step = stepById.get(id);
        const masked =
          st.status === 'pending' && step.access === 'write' && hasActiveWriteConflict(id);
        steps[id] = {
          status: masked ? 'awaiting_acceptance' : st.status,
          attempt: st.attempt,
        };
      }
      return { steps };
    }

    function activeSteps() {
      const result = [];
      for (const [id, st] of stepStates) {
        if (ACTIVE_STEP_STATUSES.has(st.status)) {
          result.push([id, st]);
        }
      }
      return result;
    }

    function collectActivePendingCleanup(excludeStepId = null) {
      const entries = [];
      for (const [id, st] of activeSteps()) {
        if (id === excludeStepId) {
          continue;
        }
        entries.push(buildCleanupEntry(st.dispatchId));
      }
      return entries;
    }

    function evaluateWorkflow() {
      const schedule = nextDispatchable(plan, schedulerState(), plan.maxParallel);
      const blockedMap = blockedMapFromSchedule(schedule);

      let allAccepted = true;
      let hasRunningOrDispatching = false;
      let hasHumanWait = false;
      let hasUnblockedPending = false;

      for (const [id, st] of stepStates) {
        if (st.status !== 'accepted') {
          allAccepted = false;
        }
        if (st.status === 'dispatching' || st.status === 'running') {
          hasRunningOrDispatching = true;
        } else if (st.status === 'waiting_human' || st.status === 'awaiting_acceptance') {
          hasHumanWait = true;
        } else if (st.status === 'pending' && !blockedMap.has(id)) {
          hasUnblockedPending = true;
        }
      }

      if (allAccepted) {
        return { settleStatus: 'succeeded', status: 'succeeded', schedule, blockedMap };
      }

      if (!hasRunningOrDispatching && !hasHumanWait && !hasUnblockedPending) {
        return { settleStatus: 'failed', status: 'failed', schedule, blockedMap };
      }

      if (paused) {
        return { settleStatus: null, status: 'paused', schedule, blockedMap };
      }

      const hasDispatchableNow =
        nextDispatchable(plan, dispatchableSchedulerState(), plan.maxParallel).ready.length > 0;
      if (!hasRunningOrDispatching && !hasDispatchableNow && hasHumanWait) {
        return { settleStatus: null, status: 'waiting', schedule, blockedMap };
      }

      if (!hasRunningOrDispatching && !hasHumanWait && !hasDispatchableNow) {
        return { settleStatus: 'failed', status: 'failed', schedule, blockedMap };
      }

      return { settleStatus: null, status: 'running', schedule, blockedMap };
    }

    function validateStepAction(req) {
      if (typeof req.stepId !== 'string' || !stepStates.has(req.stepId)) {
        writeReceipt(req, 'rejected', `Unknown step "${req.stepId ?? ''}".`);
        return null;
      }
      const st = stepStates.get(req.stepId);
      if (req.expectedAttempt !== st.attempt) {
        writeReceipt(req, 'rejected', 'stale attempt');
        return null;
      }
      return st;
    }

    function buildStopReceipts(req, remainingRequests, stopReceiptReason) {
      const receipts = [{ req, outcome: 'applied', reason: stopReceiptReason }];
      for (const extra of remainingRequests) {
        if (extra.action === 'stop') {
          receipts.push({ req: extra, outcome: 'applied', reason: stopReceiptReason });
        } else {
          receipts.push({ req: extra, outcome: 'rejected', reason: 'workflow stopped' });
        }
      }
      return receipts;
    }

    function cancelUnfinishedSteps(stopReason) {
      for (const st of stepStates.values()) {
        if (st.status === 'pending' || st.status === 'awaiting_acceptance') {
          st.status = 'cancelled';
          st.reason = stopReason;
          st.reasons = [stopReason];
        }
      }
    }

    async function handleStop(req, remainingRequests, stopReason) {
      const active = activeSteps();
      if (active.length === 0) {
        cancelUnfinishedSteps(stopReason);
        return settle({
          status: 'cancelled',
          reasons: [stopReason],
          receipts: buildStopReceipts(req, remainingRequests, null),
        });
      }

      workflowStatus = 'stopping';
      store.writeSnapshot(workflowId, snapshotFor(workflowStatus));

      const pendingCleanup = [];
      const stopErrors = [];

      for (const [, st] of active) {
        if (!st.dispatchId || orca === null) {
          st.reason = 'stop not proven';
          st.reasons = ['stop not proven'];
          pendingCleanup.push(buildCleanupEntry(st.dispatchId));
          continue;
        }
        try {
          const stopResult = await orca.workerStop({ dispatch: st.dispatchId });
          if (stopResult.processAction === CLOSED_TERMINAL_ACTION) {
            st.status = 'cancelled';
            st.reason = stopReason;
            st.reasons = [stopReason];
          } else {
            st.reason = 'stop not proven';
            st.reasons = ['stop not proven'];
            pendingCleanup.push(buildCleanupEntry(st.dispatchId));
          }
        } catch (error) {
          st.reason = 'stop not proven';
          st.reasons = ['stop not proven', error.message];
          stopErrors.push(error.message);
          pendingCleanup.push(buildCleanupEntry(st.dispatchId));
        }
      }

      if (pendingCleanup.length === 0) {
        cancelUnfinishedSteps(stopReason);
        return settle({
          status: 'cancelled',
          reasons: [stopReason],
          receipts: buildStopReceipts(req, remainingRequests, null),
        });
      }

      return settle({
        status: 'unknown',
        reasons: ['stop not proven', ...stopErrors],
        pendingCleanup,
        receipts: buildStopReceipts(req, remainingRequests, 'stop not proven'),
      });
    }

    async function handleControlRequests(stopReason = 'Stopped by user request.') {
      const pendingRequests = readUnhandledRequests();
      let changed = false;

      for (let i = 0; i < pendingRequests.length; i += 1) {
        const req = pendingRequests[i];

        if (req.action === 'stop') {
          const settled = await handleStop(req, pendingRequests.slice(i + 1), stopReason);
          return { settled, changed: true };
        }

        if (UNSUPPORTED_YET_ACTIONS.has(req.action)) {
          writeReceipt(req, 'rejected', 'not supported yet');
          continue;
        }

        if (req.action === 'pause') {
          paused = true;
          changed = true;
          writeReceipt(req, 'applied', null);
          if (workflowStatus !== 'starting') {
            writeNonTerminalSnapshot('paused');
          }
          continue;
        }

        if (req.action === 'resume') {
          if (!paused) {
            writeReceipt(req, 'rejected', 'workflow is not paused');
            continue;
          }
          paused = false;
          changed = true;
          store.appendEvent(workflowId, {
            type: 'resumed',
            ...(runId !== null ? { runId } : {}),
            requestId: req.requestId,
            payload: {},
          });
          writeReceipt(req, 'applied', null);
          continue;
        }

        if (req.action === 'accept') {
          const st = validateStepAction(req);
          if (!st) {
            continue;
          }
          if (st.status !== 'awaiting_acceptance') {
            writeReceipt(
              req,
              'rejected',
              `Cannot accept step "${req.stepId}" in status "${st.status}".`,
            );
            continue;
          }
          st.status = 'accepted';
          st.reason = null;
          st.reasons = [];
          const acceptedEntry = {
            summary: st.summary,
            evidence: [...st.evidence],
          };
          if (st.attachments !== undefined) {
            acceptedEntry.attachments = st.attachments;
          }
          accepted[req.stepId] = acceptedEntry;
          store.appendEvent(workflowId, {
            type: 'step_accepted',
            ...(runId !== null ? { runId } : {}),
            stepId: req.stepId,
            attempt: st.attempt,
            requestId: req.requestId,
            ...(st.taskId !== null ? { taskId: st.taskId } : {}),
            ...(st.dispatchId !== null ? { dispatchId: st.dispatchId } : {}),
            payload: { verdict: st.verdict },
          });
          writeReceipt(req, 'applied', null);
          changed = true;
          continue;
        }

        if (req.action === 'reject') {
          const st = validateStepAction(req);
          if (!st) {
            continue;
          }
          if (st.status !== 'awaiting_acceptance') {
            writeReceipt(
              req,
              'rejected',
              `Cannot reject step "${req.stepId}" in status "${st.status}".`,
            );
            continue;
          }
          const reason = typeof req.params?.reason === 'string' ? req.params.reason.trim() : '';
          if (reason.length === 0) {
            writeReceipt(req, 'rejected', 'reject requires params.reason');
            continue;
          }
          st.status = 'failed';
          st.reason = reason;
          st.reasons = [reason];
          store.appendEvent(workflowId, {
            type: 'step_rejected',
            ...(runId !== null ? { runId } : {}),
            stepId: req.stepId,
            attempt: st.attempt,
            requestId: req.requestId,
            ...(st.taskId !== null ? { taskId: st.taskId } : {}),
            ...(st.dispatchId !== null ? { dispatchId: st.dispatchId } : {}),
            payload: { reason },
          });
          writeReceipt(req, 'applied', null);
          changed = true;
          continue;
        }

        if (req.action === 'skip') {
          const st = validateStepAction(req);
          if (!st) {
            continue;
          }
          if (SKIP_DIRECT_STATUSES.has(st.status)) {
            const skipReason = 'Skipped by user request.';
            st.status = 'skipped';
            st.reason = skipReason;
            st.reasons = [skipReason];
            store.appendEvent(workflowId, {
              type: 'step_skipped',
              ...(runId !== null ? { runId } : {}),
              stepId: req.stepId,
              attempt: st.attempt,
              requestId: req.requestId,
              payload: { reason: skipReason },
            });
            writeReceipt(req, 'applied', null);
            changed = true;
            continue;
          }
          if (ACTIVE_STEP_STATUSES.has(st.status)) {
            if (!st.dispatchId || orca === null) {
              store.appendEvent(workflowId, {
                type: 'step_skip_rejected',
                ...(runId !== null ? { runId } : {}),
                stepId: req.stepId,
                attempt: st.attempt,
                requestId: req.requestId,
                payload: { reason: 'stop not proven' },
              });
              writeReceipt(req, 'rejected', 'stop not proven');
              continue;
            }
            let stopResult;
            try {
              stopResult = await orca.workerStop({ dispatch: st.dispatchId });
            } catch (error) {
              store.appendEvent(workflowId, {
                type: 'step_skip_rejected',
                ...(runId !== null ? { runId } : {}),
                stepId: req.stepId,
                attempt: st.attempt,
                requestId: req.requestId,
                taskId: st.taskId ?? undefined,
                dispatchId: st.dispatchId,
                payload: { reason: 'stop not proven', message: error.message },
              });
              writeReceipt(req, 'rejected', 'stop not proven');
              continue;
            }
            if (stopResult.processAction === CLOSED_TERMINAL_ACTION) {
              const skipReason = 'Skipped by user request.';
              st.status = 'skipped';
              st.reason = skipReason;
              st.reasons = [skipReason];
              store.appendEvent(workflowId, {
                type: 'step_skipped',
                ...(runId !== null ? { runId } : {}),
                stepId: req.stepId,
                attempt: st.attempt,
                requestId: req.requestId,
                ...(st.taskId !== null ? { taskId: st.taskId } : {}),
                dispatchId: st.dispatchId,
                payload: { reason: skipReason },
              });
              writeReceipt(req, 'applied', null);
              changed = true;
              continue;
            }
            store.appendEvent(workflowId, {
              type: 'step_skip_rejected',
              ...(runId !== null ? { runId } : {}),
              stepId: req.stepId,
              attempt: st.attempt,
              requestId: req.requestId,
              ...(st.taskId !== null ? { taskId: st.taskId } : {}),
              dispatchId: st.dispatchId,
              payload: { reason: 'stop not proven', processAction: stopResult.processAction },
            });
            writeReceipt(req, 'rejected', 'stop not proven');
            continue;
          }
          writeReceipt(
            req,
            'rejected',
            `Cannot skip step "${req.stepId}" in status "${st.status}".`,
          );
          continue;
        }

        writeReceipt(req, 'rejected', `Unsupported action "${req.action}".`);
      }

      return { settled: null, changed };
    }

    async function dispatchReadySteps() {
      let changed = false;

      while (true) {
        const schedule = nextDispatchable(plan, dispatchableSchedulerState(), plan.maxParallel);
        if (schedule.ready.length === 0) {
          break;
        }
        const stepId = schedule.ready[0];
        const step = stepById.get(stepId);
        const st = stepStates.get(stepId);

        if (step.access === 'write') {
          const pathDiagnostics = checkWritePaths({ steps: [step] }, source?.workspaceRoot);
          if (pathDiagnostics.length > 0) {
            const reasons = pathDiagnostics.map((entry) => entry.message);
            st.status = 'failed';
            st.reasons = reasons;
            st.reason = reasons.join('; ');
            store.appendEvent(workflowId, {
              type: 'write_path_check_failed',
              runId,
              stepId,
              attempt: st.attempt,
              payload: { diagnostics: pathDiagnostics, reason: st.reason },
            });
            changed = true;
            continue;
          }
        }

        const upstream = buildUpstreamInput(plan, stepId, accepted);
        if (!upstream.ok) {
          const reasons = upstream.missing.map((entry) => entry.reason);
          st.status = 'failed';
          st.reasons = reasons;
          st.reason = reasons.join('; ');
          store.appendEvent(workflowId, {
            type: 'step_blocked',
            runId,
            stepId,
            attempt: st.attempt,
            payload: { missing: upstream.missing, reason: st.reason },
          });
          changed = true;
          continue;
        }

        st.attempt += 1;
        const specPath = path.join(resolvedHome, 'specs', workflowId, `${step.id}-${st.attempt}.md`);
        ensureDir(path.dirname(specPath));
        const specContent = buildWorkSpec(step, upstream, { workflowId, attempt: st.attempt });
        writeFileAtomic(specPath, specContent);
        st.specFile = specPath;

        st.status = 'dispatching';
        st.dispatchId = null;
        st.taskId = null;
        st.reason = null;
        st.reasons = [];
        st.verdict = null;
        st.summary = null;
        st.evidence = [];
        st.attachments = undefined;

        store.appendEvent(workflowId, {
          type: 'dispatch_intent',
          runId,
          stepId: step.id,
          attempt: st.attempt,
          agent: step.agent,
          payload: { specFile: specPath },
        });

        let started;
        try {
          started = await orca.workerStart({
            worktree: 'current',
            agent: step.agent,
            specFile: specPath,
            run: runId,
          });
        } catch (error) {
          st.reason = error.message;
          st.reasons = [error.message];
          store.appendEvent(workflowId, {
            type: 'dispatch_failed',
            runId,
            stepId: step.id,
            attempt: st.attempt,
            agent: step.agent,
            payload: { message: error.message, code: error.code ?? null },
          });
          const pendingCleanup = [
            buildCleanupEntry(null),
            ...collectActivePendingCleanup(step.id),
          ];
          return {
            settled: settle({
              status: 'unknown',
              reasons: [error.message],
              pendingCleanup,
            }),
            changed: true,
          };
        }

        st.dispatchId = started.dispatchId;
        st.taskId = started.taskId;
        st.status = 'running';
        st.reason = null;
        st.reasons = [];
        dispatchToStepId.set(started.dispatchId, step.id);

        store.appendEvent(workflowId, {
          type: 'dispatched',
          runId,
          stepId: step.id,
          attempt: st.attempt,
          taskId: started.taskId,
          dispatchId: started.dispatchId,
          agent: started.agent ?? step.agent,
          payload: {
            dispatchId: started.dispatchId,
            taskId: started.taskId,
            terminal: started.terminal ?? null,
            workspace: started.workspace ?? null,
            agent: started.agent ?? step.agent,
          },
        });
        writeNonTerminalSnapshot(paused ? 'paused' : 'running');
        changed = true;
      }

      return { settled: null, changed };
    }

    function handleMessages(messages) {
      let changed = false;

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

        const routedStepId =
          typeof msgDispatchId === 'string' ? dispatchToStepId.get(msgDispatchId) : undefined;
        if (!routedStepId) {
          const ignoredEvent = {
            type: 'message_ignored',
            runId,
            messageId: message.id,
            payload: {
              reason: 'dispatchId mismatch',
              actualDispatchId: msgDispatchId ?? null,
            },
          };
          if (typeof msgDispatchId === 'string') {
            ignoredEvent.dispatchId = msgDispatchId;
          }
          store.appendEvent(workflowId, ignoredEvent);
          continue;
        }

        const step = stepById.get(routedStepId);
        const st = stepStates.get(routedStepId);
        if (
          msgDispatchId !== st.dispatchId ||
          (st.status !== 'running' && st.status !== 'waiting_human')
        ) {
          store.appendEvent(workflowId, {
            type: 'message_ignored',
            runId,
            messageId: message.id,
            dispatchId: msgDispatchId,
            payload: {
              reason: 'step not active',
              stepId: routedStepId,
              status: st.status,
            },
          });
          continue;
        }

        if (message.type === 'question' || message.type === 'escalation') {
          st.status = 'waiting_human';
          changed = true;
          process.stdout.write(
            `Workflow ${workflowId} step ${step.id} is waiting (${message.type}). Open the worker tab for dispatch ${st.dispatchId}.\n`,
          );
          continue;
        }

        if (message.type === 'worker_done') {
          const receipt = { type: message.type, ...(message.payload ?? {}) };
          const report = parseReport(message.body);
          const validation = validateReport(step, receipt, report, { dispatchId: st.dispatchId });
          const summary = typeof report?.summary === 'string' ? report.summary : null;
          const evidence = Array.isArray(report?.evidence) ? report.evidence : [];

          st.verdict = validation.verdict;
          st.summary = summary;
          st.evidence = evidence;
          st.reasons = validation.reasons;
          st.attachments = report?.attachments;

          if (validation.verdict === 'passed') {
            st.status = 'accepted';
            st.reason = null;
            const acceptedEntry = {
              summary,
              evidence: [...evidence],
            };
            if (report?.attachments !== undefined) {
              acceptedEntry.attachments = report.attachments;
            }
            accepted[step.id] = acceptedEntry;
            store.appendEvent(workflowId, {
              type: 'step_accepted',
              runId,
              stepId: step.id,
              attempt: st.attempt,
              taskId: st.taskId ?? undefined,
              dispatchId: st.dispatchId,
              messageId: message.id,
              payload: { verdict: validation.verdict },
            });
          } else if (validation.verdict === 'needs_review') {
            st.status = 'awaiting_acceptance';
            st.reason = null;
            store.appendEvent(workflowId, {
              type: 'step_awaiting_acceptance',
              runId,
              stepId: step.id,
              attempt: st.attempt,
              taskId: st.taskId ?? undefined,
              dispatchId: st.dispatchId,
              messageId: message.id,
              payload: { verdict: validation.verdict },
            });
          } else {
            st.status = 'failed';
            st.reason = validation.reasons.join('; ');
            store.appendEvent(workflowId, {
              type: 'step_failed',
              runId,
              stepId: step.id,
              attempt: st.attempt,
              taskId: st.taskId ?? undefined,
              dispatchId: st.dispatchId,
              messageId: message.id,
              payload: { verdict: validation.verdict, reasons: validation.reasons },
            });
          }
          changed = true;
        }
      }

      return changed;
    }

    if (!handle) {
      return failAllAndSettle('Coordinator terminal handle (ORCA_TERMINAL_HANDLE) is missing.');
    }

    if (source?.submitterTerminal && handle === source.submitterTerminal) {
      return failAllAndSettle('Coordinator terminal handle matches submitter terminal handle.');
    }

    const preBindControl = await handleControlRequests('Stopped before run binding.');
    if (preBindControl.settled !== null) {
      return preBindControl.settled;
    }

    try {
      const argv = resolveOrcaArgv(env);
      orca = createOrcaClient({ argv, cwd: source?.workspaceRoot, env });
    } catch (error) {
      return failAllAndSettle(error.message);
    }

    let createdRun;
    try {
      createdRun = await orca.runCreate({ objective: `orca-workflow ${workflowId}` });
    } catch (error) {
      return failAllAndSettle(error.message);
    }
    runId = createdRun.runId;

    let currentRun;
    try {
      currentRun = await orca.runCurrent();
    } catch (error) {
      return failAllAndSettle(error.message);
    }

    if (currentRun.runId !== runId) {
      return failAllAndSettle(`binding mismatch: expected ${runId}, got ${currentRun.runId}`);
    }

    store.appendEvent(workflowId, {
      type: 'run_bound',
      runId,
      payload: { runId, coordinatorTerminal: handle },
    });
    const initialEval = evaluateWorkflow();
    writeNonTerminalSnapshot(initialEval.status, initialEval.blockedMap);

    let lastWrittenStatus = initialEval.status;

    while (true) {
      const stopReason =
        dispatchToStepId.size === 0
          ? 'Stopped before worker dispatch.'
          : 'Stopped by user request.';
      const controlResult = await handleControlRequests(stopReason);
      if (controlResult.settled !== null) {
        return controlResult.settled;
      }

      let stateChanged = controlResult.changed;

      if (!paused) {
        const dispatchResult = await dispatchReadySteps();
        if (dispatchResult.settled !== null) {
          return dispatchResult.settled;
        }
        if (dispatchResult.changed) {
          stateChanged = true;
        }
      }

      const evaluation = evaluateWorkflow();
      if (evaluation.settleStatus !== null) {
        return settle({ status: evaluation.settleStatus });
      }
      if (stateChanged || evaluation.status !== lastWrittenStatus) {
        writeNonTerminalSnapshot(evaluation.status, evaluation.blockedMap);
        lastWrittenStatus = evaluation.status;
      }

      if (activeSteps().length === 0) {
        await sleep(CONTROL_POLL_INTERVAL_MS);
        continue;
      }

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
        const active = activeSteps();
        const firstActive = active.length > 0 ? active[0] : null;
        const errEvent = {
          type: 'check_error',
          runId,
          payload: {
            message: error.message,
            code: error.code,
            count: consecutiveCheckErrors,
          },
        };
        if (firstActive) {
          errEvent.stepId = firstActive[0];
          errEvent.attempt = firstActive[1].attempt;
          if (firstActive[1].taskId !== null) {
            errEvent.taskId = firstActive[1].taskId;
          }
          if (firstActive[1].dispatchId !== null) {
            errEvent.dispatchId = firstActive[1].dispatchId;
          }
        }
        store.appendEvent(workflowId, errEvent);
        if (consecutiveCheckErrors >= MAX_CONSECUTIVE_CHECK_ERRORS) {
          for (const [, st] of active) {
            st.reason = error.message;
            st.reasons = [error.message];
          }
          const pendingCleanup =
            active.length > 0 ? collectActivePendingCleanup() : [buildCleanupEntry(null)];
          return settle({
            status: 'unknown',
            reasons: [error.message],
            pendingCleanup,
          });
        }
        messages = [];
      }

      const msgChanged = handleMessages(messages);
      if (msgChanged) {
        const postMsgEval = evaluateWorkflow();
        if (postMsgEval.settleStatus !== null) {
          return settle({ status: postMsgEval.settleStatus });
        }
        writeNonTerminalSnapshot(postMsgEval.status, postMsgEval.blockedMap);
        lastWrittenStatus = postMsgEval.status;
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
