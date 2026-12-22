import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  TERMINAL_STATUSES,
  statusFromSnapshot,
} from '../cli/args.js';
import {
  EXIT_INPUT_ERROR,
  EXIT_STATE_CONFLICT,
} from '../cli/output.js';
import {
  checkOwnershipLive,
  startTakeoverCoordinator,
} from '../coordinator/takeover.js';
import {
  deriveWindowState,
  proveWorkerEnded,
  verifyWorkerIdentity,
} from '../coordinator/window.js';
import { createOrcaClient } from '../orca/client.js';
import { isValidWorkflowId } from '../store/index.js';

export const WORKFLOW_ACTIONS = Object.freeze(['pause', 'resume', 'stop']);
export const STEP_ACTIONS = Object.freeze(['accept', 'reject', 'reply', 'skip', 'retry']);
export const CONTROL_ACTIONS = Object.freeze([...WORKFLOW_ACTIONS, ...STEP_ACTIONS]);

const WORKFLOW_ACTION_SET = new Set(WORKFLOW_ACTIONS);
const STEP_ACTION_SET = new Set(STEP_ACTIONS);
const CONTROL_ACTION_SET = new Set(CONTROL_ACTIONS);

const SETTLED_STATUSES = new Set([...TERMINAL_STATUSES, 'unknown']);
const WINDOW_REFRESH_TIMEOUT_MS = 3000;
const ACTIVE_STOP_STATUSES = new Set([
  'dispatching',
  'running',
  'waiting_human',
  'awaiting_acceptance',
]);
const IN_FLIGHT_STEP_STATUSES = new Set([
  'pending',
  'dispatching',
  'running',
  'waiting_human',
  'awaiting_acceptance',
]);

