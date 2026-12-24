import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validateReport } from '../accept/index.js';
import { isReportFormatFailure } from '../accept/validate.js';
import { formatCliCommand } from '../cli/args.js';
import { OrcaError, createOrcaClient, isTransientOrcaError } from '../orca/client.js';
import { resolveOrcaArgv } from '../orca/command.js';
import { checkWritePaths, findWriteConflicts, isAgyGatedStep } from '../plan/index.js';
import { resolveGateCommand, runGate } from '../gate/runner.js';
import { buildUpstreamInput, buildWorkSpec, nextDispatchable } from '../scheduler/index.js';
import { resolveHome } from '../state/home.js';
import { createStore, createWriteLockManager, isPidAlive } from '../store/index.js';
import { ensureDir, writeFileAtomic } from '../store/files.js';
import {
  HUMAN_WAIT_TIMEOUT_MS,
  STALL_AFTER_MS,
  analyzeStepRetention,
  buildRetainedWorkerProofOptions,
  deriveWindowState,
  isRetentionAllowed,
  isSettledWorkerState,
  isWorkerProvenEnded,
  isWorkflowRetainedDispatch,
  proveWorkerEnded,
  WORKER_ENDED_REASON,
} from './window.js';

const MAX_CONSECUTIVE_CHECK_ERRORS = 3;
const CONTROL_POLL_INTERVAL_MS = 50;
const GATE_STOP_POLL_INTERVAL_MS = 1000;
const LOCK_WAIT_BACKOFF_MS = 1000;
const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_ORCA_OUTAGE_TIMEOUT_MS = 10 * 60 * 1000;
const ORCA_OUTAGE_INITIAL_DELAY_MS = 1000;
const ORCA_OUTAGE_MAX_DELAY_MS = 15000;
const ORCA_OUTAGE_CONTROL_POLL_MS = 250;
const INBOX_LIMIT = 200;
const INBOX_ATTEMPTS = 3;
const INBOX_RETRY_MS = 50;
const RELEASE_SHORT_RETRY_DELAYS_MS = [500, 1500, 3000];
const RELEASE_TURN_WAIT_POLL_MS = 2000;
const RELEASE_TURN_WAIT_LIMIT_MS = 60000;
const TERMINAL_RENAME_TIMEOUT_MS = 5000;
const OUTPUT_READ_INTERVAL_MS = 60 * 1000;
const TERMINAL_WORKFLOW_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);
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
const RECLAIMABLE_WRITER_STATUSES = new Set(['failed', 'skipped', 'cancelled']);
const JOURNALED_CONTROLS = new Map([
  ['step_retried', ['retry', 'applied']],
  ['question_replied', ['reply', 'applied']],
  ['paused', ['pause', 'applied']],
  ['resumed', ['resume', 'applied']],
  ['step_accepted', ['accept', 'applied']],
  ['step_rejected', ['reject', 'applied']],
  ['step_skipped', ['skip', 'applied']],
  ['step_skip_rejected', ['skip', 'rejected']],
]);
const SCHEDULER_VALID_STATUSES = new Set([
  'pending',
  'dispatching',
  'running',
  'waiting_human',
  'awaiting_acceptance',
  'accepted',
  'failed',
  'skipped',
  'cancelled',
]);

function formatGateCommand(command, resolvedCommand) {
  if (typeof resolvedCommand === 'string' && resolvedCommand.trim().length > 0) {
    return resolvedCommand;
  }
  return typeof command === 'string' ? command : JSON.stringify(command);
}

function isNonRepairableGateError(error) {
  return (
    error?.code === 'GATE_PLATFORM_UNSUPPORTED' ||
    error?.code === 'ETIMEDOUT' ||
    error instanceof TypeError
  );
}