const SKIPPABLE_STEP_STATUSES = new Set([
  'pending',
  'dispatching',
  'running',
  'waiting_human',
  'awaiting_acceptance',
  'failed',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createControlError(code, exitCode, message, details = {}) {
  const error = new Error(message);
  error.name = 'ControlError';
  error.code = code;
  error.exitCode = exitCode;
  error.details = details;
  return error;
}

function getRawStepEntry(snapshot, stepId) {
  if (!isPlainObject(snapshot?.steps)) {
    return null;
  }
  if (!Object.hasOwn(snapshot.steps, stepId)) {
    return null;
  }
  const entry = snapshot.steps[stepId];
  return isPlainObject(entry) ? entry : null;
}

function getStepStatus(snapshot, stepId) {
  const entry = getRawStepEntry(snapshot, stepId);
  if (entry && typeof entry.status === 'string' && entry.status.length > 0) {
    return entry.status;
  }
  return 'pending';
}

function isFailedAttemptProvenEnded(stepEntry) {
  if (!stepEntry || stepEntry.status !== 'failed') {
    return false;
  }
  if (stepEntry.ended === false) {
    return false;
  }
  if (stepEntry.window === 'retained') {
    return false;
  }
  if (stepEntry.ended === true) {
    return true;
  }
  if (stepEntry.window === 'open') {
    return false;
  }
  if (stepEntry.dispatchId === null || stepEntry.dispatchId === undefined) {
    return true;
  }
  if (stepEntry.window === 'released' || stepEntry.window === 'recycled') {
    return true;
  }
  const liveness =
    typeof stepEntry.liveness === 'string' ? stepEntry.liveness.trim().toLowerCase() : '';
  if (liveness === 'exited' || liveness === 'stopped' || liveness === 'dead') {
    return true;
  }
  return false;
}

function hasPendingQuestion(stepEntry) {
  return Boolean(
    stepEntry &&
      isPlainObject(stepEntry.question) &&
      typeof stepEntry.question.messageId === 'string' &&
      stepEntry.question.messageId.trim().length > 0,
  );
}

function normalizeStepEntry(rawStep) {
  if (rawStep === null) {
    return null;
  }
  const question =
    isPlainObject(rawStep.question) &&
    typeof rawStep.question.messageId === 'string' &&
    rawStep.question.messageId.length > 0
      ? {
          messageId: rawStep.question.messageId,
          text: typeof rawStep.question.text === 'string' ? rawStep.question.text : '',
        }
      : null;
  const attempts = Array.isArray(rawStep.attempts)
    ? rawStep.attempts
        .filter((entry) => isPlainObject(entry))
        .map((entry) => ({
          attempt: entry.attempt ?? 0,
          dispatchId: entry.dispatchId ?? null,
          status: entry.status ?? 'failed',
          reason: entry.reason ?? null,
        }))
    : [];
  return {
    ...rawStep,
    status: typeof rawStep.status === 'string' && rawStep.status.length > 0 ? rawStep.status : 'pending',
    attempt:
      typeof rawStep.attempt === 'number' && Number.isInteger(rawStep.attempt) && rawStep.attempt >= 0
        ? rawStep.attempt
        : 0,
    dispatchId: rawStep.dispatchId ?? null,
    taskId: rawStep.taskId ?? null,
    reason: rawStep.reason ?? null,
    verdict: rawStep.verdict ?? null,
    summary: rawStep.summary ?? null,
    evidence: Array.isArray(rawStep.evidence) ? [...rawStep.evidence] : [],
    checks: Array.isArray(rawStep.checks) ? [...rawStep.checks] : [],
    attachments: Array.isArray(rawStep.attachments) ? [...rawStep.attachments] : [],
    specFile: rawStep.specFile ?? null,
    startedAt: rawStep.startedAt ?? null,
    endedAt: rawStep.endedAt ?? null,
    lastActivityAt: rawStep.lastActivityAt ?? null,
    stalled: rawStep.stalled === true,
    question,
    window: typeof rawStep.window === 'string' && rawStep.window.length > 0 ? rawStep.window : 'unknown',
    attempts,
    terminal: rawStep.terminal ?? null,
  };
}

export function computeStopScope(snapshot) {
  const steps = snapshot?.steps ?? {};
  const active = Object.keys(steps)
    .filter((id) => ACTIVE_STOP_STATUSES.has(steps[id]?.status))
    .sort()
    .map((stepId) => ({
      stepId,
      attempt: steps[stepId].attempt ?? 0,
      dispatchId: steps[stepId].dispatchId ?? null,
    }));
  return { lastSeq: snapshot?.lastSeq ?? 0, active };
}

async function readWorker(snapshot, step, env, orca) {
  try {
    const client = orca ?? createOrcaClient({ env });
    const info = await client.workerShow({ dispatch: step.dispatchId });
    return verifyWorkerIdentity(info, step, snapshot?.runId) ? info : null;
  } catch {
    return null;
  }
}

export async function withRefreshedWindows(snapshot, env) {
  if (!isPlainObject(snapshot?.steps)) return snapshot;
  if (typeof snapshot?.runId !== 'string' || snapshot.runId.length === 0) return snapshot;
  const steps = { ...snapshot.steps };
  const entries = Object.entries(steps).filter(
    ([, step]) => step?.dispatchId && step.window !== 'released' && step.window !== 'recycled',
  );
  if (entries.length === 0) return { ...snapshot, steps };
  let client;
  try {
    client = createOrcaClient({ env, timeoutMs: WINDOW_REFRESH_TIMEOUT_MS });
  } catch {
    return { ...snapshot, steps };
  }
  const updates = await Promise.all(
    entries.map(async ([id, step]) => {
      const info = await readWorker(snapshot, step, env, client);
      return info ? [id, { ...step, window: deriveWindowState(info) }] : null;
    }),
  );
  for (const update of updates) {
    if (update) steps[update[0]] = update[1];
  }
  return { ...snapshot, steps };
}

export async function refreshStepForControl(snapshot, stepId, { env = process.env, orca = null } = {}) {
  const step = getRawStepEntry(snapshot, stepId);
  if (step?.status !== 'failed' || !step.dispatchId) return snapshot;
  let proof;
  try {
    proof = await proveWorkerEnded(orca ?? createOrcaClient({ env }), step, snapshot?.runId);
  } catch (error) {
    proof = { ended: false, error: error?.message ?? String(error) };
  }
  const { proofError: _previousError, ...baseStep } = step;
  const updated = {
    ...baseStep,
    window: proof.window ?? 'unknown',
    liveness: proof.liveness ?? null,
    ended: proof.ended,
    ...(typeof proof.error === 'string' && proof.error.length > 0 ? { proofError: proof.error } : {}),
  };
  return { ...snapshot, steps: { ...snapshot.steps, [stepId]: updated } };
}

export function retryRefusalForUnprovenEnd({ workflowId, stepId, snapshot }) {
  const workflowStatus = statusFromSnapshot(snapshot);
  const step = getRawStepEntry(snapshot, stepId);
  if (step?.status !== 'failed' || !TERMINAL_STATUSES.has(workflowStatus)) {
    return null;
  }
  const window = typeof step.window === 'string' && step.window.length > 0 ? step.window : 'unknown';
  const liveness = typeof step.liveness === 'string' && step.liveness.length > 0 ? step.liveness : null;
  const error = typeof step.proofError === 'string' && step.proofError.length > 0 ? step.proofError : null;
  const parts = [`window=${window}`, `liveness=${liveness ?? 'unknown'}`];
  if (error) {
    parts.push(`error=${error}`);
  }
  return {
    code: 'ATTEMPT_NOT_PROVEN_ENDED',
    message: `Cannot retry failed step "${stepId}" in workflow "${workflowId}": worker end is not proven (${parts.join(', ')}).`,
    details: {
      workflowId,
      stepId,
      status: workflowStatus,
      window,
      liveness,
      error,
    },
  };
}

export function planResumeAction({ store, workflowId, snapshot }) {
  const status = statusFromSnapshot(snapshot);
  let ownership = null;
  try {
    ownership = store.readOwnership(workflowId);
  } catch (error) {
    return {
      mode: 'refuse',
      code: 'OWNERSHIP_CORRUPT',
      message: `Cannot resume workflow "${workflowId}": ${error.message}`,
      status,
    };
  }
  if (TERMINAL_STATUSES.has(status) || checkOwnershipLive(ownership).live) {
    return { mode: 'control', status };
  }
  let hasBoundRun = false;
  try {
    const { events } = store.readEvents(workflowId);
    hasBoundRun = events.some((ev) => ev.type === 'run_bound' || ev.type === 'run_taken_over');
  } catch {
    hasBoundRun = false;
  }
  if (hasBoundRun) {
    return { mode: 'takeover', status, wasPaused: status === 'paused' || snapshot?.paused === true };
  }
  if (ownership !== null || status === 'starting' || status === 'paused' || status === 'unknown' || snapshot?.paused === true) {
    return {
      mode: 'refuse',
      code: 'TAKEOVER_UNAVAILABLE',
      message: `Cannot take over workflow "${workflowId}": no bound Run was found.`,
      status,
    };
  }
  return { mode: 'control', status };
}

export async function executeResume({
  store,
  workflowId,
  env = process.env,
  home = undefined,
  takeoverFn = startTakeoverCoordinator,
  submitControlFn = submitControl,
  expectedMode,
}) {
  const snapshot = store.readSnapshot(workflowId);
  const plan = planResumeAction({ store, workflowId, snapshot });
  if (plan.mode === 'refuse') {
    throw createControlError(plan.code, EXIT_STATE_CONFLICT, plan.message, {
      workflowId,
      status: plan.status,
    });
  }
  if (expectedMode && plan.mode !== expectedMode) {
    throw createControlError('STALE_RESUME', EXIT_STATE_CONFLICT, 'Coordinator changed. Confirm resume again.');
  }
  if (plan.mode === 'takeover') {
    const resolvedHome = home ?? store.root;
    const takenOver = await takeoverFn({
      workflowId,
      home: resolvedHome,
      env,
    });
    let resumeRequestId = null;
    if (takenOver.previousPaused) {
      const currentSnap = store.readSnapshot(workflowId);
      if (currentSnap?.status === 'paused' || currentSnap?.paused === true) {
        const submitted = await submitControlFn({
          store,
          workflowId,
          action: 'resume',
          env,
          home: resolvedHome,
        });
        resumeRequestId = submitted.requestId;
      }
    }
    return {
      takeover: true,
      status: takenOver.status,
      runId: takenOver.runId,
      coordinatorTerminal: takenOver.coordinatorTerminal,
      requestId: resumeRequestId,
    };
  }
  const submitted = await submitControlFn({
    store,
    workflowId,
    action: 'resume',
    env,
    home: home ?? store.root,
  });
  return {
    takeover: false,
    ...submitted,
  };
}

export function resultMatchesCurrentAttempt(result, step) {
  if (!isPlainObject(result) || !step) {
    return false;
  }
  if (result.attempt === undefined && result.dispatchId === undefined) {
    return (step.attempt ?? 0) <= 1 && !IN_FLIGHT_STEP_STATUSES.has(step.status) && result.status === step.status;
  }
  return result.attempt === step.attempt && (result.dispatchId ?? null) === (step.dispatchId ?? null);
}

function ensureWorkflowExists(store, workflowId) {
  if (!store || typeof store.listWorkflows !== 'function') {
    throw createControlError('INVALID_ARGUMENT', EXIT_INPUT_ERROR, 'A valid store is required.');
  }
  if (!isValidWorkflowId(workflowId)) {
    throw createControlError(
      'INVALID_ARGUMENT',
      EXIT_INPUT_ERROR,
      `Invalid workflowId: ${workflowId}`,
      { workflowId },
    );
  }
  const exists = store.listWorkflows().some((entry) => entry.workflowId === workflowId);
  if (!exists) {
    throw createControlError(
      'NOT_FOUND',
      EXIT_INPUT_ERROR,
      `Workflow "${workflowId}" was not found.`,
      { workflowId },
    );
  }
}

function findPlanStep(store, workflowId, stepId) {
  const plan = store.readPlan(workflowId);
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const stepDef = steps.find((entry) => isPlainObject(entry) && entry.id === stepId) ?? null;
  if (stepDef === null) {
    throw createControlError(
      'NOT_FOUND',
      EXIT_INPUT_ERROR,
      `Step "${stepId}" was not found in workflow "${workflowId}".`,
      { workflowId, stepId },
    );
  }
  return { plan, stepDef };
}

export function availableActions(snapshot, stepId = null) {
  const workflowStatus = statusFromSnapshot(snapshot);
  const settled = SETTLED_STATUSES.has(workflowStatus);

  if (stepId === null || stepId === undefined) {
    if (settled) {
      return [];
    }
    const paused =
      workflowStatus === 'paused' ||
      ((workflowStatus === 'running' || workflowStatus === 'waiting') && snapshot?.paused === true);
    if (paused) {
      return ['resume', 'stop'];
    }
    if (workflowStatus === 'running' || workflowStatus === 'waiting') {
      return ['pause', 'stop'];
    }
    return ['stop'];
  }

  const rawStep = getRawStepEntry(snapshot, stepId);
  const stepStatus = getStepStatus(snapshot, stepId);
  if (settled) {
    if (workflowStatus !== 'unknown' && isFailedAttemptProvenEnded(rawStep)) {
      return ['retry'];
    }
    return [];
  }

  const actions = [];
  if (stepStatus === 'awaiting_acceptance') {
    actions.push('accept', 'reject');
  }
  if (stepStatus === 'waiting_human' && hasPendingQuestion(rawStep)) {
    actions.push('reply');
  }
  if (isFailedAttemptProvenEnded(rawStep)) {
    actions.push('retry');
  }
  if (SKIPPABLE_STEP_STATUSES.has(stepStatus)) {
    actions.push('skip');
  }
  return actions;
}

export function affectedDownstream(plan, stepId) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const dependents = new Map();
  const fallbackOrder = [];

  for (const step of steps) {
    if (!isPlainObject(step) || typeof step.id !== 'string') {
      continue;
    }
    fallbackOrder.push(step.id);
    if (!dependents.has(step.id)) {
      dependents.set(step.id, []);
    }
  }

  for (const step of steps) {
    if (!isPlainObject(step) || typeof step.id !== 'string' || !Array.isArray(step.dependsOn)) {
      continue;
    }
    for (const depId of step.dependsOn) {
      if (!dependents.has(depId)) {
        dependents.set(depId, []);
      }
      dependents.get(depId).push(step.id);
    }
  }

  const visited = new Set([stepId]);
  const queue = [stepId];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const nextId of dependents.get(current) ?? []) {
      if (!visited.has(nextId)) {
        visited.add(nextId);
        queue.push(nextId);
      }
    }
  }
  visited.delete(stepId);

  const orderedIds = Array.isArray(plan?.order) ? plan.order : fallbackOrder;
  const affected = [];
  const seen = new Set();
  for (const id of orderedIds) {
    if (visited.has(id) && !seen.has(id)) {
      seen.add(id);
      affected.push(id);
    }
  }
  for (const id of visited) {
    if (!seen.has(id)) {
      affected.push(id);
    }
  }
  return affected;
}

function normalizeControlParams(action, params) {
  if (params === undefined || params === null) {
    if (action === 'reject') {
      throw createControlError(
        'INVALID_ARGUMENT',
        EXIT_INPUT_ERROR,
        'Action "reject" requires a non-empty params.reason string.',
      );
    }
    if (action === 'reply') {
      throw createControlError(
        'INVALID_ARGUMENT',
        EXIT_INPUT_ERROR,
        'Action "reply" requires a non-empty params.text string.',
      );
    }
    return {};
  }

  if (!isPlainObject(params)) {
    throw createControlError('INVALID_ARGUMENT', EXIT_INPUT_ERROR, 'Control params must be an object.');
  }

  if (action === 'reject') {
    if (typeof params.reason !== 'string' || params.reason.trim().length === 0) {
      throw createControlError(
        'INVALID_ARGUMENT',
        EXIT_INPUT_ERROR,
        'Action "reject" requires a non-empty params.reason string.',
      );
    }
    return { reason: params.reason };
  }

  if (action === 'reply') {
    if (typeof params.text !== 'string' || params.text.trim().length === 0) {
      throw createControlError(
        'INVALID_ARGUMENT',
        EXIT_INPUT_ERROR,
        'Action "reply" requires a non-empty params.text string.',
      );
    }
    const result = { text: params.text };
    if (typeof params.messageId === 'string' && params.messageId.trim().length > 0) {
      result.messageId = params.messageId;
    }
    return result;
  }

  if (action === 'stop' && Object.hasOwn(params, 'stopScope')) {
    if (!isPlainObject(params.stopScope)) {
      throw createControlError('INVALID_ARGUMENT', EXIT_INPUT_ERROR, 'Invalid stop scope.');
    }
    return { stopScope: params.stopScope };
  }

  return {};
}