function normalizeHandle(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function stepDisplayTitle(step) {
  return typeof step?.title === 'string' && step.title.trim().length > 0 ? step.title.trim() : step.id;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function waitForRetainedWorkerProof({
  initialProof,
  recheck,
  allowAcceptedSettledRetained,
  turnWaitDeadline,
  sleepFn = sleep,
  nowFn = Date.now,
}) {
  let proof = initialProof;
  const shouldRetry = (candidate) =>
    allowAcceptedSettledRetained &&
    !candidate.ended &&
    !candidate.releasableRetained &&
    candidate.window === 'retained' &&
    candidate.liveness === 'live';

  for (let i = 0; shouldRetry(proof); i += 1) {
    let delay;
    if (proof.waitingForTurnEnd) {
      const remaining = turnWaitDeadline - nowFn();
      if (remaining <= 0) {
        break;
      }
      const baseDelay =
        i < RELEASE_SHORT_RETRY_DELAYS_MS.length
          ? RELEASE_SHORT_RETRY_DELAYS_MS[i]
          : RELEASE_TURN_WAIT_POLL_MS;
      delay = Math.min(baseDelay, remaining);
    } else {
      if (i >= RELEASE_SHORT_RETRY_DELAYS_MS.length) {
        break;
      }
      delay = RELEASE_SHORT_RETRY_DELAYS_MS[i];
    }
    await sleepFn(delay);
    proof = await recheck();
  }
  return proof;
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

function createEmptyStepState() {
  return {
    status: 'pending',
    attempt: 0,
    dispatchId: null,
    taskId: null,
    reason: null,
    reasons: [],
    verdict: null,
    summary: null,
    evidence: [],
    checks: [],
    specFile: null,
    attachments: undefined,
    startedAt: null,
    endedAt: null,
    lastActivityAt: null,
    stalled: false,
    question: null,
    window: 'unknown',
    attempts: [],
    terminal: null,
    agentWait: undefined,
    lockHeld: false,
    gate: null,
    gateFixes: 0,
    reportRepairs: 0,
    retryOfDispatchId: null,
    retryOfTaskId: null,
    retryMode: null,
  };
}

function cloneQuestion(question) {
  if (!question || typeof question !== 'object') {
    return null;
  }
  if (typeof question.messageId !== 'string' || question.messageId.length === 0) {
    return null;
  }
  return {
    messageId: question.messageId,
    text: typeof question.text === 'string' ? question.text : '',
    ...(typeof question.receivedAt === 'string' ? { receivedAt: question.receivedAt } : {}),
  };
}

function cloneAttempts(attempts) {
  if (!Array.isArray(attempts)) {
    return [];
  }
  return attempts
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => ({
      attempt: entry.attempt ?? 0,
      dispatchId: entry.dispatchId ?? null,
      status: entry.status ?? 'failed',
      reason: entry.reason ?? null,
    }));
}

function messageQuestionText(message) {
  if (typeof message.body === 'string' && message.body.length > 0) {
    return message.body;
  }
  if (typeof message.subject === 'string' && message.subject.length > 0) {
    return message.subject;
  }
  return '';
}

function extractShowActivityToken(showInfo) {
  if (!showInfo || typeof showInfo !== 'object') {
    return null;
  }
  const value = showInfo.lastActivityAt ?? showInfo.updatedAt ?? showInfo.activityAt ?? null;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export async function runCoordinator({
  workflowId,
  home,
  env = process.env,
  checkTimeoutMs = 5000,
  stallAfterMs = STALL_AFTER_MS,
  outputReadIntervalMs = OUTPUT_READ_INTERVAL_MS,
  humanWaitTimeoutMs = HUMAN_WAIT_TIMEOUT_MS,
  lockWaitTimeoutMs = DEFAULT_LOCK_WAIT_TIMEOUT_MS,
  orcaOutageTimeoutMs = DEFAULT_ORCA_OUTAGE_TIMEOUT_MS,
  orcaOutageInitialDelayMs = ORCA_OUTAGE_INITIAL_DELAY_MS,
  takeover = false,
  takeoverGeneration = null,
  awaitControl = false,
  awaitControlTimeoutMs = 30000,
} = {}) {
  const resolvedHome = path.resolve(home ?? resolveHome(env));
  const rawStore = createStore(resolvedHome);
  const writeLocks = createWriteLockManager(resolvedHome);
  const handle = normalizeHandle(env?.ORCA_TERMINAL_HANDLE);
  const owner = `coordinator:${process.pid}@${handle ?? 'missing'}`;
  const token =
    takeover && typeof takeoverGeneration === 'string' && takeoverGeneration.length > 0
      ? rawStore.takeoverOwnership(workflowId, {
          owner,
          pid: process.pid,
          terminal: handle,
          expectedGeneration: takeoverGeneration,
        })
      : rawStore.acquireOwnership(workflowId, {
          owner,
          pid: process.pid,
          terminal: handle,
        });
  const ownership = { ownership: token };
  const store = {
    ...rawStore,
    appendEvent: (id, event, options) =>
      rawStore.appendEvent(id, event, options ?? (id === workflowId ? ownership : undefined)),
    writeSnapshot: (id, snapshot, options) =>
      rawStore.writeSnapshot(id, snapshot, options ?? (id === workflowId ? ownership : undefined)),
    writeResult: (id, result, options) =>
      rawStore.writeResult(id, result, options ?? (id === workflowId ? ownership : undefined)),
    appendControlReceipt: (id, receipt, options) =>
      rawStore.appendControlReceipt(id, receipt, options ?? (id === workflowId ? ownership : undefined)),
    quarantineEventsTail: (id, options) =>
      rawStore.quarantineEventsTail(id, options ?? (id === workflowId ? ownership : undefined)),
    quarantineControlReceiptsTail: (id, options) =>
      rawStore.quarantineControlReceiptsTail(id, options ?? (id === workflowId ? ownership : undefined)),
  };
  const stepLockIdentity = new Map();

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
    const oldDispatchIds = new Set();
    const lockBlockedSteps = new Map();
    const lockWaitTimers = new Map();
    const lastLockProbeAt = new Map();
    const lastShowActivity = new Map();
    const lastReadText = new Map();
    const lastReadAt = new Map();
    const lastProbeAt = new Map();
    const endedProbeDispatches = new Set();
    const nativeWaitSince = new Map();

    for (const step of plan.steps) {
      stepById.set(step.id, step);
      stepStates.set(step.id, createEmptyStepState());
    }

    let runId = null;
    let workflowStatus = 'starting';
    let workflowStartedAt = new Date().toISOString();
    let paused = false;
    let awaitControlActive = Boolean(awaitControl);
    let awaitControlDeadline = null;
    let preservedUnknown = null;
    let orca = null;
    const recordedMessages = new Map();
    const recordedGatePasses = new Map();
    const recordedGateFailures = new Map();
    const deferredGateRepairs = new Map();
    const deferredReportRepairs = new Map();
    const deferredGateMessages = new Map();
    const dispatchTerminals = new Map();
    const formerRecipients = new Set();
    const appliedMessageIds = new Set();
    const handledRequestIds = new Set();
    let consecutiveCheckErrors = 0;
    let transientCheckOutageStartedAt = null;
    let transientCheckOutageAttempts = 0;

    const { receipts: existingReceipts, tailCorrupt } = store.readControlReceipts(workflowId);
    if (takeover && tailCorrupt) {
      store.quarantineControlReceiptsTail(workflowId);
    }
    for (const receipt of existingReceipts) {
      if (typeof receipt.requestId === 'string') {
        handledRequestIds.add(receipt.requestId);
      }
    }

    function readUnhandledRequests() {
      const { requests } = store.readControlRequests(workflowId);
      const unhandled = requests.filter(
        (req) => typeof req.requestId === 'string' && !handledRequestIds.has(req.requestId),
      );
      const seen = new Set();
      return unhandled.filter((req) => {
        if (seen.has(req.requestId)) {
          return false;
        }
        seen.add(req.requestId);
        return true;
      });
    }

    function writeReceipt(req, outcome, reason = null) {
      if (handledRequestIds.has(req.requestId)) {
        return;
      }
      store.appendControlReceipt(workflowId, {
        requestId: req.requestId,
        action: req.action,
        outcome,
        reason,
      });
      handledRequestIds.add(req.requestId);
    }

    async function workerEnded(st, expectedRun = runId) {
      const proof = await proveWorkerEnded(orca, st, expectedRun);
      if (proof.window !== undefined) {
        st.window = proof.window;
      }
      return proof.ended;
    }

    function requestCompact(step, st) {
      if (
        !isAgyGatedStep(step) ||
        st.gateFixes >= 1 ||
        !normalizeHandle(st.terminal) ||
        typeof orca?.compact !== 'function'
      ) {
        return;
      }
      void Promise.resolve(orca.compact({ terminal: st.terminal, timeoutMs: 1000 })).catch(() => {});
    }

    async function renameWorkerTerminal(terminal, title) {
      if (!normalizeHandle(terminal) || typeof orca?.terminalRename !== 'function') {
        return;
      }
      let timer;
      try {
        const call = Promise.resolve()
          .then(() => orca.terminalRename({ terminal, title, timeoutMs: TERMINAL_RENAME_TIMEOUT_MS }))
          .catch(() => {});
        await Promise.race([
          call,
          new Promise((resolve) => {
            timer = setTimeout(resolve, TERMINAL_RENAME_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    async function dispatchGateFix(step, st, gateResult) {
      const stepTitle = stepDisplayTitle(step);
      const previousDispatchId = st.dispatchId;
      const previousTaskId = st.taskId;
      const fixPath = path.join(
        resolvedHome,
        'specs',
        workflowId,
        `${step.id}-gate-fix-${st.gateFixes + 1}.md`,
      );
      const evidence = JSON.stringify({
        exitCode: gateResult.exitCode,
        timedOut: gateResult.timedOut === true,
        stdout: gateResult.stdout,
        stderr: gateResult.stderr,
        error: gateResult.error?.message ?? null,
      });
      const commandLabel = formatGateCommand(step.gate.command, gateResult.command);
      const fixContent = [
        `Fix the failed Node gate for workflow ${workflowId}, step ${step.id}.`,
        '',
        `Original goal: ${step.task}`,
        `Gate command: ${commandLabel}`,
        `Gate result: ${evidence}`,
        '',
        'Keep the existing scope and workspace. Fix the implementation, then report worker_done with the same report format.',
      ].join('\n');
      try {
        ensureDir(path.dirname(fixPath));
        writeFileAtomic(fixPath, fixContent);
      } catch (error) {
        return { error, proven: true };
      }

      function recordFixIntent(mode) {
        store.appendEvent(workflowId, {
          type: 'gate_fix_intent', runId, stepId: step.id, attempt: st.attempt,
          dispatchId: previousDispatchId, taskId: previousTaskId,
          payload: { mode, previousDispatchId, previousTaskId, specFile: fixPath },
        });
      }

      let started;
      let dispatchMode = 'follow_up';
      recordFixIntent(dispatchMode);
      try {
        started = await orca.send({
          dispatch: previousDispatchId,
          subject: `Fix Node gate for ${step.id}`,
          bodyFile: fixPath,
        });
      } catch (error) {
        if (error.orcaCode !== 'dispatch_gone') {
          return { error };
        }
        dispatchMode = 'new_dispatch';
        recordFixIntent(dispatchMode);
        try {
          started = await orca.workerStart({
            agent: step.agent,
            worktree: 'current',
            run: runId,
            specFile: fixPath,
            taskTitle: stepTitle,
            keepOpen: true,
          });
        } catch (startError) {
          const failed = startError.orcaData;
          const proven = failed?.state === 'failed' && failed.runId === runId && normalizeHandle(failed.taskId) &&
            normalizeHandle(failed.dispatchId) && !dispatchToStepId.has(failed.dispatchId) && await workerEnded(failed);
          return { error: startError, proven: Boolean(proven) };
        }
      }

      const sendStartedFresh = dispatchMode === 'follow_up' && started.delivery === 'started_fresh';
      const matchesFollowUp = started.delivery === 'follow_up' && started.followUpOf === previousDispatchId;
      const matchesFreshSend = sendStartedFresh && (started.followUpOf ?? previousDispatchId) === previousDispatchId;
      if (started.runId !== runId || !normalizeHandle(started.dispatchId) || !normalizeHandle(started.taskId) ||
          dispatchToStepId.has(started.dispatchId) || (dispatchMode === 'follow_up' && !matchesFollowUp && !matchesFreshSend)) {
        return { error: new Error('AGY gate fix returned a conflicting Run, Task or Dispatch identity.') };
      }
      if (sendStartedFresh) {
        dispatchMode = 'new_dispatch';
      }

      st.gateFixes += 1;
      st.attempts.push({
        attempt: st.attempt,
        dispatchId: previousDispatchId,
        status: 'failed',
        reason: `Node gate failed with exit code ${gateResult.exitCode ?? 'unknown'}.`,
      });
      oldDispatchIds.add(previousDispatchId);
      dispatchToStepId.set(previousDispatchId, step.id);
      st.attempt += 1;
      st.dispatchId = started.dispatchId;
      st.taskId = started.taskId;
      st.terminal = started.terminal ?? null;
      if (st.terminal) {
        dispatchTerminals.set(st.dispatchId, st.terminal);
      }
      st.status = 'running';
      st.reason = null;
      st.reasons = [];
      st.verdict = null;
      st.summary = null;
      st.evidence = [];
      st.checks = [];
      st.attachments = undefined;
      st.startedAt = new Date().toISOString();
      st.endedAt = null;
      st.lastActivityAt = st.startedAt;
      st.window = started.keptOpen === true || (dispatchMode === 'follow_up' && st.window === 'retained')
        ? 'retained'
        : 'open';
      dispatchToStepId.set(started.dispatchId, step.id);
      updateStepLockDispatch(step.id, started.dispatchId, st.attempt);
      store.appendEvent(workflowId, {
        type: 'gate_fix_dispatched',
        runId,
        stepId: step.id,
        attempt: st.attempt,
        taskId: st.taskId,
        dispatchId: st.dispatchId,
        payload: {
          mode: dispatchMode,
          previousDispatchId,
          previousTaskId,
          terminal: started.terminal ?? null,
          keptOpen: started.keptOpen === true,
          gate: {
            command: commandLabel,
            passed: gateResult.passed,
            exitCode: gateResult.exitCode,
            stdout: gateResult.stdout,
            stderr: gateResult.stderr,
            timedOut: gateResult.timedOut === true,
            error: gateResult.error?.message ?? null,
          },
        },
      });
      if (dispatchMode === 'new_dispatch') {
        await renameWorkerTerminal(started.terminal, stepTitle);
      }
      return true;
    }

    function currentStopReason() {
      return dispatchToStepId.size === 0
        ? 'Stopped before worker dispatch.'
        : 'Stopped by user request.';
    }

    function hasPendingValidStop() {
      try {
        return readUnhandledRequests().some(
          (req) => req.action === 'stop' && validateStopScope(req.params?.stopScope).ok,
        );
      } catch {
        return false;
      }
    }

    async function applyPendingStop(stopReason = currentStopReason()) {
      const pendingRequests = readUnhandledRequests();
      for (let i = 0; i < pendingRequests.length; i += 1) {
        const req = pendingRequests[i];
        if (req.action !== 'stop') {
          continue;
        }
        const remaining = pendingRequests.filter(
          (candidate) => candidate.requestId !== req.requestId && !handledRequestIds.has(candidate.requestId),
        );
        const settled = await handleStop(req, remaining, stopReason);
        if (settled !== null) {
          return { settled, changed: true };
        }
      }
      return { settled: null, changed: false };
    }

    function hasPendingPauseOrStop() {
      return readUnhandledRequests().some((req) => req.action === 'pause' || req.action === 'stop');
    }

    async function applyPendingPauseOrStop() {
      if (!hasPendingPauseOrStop()) {
        return { settled: null, changed: false };
      }
      return handleControlRequests(currentStopReason());
    }

    async function resolveGateFix(step, st, { gateResult, gateEvidence, messageId }) {
      const eventFields = { messageId };
      const repair = await dispatchGateFix(step, st, gateResult);
      if (repair === true) {
        return { settled: null, changed: true };
      }
      const reason = `${gateEvidence} Fix dispatch failed: ${repair.error.message}`;
      if (!repair.proven) {
        return { settled: settleUnknownGate(step.id, st, reason, { eventFields }), changed: true };
      }
      st.status = 'failed';
      st.reason = reason;
      st.reasons = [reason];
      store.appendEvent(workflowId, {
        type: 'gate_fix_failed', runId, stepId: step.id, attempt: st.attempt,
        taskId: st.taskId ?? undefined, dispatchId: st.dispatchId, messageId,
        payload: { message: repair.error.message, proven: true },
      });
      await finishFailedGate(step.id, st, eventFields);
      return { settled: null, changed: true };
    }

    async function dispatchReportRepair(step, st, { reasons, messageId }) {
      const previousDispatchId = st.dispatchId;
      const previousTaskId = st.taskId;
      const repairPath = path.join(
        resolvedHome,
        'specs',
        workflowId,
        `${step.id}-report-repair-${st.reportRepairs + 1}.md`,
      );
      const requiredChecks =
        Array.isArray(step.requiredChecks) && step.requiredChecks.length > 0
          ? `Required checks (each must have status "passed"): ${JSON.stringify(step.requiredChecks)}.`
          : 'Checks: array of { name, status, evidence } (may be empty if no requiredChecks).';
      const repairContent = [
        `Your previous worker_done report for workflow ${workflowId}, step ${step.id} had a format problem.`,
        'Do not redo the task or modify files. Resend only worker_done with outcome "succeeded" and a valid JSON report body matching the required format.',
        '',
        `Validation errors: ${reasons.join('; ')}`,
        '',
        'Required JSON object:',
        JSON.stringify(
          {
            summary: '<non-empty string>',
            evidence: ['<non-empty string>'],
            checks: [{ name: '<check name>', status: 'passed', evidence: '<non-empty string>' }],
            blockers: [],
          },
          null,
          2,
        ),
        requiredChecks,
        'Valid check statuses: "passed", "failed", or "skipped".',
        'On Windows, write the JSON to a UTF-8 temp file outside the workspace and pass it with --body-file <path>.',
      ].join('\n');
      try {
        ensureDir(path.dirname(repairPath));
        writeFileAtomic(repairPath, repairContent);
      } catch (error) {
        return { error };
      }

      store.appendEvent(workflowId, {
        type: 'report_repair_intent',
        runId,
        stepId: step.id,
        attempt: st.attempt,
        dispatchId: previousDispatchId,
        taskId: previousTaskId,
        messageId,
        payload: {
          mode: 'follow_up',
          previousDispatchId,
          previousTaskId,
          specFile: repairPath,
          reasons,
        },
      });

      let started;
      try {
        started = await orca.send({
          dispatch: previousDispatchId,
          subject: `Resend report for ${step.id}`,
          bodyFile: repairPath,
        });
      } catch (error) {
        return { error };
      }

      const matchesFollowUp =
        started.delivery === 'follow_up' && started.followUpOf === previousDispatchId;
      if (
        started.runId !== runId ||
        !normalizeHandle(started.dispatchId) ||
        !normalizeHandle(started.taskId) ||
        dispatchToStepId.has(started.dispatchId) ||
        !matchesFollowUp
      ) {
        return { error: new Error('Report resend follow-up returned an unconfirmed or conflicting receipt.') };
      }

      st.reportRepairs += 1;
      st.attempts.push({
        attempt: st.attempt,
        dispatchId: previousDispatchId,
        status: 'failed',
        reason: `Report format invalid: ${reasons.join('; ')}`,
      });
      oldDispatchIds.add(previousDispatchId);
      dispatchToStepId.set(previousDispatchId, step.id);
      st.attempt += 1;
      st.dispatchId = started.dispatchId;
      st.taskId = started.taskId;
      st.terminal = started.terminal ?? st.terminal;
      if (st.terminal) {
        dispatchTerminals.set(st.dispatchId, st.terminal);
      }
      st.status = 'running';
      st.reason = null;
      st.reasons = [];
      st.verdict = null;
      st.summary = null;
      st.evidence = [];
      st.checks = [];
      st.attachments = undefined;
      st.startedAt = new Date().toISOString();
      st.endedAt = null;
      st.lastActivityAt = st.startedAt;
      st.window = started.keptOpen === true || st.window === 'retained' ? 'retained' : 'open';
      dispatchToStepId.set(started.dispatchId, step.id);
      updateStepLockDispatch(step.id, started.dispatchId, st.attempt);
      store.appendEvent(workflowId, {
        type: 'report_repair_dispatched',
        runId,
        stepId: step.id,
        attempt: st.attempt,
        taskId: st.taskId,
        dispatchId: st.dispatchId,
        messageId,
        payload: {
          mode: 'follow_up',
          previousDispatchId,
          previousTaskId,
          terminal: st.terminal ?? null,
          keptOpen: started.keptOpen === true,
          reasons,
        },
      });
      return true;
    }

    async function resolveReportRepair(step, st, { reasons, messageId }) {
      const repair = await dispatchReportRepair(step, st, { reasons, messageId });
      if (repair === true) {
        return { settled: null, changed: true };
      }
      st.reportRepairs = Math.max(st.reportRepairs, 1);
      const reason = `${reasons.join('; ')}; report resend was tried but failed: ${repair.error.message}`;
      st.status = 'failed';
      st.verdict = 'failed';
      st.reason = reason;
      st.reasons = [reason];
      store.appendEvent(workflowId, {
        type: 'report_repair_failed',
        runId,
        stepId: step.id,
        attempt: st.attempt,
        taskId: st.taskId ?? undefined,
        dispatchId: st.dispatchId ?? undefined,
        messageId,
        payload: { message: repair.error.message, reasons },
      });
      await tryReleaseFailedStepWriteLock(step.id);
      store.appendEvent(workflowId, {
        type: 'step_failed',
        runId,
        stepId: step.id,
        attempt: st.attempt,
        taskId: st.taskId ?? undefined,
        dispatchId: st.dispatchId ?? undefined,
        messageId,
        payload: { verdict: 'failed', reasons: st.reasons },
      });
      return { settled: null, changed: true };
    }

    async function drainDeferredReportRepairs() {
      let changed = false;
      for (const [stepId, deferred] of [...deferredReportRepairs.entries()]) {
        if (paused) {
          break;
        }
        const midControl = await applyPendingPauseOrStop();
        if (midControl.changed) {
          changed = true;
        }
        if (midControl.settled !== null) {
          return { settled: midControl.settled, changed: true };
        }
        if (paused) {
          break;
        }
        deferredReportRepairs.delete(stepId);
        const step = stepById.get(stepId);
        const st = stepStates.get(stepId);
        const repairOutcome = await resolveReportRepair(step, st, deferred);
        if (repairOutcome.settled !== null) {
          return { settled: repairOutcome.settled, changed: true };
        }
        if (repairOutcome.changed) {
          changed = true;
        }
      }
      return { settled: null, changed };
    }

    async function drainDeferredGateRepairs() {
      let changed = false;
      for (const [stepId, deferred] of [...deferredGateRepairs.entries()]) {
        if (paused) {
          break;
        }
        const midControl = await applyPendingPauseOrStop();
        if (midControl.changed) {
          changed = true;
        }
        if (midControl.settled !== null) {
          return { settled: midControl.settled, changed: true };
        }
        if (paused) {
          break;
        }
        deferredGateRepairs.delete(stepId);
        const step = stepById.get(stepId);
        const st = stepStates.get(stepId);
        const repairOutcome = await resolveGateFix(step, st, deferred);
        if (repairOutcome.settled !== null) {
          return { settled: repairOutcome.settled, changed: true };
        }
        if (repairOutcome.changed) {
          changed = true;
        }
      }
      return { settled: null, changed };
    }

    async function drainDeferredGateMessages() {
      let changed = false;
      for (const [stepId, entry] of [...deferredGateMessages.entries()]) {
        if (paused) {
          break;
        }
        const midControl = await applyPendingPauseOrStop();
        if (midControl.changed) {
          changed = true;
        }
        if (midControl.settled !== null) {
          return { settled: midControl.settled, changed: true };
        }
        if (paused) {
          break;
        }
        deferredGateMessages.delete(stepId);
        const result = await handleMessages([entry.message], entry.recovering);
        if (result.settled !== null) {
          return { settled: result.settled, changed: true };
        }
        if (result.changed) {
          changed = true;
        }
      }
      return { settled: null, changed };
    }

    function updateStepLockDispatch(stepId, dispatchId, attempt = undefined) {
      const step = stepById.get(stepId);
      if (!step || step.access !== 'write' || !source?.workspaceRoot) {
        return;
      }
      const lockIdentity = stepLockIdentity.get(stepId);
      const updated = writeLocks.updateDispatch({
        workflowId,
        stepId,
        workspaceRoot: source.workspaceRoot,
        dispatchId,
        ...(attempt !== undefined ? { attempt } : {}),
        ...(lockIdentity ? {
          owner: lockIdentity.owner,
          expectedAttempt: lockIdentity.attempt,
          expectedDispatchId: lockIdentity.dispatchId,
          key: lockIdentity.key,
        } : { owner }),
      });
      if (updated.updated && lockIdentity) {
        lockIdentity.dispatchId = dispatchId;
        if (attempt !== undefined) {
          lockIdentity.attempt = attempt;
        }
      }
    }

    function releaseStepWriteLock(stepId, overrides = null) {
      const step = stepById.get(stepId);
      const st = stepStates.get(stepId);
      if (!step || step.access !== 'write' || !source?.workspaceRoot) {
        return;
      }
      lockBlockedSteps.delete(stepId);
      const identity = overrides ?? stepLockIdentity.get(stepId);
      try {
        const released = writeLocks.release({
          workflowId,
          stepId,
          workspaceRoot: source.workspaceRoot,
          ...(identity ?? { owner }),
        });
        st.lockHeld = Boolean(released.busy || released.mismatch);
        if (released.released) {
          stepLockIdentity.delete(stepId);
        }
      } catch (error) {
        process.stderr.write(
          `Failed to release write lock for "${workflowId}/${stepId}": ${error.message}\n`,
        );
      }
    }

    function canAllowAutoKeptOpenForStop(stepId, st) {
      const step = stepById.get(stepId);
      const dispatchId = normalizeHandle(st?.dispatchId);
      const taskId = normalizeHandle(st?.taskId);
      const terminal = normalizeHandle(st?.terminal);
      if (!step || !isAgyGatedStep(step) || !dispatchId || !taskId || !terminal ||
          typeof runId !== 'string' || runId.length === 0 ||
          typeof st?.attempt !== 'number' || !Number.isInteger(st.attempt) || st.attempt < 1) {
        return false;
      }
      if (store.isWindowKeptOpen(workflowId, terminal)) {
        return false;
      }
      const { events, tailCorrupt } = store.readEvents(workflowId);
      if (tailCorrupt) {
        return false;
      }
      const retention = analyzeStepRetention(events, stepId, runId);
      if (retention.stepUserKept || retention.userKeptDispatches.has(dispatchId) ||
          retention.userKeptTerminals.has(terminal)) {
        return false;
      }
      const visited = new Set();
      let expectedDispatchId = dispatchId;
      let expectedTaskId = taskId;
      let expectedAttempt = st.attempt;
      while (true) {
        if (visited.has(expectedDispatchId)) {
          return false;
        }
        visited.add(expectedDispatchId);
        const record = retention.dispatchRecords.get(expectedDispatchId);
        if (!record || record.conflict || record.runId !== runId ||
            record.attempt !== expectedAttempt || record.taskId !== expectedTaskId ||
            record.terminal !== terminal ||
            retention.attemptDispatches.get(record.attempt)?.size !== 1) {
          return false;
        }
        if (record.type === 'gate_fix_dispatched' && record.mode === 'follow_up') {
          if (!record.previousDispatchId || !record.previousTaskId ||
              record.previousDispatchId === record.dispatchId || record.attempt < 2) {
            return false;
          }
          expectedDispatchId = record.previousDispatchId;
          expectedTaskId = record.previousTaskId;
          expectedAttempt = record.attempt - 1;
          continue;
        }
        return record.keptOpen === true;
      }
    }

    async function releaseRetainedWorker(st, expectedRun = runId) {
      if (typeof orca?.workerRelease !== 'function' || !normalizeHandle(st?.dispatchId)) {
        return { released: false, window: st?.window };
      }
      try {
        const result = await orca.workerRelease({ dispatch: st.dispatchId });
        if (result?.dispatchId === st.dispatchId && result?.state === 'released') {
          return { released: true, window: 'released' };
        }
        return { released: false, window: result?.state === 'retained' ? 'retained' : st?.window };
      } catch {
        const recheck = await proveWorkerEnded(orca, st, expectedRun);
        if (recheck.ended) {
          return { released: true, window: recheck.window ?? 'released' };
        }
        return { released: false, window: recheck.window ?? st?.window };
      }
    }

    async function cleanupRetainedAcceptedSteps() {
      const pendingCleanup = [];
      const turnWaitDeadline = Date.now() + RELEASE_TURN_WAIT_LIMIT_MS;
      const { events, tailCorrupt } = store.readEvents(workflowId);
      if (tailCorrupt) {
        for (const [stepId, st] of stepStates) {
          const step = stepById.get(stepId);
          if (st.status === 'accepted' && isAgyGatedStep(step) &&
              normalizeHandle(st.dispatchId) && st.window === 'retained') {
            pendingCleanup.push(buildCleanupEntry(st.dispatchId));
          }
        }
        return pendingCleanup;
      }

      for (const [stepId, st] of stepStates) {
        const step = stepById.get(stepId);
        if (st.status !== 'accepted' || !isAgyGatedStep(step) || !normalizeHandle(st.dispatchId)) {
          continue;
        }
        const retention = analyzeStepRetention(events, stepId, runId);
        if (retention.releasedWindows.has(st.dispatchId)) {
          st.window = retention.releasedWindows.get(st.dispatchId);
          continue;
        }
        if (st.window === 'released' || st.window === 'recycled') {
          continue;
        }
        if (st.window !== 'retained' && !retention.retainedDispatches.has(st.dispatchId)) {
          continue;
        }
        if (!isRetentionAllowed(step, retention, st.dispatchId, st.terminal) ||
            store.isWindowKeptOpen(workflowId, st.terminal)) {
          continue;
        }
        const options = buildRetainedWorkerProofOptions({
          step,
          events,
          stepId,
          st,
          runId,
          requireAccepted: true,
        });
        const initialProof = await proveWorkerEnded(orca, st, runId, options);
        const proof = await waitForRetainedWorkerProof({
          initialProof,
          recheck: () => proveWorkerEnded(orca, st, runId, options),
          allowAcceptedSettledRetained: options.allowAcceptedSettledRetained,
          turnWaitDeadline,
        });
        if (proof.ended) {
          if (proof.window !== undefined) {
            st.window = proof.window;
          }
          continue;
        }
        if (!proof.releasableRetained) {
          pendingCleanup.push(buildCleanupEntry(st.dispatchId));
          continue;
        }
        if (store.isWindowKeptOpen(workflowId, st.terminal)) continue;
        const releaseResult = await releaseRetainedWorker(st, runId);
        if (!releaseResult.released) {
          pendingCleanup.push(buildCleanupEntry(st.dispatchId));
          continue;
        }
        st.window = releaseResult.window;
        store.appendEvent(workflowId, {
          type: 'worker_released',
          ...(runId !== null ? { runId } : {}),
          stepId,
          attempt: st.attempt,
          ...(st.taskId !== null ? { taskId: st.taskId } : {}),
          dispatchId: st.dispatchId,
          payload: {
            window: releaseResult.window,
            releasedBy: workflowId,
            reason: 'step_accepted',
          },
        });
      }
      return pendingCleanup;
    }

    function mergePendingCleanup(...lists) {
      const merged = [];
      const seen = new Set();
      for (const list of lists) {
        for (const entry of list ?? []) {
          const key = entry?.dispatchId ?? null;
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(entry);
          }
        }
      }
      return merged;
    }

    async function safeCleanupRetainedAcceptedSteps() {
      try {
        return await cleanupRetainedAcceptedSteps();
      } catch (error) {
        const fallback = [];
        const seen = new Set();
        for (const [stepId, st] of stepStates) {
          const step = stepById.get(stepId);
          if (st.status !== 'accepted' || !isAgyGatedStep(step) ||
              !normalizeHandle(st.dispatchId) || st.window !== 'retained' ||
              seen.has(st.dispatchId)) {
            continue;
          }
          let userKept = false;
          try {
            userKept = store.isWindowKeptOpen(workflowId, st.terminal);
          } catch {
            userKept = false;
          }
          if (!userKept) {
            seen.add(st.dispatchId);
            fallback.push(buildCleanupEntry(st.dispatchId));
          }
        }
        process.stderr.write(
          `Failed to clean up retained accepted steps for "${workflowId}": ${error.message}\n`,
        );
        return fallback;
      }
    }

    async function tryReleaseFailedStepWriteLock(stepId) {
      const step = stepById.get(stepId);
      const st = stepStates.get(stepId);
      if (!st?.dispatchId) {
        return;
      }
      const { events, tailCorrupt } = store.readEvents(workflowId);
      const allowReleaseRetained = !tailCorrupt &&
        !store.isWindowKeptOpen(workflowId, st.terminal) &&
        isWorkflowRetainedDispatch(step, events, stepId, st.dispatchId, st.terminal);
      const proof = await proveWorkerEnded(orca, st, runId, { allowReleaseRetained });
      lastLockProbeAt.set(stepId, Date.now());
      if (proof.window !== undefined) {
        st.window = proof.window;
      }
      if (proof.ended) {
        releaseStepWriteLock(stepId);
        return;
      }
      if (allowReleaseRetained && proof.releasableRetained) {
        const releaseResult = await releaseRetainedWorker(st, runId);
        if (releaseResult.released) {
          st.window = releaseResult.window;
          store.appendEvent(workflowId, {
            type: 'worker_released',
            ...(runId !== null ? { runId } : {}),
            stepId,
            attempt: st.attempt,
            ...(st.taskId !== null ? { taskId: st.taskId } : {}),
            dispatchId: st.dispatchId,
            payload: {
              window: releaseResult.window,
              releasedBy: workflowId,
              reason: 'step_failed',
            },
          });
          releaseStepWriteLock(stepId);
        }
      }
    }

    async function reclaimStoppedWriter(holder) {
      if (!holder.dispatchId || holder.workflowId === workflowId) {
        return false;
      }
      const snapshot = store.readSnapshot(holder.workflowId);
      const writer = snapshot?.steps?.[holder.stepId];
      if (!TERMINAL_WORKFLOW_STATUSES.has(snapshot?.status) || !RECLAIMABLE_WRITER_STATUSES.has(writer?.status) ||
          writer.attempt !== holder.attempt || writer.dispatchId !== holder.dispatchId ||
          store.readOwnership(holder.workflowId)) {
        return false;
      }
      const holderPlan = store.readPlan(holder.workflowId);
      const holderStep = holderPlan?.steps?.find((entry) => entry.id === holder.stepId) ?? null;
      const { events: holderEvents, tailCorrupt } = store.readEvents(holder.workflowId);
      const proofOptions = buildRetainedWorkerProofOptions({
        step: holderStep,
        events: holderEvents,
        stepId: holder.stepId,
        st: writer,
        runId: snapshot.runId,
        tailCorrupt,
        userKept: store.isWindowKeptOpen(holder.workflowId, writer.terminal),
      });
      const proof = await proveWorkerEnded(orca, writer, snapshot.runId, proofOptions);
      if (!proof.ended && !proof.releasableRetained) {
        return false;
      }
      let claim;
      try {
        claim = store.acquireOwnership(holder.workflowId, { owner, pid: process.pid });
      } catch (error) {
        if (error?.code === 'OWNERSHIP_HELD') {
          return false;
        }
        throw error;
      }
      try {
        const latest = store.readSnapshot(holder.workflowId);
        const latestWriter = latest?.steps?.[holder.stepId];
        if (!TERMINAL_WORKFLOW_STATUSES.has(latest?.status) || !RECLAIMABLE_WRITER_STATUSES.has(latestWriter?.status) ||
            latest.lastSeq !== snapshot.lastSeq || latestWriter?.dispatchId !== holder.dispatchId ||
            latestWriter?.attempt !== holder.attempt) {
          return false;
        }
        const holderSource = store.readSource(holder.workflowId);
        if (!holderSource?.workspaceRoot) {
          return false;
        }
        let nextWindow = proof.window ?? latestWriter.window;
        let releasedWorker = false;
        if (!proof.ended && proof.releasableRetained) {
          if (store.isWindowKeptOpen(holder.workflowId, latestWriter.terminal)) {
            return false;
          }
          const releaseResult = await releaseRetainedWorker(latestWriter, latest.runId);
          if (!releaseResult.released) {
            return false;
          }
          nextWindow = releaseResult.window;
          releasedWorker = true;
        }
        const { released } = writeLocks.release({
          workflowId: holder.workflowId,
          stepId: holder.stepId,
          workspaceRoot: holderSource.workspaceRoot,
          attempt: holder.attempt,
          dispatchId: holder.dispatchId,
          ...(holder.owner !== undefined ? { owner: holder.owner } : {}),
          ...(holder.key !== undefined ? { key: holder.key } : {}),
        });
        if (released) {
          latest.steps[holder.stepId].lockHeld = false;
          latest.steps[holder.stepId].window = nextWindow;
          if (releasedWorker) {
            store.appendEvent(holder.workflowId, {
              type: 'worker_released',
              ...(latest.runId ? { runId: latest.runId } : {}),
              stepId: holder.stepId,
              attempt: latestWriter.attempt,
              ...(latestWriter.taskId ? { taskId: latestWriter.taskId } : {}),
              dispatchId: latestWriter.dispatchId,
              payload: {
                window: nextWindow,
                releasedBy: workflowId,
                reason: 'reclaimed_stopped_writer',
              },
            }, { ownership: claim });
            delete latest.lastSeq;
          }
          store.writeSnapshot(holder.workflowId, latest, { ownership: claim });
        }
        return released;
      } finally {
        store.releaseOwnership(holder.workflowId, claim);
      }
    }

    function rememberAccepted(id, st) {
      accepted[id] = {
        summary: st.summary,
        evidence: [...st.evidence],
        checks: st.checks,
        ...(st.attachments !== undefined ? { attachments: st.attachments } : {}),
      };
    }

    function schedulerState() {
      const steps = {};
      for (const [id, st] of stepStates) {
        steps[id] = {
          status: SCHEDULER_VALID_STATUSES.has(st.status) ? st.status : 'failed',
          attempt: st.attempt,
        };
      }
      return { steps };
    }

    function sameWorkflowLockHoldersFor(stepId) {
      const peers = conflictMap.get(stepId);
      if (!peers) {
        return [];
      }
      const holders = [];
      for (const peerId of peers) {
        const peer = stepStates.get(peerId);
        if (!peer) {
          continue;
        }
        if (WRITE_HOLDING_STATUSES.has(peer.status)) {
          return [];
        }
        if (peer.lockHeld && RECLAIMABLE_WRITER_STATUSES.has(peer.status)) {
          holders.push(peerId);
        }
      }
      return holders;
    }

    function sameWorkflowLockWaitReasons(schedule) {
      const blockedIds = new Set((schedule?.blocked ?? []).map((entry) => entry.stepId));
      const reasons = new Map();
      for (const [stepId, st] of stepStates) {
        const step = stepById.get(stepId);
        if (st.status !== 'pending' || step.access !== 'write' || blockedIds.has(stepId)) {
          continue;
        }
        const holders = sameWorkflowLockHoldersFor(stepId);
        if (holders.length === 0) {
          continue;
        }
        const detail = holders.length === 1
          ? `step "${holders[0]}" (${stepStates.get(holders[0]).status})`
          : holders.map((id) => `"${id}" (${stepStates.get(id).status})`).join(', ');
        reasons.set(stepId, `Waiting for write lock held by ${detail}.`);
      }
      return reasons;
    }

    async function reprobeFinishedWriteLockHolders() {
      const schedule = nextDispatchable(plan, schedulerState(), plan.maxParallel);
      const blockedIds = new Set(schedule.blocked.map((entry) => entry.stepId));
      const peerIds = new Set();
      for (const [stepId, st] of stepStates) {
        const step = stepById.get(stepId);
        if (st.status !== 'pending' || step.access !== 'write' || blockedIds.has(stepId)) {
          continue;
        }
        for (const holderId of sameWorkflowLockHoldersFor(stepId)) {
          peerIds.add(holderId);
        }
      }
      let changed = false;
      const nowMs = Date.now();
      for (const peerId of peerIds) {
        const peer = stepStates.get(peerId);
        if (!peer?.dispatchId || nowMs - (lastLockProbeAt.get(peerId) ?? 0) < LOCK_WAIT_BACKOFF_MS) {
          continue;
        }
        const prevLockHeld = peer.lockHeld;
        const prevWindow = peer.window;
        await tryReleaseFailedStepWriteLock(peerId);
        if (peer.lockHeld !== prevLockHeld || peer.window !== prevWindow) {
          changed = true;
        }
      }
      return changed;
    }

    function blockedMapFromSchedule(schedule) {
      const map = new Map();
      for (const entry of schedule.blocked) {
        map.set(entry.stepId, entry.reason);
      }
      for (const [stepId, reason] of lockBlockedSteps) {
        if (stepStates.get(stepId)?.status === 'pending' && !map.has(stepId)) {
          map.set(stepId, reason);
        }
      }
      for (const [stepId, reason] of sameWorkflowLockWaitReasons(schedule)) {
        if (!map.has(stepId)) {
          map.set(stepId, reason);
        }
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
          checks: Array.isArray(st.checks) ? structuredClone(st.checks) : [],
          ...(st.attachments !== undefined ? { attachments: structuredClone(st.attachments) } : {}),
          specFile: st.specFile,
          startedAt: st.startedAt,
          endedAt: st.endedAt,
          lastActivityAt: st.lastActivityAt,
          stalled: Boolean(st.stalled),
          ...(st.lockHeld ? { lockHeld: true } : {}),
          question: cloneQuestion(st.question),
          window: st.window ?? 'unknown',
          attempts: cloneAttempts(st.attempts),
          terminal: st.terminal ?? null,
          ...(st.agentWait !== undefined
            ? { agentWait: st.agentWait === null ? null : structuredClone(st.agentWait) }
            : {}),
          gate: st.gate ? structuredClone(st.gate) : null,
          gateFixes: st.gateFixes,
          ...(st.retryOfDispatchId ? { retryOfDispatchId: st.retryOfDispatchId } : {}),
          ...(st.retryOfTaskId ? { retryOfTaskId: st.retryOfTaskId } : {}),
          ...(st.retryMode ? { retryMode: st.retryMode } : {}),
        };
      }
      return {
        status,
        startedAt: workflowStartedAt,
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
        if (st.status === 'failed' || st.status === 'unknown') {
          if (st.reasons.length > 0) {
            reasons.push(`Step "${id}" ${st.status}: ${st.reasons.join('; ')}`);
          } else if (st.reason) {
            reasons.push(`Step "${id}" ${st.status}: ${st.reason}`);
          } else {
            reasons.push(`Step "${id}" ${st.status}.`);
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

    function buildResultSteps(blockedMap) {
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
          checks: Array.isArray(st.checks) ? structuredClone(st.checks) : [],
          ...(st.attachments !== undefined ? { attachments: structuredClone(st.attachments) } : {}),
          startedAt: st.startedAt,
          endedAt: st.endedAt,
          window: st.window ?? 'unknown',
          attempts: cloneAttempts(st.attempts),
          terminal: st.terminal ?? null,
          gate: st.gate ? structuredClone(st.gate) : null,
          gateFixes: st.gateFixes,
        };
      }
      return resultSteps;
    }

    function sameResultStep(priorEntry, currentEntry) {
      if (!priorEntry || typeof priorEntry !== 'object') {
        return false;
      }
      return (
        priorEntry.status === currentEntry.status &&
        priorEntry.attempt === currentEntry.attempt &&
        (priorEntry.dispatchId ?? null) === (currentEntry.dispatchId ?? null) &&
        (priorEntry.taskId ?? null) === (currentEntry.taskId ?? null) &&
        (priorEntry.verdict ?? null) === (currentEntry.verdict ?? null) &&
        isDeepStrictEqual(priorEntry.reasons ?? [], currentEntry.reasons ?? []) &&
        (priorEntry.summary ?? null) === (currentEntry.summary ?? null) &&
        isDeepStrictEqual(priorEntry.evidence ?? [], currentEntry.evidence ?? []) &&
        isDeepStrictEqual(priorEntry.checks ?? [], currentEntry.checks ?? []) &&
        isDeepStrictEqual(priorEntry.attachments, currentEntry.attachments) &&
        (priorEntry.startedAt ?? null) === (currentEntry.startedAt ?? null) &&
        (priorEntry.endedAt ?? null) === (currentEntry.endedAt ?? null) &&
        (priorEntry.window ?? 'unknown') === (currentEntry.window ?? 'unknown') &&
        isDeepStrictEqual(priorEntry.attempts ?? [], currentEntry.attempts ?? []) &&
        (priorEntry.terminal ?? null) === (currentEntry.terminal ?? null) &&
        isDeepStrictEqual(priorEntry.gate ?? null, currentEntry.gate ?? null) &&
        (priorEntry.gateFixes ?? 0) === (currentEntry.gateFixes ?? 0)
      );
    }

    function sameResultSteps(priorSteps, currentSteps) {
      if (!priorSteps || typeof priorSteps !== 'object') {
        return false;
      }
      const keys = Object.keys(currentSteps);
      if (Object.keys(priorSteps).length !== keys.length) {
        return false;
      }
      return keys.every((id) => sameResultStep(priorSteps[id], currentSteps[id]));
    }

    function settle({ status, reasons = null, pendingCleanup = [], receipts = [] }) {
      const schedule = nextDispatchable(plan, schedulerState(), plan.maxParallel);
      const blockedMap = blockedMapFromSchedule(schedule);
      workflowStatus = status;

      const resultSteps = buildResultSteps(blockedMap);

      const mergedCleanup = [...pendingCleanup];
      const cleanupDispatches = new Set(mergedCleanup.map((entry) => entry.dispatchId));
      for (const st of stepStates.values()) {
        if (st.lockHeld && !cleanupDispatches.has(st.dispatchId)) {
          cleanupDispatches.add(st.dispatchId);
          mergedCleanup.push(buildCleanupEntry(st.dispatchId));
        }
      }

      let finalReasons = reasons;
      if (finalReasons === null) {
        finalReasons = status === 'failed' ? buildFailureReasons(blockedMap) : [];
      }

      const result = store.writeResult(workflowId, {
        status,
        steps: resultSteps,
        reasons: finalReasons,
        pendingCleanup: mergedCleanup,
        deliveries: [],
        settlement: {
          runId,
          afterSeq: store.readEvents(workflowId).events.at(-1)?.seq ?? 0,
          receipts: receipts.map(({ req, outcome, reason }) => ({ requestId: req.requestId, action: req.action, outcome, reason })),
        },
      });

      appendSettlement(result);
      restoreSettlementReceipts(result);
      rejectRemainingRequests('workflow already settled');
      store.writeSnapshot(workflowId, snapshotFor(status, blockedMap));
      return { workflowId, status, runId, result };
    }

    function appendSettlement(result) {
      const { status, version, reasons, pendingCleanup } = result;
      const [step] = plan.steps;
      const only = plan.steps.length === 1 ? result.steps[step.id] : null;
      return store.appendEvent(workflowId, {
        type: 'settled',
        ...(runId !== null ? { runId } : {}),
        ...(only ? { stepId: step.id, attempt: only.attempt } : {}),
        ...(only?.taskId ? { taskId: only.taskId } : {}),
        ...(only?.dispatchId ? { dispatchId: only.dispatchId } : {}),
        payload: { status, version, reasons, pendingCleanup },
      });
    }

    function restoreSettlementReceipts(result) {
      for (const receipt of result.settlement?.receipts ?? []) {
        writeReceipt(receipt, receipt.outcome, receipt.reason);
      }
    }

    function restoreControlReceipts(events) {
      const requests = new Map();
      for (const req of store.readControlRequests(workflowId).requests) {
        if (typeof req.requestId === 'string' && !requests.has(req.requestId)) {
          requests.set(req.requestId, req);
        }
      }
      for (const ev of events) {
        const [action, outcome] = JOURNALED_CONTROLS.get(ev.type) ?? [];
        const req = requests.get(ev.requestId);
        if (req && req.action === action) {
          writeReceipt(req, outcome, outcome === 'rejected' ? ev.payload?.reason ?? null : null);
        }
      }
    }

    function failAllAndSettle(reason) {
      const nowIso = new Date().toISOString();
      for (const st of stepStates.values()) {
        st.status = 'failed';
        st.reason = reason;
        st.reasons = [reason];
        st.endedAt = nowIso;
      }
      return settle({ status: 'failed', reasons: [reason] });
    }

    function hasActiveWriteConflict(stepId) {
      const peers = conflictMap.get(stepId);
      if (!peers) {
        return false;
      }
      for (const peerId of peers) {
        const peer = stepStates.get(peerId);
        if (peer.lockHeld || WRITE_HOLDING_STATUSES.has(peer.status)) {
          return true;
        }
      }
      return false;
    }

    function dispatchableSchedulerState({ ignoreLockBlocked = false } = {}) {
      const steps = {};
      for (const [id, st] of stepStates) {
        const step = stepById.get(id);
        const maskedConflict =
          st.status === 'pending' && step.access === 'write' && hasActiveWriteConflict(id);
        const maskedLock =
          ignoreLockBlocked && st.status === 'pending' && lockBlockedSteps.has(id);
        steps[id] = {
          status:
            maskedConflict || maskedLock
              ? 'awaiting_acceptance'
              : SCHEDULER_VALID_STATUSES.has(st.status)
                ? st.status
                : 'failed',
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

    function hasLockWaitingSteps(schedule = null) {
      for (const [stepId] of lockBlockedSteps) {
        if (stepStates.get(stepId)?.status === 'pending') {
          return true;
        }
      }
      const effectiveSchedule = schedule ?? nextDispatchable(plan, schedulerState(), plan.maxParallel);
      return sameWorkflowLockWaitReasons(effectiveSchedule).size > 0;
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

    async function settleEvaluation(evaluation) {
      const pendingCleanup = await cleanupRetainedAcceptedSteps();
      if (evaluation.settleStatus !== 'unknown') {
        return settle({ status: evaluation.settleStatus, pendingCleanup });
      }
      const seenDispatches = new Set(pendingCleanup.map((entry) => entry.dispatchId || null));
      const addCleanup = (dispatchId) => {
        const key = dispatchId || null;
        if (!seenDispatches.has(key)) {
          seenDispatches.add(key);
          pendingCleanup.push(buildCleanupEntry(key));
        }
      };
      for (const entry of collectActivePendingCleanup()) {
        addCleanup(entry.dispatchId);
      }
      const reasons = [];
      for (const [id, st] of stepStates) {
        if (st.status !== 'unknown') {
          continue;
        }
        addCleanup(st.dispatchId);
        if (st.reasons.length > 0) {
          reasons.push(`Step "${id}" unknown: ${st.reasons.join('; ')}`);
        } else if (st.reason) {
          reasons.push(`Step "${id}" unknown: ${st.reason}`);
        } else {
          reasons.push(`Step "${id}" unknown.`);
        }
      }
      return settle({ status: 'unknown', reasons, pendingCleanup });
    }

    function evaluateWorkflow() {
      const schedule = nextDispatchable(plan, schedulerState(), plan.maxParallel);
      const blockedMap = blockedMapFromSchedule(schedule);

      let allAccepted = true;
      let hasRunningOrDispatching = false;
      let hasHumanWait = false;
      let hasUnblockedPending = false;
      let hasUnknownStep = false;

      for (const [id, st] of stepStates) {
        if (st.status !== 'accepted') {
          allAccepted = false;
        }
        if (st.status === 'unknown') {
          hasUnknownStep = true;
        } else if (st.status === 'dispatching' || st.status === 'running') {
          hasRunningOrDispatching = true;
        } else if (st.status === 'waiting_human' || st.status === 'awaiting_acceptance') {
          hasHumanWait = true;
        } else if (st.status === 'pending' && !schedule.blocked.some((b) => b.stepId === id)) {
          hasUnblockedPending = true;
        }
      }

      if (hasUnknownStep) {
        return { settleStatus: 'unknown', status: 'unknown', schedule, blockedMap };
      }

      if (allAccepted) {
        return { settleStatus: 'succeeded', status: 'succeeded', schedule, blockedMap };
      }

      if (awaitControlActive && !hasRunningOrDispatching && !hasHumanWait && !hasUnblockedPending) {
        if (awaitControlDeadline === null || Date.now() < awaitControlDeadline) {
          return { settleStatus: null, status: 'waiting', schedule, blockedMap };
        }
        awaitControlActive = false;
      }

      if (!hasRunningOrDispatching && !hasHumanWait && !hasUnblockedPending) {
        return { settleStatus: 'failed', status: 'failed', schedule, blockedMap };
      }

      if (paused) {
        return { settleStatus: null, status: 'paused', schedule, blockedMap };
      }

      const hasLockWaiting = hasLockWaitingSteps(schedule);
      const hasDispatchableNow =
        nextDispatchable(plan, dispatchableSchedulerState(), plan.maxParallel).ready.length > 0;
      if (!hasRunningOrDispatching && !hasDispatchableNow && hasHumanWait) {
        return { settleStatus: null, status: 'waiting', schedule, blockedMap };
      }

      if (!hasRunningOrDispatching && !hasHumanWait && !hasDispatchableNow && !hasLockWaiting) {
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
        if (extra.action === 'stop' && extra.params?.stopScope === undefined) {
          receipts.push({ req: extra, outcome: 'applied', reason: stopReceiptReason });
        } else {
          receipts.push({ req: extra, outcome: 'rejected', reason: 'workflow stopped' });
        }
      }
      return receipts;
    }

    function cancelStep(st, reason) {
      st.status = 'cancelled';
      st.reason = reason;
      st.reasons = [reason];
      st.endedAt = new Date().toISOString();
      st.question = null;
      st.stalled = false;
    }

    function releasePreIntentWriteLock(stepId, st) {
      if (st.status !== 'pending' || !st.lockHeld || st.dispatchId !== null || !source?.workspaceRoot) {
        return;
      }
      const lock = writeLocks.list({ workspaceRoot: source.workspaceRoot }).find((entry) =>
        entry.workflowId === workflowId && entry.stepId === stepId);
      if (lock?.attempt !== st.attempt + 1 || lock.dispatchId !== null) {
        return;
      }
      const { events, tailCorrupt } = store.readEvents(workflowId);
      if (tailCorrupt || events.some((event) => event.stepId === stepId && event.attempt === lock.attempt &&
          (event.dispatchId || ['dispatch_intent', 'dispatched', 'dispatch_failed', 'intent_adopted', 'intent_unresolved'].includes(event.type)))) {
        return;
      }
      const known = stepLockIdentity.get(stepId);
      releaseStepWriteLock(stepId, {
        owner: known?.owner ?? lock.owner ?? null,
        attempt: st.attempt + 1,
        dispatchId: null,
        key: known?.key ?? lock.key,
      });
    }

    function cancelUnfinishedSteps(stopReason) {
      for (const [stepId, st] of stepStates) {
        releasePreIntentWriteLock(stepId, st);
        if (st.status === 'pending' || st.status === 'awaiting_acceptance') {
          cancelStep(st, stopReason);
        }
      }
    }

    function stopProven(stopResult, dispatchId) {
      return Boolean(stopResult) && stopResult.dispatchId === dispatchId && stopResult.state === 'stopped' &&
        stopResult.processAction === CLOSED_TERMINAL_ACTION;
    }

    async function stopActiveStepWorker(stepId, st, releaseReason) {
      const allowAutoKeptOpen = canAllowAutoKeptOpenForStop(stepId, st);
      const proofOptions = {
        forStop: true,
        allowAutoKeptOpen,
        allowReleaseRetained: allowAutoKeptOpen,
      };
      const releaseIfOwned = async (candidate, { allowLiveSettled = false } = {}) => {
        if (!allowAutoKeptOpen || store.isWindowKeptOpen(workflowId, st.terminal)) {
          return null;
        }
        if (!candidate.releasableRetained && !(allowLiveSettled && candidate.authorizedToStop)) {
          return null;
        }
        const releaseResult = await releaseRetainedWorker(st, runId);
        if (!releaseResult.released) {
          return { released: false };
        }
        store.appendEvent(workflowId, {
          type: 'worker_released',
          ...(runId !== null ? { runId } : {}),
          stepId,
          attempt: st.attempt,
          ...(st.taskId !== null ? { taskId: st.taskId } : {}),
          dispatchId: st.dispatchId,
          payload: {
            window: releaseResult.window,
            releasedBy: workflowId,
            reason: releaseReason,
          },
        });
        return { released: true, window: releaseResult.window };
      };

      const proof = await proveWorkerEnded(orca, st, runId, proofOptions);
      if (proof.ended) {
        return { stopped: true, window: proof.window };
      }

      const errors = proof.error === undefined ? [] : [proof.error];
      const canCallStop = proof.authorizedToStop &&
        (!allowAutoKeptOpen || !store.isWindowKeptOpen(workflowId, st.terminal));
      if (!canCallStop) {
        const released = await releaseIfOwned(proof);
        if (released?.released) {
          return { stopped: true, window: released.window };
        }
        return { stopped: false, errors, stopAttempted: false };
      }

      let stopResult;
      try {
        stopResult = await orca.workerStop({ dispatch: st.dispatchId });
      } catch (error) {
        errors.push(error?.message);
        const proof2 = await proveWorkerEnded(orca, st, runId, proofOptions);
        if (proof2.ended) {
          return { stopped: true, window: proof2.window };
        }
        if (proof2.error !== undefined) {
          errors.push(proof2.error);
        }
        return { stopped: false, errors, stopAttempted: true };
      }

      if (stopProven(stopResult, st.dispatchId)) {
        return { stopped: true, window: 'released' };
      }

      const proof2 = await proveWorkerEnded(orca, st, runId, proofOptions);
      if (proof2.ended) {
        return { stopped: true, window: proof2.window };
      }
      if (proof2.error !== undefined) {
        errors.push(proof2.error);
      }

      const settledNoClose =
        stopResult?.dispatchId === st.dispatchId &&
        stopResult?.processAction === 'none' &&
        isSettledWorkerState(stopResult?.state);
      const released = await releaseIfOwned(proof2, { allowLiveSettled: settledNoClose });
      if (released?.released) {
        return { stopped: true, window: released.window };
      }
      if (released && !released.released) {
        const proof3 = await proveWorkerEnded(orca, st, runId, proofOptions);
        if (proof3.ended) {
          return { stopped: true, window: proof3.window };
        }
        if (proof3.error !== undefined) {
          errors.push(proof3.error);
        }
      }

      return {
        stopped: false,
        errors,
        stopAttempted: true,
        processAction: stopResult?.processAction,
      };
    }

    function currentStopScopeActiveList() {
      const list = [];
      for (const [stepId, st] of stepStates) {
        if (WRITE_HOLDING_STATUSES.has(st.status)) {
          list.push({
            stepId,
            attempt: st.attempt,
            dispatchId: st.dispatchId ?? null,
          });
        }
      }
      list.sort((a, b) => (a.stepId < b.stepId ? -1 : a.stepId > b.stepId ? 1 : 0));
      return list;
    }

    function validateStopScope(stopScope) {
      if (stopScope === undefined) {
        return { ok: true };
      }
      if (!stopScope || typeof stopScope !== 'object' || Array.isArray(stopScope)) {
        return { ok: false, reason: 'invalid stop scope' };
      }
      if (
        typeof stopScope.lastSeq !== 'number' ||
        !Number.isSafeInteger(stopScope.lastSeq) ||
        stopScope.lastSeq < 0 ||
        !Array.isArray(stopScope.active)
      ) {
        return { ok: false, reason: 'invalid stop scope' };
      }
      let prevStepId = null;
      for (const entry of stopScope.active) {
        if (
          !entry ||
          typeof entry !== 'object' ||
          Array.isArray(entry) ||
          typeof entry.stepId !== 'string' ||
          entry.stepId.trim().length === 0 ||
          typeof entry.attempt !== 'number' ||
          !Number.isSafeInteger(entry.attempt) ||
          entry.attempt < 0 ||
          (entry.dispatchId !== null && typeof entry.dispatchId !== 'string')
        ) {
          return { ok: false, reason: 'invalid stop scope' };
        }
        if (prevStepId !== null && !(prevStepId < entry.stepId)) {
          return { ok: false, reason: 'invalid stop scope' };
        }
        prevStepId = entry.stepId;
      }

      const actual = currentStopScopeActiveList();
      if (stopScope.active.length !== actual.length) {
        return { ok: false, reason: 'stale stop scope' };
      }
      for (let i = 0; i < actual.length; i += 1) {
        const exp = stopScope.active[i];
        const act = actual[i];
        if (
          exp.stepId !== act.stepId ||
          exp.attempt !== act.attempt ||
          exp.dispatchId !== act.dispatchId
        ) {
          return { ok: false, reason: 'stale stop scope' };
        }
      }
      return { ok: true };
    }

    async function handleStop(req, remainingRequests, stopReason) {
      const scopeCheck = validateStopScope(req.params?.stopScope);
      if (!scopeCheck.ok) {
        writeReceipt(req, 'rejected', scopeCheck.reason);
        return null;
      }

      const active = [...stepStates].filter(([, st]) => ACTIVE_STEP_STATUSES.has(st.status) ||
        (st.status === 'awaiting_acceptance' && st.lockHeld));
      if (active.length === 0) {
        cancelUnfinishedSteps(stopReason);
        const retainedCleanup = await safeCleanupRetainedAcceptedSteps();
        return settle({
          status: 'cancelled',
          reasons: [stopReason],
          pendingCleanup: mergePendingCleanup(retainedCleanup),
          receipts: buildStopReceipts(req, remainingRequests, null),
        });
      }

      workflowStatus = 'stopping';
      store.writeSnapshot(workflowId, snapshotFor(workflowStatus));

      const pendingCleanup = [];
      const stopErrors = [];
      for (const [stepId, st] of active) {
        const stopOutcome = await stopActiveStepWorker(stepId, st, 'workflow_stopped');
        if (stopOutcome.stopped) {
          cancelStep(st, stopReason);
          st.window = stopOutcome.window;
          releaseStepWriteLock(stepId);
          continue;
        }

        const uniqueStepErrors = [...new Set(stopOutcome.errors.filter((error) => error !== undefined))];
        st.reason = 'stop not proven';
        st.reasons = [st.reason, ...uniqueStepErrors];
        stopErrors.push(...uniqueStepErrors);
        pendingCleanup.push(buildCleanupEntry(st.dispatchId));
      }

      const retainedCleanup = await safeCleanupRetainedAcceptedSteps();
      if (pendingCleanup.length === 0) {
        cancelUnfinishedSteps(stopReason);
        return settle({
          status: 'cancelled',
          reasons: [stopReason],
          pendingCleanup: mergePendingCleanup(retainedCleanup),
          receipts: buildStopReceipts(req, remainingRequests, null),
        });
      }

      return settle({
        status: 'unknown',
        reasons: ['stop not proven', ...new Set(stopErrors)],
        pendingCleanup: mergePendingCleanup(pendingCleanup, retainedCleanup),
        receipts: buildStopReceipts(req, remainingRequests, 'stop not proven'),
      });
    }

    async function handleRetry(req) {
      const st = validateStepAction(req);
      if (!st) {
        return false;
      }
      if (st.status !== 'failed') {
        writeReceipt(
          req,
          'rejected',
          `Cannot retry step "${req.stepId}" in status "${st.status}".`,
        );
        return false;
      }
      if (st.dispatchId !== null && !(await workerEnded(st))) {
        writeReceipt(req, 'rejected', 'previous attempt is not proven ended');
        return false;
      }
      if (st.lockHeld) {
        releaseStepWriteLock(req.stepId);
      }

      const previousAttempt = st.attempt;
      const previousDispatchId = st.dispatchId ?? st.retryOfDispatchId;
      const previousTaskId = st.taskId ?? st.retryOfTaskId;
      const previousReason = st.reason ?? (st.reasons.length > 0 ? st.reasons.join('; ') : null);
      const freshTask =
        st.retryMode === 'fresh_task' ||
        hasProvenCompletedGateFailure(
          req.stepId,
          previousAttempt,
          previousDispatchId,
          previousTaskId,
          dispatchTerminals.get(previousDispatchId) ?? st.terminal,
        );

      st.attempts.push({
        attempt: previousAttempt,
        dispatchId: previousDispatchId,
        status: st.status,
        reason: previousReason,
      });

      if (previousDispatchId !== null) {
        oldDispatchIds.add(previousDispatchId);
        dispatchToStepId.set(previousDispatchId, req.stepId);
      }
      st.retryOfDispatchId = freshTask ? null : previousDispatchId;
      st.retryOfTaskId = freshTask ? null : previousTaskId;
      st.retryMode = freshTask ? 'fresh_task' : null;
      st.status = 'pending';
      st.dispatchId = null;
      st.taskId = null;
      st.reason = null;
      st.reasons = [];
      st.verdict = null;
      st.summary = null;
      st.evidence = [];
      st.checks = [];
      st.gate = null;
      st.reportRepairs = 0;
      st.attachments = undefined;
      st.startedAt = null;
      st.endedAt = null;
      st.lastActivityAt = null;
      st.stalled = false;
      st.question = null;
      st.window = 'unknown';
      st.terminal = null;
      st.agentWait = undefined;
      delete accepted[req.stepId];
      awaitControlActive = false;

      store.appendEvent(workflowId, {
        type: 'step_retried',
        ...(runId !== null ? { runId } : {}),
        stepId: req.stepId,
        attempt: previousAttempt,
        requestId: req.requestId,
        ...(previousTaskId !== null ? { taskId: previousTaskId } : {}),
        ...(previousDispatchId !== null ? { dispatchId: previousDispatchId } : {}),
        payload: {
          previousAttempt,
          previousDispatchId,
          previousTaskId,
          previousReason,
          ...(freshTask ? { retryMode: 'fresh_task' } : {}),
        },
      });
      writeReceipt(req, 'applied', null);
      return true;
    }

    async function handleReply(req) {
      const st = validateStepAction(req);
      if (!st) {
        return false;
      }
      if (st.status !== 'waiting_human' || st.question === null) {
        writeReceipt(
          req,
          'rejected',
          st.status === 'waiting_human' ? 'stale question' : `Cannot reply to step "${req.stepId}" in status "${st.status}".`,
        );
        return false;
      }
      const requestedMessageId = req.params?.messageId;
      const missingMessageId =
        typeof requestedMessageId !== 'string' || requestedMessageId.trim().length === 0;
      if (
        missingMessageId ||
        requestedMessageId !== st.question.messageId
      ) {
        writeReceipt(
          req,
          'rejected',
          missingMessageId ? 'reply requires params.messageId' : 'stale question',
        );
        return false;
      }
      const text = typeof req.params?.text === 'string' ? req.params.text : '';
      if (text.trim().length === 0) {
        writeReceipt(req, 'rejected', 'reply requires params.text');
        return false;
      }
      if (orca === null) {
        writeReceipt(req, 'rejected', 'Orca client is unavailable');
        return false;
      }
      const repliedMessageId = st.question.messageId;
      try {
        await orca.reply({ messageId: repliedMessageId, text, run: runId });
      } catch (error) {
        writeReceipt(req, 'rejected', error.message);
        return false;
      }

      const nowIso = new Date().toISOString();
      st.question = null;
      st.status = 'running';
      st.lastActivityAt = nowIso;
      st.stalled = false;
      store.appendEvent(workflowId, {
        type: 'question_replied',
        ...(runId !== null ? { runId } : {}),
        stepId: req.stepId,
        attempt: st.attempt,
        requestId: req.requestId,
        messageId: repliedMessageId,
        ...(st.taskId !== null ? { taskId: st.taskId } : {}),
        ...(st.dispatchId !== null ? { dispatchId: st.dispatchId } : {}),
        payload: { messageId: repliedMessageId },
      });
      writeReceipt(req, 'applied', null);
      return true;
    }

    function findMatchingGatePass(stepId, st, messageId = null) {
      if (messageId !== null) {
        const ev = recordedGatePasses.get(messageId);
        return ev && ev.runId === runId && ev.stepId === stepId &&
          ev.attempt === st.attempt && ev.taskId === st.taskId &&
          ev.dispatchId === st.dispatchId && ev.payload?.passed === true
          ? ev
          : null;
      }
      for (const ev of recordedGatePasses.values()) {
        if (ev.runId === runId && ev.stepId === stepId &&
            ev.attempt === st.attempt && ev.taskId === st.taskId &&
            ev.dispatchId === st.dispatchId && ev.payload?.passed === true) {
          return ev;
        }
      }
      return null;
    }

    function recordGateFailureEvidence(ev) {
      if (ev?.type !== 'gate_failed' || ev.runId !== runId || ev.payload?.passed !== false) {
        return;
      }
      if (typeof ev.stepId !== 'string' || typeof ev.dispatchId !== 'string' || !Number.isInteger(ev.attempt)) {
        return;
      }
      recordedGateFailures.set(`${ev.stepId}:${ev.attempt}:${ev.dispatchId}`, ev);
    }

    function isCompletedReportMessage(step, message, expected) {
      if (!message || message.type !== 'worker_done' || message.payload?.outcome !== 'succeeded') {
        return false;
      }
      if (!matchesMessage(message, expected, 'journal', step.id)) {
        return false;
      }
      const report = parseReport(message.body);
      const validation = validateReport(
        step,
        { type: message.type, ...(message.payload ?? {}) },
        report,
        { dispatchId: expected.dispatchId },
      );
      return validation.verdict === 'passed' || validation.verdict === 'needs_review';
    }

    function hasProvenCompletedGateFailure(stepId, attempt, dispatchId, taskId, terminal = null) {
      if (!stepId || !Number.isInteger(attempt) || !normalizeHandle(dispatchId) || !normalizeHandle(taskId)) {
        return false;
      }
      const step = stepById.get(stepId);
      if (!step) {
        return false;
      }
      const gateEv = recordedGateFailures.get(`${stepId}:${attempt}:${dispatchId}`);
      if (!gateEv || gateEv.runId !== runId || gateEv.payload?.passed !== false) {
        return false;
      }
      if (gateEv.taskId !== undefined && gateEv.taskId !== taskId) {
        return false;
      }
      const expected = { dispatchId, taskId, attempt, terminal };
      if (gateEv.messageId) {
        return isCompletedReportMessage(step, recordedMessages.get(gateEv.messageId), expected);
      }
      for (const message of recordedMessages.values()) {
        if (isCompletedReportMessage(step, message, expected)) {
          return true;
        }
      }
      return false;
    }

    function formatGateFailure(gateRecord) {
      return gateRecord.error
        ? `Node gate ${gateRecord.command} failed (${gateRecord.error}).`
        : `Node gate ${gateRecord.command} exited with ${gateRecord.exitCode ?? 'unknown'}.`;
    }

    async function executeGate(step, compactState = null) {
      let gateResult;
      let stopRequested = false;
      try {
        resolveGateCommand(step.gate.command);
      } catch (error) {
        gateResult = {
          passed: false,
          exitCode: null,
          stdout: '',
          stderr: '',
          error,
        };
      }
      if (!gateResult) {
        const controller = new AbortController();
        const checkStop = () => {
          if (!controller.signal.aborted && hasPendingValidStop()) {
            controller.abort();
          }
        };
        checkStop();
        if (compactState && !controller.signal.aborted) {
          requestCompact(step, compactState);
        }
        const pollTimer = setInterval(checkStop, GATE_STOP_POLL_INTERVAL_MS);
        pollTimer.unref?.();
        try {
          gateResult = await runGate(step.gate, source?.workspaceRoot, { signal: controller.signal });
        } catch (error) {
          gateResult = {
            passed: false,
            exitCode: null,
            stdout: '',
            stderr: '',
            error,
          };
        } finally {
          clearInterval(pollTimer);
        }
        stopRequested = gateResult.aborted === true ||
          (gateResult.passed === true && hasPendingValidStop());
      }
      const commandLabel = formatGateCommand(step.gate.command, gateResult.command);
      const gateRecord = {
        command: commandLabel,
        passed: gateResult.passed === true,
        exitCode: gateResult.exitCode ?? null,
        stdout: gateResult.stdout ?? '',
        stderr: gateResult.stderr ?? '',
        timedOut: gateResult.timedOut === true,
        ...(gateResult.aborted === true ? { aborted: true } : {}),
        ...(gateResult.terminationUnconfirmed === true ? { terminationUnconfirmed: true } : {}),
        error: gateResult.error?.message ?? null,
      };
      return { gateResult, gateRecord, stopRequested };
    }

    function applyGateFailure(st, gateRecord, gateEvidence) {
      st.verdict = 'failed';
      st.status = 'failed';
      st.reason = gateEvidence;
      st.reasons = [gateEvidence];
      st.endedAt = st.endedAt ?? new Date().toISOString();
      st.stalled = false;
      st.checks.push({
        name: 'node-gate',
        status: 'failed',
        evidence: `${gateEvidence} stdout=${gateRecord.stdout} stderr=${gateRecord.stderr}`,
      });
    }

    function recordGateFailure(stepId, st, gateRecord, gateEvidence, eventFields = {}) {
      applyGateFailure(st, gateRecord, gateEvidence);
      const gateFailEvent = store.appendEvent(workflowId, {
        type: 'gate_failed',
        ...(runId !== null ? { runId } : {}),
        stepId,
        attempt: st.attempt,
        ...(st.taskId !== null ? { taskId: st.taskId } : {}),
        ...(st.dispatchId !== null ? { dispatchId: st.dispatchId } : {}),
        ...eventFields,
        payload: gateRecord,
      });
      recordGateFailureEvidence(gateFailEvent);
    }

    async function finishFailedGate(stepId, st, eventFields = {}) {
      await tryReleaseFailedStepWriteLock(stepId);
      store.appendEvent(workflowId, {
        type: 'step_failed',
        ...(runId !== null ? { runId } : {}),
        stepId, attempt: st.attempt,
        taskId: st.taskId ?? undefined,
        dispatchId: st.dispatchId ?? undefined,
        ...eventFields,
        payload: { verdict: st.verdict, reasons: st.reasons },
      });
    }

    function applyUnknownGateOutcome(st, reason) {
      st.status = 'unknown';
      st.reason = reason;
      st.reasons = [reason];
      st.window = 'unknown';
      st.stalled = false;
      st.question = null;
    }

    function settleUnknownGate(stepId, st, reason, { eventFields, recorded = false, receipts = [] } = {}) {
      applyUnknownGateOutcome(st, reason);
      if (!recorded) {
        store.appendEvent(workflowId, {
          type: 'gate_outcome_unknown', runId, stepId, attempt: st.attempt,
          dispatchId: st.dispatchId ?? undefined, taskId: st.taskId ?? undefined,
          ...eventFields,
          payload: { reason },
        });
      }
      const cleanup = st.gate?.terminationUnconfirmed === true
        ? { dispatchId: st.dispatchId, hint: `Check whether the Node gate process tree for ${st.gate.command} is still running in ${source?.workspaceRoot}.` }
        : buildCleanupEntry(null);
      return settle({
        status: 'unknown', reasons: [reason], receipts,
        pendingCleanup: [cleanup, ...collectActivePendingCleanup(stepId)],
      });
    }

    async function handleControlRequests(stopReason = 'Stopped by user request.') {
      const pendingRequests = readUnhandledRequests();
      let changed = false;

      for (let i = 0; i < pendingRequests.length; i += 1) {
        const req = pendingRequests[i];

        if (req.action === 'stop') {
          const settled = await handleStop(req, pendingRequests.slice(i + 1), stopReason);
          if (settled !== null) {
            return { settled, changed: true };
          }
          continue;
        }

        if (req.action === 'retry') {
          if (await handleRetry(req)) {
            changed = true;
          }
          continue;
        }

        if (req.action === 'reply') {
          if (await handleReply(req)) {
            changed = true;
          }
          continue;
        }

        if (req.action === 'pause') {
          const pauseNowMs = Date.now();
          for (const entry of lockWaitTimers.values()) {
            if (entry.lastCheckedAt !== null) {
              entry.waitedMs += Math.max(0, pauseNowMs - entry.lastCheckedAt);
              entry.lastCheckedAt = null;
            }
          }
          paused = true;
          changed = true;
          store.appendEvent(workflowId, {
            type: 'paused',
            ...(runId !== null ? { runId } : {}),
            requestId: req.requestId,
            payload: {},
          });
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
          const resumeNowMs = Date.now();
          for (const entry of lockWaitTimers.values()) {
            entry.lastCheckedAt = resumeNowMs;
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
          const step = stepById.get(req.stepId);
          if (step?.gate) {
            const gatePass = findMatchingGatePass(req.stepId, st);
            if (gatePass) {
              st.gate = structuredClone(gatePass.payload);
            } else {
              const { gateRecord, stopRequested } = await executeGate(step);
              if (stopRequested && gateRecord.terminationUnconfirmed) {
                st.gate = gateRecord;
                const gateEvidence = formatGateFailure(gateRecord);
                const reason = `${gateEvidence} Gate process tree termination is unconfirmed.`;
                return { settled: settleUnknownGate(req.stepId, st, reason, {
                  eventFields: { requestId: req.requestId },
                  receipts: [{ req, outcome: 'rejected', reason }],
                }), changed: true };
              }
              if (stopRequested) {
                const stopOutcome = await applyPendingStop(stopReason);
                if (stopOutcome.settled !== null) {
                  return { settled: stopOutcome.settled, changed: true };
                }
                return { settled: null, changed: stopOutcome.changed || changed };
              }
              st.gate = gateRecord;
              if (!gateRecord.passed) {
                const gateEvidence = formatGateFailure(gateRecord);
                const eventFields = { requestId: req.requestId };
                recordGateFailure(req.stepId, st, gateRecord, gateEvidence, eventFields);
                if (gateRecord.terminationUnconfirmed) {
                  const reason = `${gateEvidence} Gate process tree termination is unconfirmed.`;
                  return { settled: settleUnknownGate(req.stepId, st, reason, {
                    eventFields, receipts: [{ req, outcome: 'rejected', reason }],
                  }), changed: true };
                }
                await finishFailedGate(req.stepId, st, eventFields);
                writeReceipt(req, 'rejected', gateEvidence);
                changed = true;
                continue;
              }
              store.appendEvent(workflowId, {
                type: 'gate_passed',
                ...(runId !== null ? { runId } : {}),
                stepId: req.stepId,
                attempt: st.attempt,
                ...(st.taskId !== null ? { taskId: st.taskId } : {}),
                ...(st.dispatchId !== null ? { dispatchId: st.dispatchId } : {}),
                requestId: req.requestId,
                payload: gateRecord,
              });
            }
          }
          st.status = 'accepted';
          st.reason = null;
          st.reasons = [];
          st.endedAt = st.endedAt ?? new Date().toISOString();
          st.stalled = false;
          rememberAccepted(req.stepId, st);
          releaseStepWriteLock(req.stepId);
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
          st.endedAt = st.endedAt ?? new Date().toISOString();
          st.stalled = false;
          await tryReleaseFailedStepWriteLock(req.stepId);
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
            if (st.status === 'pending') {
              releasePreIntentWriteLock(req.stepId, st);
            } else if (st.lockHeld) {
              await tryReleaseFailedStepWriteLock(req.stepId);
            }
            const skipReason = 'Skipped by user request.';
            st.status = 'skipped';
            st.reason = skipReason;
            st.reasons = [skipReason];
            st.endedAt = new Date().toISOString();
            st.question = null;
            st.stalled = false;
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
            const stopOutcome = await stopActiveStepWorker(req.stepId, st, 'step_skipped');
            if (stopOutcome.stopped) {
              const skipReason = 'Skipped by user request.';
              st.status = 'skipped';
              st.reason = skipReason;
              st.reasons = [skipReason];
              st.endedAt = new Date().toISOString();
              st.window = stopOutcome.window;
              st.question = null;
              st.stalled = false;
              releaseStepWriteLock(req.stepId);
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
            const rejectPayload = { reason: 'stop not proven' };
            if (stopOutcome.stopAttempted && stopOutcome.errors.length > 0 && stopOutcome.processAction === undefined) {
              rejectPayload.message = stopOutcome.errors[0];
            } else if (stopOutcome.processAction !== undefined) {
              rejectPayload.processAction = stopOutcome.processAction;
            }
            store.appendEvent(workflowId, {
              type: 'step_skip_rejected',
              ...(runId !== null ? { runId } : {}),
              stepId: req.stepId,
              attempt: st.attempt,
              requestId: req.requestId,
              ...(stopOutcome.stopAttempted && st.taskId !== null ? { taskId: st.taskId } : {}),
              ...(stopOutcome.stopAttempted ? { dispatchId: st.dispatchId } : {}),
              payload: rejectPayload,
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
      const deferredLockSteps = new Set();

      while (true) {
        if (paused) {
          break;
        }
        const pendingControls = readUnhandledRequests();
        if (pendingControls.some((req) => req.action === 'pause' || req.action === 'stop')) {
          const stopReason =
            dispatchToStepId.size === 0
              ? 'Stopped before worker dispatch.'
              : 'Stopped by user request.';
          const midControl = await handleControlRequests(stopReason);
          if (midControl.changed) {
            changed = true;
          }
          if (midControl.settled !== null) {
            return { settled: midControl.settled, changed: true };
          }
          if (paused) {
            break;
          }
        }
        const state = dispatchableSchedulerState();
        for (const id of deferredLockSteps) {
          if (state.steps[id]?.status === 'pending') {
            state.steps[id].status = 'awaiting_acceptance';
          }
        }
        const schedule = nextDispatchable(plan, state, plan.maxParallel);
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
            st.endedAt = new Date().toISOString();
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

        if (step.gate) {
          try {
            resolveGateCommand(step.gate.command);
          } catch (error) {
            const commandLabel = formatGateCommand(step.gate.command);
            const gateRecord = {
              command: commandLabel,
              passed: false,
              exitCode: null,
              stdout: '',
              stderr: '',
              timedOut: false,
              error: error.message,
            };
            const gateEvidence = `Node gate ${commandLabel} failed (${error.message}).`;
            st.gate = gateRecord;
            st.verdict = 'failed';
            st.status = 'failed';
            st.reasons = [gateEvidence];
            st.reason = gateEvidence;
            st.endedAt = new Date().toISOString();
            st.checks.push({
              name: 'node-gate',
              status: 'failed',
              evidence: `${gateEvidence} stdout= stderr=`,
            });
            store.appendEvent(workflowId, {
              type: 'gate_failed',
              runId,
              stepId,
              attempt: st.attempt,
              payload: gateRecord,
            });
            store.appendEvent(workflowId, {
              type: 'step_failed',
              runId,
              stepId,
              attempt: st.attempt,
              payload: { verdict: 'failed', reasons: [gateEvidence] },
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
          st.endedAt = new Date().toISOString();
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

        if (step.access === 'write' && source?.workspaceRoot) {
          const lockRes = writeLocks.acquire({
            workflowId,
            stepId,
            attempt: st.attempt + 1,
            workspaceRoot: source.workspaceRoot,
            paths: step.paths,
            owner,
          });
          if (!lockRes.ok) {
            let lockReason;
            if (lockRes.busy) {
              lockReason = 'Waiting for busy write lock mutex.';
              lockWaitTimers.delete(stepId);
            } else {
              lockReason = `Waiting for write lock held by workflow "${lockRes.holder.workflowId}" step "${lockRes.holder.stepId}".`;
              let holderStateDesc = null;
              try {
                if (await reclaimStoppedWriter(lockRes.holder)) {
                  lockWaitTimers.delete(stepId);
                  continue;
                }
                const holderSnap = store.readSnapshot(lockRes.holder.workflowId);
                const holderOwner = store.readOwnership(lockRes.holder.workflowId);
                const holderStatus = holderSnap?.status ?? null;
                const holderPid = typeof holderOwner?.pid === 'number' ? holderOwner.pid : null;
                const holderDead = holderOwner === null || (holderPid !== null && !isPidAlive(holderPid));
                if (holderStatus && TERMINAL_WORKFLOW_STATUSES.has(holderStatus)) {
                  holderStateDesc = `settled (${holderStatus})`;
                  lockReason = `Waiting for write lock held by settled workflow "${lockRes.holder.workflowId}" (${holderStatus}) step "${lockRes.holder.stepId}".`;
                } else if (holderDead) {
                  holderStateDesc = 'non-live owner';
                  lockReason = `Waiting for write lock held by workflow "${lockRes.holder.workflowId}" step "${lockRes.holder.stepId}" (holder owner is not live).`;
                }
              } catch {
                lockReason = `Waiting for write lock held by workflow "${lockRes.holder.workflowId}" step "${lockRes.holder.stepId}".`;
              }
              if (holderStateDesc !== null) {
                const nowMs = Date.now();
                const holderKey = `${lockRes.holder.workflowId}\0${lockRes.holder.stepId}\0${lockRes.holder.attempt ?? 0}\0${lockRes.holder.dispatchId ?? ''}\0${lockRes.holder.key ?? ''}`;
                let timer = lockWaitTimers.get(stepId);
                if (!timer || timer.holderKey !== holderKey) {
                  timer = { holderKey, waitedMs: 0, lastCheckedAt: nowMs };
                  lockWaitTimers.set(stepId, timer);
                } else if (timer.lastCheckedAt !== null) {
                  timer.waitedMs += Math.max(0, nowMs - timer.lastCheckedAt);
                  timer.lastCheckedAt = nowMs;
                } else {
                  timer.lastCheckedAt = nowMs;
                }
                if (timer.waitedMs >= lockWaitTimeoutMs) {
                  const inspectCmd = formatCliCommand(`inspect ${lockRes.holder.workflowId} ${lockRes.holder.stepId} --json`);
                  const timeoutReason = `Write lock wait timed out after ${lockWaitTimeoutMs}ms: lock still held by ${holderStateDesc} workflow "${lockRes.holder.workflowId}" step "${lockRes.holder.stepId}". Inspect it with: ${inspectCmd}`;
                  st.status = 'failed';
                  st.verdict = 'failed';
                  st.reason = timeoutReason;
                  st.reasons = [timeoutReason];
                  st.endedAt = new Date(nowMs).toISOString();
                  st.lockHeld = false;
                  lockBlockedSteps.delete(stepId);
                  lockWaitTimers.delete(stepId);
                  store.appendEvent(workflowId, {
                    type: 'step_failed',
                    runId,
                    stepId,
                    attempt: st.attempt,
                    payload: { verdict: 'failed', reasons: [timeoutReason] },
                  });
                  changed = true;
                  continue;
                }
              } else {
                lockWaitTimers.delete(stepId);
              }
            }
            if (lockBlockedSteps.get(stepId) !== lockReason) {
              lockBlockedSteps.set(stepId, lockReason);
              changed = true;
            }
            deferredLockSteps.add(stepId);
            continue;
          }
          lockWaitTimers.delete(stepId);
          st.lockHeld = true;
          stepLockIdentity.set(stepId, {
            owner,
            attempt: st.attempt + 1,
            dispatchId: null,
            key: lockRes.key,
          });
          if (lockBlockedSteps.has(stepId)) {
            lockBlockedSteps.delete(stepId);
            changed = true;
          }
        }

        const freshRetry =
          st.retryMode === 'fresh_task' ||
          Boolean(
            st.retryOfDispatchId &&
              hasProvenCompletedGateFailure(
                stepId,
                st.attempt,
                st.retryOfDispatchId,
                st.retryOfTaskId,
                dispatchTerminals.get(st.retryOfDispatchId) ?? st.terminal,
              ),
          );
        if (freshRetry) {
          st.retryOfDispatchId = null;
          st.retryOfTaskId = null;
          st.retryMode = 'fresh_task';
        }
        const nextAttempt = st.attempt + 1;
        let specPath = st.specFile;
        if (!st.retryOfDispatchId) {
          specPath = path.join(resolvedHome, 'specs', workflowId, `${step.id}-${nextAttempt}.md`);
          try {
            ensureDir(path.dirname(specPath));
            const specContent = buildWorkSpec(step, upstream, { workflowId, attempt: nextAttempt });
            writeFileAtomic(specPath, specContent);
          } catch (error) {
            releaseStepWriteLock(stepId);
            st.status = 'failed';
            st.reason = error.message;
            st.reasons = [error.message];
            st.endedAt = new Date().toISOString();
            store.appendEvent(workflowId, {
              type: 'spec_build_failed',
              runId,
              stepId,
              attempt: st.attempt,
              payload: { message: error.message },
            });
            changed = true;
            continue;
          }
        }
        st.attempt = nextAttempt;
        st.specFile = specPath;

        const nowIso = new Date().toISOString();
        const retryOf = st.retryOfDispatchId;
        st.status = 'dispatching';
        st.dispatchId = null;
        st.taskId = null;
        st.terminal = null;
        st.reason = null;
        st.reasons = [];
        st.verdict = null;
        st.summary = null;
        st.evidence = [];
        st.attachments = undefined;
        st.startedAt = nowIso;
        st.endedAt = null;
        st.lastActivityAt = nowIso;
        st.stalled = false;
        st.question = null;
        st.window = 'open';

        store.appendEvent(workflowId, {
          type: 'dispatch_intent',
          runId,
          stepId: step.id,
          attempt: st.attempt,
          agent: step.agent,
          ...(st.retryOfTaskId ? { taskId: st.retryOfTaskId } : {}),
          payload: {
            specFile: specPath,
            ...(st.retryOfTaskId ? { taskId: st.retryOfTaskId } : {}),
            ...(retryOf ? { retryOf } : {}),
            ...(freshRetry ? { retryMode: 'fresh_task' } : {}),
          },
        });

        const stepTitle = stepDisplayTitle(step);
        let started;
        try {
          const startParams = {
            worktree: 'current',
            agent: step.agent,
            run: runId,
            taskTitle: stepTitle,
            ...(retryOf ? { retryOf, task: st.retryOfTaskId } : { specFile: specPath }),
            ...(isAgyGatedStep(step) ? { keepOpen: true } : {}),
          };
          started = await orca.workerStart(startParams);
          if (started.runId !== runId || (retryOf && started.taskId !== st.retryOfTaskId) ||
              dispatchToStepId.has(started.dispatchId)) {
            throw new Error('worker-start returned a conflicting Run, Task or Dispatch identity.');
          }
        } catch (error) {
          const failed = error.result ?? error.orcaData;
          if (failed?.state === 'failed' && failed.runId === runId && normalizeHandle(failed.taskId) &&
              normalizeHandle(failed.dispatchId) && !dispatchToStepId.has(failed.dispatchId) &&
              (!retryOf || failed.taskId === st.retryOfTaskId) && await workerEnded(failed)) {
            st.status = 'failed';
            st.dispatchId = failed.dispatchId;
            st.taskId = failed.taskId;
            st.terminal = failed.terminal ?? null;
            st.retryOfDispatchId = null;
            st.retryOfTaskId = null;
            st.retryMode = null;
            st.window = failed.window;
            st.reason = error.message;
            st.reasons = [error.message];
            st.endedAt = new Date().toISOString();
            dispatchToStepId.set(st.dispatchId, step.id);
            releaseStepWriteLock(step.id);
            store.appendEvent(workflowId, {
              type: 'dispatch_failed', runId, stepId: step.id, attempt: st.attempt,
              taskId: st.taskId, dispatchId: st.dispatchId,
              payload: { message: error.message, stopped: true, terminal: st.terminal, window: st.window },
            });
            changed = true;
            continue;
          }
          st.status = 'unknown';
          st.reason = error.message;
          st.reasons = [error.message];
          st.window = 'unknown';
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
        st.terminal = started.terminal ?? null;
        if (st.terminal) {
          dispatchTerminals.set(started.dispatchId, st.terminal);
        }
        st.status = 'running';
        st.reason = null;
        st.reasons = [];
        st.retryOfDispatchId = null;
        st.retryOfTaskId = null;
        st.retryMode = null;
        st.window = started.keptOpen === true ? 'retained' : 'open';
        st.lastActivityAt = new Date().toISOString();
        dispatchToStepId.set(started.dispatchId, step.id);

        updateStepLockDispatch(step.id, started.dispatchId);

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
            keptOpen: started.keptOpen === true,
            ...(retryOf ? { retryOf } : {}),
            ...(freshRetry ? { retryMode: 'fresh_task' } : {}),
          },
        });
        writeNonTerminalSnapshot(paused ? 'paused' : 'running');
        await renameWorkerTerminal(started.terminal, stepTitle);
        changed = true;
      }

      return { settled: null, changed };
    }

    function matchesMessageRun(message) {
      const payload = message.payload;
      return [message.runId, message.run_id, payload?.runId, payload?.run_id]
        .every((value) => value === undefined || value === runId);
    }

    function matchesMessage(message, st, origin = 'live', stepId = dispatchToStepId.get(st.dispatchId)) {
      const payload = message.payload;
      const from = message.from ?? message.from_handle;
      const to = message.to ?? message.to_handle;
      const messageRun = message.runId ?? message.run_id;
      const former = origin !== 'live' && formerRecipients.has(to) && to !== handle;
      const strict = origin === 'inbox' || former;
      return payload?.dispatchId === st.dispatchId &&
        (payload.taskId === st.taskId || (!strict && payload.taskId === undefined && message.type !== 'worker_done')) &&
        (payload.attempt === undefined || payload.attempt === st.attempt) &&
        (payload.stepId === undefined || payload.stepId === stepId) &&
        matchesMessageRun(message) &&
        (messageRun === runId || (!strict && messageRun == null)) &&
        (to === 'run:' + runId || to === handle || former || (!strict && to == null)) &&
        (from === 'dispatch:' + st.dispatchId || from === st.dispatchId || (from && from === st.terminal) ||
          (!strict && from == null));
    }

    function applyReport(st, report) {
      st.summary = typeof report?.summary === 'string' ? report.summary : null;
      st.evidence = Array.isArray(report?.evidence) ? report.evidence : [];
      st.checks = Array.isArray(report?.checks) ? report.checks : [];
      st.attachments = report?.attachments;
      st.agentWait = undefined;
    }

    async function handleMessages(messages, recovering = false) {
      let changed = false;
      const nowIso = new Date().toISOString();

      for (const message of messages) {
        if (message?.malformed === true) {
          store.appendEvent(workflowId, {
            type: 'message_ignored',
            runId,
            payload: { reason: 'malformed message', raw: message.raw },
          });
          continue;
        }

        if (appliedMessageIds.has(message.id)) {
          continue;
        }
        appliedMessageIds.add(message.id);

        const msgDispatchId = message.payload?.dispatchId;
        const msgTaskId = message.payload?.taskId;
        const routedStepId =
          typeof msgDispatchId === 'string' ? dispatchToStepId.get(msgDispatchId) : undefined;
        const routedStepState = routedStepId ? stepStates.get(routedStepId) : null;
        const msgEvent = {
          type: 'message',
          runId,
          messageId: message.id,
          payload: message,
        };
        if (routedStepId) {
          msgEvent.stepId = routedStepId;
        }
        if (routedStepState && Number.isInteger(routedStepState.attempt)) {
          msgEvent.attempt = routedStepState.attempt;
        }
        if (typeof msgTaskId === 'string') {
          msgEvent.taskId = msgTaskId;
        }
        if (typeof msgDispatchId === 'string') {
          msgEvent.dispatchId = msgDispatchId;
        }
        if (!recordedMessages.has(message.id)) {
          store.appendEvent(workflowId, msgEvent);
          recordedMessages.set(message.id, message);
        }

        if (typeof msgDispatchId === 'string' && oldDispatchIds.has(msgDispatchId)) {
          store.appendEvent(workflowId, {
            type: 'message_ignored',
            runId,
            messageId: message.id,
            dispatchId: msgDispatchId,
            ...(routedStepId ? { stepId: routedStepId } : {}),
            payload: {
              reason: 'stale dispatch',
              stale: true,
              stepId: routedStepId ?? null,
              actualDispatchId: msgDispatchId,
              expectedDispatchId: routedStepId ? stepStates.get(routedStepId).dispatchId : null,
            },
          });
          continue;
        }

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
        if (msgDispatchId !== st.dispatchId) {
          store.appendEvent(workflowId, {
            type: 'message_ignored',
            runId,
            messageId: message.id,
            dispatchId: msgDispatchId,
            stepId: routedStepId,
            payload: {
              reason: 'stale dispatch',
              stale: true,
              stepId: routedStepId,
              actualDispatchId: msgDispatchId,
              expectedDispatchId: st.dispatchId,
            },
          });
          continue;
        }

        if (!matchesMessage(message, st, recovering ? 'journal' : 'live')) {
          store.appendEvent(workflowId, {
            type: 'message_ignored', runId, messageId: message.id, dispatchId: msgDispatchId,
            stepId: routedStepId, payload: { reason: 'message identity mismatch' },
          });
          continue;
        }

        if ((st.status !== 'running' && st.status !== 'waiting_human') ||
            deferredGateRepairs.has(routedStepId) || deferredReportRepairs.has(routedStepId)) {
          store.appendEvent(workflowId, {
            type: 'message_ignored',
            runId,
            messageId: message.id,
            dispatchId: msgDispatchId,
            stepId: routedStepId,
            payload: {
              reason: 'step not active',
              stepId: routedStepId,
              status: st.status,
            },
          });
          continue;
        }

        if (st.question?.messageId && message.type === 'escalation' && message.payload?.stopReason === 'finished') {
          store.appendEvent(workflowId, {
            type: 'message_ignored', runId, messageId: message.id, dispatchId: msgDispatchId,
            stepId: routedStepId, payload: { reason: 'worker is waiting for a reply' },
          });
          continue;
        }

        st.lastActivityAt = nowIso;
        st.stalled = false;

        if (message.type === 'question' || message.type === 'escalation') {
          const text = messageQuestionText(message);
          st.status = 'waiting_human';
          st.question = { messageId: message.id, text, receivedAt: nowIso };
          store.appendEvent(workflowId, {
            type: 'question_received',
            runId,
            stepId: step.id,
            attempt: st.attempt,
            taskId: st.taskId ?? undefined,
            dispatchId: st.dispatchId,
            messageId: message.id,
            payload: { kind: message.type, messageId: message.id, text },
          });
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
          applyReport(st, report);
          st.verdict = validation.verdict;
          st.reasons = validation.reasons;
          st.endedAt = nowIso;
          st.question = null;
          st.stalled = false;

          const formatFailure =
            validation.verdict === 'failed' &&
            isReportFormatFailure(step, receipt, report, { dispatchId: st.dispatchId });
          if (formatFailure && st.reportRepairs < 1 && st.dispatchId) {
            if (paused || hasPendingPauseOrStop()) {
              st.status = 'running';
              const midControl = await applyPendingPauseOrStop();
              if (midControl.settled !== null) {
                return { settled: midControl.settled, changed: true };
              }
              if (paused) {
                deferredReportRepairs.set(step.id, { reasons: validation.reasons, messageId: message.id });
                changed = true;
                continue;
              }
            }
            const repairOutcome = await resolveReportRepair(step, st, {
              reasons: validation.reasons,
              messageId: message.id,
            });
            if (repairOutcome.settled !== null) {
              return { settled: repairOutcome.settled, changed: true };
            }
            changed = true;
            continue;
          }

          const gatePass = recordedGatePasses.get(message.id);
          const hasMatchingGatePass = gatePass && gatePass.runId === runId && gatePass.stepId === step.id &&
            gatePass.attempt === st.attempt && gatePass.taskId === st.taskId && gatePass.dispatchId === st.dispatchId;
          if (validation.verdict === 'needs_review' && step.gate) {
            const reviewGatePass = findMatchingGatePass(step.id, st, message.id);
            if (reviewGatePass) {
              st.gate = structuredClone(reviewGatePass.payload);
            } else {
              const { gateRecord, stopRequested } = await executeGate(step);
              if (stopRequested && gateRecord.terminationUnconfirmed) {
                st.gate = gateRecord;
                const gateEvidence = formatGateFailure(gateRecord);
                const reason = `${gateEvidence} Gate process tree termination is unconfirmed.`;
                return { settled: settleUnknownGate(step.id, st, reason, { eventFields: { messageId: message.id } }), changed: true };
              }
              if (stopRequested) {
                const stopOutcome = await applyPendingStop();
                if (stopOutcome.settled !== null) {
                  return { settled: stopOutcome.settled, changed: true };
                }
                appliedMessageIds.delete(message.id);
                deferredGateMessages.set(step.id, { message, recovering });
                changed = true;
                continue;
              }
              st.gate = gateRecord;
              if (!gateRecord.passed) {
                const gateEvidence = formatGateFailure(gateRecord);
                const eventFields = { messageId: message.id };
                recordGateFailure(step.id, st, gateRecord, gateEvidence, eventFields);
                if (gateRecord.terminationUnconfirmed) {
                  const reason = `${gateEvidence} Gate process tree termination is unconfirmed.`;
                  return { settled: settleUnknownGate(step.id, st, reason, { eventFields }), changed: true };
                }
                await finishFailedGate(step.id, st, eventFields);
                changed = true;
                continue;
              }
              const gatePassEvent = store.appendEvent(workflowId, {
                type: 'gate_passed',
                runId,
                stepId: step.id,
                attempt: st.attempt,
                taskId: st.taskId ?? undefined,
                dispatchId: st.dispatchId,
                messageId: message.id,
                payload: gateRecord,
              });
              if (gatePassEvent) {
                recordedGatePasses.set(message.id, gatePassEvent);
              }
            }
          }
          if (validation.verdict === 'passed' && step.gate && hasMatchingGatePass) {
            st.gate = structuredClone(gatePass.payload);
          } else if (validation.verdict === 'passed' && step.gate) {
            const { gateResult, gateRecord, stopRequested } = await executeGate(step, st);
            if (stopRequested && gateRecord.terminationUnconfirmed) {
              st.gate = gateRecord;
              const gateEvidence = formatGateFailure(gateRecord);
              const reason = `${gateEvidence} Gate process tree termination is unconfirmed.`;
              return { settled: settleUnknownGate(step.id, st, reason, { eventFields: { messageId: message.id } }), changed: true };
            }
            if (stopRequested) {
              const stopOutcome = await applyPendingStop();
              if (stopOutcome.settled !== null) {
                return { settled: stopOutcome.settled, changed: true };
              }
              appliedMessageIds.delete(message.id);
              deferredGateMessages.set(step.id, { message, recovering });
              changed = true;
              continue;
            }
            st.gate = gateRecord;
            if (!gateRecord.passed) {
              const gateEvidence = formatGateFailure(gateRecord);
              const eventFields = { messageId: message.id };
              recordGateFailure(step.id, st, gateRecord, gateEvidence, eventFields);
              if (gateRecord.terminationUnconfirmed) {
                const reason = `${gateEvidence} Gate process tree termination is unconfirmed.`;
                return { settled: settleUnknownGate(step.id, st, reason, { eventFields }), changed: true };
              }
              if (!gateResult.timedOut && !isNonRepairableGateError(gateResult.error) &&
                  isAgyGatedStep(step) && st.gateFixes < 1 && st.dispatchId) {
                if (paused || hasPendingPauseOrStop()) {
                  st.status = 'running';
                  const midControl = await applyPendingPauseOrStop();
                  if (midControl.settled !== null) {
                    return { settled: midControl.settled, changed: true };
                  }
                  if (paused) {
                    deferredGateRepairs.set(step.id, { gateResult, gateEvidence, messageId: message.id });
                    changed = true;
                    continue;
                  }
                }
                const repairOutcome = await resolveGateFix(step, st, { gateResult, gateEvidence, messageId: message.id });
                if (repairOutcome.settled !== null) {
                  return { settled: repairOutcome.settled, changed: true };
                }
                changed = true;
                continue;
              }
              await finishFailedGate(step.id, st, eventFields);
              changed = true;
              continue;
            }

            store.appendEvent(workflowId, {
              type: 'gate_passed',
              runId,
              stepId: step.id,
              attempt: st.attempt,
              taskId: st.taskId ?? undefined,
              dispatchId: st.dispatchId,
              messageId: message.id,
              payload: gateRecord,
            });
          }

          if (validation.verdict === 'passed') {
            st.status = 'accepted';
            st.reason = null;
            rememberAccepted(step.id, st);
            releaseStepWriteLock(step.id);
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
            const reasons =
              formatFailure && st.reportRepairs > 0
                ? [...validation.reasons, 'Report resend was already tried.']
                : validation.reasons;
            st.status = 'failed';
            st.reason = reasons.join('; ');
            st.reasons = reasons;
            await tryReleaseFailedStepWriteLock(step.id);
            store.appendEvent(workflowId, {
              type: 'step_failed',
              runId,
              stepId: step.id,
              attempt: st.attempt,
              taskId: st.taskId ?? undefined,
              dispatchId: st.dispatchId,
              messageId: message.id,
              payload: { verdict: validation.verdict, reasons },
            });
          }
          changed = true;
        }
      }

      return { settled: null, changed };
    }

    async function failEndedWorkerStep(stepId, st, endedAt) {
      const proof = await proveWorkerEnded(orca, st, runId);
      if (!proof.ended) {
        return false;
      }
      st.status = 'failed';
      st.reason = WORKER_ENDED_REASON;
      st.reasons = [WORKER_ENDED_REASON];
      st.endedAt = endedAt;
      st.window = proof.window;
      st.question = null;
      st.stalled = false;
      st.agentWait = undefined;
      await tryReleaseFailedStepWriteLock(stepId);
      store.appendEvent(workflowId, {
        type: 'step_failed',
        runId,
        stepId,
        attempt: st.attempt,
        taskId: st.taskId ?? undefined,
        dispatchId: st.dispatchId,
        payload: { reasons: st.reasons },
      });
      return true;
    }

    async function failUnansweredStep(stepId, st, endedAt) {
      const limit = `${humanWaitTimeoutMs / 60000} minutes`;
      const reason = st.question
        ? `No reply within ${limit}: ${st.question.text}`
        : `Native prompt not answered within ${limit}.`;
      const stop = await stopActiveStepWorker(stepId, st, 'step_failed');
      st.status = 'failed';
      st.reason = reason;
      st.reasons = [reason];
      st.endedAt = endedAt;
      st.question = null;
      st.stalled = false;
      st.agentWait = undefined;
      nativeWaitSince.delete(st.dispatchId);
      if (stop.stopped) {
        st.window = stop.window;
        releaseStepWriteLock(stepId);
      }
      store.appendEvent(workflowId, {
        type: 'step_failed',
        runId,
        stepId,
        attempt: st.attempt,
        taskId: st.taskId ?? undefined,
        dispatchId: st.dispatchId,
        payload: { reasons: st.reasons },
      });
    }

    async function probeActiveSteps() {
      if (orca === null) {
        return false;
      }
      let changed = false;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const readIntervalMs = Math.min(stallAfterMs, outputReadIntervalMs);

      for (const [stepId, st] of activeSteps()) {
        if (!st.dispatchId || deferredGateRepairs.has(stepId) || deferredReportRepairs.has(stepId) || deferredGateMessages.has(stepId)) {
          continue;
        }
        const lastActMs = Date.parse(st.lastActivityAt ?? st.startedAt ?? workflowStartedAt);
        const waitingSinceMs = st.question
          ? Date.parse(st.question.receivedAt) || lastActMs
          : nativeWaitSince.get(st.dispatchId);
        if (st.status === 'waiting_human' && nowMs - waitingSinceMs >= humanWaitTimeoutMs &&
            readUnhandledRequests().length === 0) {
          await failUnansweredStep(stepId, st, nowIso);
          changed = true;
          continue;
        }
        const dueForStall = Number.isFinite(lastActMs) && nowMs - lastActMs >= stallAfterMs;
        const prevProbe = lastProbeAt.get(st.dispatchId) ?? lastActMs;
        if (nowMs - prevProbe < Math.max(50, Math.min(readIntervalMs, 5000))) {
          continue;
        }
        lastProbeAt.set(st.dispatchId, nowMs);
        const endedAtPreviousProbe = endedProbeDispatches.delete(st.dispatchId);

        let showInfo = null;
        let sawActivity = false;
        try {
          showInfo = await orca.workerShow({ dispatch: st.dispatchId, full: true });
          if (showInfo.dispatchId !== st.dispatchId || showInfo.taskId !== st.taskId || showInfo.runId !== runId ||
              (st.terminal && showInfo.terminal !== st.terminal)) {
            continue;
          }
          const nextWindow = deriveWindowState(showInfo);
          if (nextWindow !== st.window) {
            st.window = nextWindow;
            changed = true;
          }
          const actToken = extractShowActivityToken(showInfo);
          if (actToken !== null && lastShowActivity.get(st.dispatchId) !== actToken) {
            if (lastShowActivity.has(st.dispatchId) || Date.parse(actToken) > lastActMs) {
              sawActivity = true;
            }
            lastShowActivity.set(st.dispatchId, actToken);
          }
        } catch {
          showInfo = null;
        }

        const looksEnded = consecutiveCheckErrors === 0 && showInfo !== null && showInfo.state !== 'succeeded' &&
          (showInfo.state === 'failed' || showInfo.state === 'stopped' || isWorkerProvenEnded(showInfo));
        if (looksEnded) {
          endedProbeDispatches.add(st.dispatchId);
          if (endedAtPreviousProbe && await failEndedWorkerStep(stepId, st, nowIso)) {
            changed = true;
            continue;
          }
        }

        const wait = showInfo?.observation?.agentWait;
        const previousWait = st.agentWait;
        st.agentWait = wait === null || (wait && typeof wait === 'object' && !Array.isArray(wait)) ? wait : undefined;
        if (JSON.stringify(previousWait) !== JSON.stringify(st.agentWait)) {
          changed = true;
        }
        if (st.agentWait) {
          st.status = 'waiting_human';
        } else if (st.status === 'waiting_human' && !st.question && previousWait === null && st.agentWait === null) {
          st.status = 'running';
          changed = true;
        }
        if (st.status !== 'waiting_human' || st.question) {
          nativeWaitSince.delete(st.dispatchId);
        } else if (!nativeWaitSince.has(st.dispatchId)) {
          nativeWaitSince.set(st.dispatchId, nowMs);
        }
        if (st.status === 'waiting_human') {
          st.stalled = false;
          continue;
        }
        let noNewOutput = false;
        if (nowMs - (lastReadAt.get(st.dispatchId) ?? 0) >= readIntervalMs) {
          lastReadAt.set(st.dispatchId, nowMs);
          try {
            const readInfo = await orca.workerRead({ dispatchId: st.dispatchId, maxBytes: 4096 });
            const prevText = lastReadText.get(st.dispatchId);
            lastReadText.set(st.dispatchId, readInfo.text);
            noNewOutput = readInfo.text === prevText;
            if (prevText !== undefined && !noNewOutput) {
              sawActivity = true;
            }
          } catch {
            lastReadText.delete(st.dispatchId);
            noNewOutput = true;
          }
        }

        if (sawActivity) {
          st.lastActivityAt = nowIso;
          if (st.stalled) {
            st.stalled = false;
          }
          changed = true;
          continue;
        }

        if (dueForStall && noNewOutput && !st.stalled) {
          st.stalled = true;
          store.appendEvent(workflowId, {
            type: 'stall_suspected',
            ...(runId !== null ? { runId } : {}),
            stepId,
            attempt: st.attempt,
            ...(st.taskId !== null ? { taskId: st.taskId } : {}),
            dispatchId: st.dispatchId,
            payload: {
              lastActivityAt: st.lastActivityAt,
              workerStatus: showInfo?.state ?? st.status,
              liveness: showInfo?.liveness ?? null,
            },
          });
          changed = true;
        }
      }

      return changed;
    }

    function applyEventToState(ev, pendingIntents) {
      if (typeof ev.runId === 'string' && ev.runId.length > 0 && runId === null) {
        runId = ev.runId;
      }
      if (ev.type === 'submitted' && typeof ev.time === 'string') {
        workflowStartedAt = ev.time;
      }
      if (ev.type === 'run_bound' && typeof ev.payload?.runId === 'string') {
        runId = ev.payload.runId;
      }
      if (ev.type === 'paused') {
        paused = true;
      }
      if (ev.type === 'resumed') {
        paused = false;
      }
      const stepId = typeof ev.stepId === 'string' ? ev.stepId : null;
      if (!stepId || !stepStates.has(stepId)) {
        return;
      }
      const st = stepStates.get(stepId);
      const intentKey = `${stepId}:${ev.attempt ?? st.attempt}`;

      if (ev.type === 'dispatch_intent') {
        st.attempt = Math.max(st.attempt, ev.attempt ?? st.attempt);
        st.status = 'dispatching';
        st.specFile = ev.payload?.specFile ?? st.specFile;
        st.startedAt = st.startedAt ?? ev.time ?? null;
        st.lastActivityAt = ev.time ?? st.lastActivityAt;
        pendingIntents.set(intentKey, {
          seq: ev.seq,
          stepId,
          attempt: ev.attempt ?? st.attempt,
          agent: ev.agent ?? stepById.get(stepId)?.agent ?? null,
          specFile: ev.payload?.specFile ?? null,
          time: ev.time ?? null,
          taskId: ev.taskId ?? ev.payload?.taskId ?? st.retryOfTaskId ?? null,
          retryOf: ev.payload?.retryOf ?? st.retryOfDispatchId ?? null,
          retryMode: ev.payload?.retryMode ?? st.retryMode ?? null,
        });
        return;
      }

      if (ev.type === 'dispatched' || ev.type === 'intent_adopted') {
        pendingIntents.delete(intentKey);
        st.retryOfDispatchId = null;
        st.retryOfTaskId = null;
        st.retryMode = null;
        st.attempt = Math.max(st.attempt, ev.attempt ?? st.attempt);
        st.dispatchId = ev.dispatchId ?? ev.payload?.dispatchId ?? st.dispatchId;
        st.taskId = ev.taskId ?? ev.payload?.taskId ?? st.taskId;
        st.terminal = ev.payload?.terminal ?? st.terminal;
        if (st.dispatchId && ev.payload?.terminal) {
          dispatchTerminals.set(st.dispatchId, ev.payload.terminal);
        }
        st.status = 'running';
        st.lastActivityAt = ev.time ?? st.lastActivityAt;
        st.window = ev.payload?.keptOpen === true ? 'retained' : 'open';
        if (st.dispatchId) {
          dispatchToStepId.set(st.dispatchId, stepId);
        }
        return;
      }

      if (ev.type === 'gate_passed' || ev.type === 'gate_failed') {
        st.gate = ev.payload && typeof ev.payload === 'object' ? structuredClone(ev.payload) : null;
        if (ev.type === 'gate_failed') {
          recordGateFailureEvidence(ev);
        }
        return;
      }

      if (ev.type === 'gate_outcome_unknown' && ev.runId === runId) {
        applyUnknownGateOutcome(st, ev.payload.reason);
        return;
      }

      if (ev.type === 'report_repair_intent' || ev.type === 'report_repair_failed') {
        st.reportRepairs = Math.max(st.reportRepairs, 1);
        return;
      }

      if (ev.type === 'report_repair_dispatched') {
        st.reportRepairs = Math.max(st.reportRepairs, 1);
        st.attempt = Math.max(st.attempt, ev.attempt ?? st.attempt);
        if (ev.payload?.previousDispatchId) {
          oldDispatchIds.add(ev.payload.previousDispatchId);
          dispatchToStepId.set(ev.payload.previousDispatchId, stepId);
        }
        st.dispatchId = ev.dispatchId ?? st.dispatchId;
        st.taskId = ev.taskId ?? st.taskId;
        st.terminal = ev.payload?.terminal ?? st.terminal;
        if (st.dispatchId && ev.payload?.terminal) {
          dispatchTerminals.set(st.dispatchId, ev.payload.terminal);
        }
        st.status = 'running';
        st.reason = null;
        st.reasons = [];
        st.verdict = null;
        st.summary = null;
        st.evidence = [];
        st.checks = [];
        st.attachments = undefined;
        st.endedAt = null;
        st.lastActivityAt = ev.time ?? st.lastActivityAt;
        st.window = ev.payload?.keptOpen === true || st.window === 'retained' ? 'retained' : 'open';
        if (st.dispatchId) {
          dispatchToStepId.set(st.dispatchId, stepId);
        }
        return;
      }

      if (ev.type === 'gate_fix_dispatched') {
        st.gateFixes = Math.max(st.gateFixes, 1);
        st.attempt = Math.max(st.attempt, ev.attempt ?? st.attempt);
        if (ev.payload?.previousDispatchId) {
          oldDispatchIds.add(ev.payload.previousDispatchId);
          dispatchToStepId.set(ev.payload.previousDispatchId, stepId);
        }
        st.dispatchId = ev.dispatchId ?? st.dispatchId;
        st.taskId = ev.taskId ?? st.taskId;
        st.terminal = ev.payload?.terminal ?? st.terminal;
        if (st.dispatchId && ev.payload?.terminal) {
          dispatchTerminals.set(st.dispatchId, ev.payload.terminal);
        }
        st.status = 'running';
        st.lastActivityAt = ev.time ?? st.lastActivityAt;
        st.window = ev.payload?.keptOpen === true || (ev.payload?.mode === 'follow_up' && st.window === 'retained')
          ? 'retained'
          : 'open';
        if (st.dispatchId) {
          dispatchToStepId.set(st.dispatchId, stepId);
        }
        return;
      }
      if (ev.type === 'dispatch_failed') {
        pendingIntents.delete(intentKey);
        st.status = 'unknown';
        st.reason = ev.payload?.message ?? st.reason;
        st.reasons = ev.payload?.message ? [ev.payload.message] : st.reasons;
        if (ev.payload?.stopped && ev.dispatchId && ev.taskId) {
          st.status = 'failed';
          st.dispatchId = ev.dispatchId;
          st.taskId = ev.taskId;
          st.retryOfDispatchId = null;
          st.retryOfTaskId = null;
          st.retryMode = null;
          st.terminal = ev.payload.terminal;
          st.window = ev.payload.window;
          st.endedAt = ev.time;
          dispatchToStepId.set(st.dispatchId, stepId);
        } else {
          st.window = 'unknown';
        }
        return;
      }

      if (ev.type === 'intent_unresolved') {
        pendingIntents.delete(intentKey);
        st.status = 'unknown';
        st.reason = ev.payload?.reason ?? st.reason;
        st.reasons = ev.payload?.reasons ?? (ev.payload?.reason ? [ev.payload.reason] : st.reasons);
        return;
      }

      if (ev.type === 'question_received') {
        st.status = 'waiting_human';
        st.question = {
          messageId: ev.messageId ?? ev.payload?.messageId ?? '',
          text: ev.payload?.text ?? '',
          receivedAt: ev.time,
        };
        st.lastActivityAt = ev.time ?? st.lastActivityAt;
        st.stalled = false;
        return;
      }

      if (ev.type === 'question_replied') {
        st.status = 'running';
        st.question = null;
        st.lastActivityAt = ev.time ?? st.lastActivityAt;
        st.stalled = false;
        return;
      }

      if (ev.type === 'stall_suspected') {
        st.stalled = true;
        return;
      }

      if (ev.type === 'window_kept_open') {
        st.window = 'retained';
        return;
      }

      if (ev.type === 'worker_released') {
        st.window = typeof ev.payload?.window === 'string' ? ev.payload.window : 'released';
        return;
      }

      if (['step_awaiting_acceptance', 'step_accepted', 'step_failed'].includes(ev.type) && ev.messageId) {
        const message = recordedMessages.get(ev.messageId);
        if (message && !matchesMessageRun(message)) {
          return;
        }
        if (message && matchesMessage(message, st, 'journal')) {
          applyReport(st, parseReport(message.body));
        }
      }

      if (ev.type === 'step_awaiting_acceptance') {
        st.status = 'awaiting_acceptance';
        st.verdict = ev.payload?.verdict ?? st.verdict;
        st.endedAt = ev.time ?? st.endedAt;
        st.question = null;
        st.stalled = false;
        return;
      }

      if (ev.type === 'step_accepted') {
        st.status = 'accepted';
        st.reason = null;
        st.reasons = [];
        st.verdict = ev.payload?.verdict ?? st.verdict;
        st.endedAt = ev.time ?? st.endedAt;
        st.question = null;
        st.stalled = false;
        if (st.summary !== null) {
          rememberAccepted(stepId, st);
        }
        return;
      }

      if (ev.type === 'step_rejected') {
        st.status = 'failed';
        st.reason = ev.payload?.reason ?? st.reason;
        st.reasons = ev.payload?.reason ? [ev.payload.reason] : st.reasons;
        st.endedAt = ev.time ?? st.endedAt;
        st.stalled = false;
        return;
      }

      if (ev.type === 'step_failed') {
        st.status = 'failed';
        st.verdict = ev.payload?.verdict ?? st.verdict;
        st.reasons = Array.isArray(ev.payload?.reasons) ? [...ev.payload.reasons] : st.reasons;
        st.reason = st.reasons.join('; ') || st.reason;
        st.endedAt = ev.time ?? st.endedAt;
        st.question = null;
        st.stalled = false;
        return;
      }

      if (ev.type === 'step_skipped') {
        st.status = 'skipped';
        st.reason = ev.payload?.reason ?? 'Skipped by user request.';
        st.reasons = [st.reason];
        st.endedAt = ev.time ?? st.endedAt;
        st.question = null;
        st.stalled = false;
        return;
      }

      if (ev.type === 'step_retried') {
        const prevAttempt = ev.payload?.previousAttempt ?? ev.attempt ?? st.attempt;
        const prevDispatch = ev.payload?.previousDispatchId ?? ev.dispatchId ?? null;
        const prevTask = ev.payload?.previousTaskId ?? ev.taskId ?? st.taskId;
        const prevTerminal = dispatchTerminals.get(prevDispatch) ?? st.terminal;
        const freshTask =
          ev.payload?.retryMode === 'fresh_task' ||
          hasProvenCompletedGateFailure(stepId, prevAttempt, prevDispatch, prevTask, prevTerminal);
        st.attempts.push({
          attempt: prevAttempt,
          dispatchId: prevDispatch,
          status: 'failed',
          reason: ev.payload?.previousReason ?? st.reason,
        });
        if (prevDispatch) {
          oldDispatchIds.add(prevDispatch);
          dispatchToStepId.set(prevDispatch, stepId);
        }
        st.attempt = prevAttempt;
        st.retryOfDispatchId = freshTask ? null : prevDispatch;
        st.retryOfTaskId = freshTask ? null : prevTask;
        st.retryMode = freshTask ? 'fresh_task' : null;
        st.checks = [];
        st.gate = null;
        st.reportRepairs = 0;
        st.agentWait = undefined;
        st.status = 'pending';
        st.dispatchId = null;
        st.taskId = null;
        st.terminal = null;
        st.reason = null;
        st.reasons = [];
        st.verdict = null;
        st.summary = null;
        st.evidence = [];
        st.attachments = undefined;
        st.startedAt = null;
        st.endedAt = null;
        st.lastActivityAt = null;
        st.stalled = false;
        st.question = null;
        st.window = 'unknown';
        delete accepted[stepId];
      }
    }

    async function loadTakeoverInbox(pendingIntents) {
      if (pendingIntents.size === 0 && activeSteps().length === 0) {
        return [];
      }
      for (let attempt = 1; attempt <= INBOX_ATTEMPTS; attempt += 1) {
        try {
          return await orca.inbox({ run: runId, limit: INBOX_LIMIT });
        } catch (error) {
          if (attempt === INBOX_ATTEMPTS) {
            store.appendEvent(workflowId, {
              type: 'takeover_failed', runId,
              payload: { reason: `Orca inbox history could not be read: ${error.message}. Take over again to retry recovery.` },
            });
            return null;
          }
          await sleep(INBOX_RETRY_MS);
        }
      }
    }

    async function reconcilePendingIntents(pendingIntents, inboxMessages) {
      if (pendingIntents.size === 0 && activeSteps().length === 0) {
        return { settled: null, changed: false };
      }
      const claimedDispatches = new Set(oldDispatchIds);
      for (const st of stepStates.values()) {
        if (st.dispatchId !== null) {
          claimedDispatches.add(st.dispatchId);
        }
        for (const old of st.attempts) {
          if (old.dispatchId) {
            claimedDispatches.add(old.dispatchId);
          }
        }
      }

      let changed = false;
      const unresolvedReasons = [];
      const unresolvedCleanup = [];

      for (const intent of pendingIntents.values()) {
        const st = stepStates.get(intent.stepId);
        const candidates = new Map();

        const taskIds = new Set();
        if (intent.taskId) {
          taskIds.add(intent.taskId);
        } else if (intent.specFile) {
          for (const msg of inboxMessages) {
            const payload = msg.payload;
            if (msg.runId === runId && (msg.to === 'run:' + runId || msg.to === handle || formerRecipients.has(msg.to)) &&
                payload?.specFile === intent.specFile &&
                (payload.stepId === undefined || payload.stepId === intent.stepId) &&
                (payload.attempt === undefined || payload.attempt === intent.attempt) &&
                normalizeHandle(payload.taskId) && !claimedDispatches.has(payload.dispatchId)) {
              taskIds.add(payload.taskId);
            }
          }
        }

        for (const taskId of taskIds) {
          let shown;
          try {
            shown = await orca.dispatchShow({ taskId });
          } catch {
            continue;
          }
          const { dispatchId, terminal } = shown;
          const validFreshRetry =
            intent.attempt > 1 &&
            !intent.retryOf &&
            intent.retryMode === 'fresh_task' &&
            st.retryMode === 'fresh_task' &&
            Boolean(intent.specFile) &&
            st.attempts.length > 0;
          if (shown.taskId !== taskId || shown.runId !== runId || !terminal ||
              claimedDispatches.has(dispatchId) || shown.retryOfDispatchId !== intent.retryOf ||
              intent.attempt !== st.attempt || (intent.attempt > 1 && !intent.retryOf && !validFreshRetry)) {
            continue;
          }
          const matching = inboxMessages.some((msg) =>
            msg.payload?.specFile === intent.specFile &&
            matchesMessage(msg, { dispatchId, terminal, taskId, attempt: intent.attempt }, 'inbox', intent.stepId));
          if (intent.taskId || matching) {
            candidates.set(dispatchId, { dispatchId, taskId, terminal, window: 'open' });
          }
        }

        const intentId = `intent:${intent.seq}`;
        const checkCommand = intent.taskId
          ? `orca orchestration dispatch-show --task ${intent.taskId} --json; orca orchestration inbox --run ${runId} --limit ${INBOX_LIMIT} --full --json`
          : `orca orchestration inbox --run ${runId} --limit ${INBOX_LIMIT} --full --json`;

        if (candidates.size === 1) {
          const [match] = candidates.values();
          claimedDispatches.add(match.dispatchId);
          st.dispatchId = match.dispatchId;
          st.taskId = match.taskId ?? st.taskId;
          st.terminal = match.terminal ?? st.terminal;
          st.status = 'running';
          st.window = match.window;
          st.reason = null;
          st.reasons = [];
          dispatchToStepId.set(match.dispatchId, intent.stepId);
          updateStepLockDispatch(intent.stepId, match.dispatchId);
          store.appendEvent(workflowId, {
            type: 'intent_adopted',
            runId,
            stepId: intent.stepId,
            attempt: intent.attempt,
            ...(st.taskId ? { taskId: st.taskId } : {}),
            dispatchId: match.dispatchId,
            payload: {
              intentId,
              intentSeq: intent.seq,
              dispatchId: match.dispatchId,
              taskId: st.taskId,
              terminal: st.terminal,
            },
          });
          st.retryOfDispatchId = null;
          st.retryOfTaskId = null;
          st.retryMode = null;
          changed = true;
          continue;
        }

        const missingDesc =
          candidates.size === 0
            ? 'missing worker-start receipt (0 matching Orca dispatches)'
            : `missing worker-start receipt (${candidates.size} matching Orca dispatches)`;
        const detail = `${intentId}: ${missingDesc}. Check with: ${checkCommand}`;
        st.status = 'unknown';
        st.reason = detail;
        st.reasons = [detail];
        st.window = 'unknown';
        unresolvedReasons.push(detail);
        unresolvedCleanup.push(buildCleanupEntry(null));
        store.appendEvent(workflowId, {
          type: 'intent_unresolved',
          runId,
          stepId: intent.stepId,
          attempt: intent.attempt,
          payload: {
            intentId,
            intentSeq: intent.seq,
            matchCount: candidates.size,
            missing: missingDesc,
            checkCommand,
            reason: detail,
            reasons: [detail],
          },
        });
        changed = true;
      }

      const unseenHistory = inboxMessages.reverse().filter((message) => !recordedMessages.has(message.id));
      const recovered = [...recordedMessages.values(), ...unseenHistory].filter((message) => {
        const st = stepStates.get(dispatchToStepId.get(message.payload?.dispatchId));
        return st && ACTIVE_STEP_STATUSES.has(st.status) && !appliedMessageIds.has(message.id) &&
          matchesMessage(message, st, recordedMessages.has(message.id) ? 'journal' : 'inbox');
      });
      const recoveredMessages = await handleMessages(recovered, true);
      if (recoveredMessages.settled !== null) {
        return recoveredMessages;
      }
      changed ||= recoveredMessages.changed;

      if (unresolvedReasons.length > 0) {
        return {
          settled: settle({
            status: 'unknown',
            reasons: unresolvedReasons,
            pendingCleanup: unresolvedCleanup,
          }),
          changed: true,
        };
      }

      return { settled: null, changed };
    }

    function trackPendingGateOutcome(pending, key, ev) {
      const current = pending.get(key) ?? {};
      if (ev.type === 'gate_failed' && ev.payload?.passed === false) {
        pending.set(key, { ...current, failure: ev, latest: ev });
      } else if (ev.type === 'gate_fix_intent') {
        pending.set(key, { ...current, intent: ev, latest: ev });
      } else if (ev.type === 'gate_fix_failed' && current.failure) {
        const intent = ev.payload?.proven === true ? null : current.intent;
        pending.set(key, { ...current, intent, fixFailure: ev, latest: ev });
      } else if (ev.type === 'gate_outcome_unknown') {
        pending.set(key, { ...current, outcome: ev, latest: ev });
      } else if (['gate_fix_dispatched', 'step_failed', 'step_retried', 'step_skipped', 'step_accepted', 'step_rejected'].includes(ev.type)) {
        if (current.failure?.messageId) {
          appliedMessageIds.add(current.failure.messageId);
        }
        pending.delete(key);
      }
    }

    async function reconcilePendingGateOutcomes(pending) {
      for (const { failure, intent, fixFailure, outcome, latest } of pending.values()) {
        const { stepId } = latest;
        const st = stepStates.get(stepId);
        const message = recordedMessages.get(failure?.messageId);
        if (message && matchesMessage(message, st, 'journal', stepId)) {
          applyReport(st, parseReport(message.body));
        }
        const gateRecord = failure?.payload ?? st.gate;
        const gateEvidence = gateRecord && formatGateFailure(gateRecord);
        const requestId = failure?.requestId ?? outcome?.requestId;
        const eventFields = { messageId: failure?.messageId, requestId };
        const req = requestId ? { action: 'accept', requestId } : null;
        if (gateRecord) {
          st.gate = structuredClone(gateRecord);
          applyGateFailure(st, gateRecord, gateEvidence);
        }
        const unprovenFixFailure = fixFailure && fixFailure.payload?.proven !== true;
        if (outcome || intent || unprovenFixFailure || gateRecord?.terminationUnconfirmed === true) {
          let reason = outcome?.payload.reason;
          if (!reason && intent) {
            reason = `Gate repair ${intent.payload.mode} outcome is unknown after takeover. See ${intent.payload.specFile}.`;
          } else if (!reason && unprovenFixFailure) {
            reason = `${gateEvidence} Gate repair outcome is unknown after takeover: ${fixFailure.payload?.message ?? 'no details recorded'}.`;
          }
          reason ??= `${gateEvidence} Gate process tree termination is unconfirmed.`;
          return settleUnknownGate(stepId, st, reason, {
            eventFields, recorded: Boolean(outcome), receipts: req ? [{ req, outcome: 'rejected', reason }] : [],
          });
        }
        if (fixFailure) {
          st.reason = `${gateEvidence} Fix dispatch failed: ${fixFailure.payload.message}`;
          st.reasons = [st.reason];
        }
        await finishFailedGate(stepId, st, eventFields);
        if (req) {
          writeReceipt(req, 'rejected', st.reason);
        }
      }
      return null;
    }

    function trackPendingReportRepair(pending, key, ev) {
      const current = pending.get(key) ?? {};
      if (ev.type === 'report_repair_intent') {
        pending.set(key, { ...current, intent: ev, latest: ev });
      } else if (ev.type === 'report_repair_failed') {
        pending.set(key, { ...current, repairFailure: ev, latest: ev });
      } else if (['report_repair_dispatched', 'step_failed', 'step_retried', 'step_skipped', 'step_accepted', 'step_rejected'].includes(ev.type)) {
        pending.delete(key);
      }
    }

    async function reconcilePendingReportRepairs(pending) {
      let changed = false;
      for (const { intent, repairFailure, latest } of pending.values()) {
        const { stepId } = latest;
        const st = stepStates.get(stepId);
        if (!st) {
          continue;
        }
        const messageId = intent?.messageId ?? repairFailure?.messageId;
        const message = recordedMessages.get(messageId);
        if (message && matchesMessage(message, st, 'journal', stepId)) {
          applyReport(st, parseReport(message.body));
        }
        st.reportRepairs = Math.max(st.reportRepairs, 1);
        const origReasons = Array.isArray(intent?.payload?.reasons)
          ? intent.payload.reasons
          : Array.isArray(repairFailure?.payload?.reasons)
            ? repairFailure.payload.reasons
            : st.reasons;
        const origText = origReasons.length > 0 ? origReasons.join('; ') : 'Report format invalid';
        const reason = repairFailure
          ? `${origText}; report resend was tried but failed: ${repairFailure.payload?.message ?? 'no details recorded'}`
          : `${origText}; report resend (${intent.payload?.mode ?? 'follow_up'}) was tried but outcome could not be confirmed after takeover. See ${intent.payload?.specFile ?? 'repair spec'}.`;
        st.status = 'failed';
        st.verdict = 'failed';
        st.reason = reason;
        st.reasons = [reason];
        st.endedAt = st.endedAt ?? new Date().toISOString();
        st.question = null;
        st.stalled = false;
        await tryReleaseFailedStepWriteLock(stepId);
        store.appendEvent(workflowId, {
          type: 'step_failed',
          runId,
          stepId,
          attempt: st.attempt,
          taskId: st.taskId ?? undefined,
          dispatchId: st.dispatchId ?? undefined,
          ...(messageId ? { messageId } : {}),
          payload: { verdict: 'failed', reasons: st.reasons },
        });
        changed = true;
      }
      return changed;
    }

    function recoverSettlement(events, snapshot, pendingIntents, pendingGates, pendingReportRepairs = new Map()) {
      const lastRetrySeq = events.findLast((ev) => ev.type === 'step_retried')?.seq ?? 0;
      const result = store.readLatestResult(workflowId);
      const journal = result?.settlement;
      const unfinishedGates = [...pendingGates.values()];
      const unfinishedRepairs = [...pendingReportRepairs.values()];
      if (
        unfinishedGates.some(({ latest }) => latest.seq > (journal?.afterSeq ?? 0)) ||
        unfinishedRepairs.some(({ latest }) => latest.seq > (journal?.afterSeq ?? 0))
      ) {
        return null;
      }
      const gateOutcomeSettled = result?.status === 'unknown' && unfinishedGates.some(({ outcome }) => outcome);
      const currentResult = journal?.runId === runId && Number.isSafeInteger(journal.afterSeq) &&
        journal.afterSeq >= lastRetrySeq && journal.afterSeq <= events.length;
      const afterSeq = currentResult ? journal.afterSeq : lastRetrySeq;
      let settled = events.findLast((ev) => ev.type === 'settled' && ev.seq > afterSeq);
      if (!settled && !currentResult) {
        return null;
      }
      if (!result || (journal !== undefined && !currentResult) || (settled && (
        (settled.runId ?? null) !== runId || result.status !== settled.payload.status ||
        (settled.payload.version !== undefined && result.version !== settled.payload.version)
      ))) {
        store.appendEvent(workflowId, {
          type: 'takeover_failed', runId: runId ?? undefined, payload: { reason: 'Settlement and result identity mismatch.' },
        });
        return { workflowId, status: 'unknown', runId, result: null };
      }

      settled ??= appendSettlement(result);
      restoreSettlementReceipts(result);
      const finalized = snapshot?.lastSeq >= settled.seq;
      const stopped = journal?.receipts.some((receipt) => receipt.action === 'stop' && receipt.outcome === 'applied');
      const unhandledRequests = readUnhandledRequests();
      const currentBlocked = blockedMapFromSchedule(nextDispatchable(plan, schedulerState(), plan.maxParallel));
      const stepsChanged = finalized && result.status === 'unknown' && !stopped &&
        !sameResultSteps(result.steps, buildResultSteps(currentBlocked));
      const needsUnknownRecovery = result.status === 'unknown' && !stopped &&
        (pendingIntents.size > 0 || activeSteps().length > 0 || unhandledRequests.length > 0 || stepsChanged);
      if (finalized && !gateOutcomeSettled && (needsUnknownRecovery || awaitControlActive ||
          unhandledRequests.some((req) => req.action === 'retry'))) {
        if (result.status === 'unknown' && !stopped) {
          preservedUnknown = result;
        }
        return null;
      }
      rejectRemainingRequests('workflow already settled');
      if (!finalized) {
        const recovered = snapshotFor(result.status);
        for (const [id, entry] of Object.entries(result.steps)) {
          recovered.steps[id] = { ...recovered.steps[id], ...entry, reason: entry.reasons?.join('; ') || null, question: null, stalled: false };
        }
        store.writeSnapshot(workflowId, recovered);
      }
      if (!events.some((ev) => ev.type === 'settlement_recovered' && ev.seq > settled.seq &&
          ev.payload?.version === result.version && ev.payload?.coordinatorTerminal === handle)) {
        store.appendEvent(workflowId, {
          type: 'settlement_recovered', ...(runId !== null ? { runId } : {}),
          payload: { coordinatorTerminal: handle, version: result.version, status: result.status },
        });
      }
      return { workflowId, status: result.status, runId, result };
    }

    if (takeover) {
      const quarantine = store.quarantineEventsTail(workflowId);
      if (quarantine.quarantined) {
        store.appendEvent(workflowId, {
          type: 'tail_quarantined',
          payload: {
            file: quarantine.file,
            bytes: quarantine.bytes,
            validEvents: quarantine.validEvents,
          },
        });
      }

      const snapshot = store.readSnapshot(workflowId);
      const { events } = store.readEvents(workflowId);
      const snapshotSeq = typeof snapshot?.lastSeq === 'number' ? snapshot.lastSeq : 0;

      runId = events.findLast((ev) => ev.type === 'run_bound' && normalizeHandle(ev.payload?.runId))?.payload.runId ??
        snapshot?.runId ?? events.find((ev) => normalizeHandle(ev.runId))?.runId ?? null;
      for (const ev of events) {
        if (ev.runId === runId && ['run_bound', 'run_taken_over'].includes(ev.type)) {
          if (normalizeHandle(ev.payload?.coordinatorTerminal)) {
            formerRecipients.add(ev.payload.coordinatorTerminal);
          }
          if (ev.type === 'run_taken_over' && normalizeHandle(ev.payload?.previousTerminal)) {
            formerRecipients.add(ev.payload.previousTerminal);
          }
        }
      }
      if (snapshot?.runId === runId && normalizeHandle(snapshot.coordinatorTerminal)) {
        formerRecipients.add(snapshot.coordinatorTerminal);
      }
      workflowStartedAt = snapshot?.startedAt ?? workflowStartedAt;
      paused = snapshot?.paused === true;

      if (snapshot?.steps && typeof snapshot.steps === 'object') {
        for (const [id, raw] of Object.entries(snapshot.steps)) {
          if (!stepStates.has(id) || !raw || typeof raw !== 'object') {
            continue;
          }
          const st = stepStates.get(id);
          st.status = typeof raw.status === 'string' ? raw.status : 'pending';
          st.attempt = typeof raw.attempt === 'number' ? raw.attempt : 0;
          st.dispatchId = raw.dispatchId ?? null;
          st.taskId = raw.taskId ?? null;
          st.terminal = raw.terminal ?? null;
          st.reason = raw.reason ?? null;
          st.reasons = raw.reason ? [raw.reason] : [];
          st.verdict = raw.verdict ?? null;
          st.summary = raw.summary ?? null;
          st.evidence = Array.isArray(raw.evidence) ? [...raw.evidence] : [];
          st.attachments = raw.attachments !== undefined ? raw.attachments : undefined;
          st.specFile = raw.specFile ?? null;
          st.startedAt = raw.startedAt ?? null;
          st.endedAt = raw.endedAt ?? null;
          st.lastActivityAt = raw.lastActivityAt ?? null;
          st.stalled = raw.stalled === true;
          st.question = cloneQuestion(raw.question);
          st.window = typeof raw.window === 'string' ? raw.window : 'unknown';
          st.attempts = cloneAttempts(raw.attempts);
          st.gate = raw.gate && typeof raw.gate === 'object' ? structuredClone(raw.gate) : null;
          st.gateFixes = Number.isSafeInteger(raw.gateFixes) ? raw.gateFixes : 0;
          st.retryOfDispatchId = raw.retryOfDispatchId ?? null;
          st.retryOfTaskId = raw.retryOfTaskId ?? null;
          st.retryMode = raw.retryMode ?? null;
          st.checks = Array.isArray(raw.checks) ? raw.checks : [];
          st.agentWait = raw.agentWait;
          if (st.dispatchId) {
            dispatchToStepId.set(st.dispatchId, id);
          }
          for (const old of st.attempts) {
            if (old.dispatchId) {
              oldDispatchIds.add(old.dispatchId);
              dispatchToStepId.set(old.dispatchId, id);
            }
          }
          if (st.status === 'accepted' && st.summary !== null) {
            rememberAccepted(id, st);
          }
        }
      }

      for (let i = 0; i < events.length; i += 1) {
        if (events[i].seq !== i + 1) {
          const gapReason = `Unexplained event sequence gap: expected seq ${i + 1}, got ${events[i].seq}.`;
          store.appendEvent(workflowId, {
            type: 'replay_gap',
            ...(snapshot?.runId ? { runId: snapshot.runId } : {}),
            payload: { expectedSeq: i + 1, actualSeq: events[i].seq, reason: gapReason },
          });
          return settle({ status: 'unknown', reasons: [gapReason], pendingCleanup: [buildCleanupEntry(null)] });
        }
      }

      if (snapshotSeq > events.length) {
        const gapReason = `Unexplained event sequence gap: snapshot lastSeq ${snapshotSeq} exceeds journal length ${events.length}.`;
        store.appendEvent(workflowId, {
          type: 'replay_gap',
          ...(snapshot?.runId ? { runId: snapshot.runId } : {}),
          payload: { expectedSeq: snapshotSeq, actualSeq: events.length, reason: gapReason },
        });
        return settle({ status: 'unknown', reasons: [gapReason], pendingCleanup: [buildCleanupEntry(null)] });
      }

      const pendingIntents = new Map();
      const pendingGates = new Map();
      const pendingReportRepairs = new Map();
      const stepReportRepairs = new Map();
      for (const ev of events) {
        if (ev.type === 'submitted' && typeof ev.time === 'string') {
          workflowStartedAt = ev.time;
        }
        if (ev.type === 'message' && ev.payload?.id === ev.messageId && ev.runId === runId &&
            ev.dispatchId === ev.payload.payload?.dispatchId &&
            (ev.taskId === undefined || ev.taskId === ev.payload.payload?.taskId)) {
          recordedMessages.set(ev.messageId, ev.payload);
        } else if (ev.type === 'gate_passed') {
          if (ev.runId === runId && ev.payload?.passed === true && recordedMessages.get(ev.messageId)?.type === 'worker_done') {
            recordedGatePasses.set(ev.messageId, ev);
          }
        } else if (ev.type === 'gate_failed') {
          recordGateFailureEvidence(ev);
        } else if (ev.messageId && ev.type !== 'gate_fix_intent') {
          appliedMessageIds.add(ev.messageId);
        }
        if ((ev.type === 'dispatched' || ev.type === 'intent_adopted' || ev.type === 'gate_fix_dispatched' || ev.type === 'report_repair_dispatched') &&
            ev.payload?.terminal) {
          const evDispatch = ev.dispatchId ?? ev.payload?.dispatchId ?? null;
          if (evDispatch) {
            dispatchTerminals.set(evDispatch, ev.payload.terminal);
          }
        }
        if ((ev.type === 'step_retried' || ev.type === 'report_repair_dispatched') && ev.payload?.previousDispatchId) {
          oldDispatchIds.add(ev.payload.previousDispatchId);
          if (typeof ev.stepId === 'string') {
            dispatchToStepId.set(ev.payload.previousDispatchId, ev.stepId);
          }
        }
        if (ev.type === 'report_repair_dispatched' && typeof ev.stepId === 'string' && ev.dispatchId) {
          dispatchToStepId.set(ev.dispatchId, ev.stepId);
        }
        const stepId = typeof ev.stepId === 'string' ? ev.stepId : null;
        if (stepId && stepStates.has(stepId)) {
          const intentKey = `${stepId}:${ev.attempt ?? 0}`;
          if (ev.runId === runId) {
            const gateKey = ev.type === 'gate_fix_dispatched' ? `${stepId}:${ev.attempt - 1}` : intentKey;
            trackPendingGateOutcome(pendingGates, gateKey, ev);
            const repairKey = ev.type === 'report_repair_dispatched' ? `${stepId}:${ev.attempt - 1}` : intentKey;
            trackPendingReportRepair(pendingReportRepairs, repairKey, ev);
            if (ev.type === 'report_repair_intent' || ev.type === 'report_repair_dispatched' || ev.type === 'report_repair_failed') {
              stepReportRepairs.set(stepId, Math.max(stepReportRepairs.get(stepId) ?? 0, 1));
            } else if (ev.type === 'step_retried') {
              stepReportRepairs.set(stepId, 0);
            }
          }
          if (ev.type === 'dispatch_intent') {
            pendingIntents.set(intentKey, {
              seq: ev.seq,
              stepId,
              attempt: ev.attempt ?? 0,
              agent: ev.agent ?? stepById.get(stepId)?.agent ?? null,
              specFile: ev.payload?.specFile ?? null,
              time: ev.time ?? null,
              taskId: ev.taskId ?? ev.payload?.taskId ?? null,
              retryOf: ev.payload?.retryOf ?? null,
              retryMode: ev.payload?.retryMode ?? null,
            });
          } else if (
            ev.type === 'dispatched' ||
            ev.type === 'dispatch_failed' ||
            ev.type === 'intent_adopted' ||
            ev.type === 'intent_unresolved'
          ) {
            pendingIntents.delete(intentKey);
          }
        }
        if (ev.seq > snapshotSeq) {
          applyEventToState(ev, pendingIntents);
        }
      }

      for (const [id, st] of stepStates) {
        if (!['accepted', 'awaiting_acceptance'].includes(st.status) || st.attachments !== undefined || !st.dispatchId) {
          continue;
        }
        const evidence = events.findLast((ev) => ev.runId === runId && ev.messageId && ev.stepId === id && ev.attempt === st.attempt &&
          ev.dispatchId === st.dispatchId && (ev.taskId === undefined || ev.taskId === st.taskId) &&
          ['step_awaiting_acceptance', 'step_accepted'].includes(ev.type));
        const message = recordedMessages.get(evidence?.messageId);
        const attachments = message?.type === 'worker_done' && message.payload?.taskId === st.taskId && matchesMessage(message, st, 'journal', id)
          ? parseReport(message.body)?.attachments
          : undefined;
        if (attachments !== undefined) {
          st.attachments = attachments;
          if (st.status === 'accepted' && st.summary !== null) {
            rememberAccepted(id, st);
          }
        }
      }

      restoreControlReceipts(events);

      const heldLocks = source?.workspaceRoot && plan.steps.some((step) => step.access === 'write')
        ? writeLocks.list({ workspaceRoot: source.workspaceRoot }).filter((lock) => lock.workflowId === workflowId)
        : [];
      for (const lock of heldLocks) {
        stepLockIdentity.set(lock.stepId, {
          owner: lock.owner ?? null,
          attempt: lock.attempt ?? 0,
          dispatchId: lock.dispatchId ?? null,
          key: lock.key,
        });
      }
      for (const [id, st] of stepStates) {
        st.lockHeld = heldLocks.some((lock) => lock.stepId === id);
      }

      for (const [id, count] of stepReportRepairs) {
        stepStates.get(id).reportRepairs = count;
      }

      for (const [key, { latest }] of pendingGates) {
        const st = stepStates.get(latest.stepId);
        if (latest.attempt !== st.attempt || (latest.dispatchId !== undefined && latest.dispatchId !== st.dispatchId) ||
            (latest.taskId !== undefined && latest.taskId !== st.taskId)) {
          pendingGates.delete(key);
        }
      }

      for (const [key, { latest }] of pendingReportRepairs) {
        const st = stepStates.get(latest.stepId);
        if (latest.attempt !== st.attempt || (latest.dispatchId !== undefined && latest.dispatchId !== st.dispatchId) ||
            (latest.taskId !== undefined && latest.taskId !== st.taskId)) {
          pendingReportRepairs.delete(key);
        }
      }

      const recoveredSettlement = recoverSettlement(events, snapshot, pendingIntents, pendingGates, pendingReportRepairs);
      if (recoveredSettlement) {
        return recoveredSettlement;
      }

      function failTakeoverSetup(reason) {
        store.appendEvent(workflowId, { type: 'takeover_failed', runId: runId ?? undefined, payload: { reason } });
        return { workflowId, status: 'unknown', runId, result: null };
      }

      if (!handle) {
        return failTakeoverSetup('Coordinator terminal handle (ORCA_TERMINAL_HANDLE) is missing.');
      }
      if (source?.submitterTerminal && handle === source.submitterTerminal) {
        return failTakeoverSetup('Coordinator terminal handle matches submitter terminal handle.');
      }
      if (!runId) {
        return failTakeoverSetup('Cannot take over workflow without a bound runId.');
      }

      try {
        const argv = resolveOrcaArgv(env);
        orca = createOrcaClient({ argv, cwd: source?.workspaceRoot, env });
        const useResult = await orca.runUse({ runId });
        const boundHandle = useResult.coordinatorHandle ?? useResult.coordinator_handle ?? null;
        if (boundHandle !== null && boundHandle !== handle) {
          throw new Error(`binding mismatch: expected coordinator_handle ${handle}, got ${boundHandle}`);
        }
        const currentRun = await orca.runCurrent();
        if (currentRun.runId !== runId) {
          throw new Error(`binding mismatch: expected ${runId}, got ${currentRun.runId}`);
        }
      } catch (error) {
        return failTakeoverSetup(error.message);
      }

      let inboxMessages;
      if (pendingGates.size === 0 && pendingReportRepairs.size === 0) {
        inboxMessages = await loadTakeoverInbox(pendingIntents);
        if (inboxMessages === null) {
          return { workflowId, status: 'unknown', runId, result: null };
        }
      }

      store.appendEvent(workflowId, {
        type: 'run_taken_over',
        runId,
        payload: {
          runId,
          coordinatorTerminal: handle,
          previousTerminal: snapshot?.coordinatorTerminal ?? null,
          generation: token.generation,
        },
      });
      if (source?.workspaceRoot) {
        for (const [stepId, lockIdentity] of stepLockIdentity) {
          if (lockIdentity.owner !== owner) {
            const transferred = writeLocks.transferOwner({
              workflowId,
              stepId,
              workspaceRoot: source.workspaceRoot,
              ...lockIdentity,
              nextOwner: owner,
            });
            if (transferred.transferred) {
              lockIdentity.owner = owner;
            }
          }
        }
      }
      if (awaitControlActive) {
        awaitControlDeadline = Date.now() + Math.max(0, awaitControlTimeoutMs);
      }

      if (pendingGates.size > 0 || pendingReportRepairs.size > 0) {
        if (pendingGates.size > 0) {
          const gateSettlement = await reconcilePendingGateOutcomes(pendingGates);
          if (gateSettlement !== null) {
            return gateSettlement;
          }
          preservedUnknown = null;
        }
        if (pendingReportRepairs.size > 0) {
          if (await reconcilePendingReportRepairs(pendingReportRepairs)) {
            preservedUnknown = null;
          }
        }
        inboxMessages = await loadTakeoverInbox(pendingIntents);
        if (inboxMessages === null) {
          return { workflowId, status: 'unknown', runId, result: null };
        }
      }
      const reconciled = await reconcilePendingIntents(pendingIntents, inboxMessages);
      if (reconciled.settled !== null) {
        return reconciled.settled;
      }
      if (reconciled.changed) {
        preservedUnknown = null;
      }
    } else {
      if (!handle) {
        return failAllAndSettle('Coordinator terminal handle (ORCA_TERMINAL_HANDLE) is missing.');
      }

      if (source?.submitterTerminal && handle === source.submitterTerminal) {
        return failAllAndSettle('Coordinator terminal handle matches submitter terminal handle.');
      }

      try {
        const argv = resolveOrcaArgv(env);
        orca = createOrcaClient({ argv, cwd: source?.workspaceRoot, env });
      } catch (error) {
        return failAllAndSettle(error.message);
      }

      const preBindControl = await handleControlRequests('Stopped before run binding.');
      if (preBindControl.settled !== null) {
        return preBindControl.settled;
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

      workflowStartedAt = new Date().toISOString();
      store.appendEvent(workflowId, {
        type: 'run_bound',
        runId,
        payload: { runId, coordinatorTerminal: handle },
      });
    }

    const initialEval = evaluateWorkflow();
    if (preservedUnknown !== null && initialEval.settleStatus === 'unknown' &&
        readUnhandledRequests().length === 0 &&
        sameResultSteps(preservedUnknown.steps, buildResultSteps(initialEval.blockedMap))) {
      return { workflowId, status: preservedUnknown.status, runId, result: preservedUnknown };
    }
    if (preservedUnknown === null || initialEval.settleStatus !== 'unknown') {
      writeNonTerminalSnapshot(initialEval.status, initialEval.blockedMap);
    }

    let lastWrittenStatus = initialEval.status;

    let unconfirmed = activeSteps().length > 0 ? preservedUnknown : null;
    function keepUnconfirmedResult() {
      if (unconfirmed === null) {
        return null;
      }
      const { blockedMap } = evaluateWorkflow();
      if (!sameResultSteps(unconfirmed.steps, buildResultSteps(blockedMap))) {
        return null;
      }
      writeNonTerminalSnapshot('unknown', blockedMap);
      return { workflowId, status: unconfirmed.status, runId, result: unconfirmed };
    }

    while (true) {
      const stopReason =
        dispatchToStepId.size === 0
          ? 'Stopped before worker dispatch.'
          : 'Stopped by user request.';
      const controlResult = await handleControlRequests(stopReason);
      if (controlResult.settled !== null) {
        return controlResult.settled;
      }

      if (preservedUnknown !== null) {
        const currentEval = evaluateWorkflow();
        if (currentEval.settleStatus === 'unknown' &&
            sameResultSteps(preservedUnknown.steps, buildResultSteps(currentEval.blockedMap))) {
          return { workflowId, status: preservedUnknown.status, runId, result: preservedUnknown };
        }
        preservedUnknown = null;
      }

      let stateChanged = controlResult.changed;

      const orcaOutage = transientCheckOutageStartedAt !== null && activeSteps().length > 0;
      if (!paused && !orcaOutage) {
        const repairResult = await drainDeferredGateRepairs();
        if (repairResult.settled !== null) {
          return repairResult.settled;
        }
        if (repairResult.changed) {
          stateChanged = true;
        }
        const reportRepairResult = await drainDeferredReportRepairs();
        if (reportRepairResult.settled !== null) {
          return reportRepairResult.settled;
        }
        if (reportRepairResult.changed) {
          stateChanged = true;
        }
        const deferredGateResult = await drainDeferredGateMessages();
        if (deferredGateResult.settled !== null) {
          return deferredGateResult.settled;
        }
        if (deferredGateResult.changed) {
          stateChanged = true;
        }
        if (await reprobeFinishedWriteLockHolders()) {
          stateChanged = true;
        }
      }

      if (activeSteps().length === 0) {
        unconfirmed = null;
      }

      let evaluation = evaluateWorkflow();
      if (!paused && !orcaOutage && unconfirmed === null && evaluation.settleStatus !== 'unknown') {
        const dispatchResult = await dispatchReadySteps();
        if (dispatchResult.settled !== null) {
          return dispatchResult.settled;
        }
        if (dispatchResult.changed) {
          stateChanged = true;
        }
        evaluation = evaluateWorkflow();
      }

      if (evaluation.settleStatus !== null) {
        return await settleEvaluation(evaluation);
      }
      if (stateChanged || evaluation.status !== lastWrittenStatus) {
        writeNonTerminalSnapshot(evaluation.status, evaluation.blockedMap);
        lastWrittenStatus = evaluation.status;
      }

      const lockWaiting = hasLockWaitingSteps(evaluation.schedule);
      const lockPollMs = Math.min(LOCK_WAIT_BACKOFF_MS, Math.max(20, lockWaitTimeoutMs));
      if (activeSteps().length === 0) {
        await sleep(lockWaiting ? lockPollMs : CONTROL_POLL_INTERVAL_MS);
        continue;
      }

      const effectiveCheckTimeout = Math.max(
        50,
        Math.min(checkTimeoutMs, stallAfterMs, ...(lockWaiting ? [lockPollMs] : [])),
      );

      let messages;
      try {
        messages = await orca.check({
          run: runId,
          terminal: handle,
          wait: true,
          timeoutMs: unconfirmed === null ? effectiveCheckTimeout : 50,
        });
        unconfirmed = null;
        if (transientCheckOutageStartedAt !== null) {
          const active = activeSteps();
          const firstActive = active.length > 0 ? active[0] : null;
          const recoveredEvent = {
            type: 'check_recovered',
            runId,
            payload: {
              attempts: transientCheckOutageAttempts,
              durationMs: Math.max(0, Date.now() - transientCheckOutageStartedAt),
            },
          };
          if (firstActive) {
            recoveredEvent.stepId = firstActive[0];
            recoveredEvent.attempt = firstActive[1].attempt;
            if (firstActive[1].taskId !== null) {
              recoveredEvent.taskId = firstActive[1].taskId;
            }
            if (firstActive[1].dispatchId !== null) {
              recoveredEvent.dispatchId = firstActive[1].dispatchId;
            }
          }
          store.appendEvent(workflowId, recoveredEvent);
          transientCheckOutageStartedAt = null;
          transientCheckOutageAttempts = 0;
        }
        consecutiveCheckErrors = 0;
      } catch (error) {
        if (!(error instanceof OrcaError)) {
          throw error;
        }
        const active = activeSteps();
        const firstActive = active.length > 0 ? active[0] : null;
        const attachFirstActive = (ev) => {
          if (firstActive) {
            ev.stepId = firstActive[0];
            ev.attempt = firstActive[1].attempt;
            if (firstActive[1].taskId !== null) {
              ev.taskId = firstActive[1].taskId;
            }
            if (firstActive[1].dispatchId !== null) {
              ev.dispatchId = firstActive[1].dispatchId;
            }
          }
          return ev;
        };
        if (isTransientOrcaError(error)) {
          const nowMs = Date.now();
          if (transientCheckOutageStartedAt === null) {
            transientCheckOutageStartedAt = nowMs;
            transientCheckOutageAttempts = 1;
            store.appendEvent(workflowId, attachFirstActive({
              type: 'check_error',
              runId,
              payload: {
                message: error.message,
                code: error.code,
                ...(error.orcaCode ? { orcaCode: error.orcaCode } : {}),
                transient: true,
                phase: 'started',
                count: 1,
              },
            }));
          } else {
            transientCheckOutageAttempts += 1;
          }
          const elapsedMs = Math.max(0, nowMs - transientCheckOutageStartedAt);
          if (elapsedMs >= orcaOutageTimeoutMs) {
            const kept = keepUnconfirmedResult();
            if (kept !== null) {
              return kept;
            }
            store.appendEvent(workflowId, attachFirstActive({
              type: 'check_error',
              runId,
              payload: {
                message: error.message,
                code: error.code,
                ...(error.orcaCode ? { orcaCode: error.orcaCode } : {}),
                transient: true,
                phase: 'timeout',
                count: transientCheckOutageAttempts,
                durationMs: elapsedMs,
              },
            }));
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
          const baseDelay = Math.min(orcaOutageInitialDelayMs, Math.max(20, Math.floor(orcaOutageTimeoutMs / 4)));
          const maxDelay = Math.min(ORCA_OUTAGE_MAX_DELAY_MS, Math.max(baseDelay, orcaOutageTimeoutMs));
          const delay = Math.min(maxDelay, baseDelay * (2 ** Math.min(transientCheckOutageAttempts - 1, 4)));
          const waitDeadline = nowMs + Math.min(delay, orcaOutageTimeoutMs - elapsedMs);
          while (Date.now() < waitDeadline) {
            if (readUnhandledRequests().length > 0) {
              break;
            }
            await sleep(Math.min(ORCA_OUTAGE_CONTROL_POLL_MS, Math.max(1, waitDeadline - Date.now())));
          }
          continue;
        }
        consecutiveCheckErrors += 1;
        store.appendEvent(workflowId, attachFirstActive({
          type: 'check_error',
          runId,
          payload: {
            message: error.message,
            code: error.code,
            count: consecutiveCheckErrors,
          },
        }));
        if (consecutiveCheckErrors >= MAX_CONSECUTIVE_CHECK_ERRORS) {
          const kept = keepUnconfirmedResult();
          if (kept !== null) {
            return kept;
          }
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

      const messageResult = await handleMessages(messages);
      if (messageResult.settled !== null) {
        return messageResult.settled;
      }
      const probeChanged = await probeActiveSteps();
      if (messageResult.changed || probeChanged) {
        const postMsgEval = evaluateWorkflow();
        if (postMsgEval.settleStatus !== null) {
          return await settleEvaluation(postMsgEval);
        }
        writeNonTerminalSnapshot(postMsgEval.status, postMsgEval.blockedMap);
        lastWrittenStatus = postMsgEval.status;
      }
      if (!paused && deferredGateMessages.size > 0) {
        continue;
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