export async function submitControl({
  store,
  workflowId,
  action,
  stepId = null,
  params = {},
  expectedAttempt = undefined,
  env = process.env,
  home = undefined,
  orca = null,
}) {
  if (typeof action !== 'string' || !CONTROL_ACTION_SET.has(action)) {
    throw createControlError(
      'INVALID_ARGUMENT',
      EXIT_INPUT_ERROR,
      `Unknown control action: ${String(action)}`,
      { workflowId, action },
    );
  }

  if (WORKFLOW_ACTION_SET.has(action) && stepId !== null && stepId !== undefined) {
    throw createControlError(
      'INVALID_ARGUMENT',
      EXIT_INPUT_ERROR,
      `Workflow action "${action}" does not accept a stepId.`,
      { workflowId, action, stepId },
    );
  }

  if (WORKFLOW_ACTION_SET.has(action) && expectedAttempt !== undefined && expectedAttempt !== null) {
    throw createControlError(
      'INVALID_ARGUMENT',
      EXIT_INPUT_ERROR,
      `Workflow action "${action}" does not accept expectedAttempt.`,
      { workflowId, action, expectedAttempt },
    );
  }

  if (STEP_ACTION_SET.has(action) && (typeof stepId !== 'string' || stepId.trim().length === 0)) {
    throw createControlError(
      'INVALID_ARGUMENT',
      EXIT_INPUT_ERROR,
      `Step action "${action}" requires a non-empty stepId.`,
      { workflowId, action },
    );
  }

  if (
    expectedAttempt !== undefined &&
    expectedAttempt !== null &&
    (typeof expectedAttempt !== 'number' || !Number.isSafeInteger(expectedAttempt) || expectedAttempt < 0)
  ) {
    throw createControlError(
      'INVALID_ARGUMENT',
      EXIT_INPUT_ERROR,
      'expectedAttempt must be a non-negative safe integer.',
      { workflowId, action, stepId, expectedAttempt },
    );
  }

  const normalizedStepId = WORKFLOW_ACTION_SET.has(action) ? null : stepId;

  ensureWorkflowExists(store, workflowId);

  if (normalizedStepId !== null) {
    findPlanStep(store, workflowId, normalizedStepId);
  }

  const rawSnapshot = store.readSnapshot(workflowId);
  const snapshot =
    action === 'retry' && normalizedStepId !== null
      ? await refreshStepForControl(rawSnapshot, normalizedStepId, { env, orca })
      : rawSnapshot;
  const workflowStatus = statusFromSnapshot(snapshot);
  const allowed = availableActions(snapshot, normalizedStepId);

  if (!allowed.includes(action)) {
    if (action === 'retry' && normalizedStepId !== null) {
      const unproven = retryRefusalForUnprovenEnd({
        workflowId,
        stepId: normalizedStepId,
        snapshot,
      });
      if (unproven) {
        throw createControlError(unproven.code, EXIT_STATE_CONFLICT, unproven.message, unproven.details);
      }
    }
    if (SETTLED_STATUSES.has(workflowStatus)) {
      const message =
        normalizedStepId === null
          ? `Workflow "${workflowId}" is already settled with status "${workflowStatus}".`
          : `Workflow "${workflowId}" is already settled with status "${workflowStatus}"; action "${action}" is not allowed on step "${normalizedStepId}".`;
      throw createControlError('ALREADY_SETTLED', EXIT_STATE_CONFLICT, message, {
        workflowId,
        stepId: normalizedStepId,
        status: workflowStatus,
        action,
      });
    }

    const target =
      normalizedStepId === null
        ? `workflow "${workflowId}" in status "${workflowStatus}"`
        : `step "${normalizedStepId}" in status "${getStepStatus(snapshot, normalizedStepId)}" (workflow "${workflowStatus}")`;
    throw createControlError(
      'ACTION_NOT_AVAILABLE',
      EXIT_STATE_CONFLICT,
      `Action "${action}" is not available for ${target}.`,
      {
        workflowId,
        stepId: normalizedStepId,
        status: workflowStatus,
        stepStatus: normalizedStepId === null ? null : getStepStatus(snapshot, normalizedStepId),
        action,
        availableActions: allowed,
      },
    );
  }

  if (action === 'retry') {
    const current = store.readSnapshot(workflowId);
    const step = getRawStepEntry(snapshot, normalizedStepId);
    const latest = getRawStepEntry(current, normalizedStepId);
    if (current?.runId !== snapshot?.runId || statusFromSnapshot(current) !== workflowStatus ||
        latest?.status !== step?.status || latest?.attempt !== step?.attempt ||
        latest?.dispatchId !== step?.dispatchId || latest?.taskId !== step?.taskId ||
        (expectedAttempt != null && expectedAttempt !== step?.attempt)) {
      throw createControlError('STALE_ATTEMPT', EXIT_STATE_CONFLICT, 'Retry target changed. Inspect the step again.');
    }
  }
  const normalizedParams = normalizeControlParams(action, params);
  if (action === 'stop' && normalizedParams.stopScope) {
    const currentScope = computeStopScope(snapshot);
    if (!isDeepStrictEqual(normalizedParams.stopScope, currentScope)) {
      throw createControlError(
        'STALE_STOP_SCOPE',
        EXIT_STATE_CONFLICT,
        'Stop confirmation is stale because workflow state or active attempts changed.',
        {
          workflowId,
          expectedLastSeq: normalizedParams.stopScope.lastSeq,
          currentLastSeq: currentScope.lastSeq,
          expectedActive: normalizedParams.stopScope.active,
          currentActive: currentScope.active,
        },
      );
    }
  }
  if (action === 'reply' && !normalizedParams.messageId) {
    normalizedParams.messageId = getRawStepEntry(snapshot, normalizedStepId).question.messageId;
  }
  const resolvedExpectedAttempt =
    normalizedStepId === null
      ? null
      : expectedAttempt !== undefined && expectedAttempt !== null
        ? expectedAttempt
        : (normalizeStepEntry(getRawStepEntry(snapshot, normalizedStepId))?.attempt ?? 0);
  const snapshotSeq = typeof snapshot?.lastSeq === 'number' ? snapshot.lastSeq : 0;
  const requestId = `req_${crypto.randomUUID()}`;

  if (action === 'retry' && TERMINAL_STATUSES.has(workflowStatus)) {
    const resolvedHome = home ?? store.root;
    const takeover = await startTakeoverCoordinator({
      workflowId,
      home: resolvedHome,
      env,
      awaitControl: true,
    });
    store.appendControlRequest(workflowId, {
      requestId,
      action,
      stepId: normalizedStepId,
      expectedAttempt: resolvedExpectedAttempt,
      snapshotSeq,
      params: normalizedParams,
    });
    return {
      requestId,
      snapshotSeq,
      expectedAttempt: resolvedExpectedAttempt,
      takeover,
    };
  }

  const coordinatorGone = planResumeAction({ store, workflowId, snapshot }).mode === 'takeover';

  store.appendControlRequest(workflowId, {
    requestId,
    action,
    stepId: normalizedStepId,
    expectedAttempt: resolvedExpectedAttempt,
    snapshotSeq,
    params: normalizedParams,
  });

  return {
    requestId,
    snapshotSeq,
    expectedAttempt: resolvedExpectedAttempt,
    ...(coordinatorGone ? { coordinatorLive: false } : {}),
  };
}

export function outcomeFromReceipt(receipt) {
  if (receipt && (receipt.outcome === 'applied' || receipt.outcome === 'rejected')) {
    return {
      state: receipt.outcome,
      reason: receipt.reason ?? null,
    };
  }
  return {
    state: 'pending',
    reason: null,
  };
}

export function controlOutcome({ store, workflowId, requestId }) {
  if (typeof requestId !== 'string' || requestId.trim().length === 0) {
    throw createControlError(
      'INVALID_ARGUMENT',
      EXIT_INPUT_ERROR,
      'controlOutcome requires a non-empty requestId.',
      { workflowId, requestId },
    );
  }

  ensureWorkflowExists(store, workflowId);

  const { receipts } = store.readControlReceipts(workflowId);
  let matched = null;
  for (const receipt of receipts) {
    if (receipt && receipt.requestId === requestId) {
      matched = receipt;
    }
  }
  return outcomeFromReceipt(matched);
}

export function describeStep({ store, workflowId, stepId, snapshot = undefined }) {
  if (typeof stepId !== 'string' || stepId.trim().length === 0) {
    throw createControlError(
      'INVALID_ARGUMENT',
      EXIT_INPUT_ERROR,
      'describeStep requires a non-empty stepId.',
      { workflowId, stepId },
    );
  }

  ensureWorkflowExists(store, workflowId);
  const { stepDef } = findPlanStep(store, workflowId, stepId);
  if (snapshot === undefined) snapshot = store.readSnapshot(workflowId);
  const normalizedStep = normalizeStepEntry(getRawStepEntry(snapshot, stepId));
  const latestResult = store.readLatestResult(workflowId);
  const rawResultEntry =
    isPlainObject(latestResult?.steps) && Object.hasOwn(latestResult.steps, stepId)
      ? latestResult.steps[stepId]
      : null;
  const resultEntry = resultMatchesCurrentAttempt(rawResultEntry, normalizedStep)
    ? rawResultEntry
    : null;

  return {
    workflowId,
    workflowStatus: statusFromSnapshot(snapshot),
    id: stepDef.id,
    agent: stepDef.agent,
    access: stepDef.access,
    accept: stepDef.accept,
    dependsOn: Array.isArray(stepDef.dependsOn) ? [...stepDef.dependsOn] : [],
    paths: Array.isArray(stepDef.paths) ? [...stepDef.paths] : [],
    task: stepDef.task,
    snapshot: normalizedStep,
    result: resultEntry,
    specFile: normalizedStep?.specFile ?? null,
    availableActions: availableActions(snapshot, stepId),
  };
}
