import { checkTerminalStopped } from './takeover.js';

export const WINDOW_STATES = Object.freeze([
  'open',
  'retained',
  'released',
  'recycled',
  'unknown',
]);

const SETTLED_STEP_STATUSES = new Set(['accepted', 'failed', 'skipped', 'cancelled']);
const SETTLED_WORKER_STATES = new Set(['completed', 'succeeded', 'failed', 'stopped', 'cancelled', 'settled']);
const LIVE_TERMINAL_STATES = new Set(['open', 'active', 'running', 'ready', 'not_requested']);
const RETAINED_TERMINAL_STATES = new Set(['retained', 'kept_open']);
const LIVE_LIVENESS_STATES = new Set(['alive', 'running', 'live']);
const ENDED_LIVENESS_STATES = new Set(['exited', 'stopped', 'dead']);
const ENDED_TERMINAL_STATES = new Set(['released', 'already_released', 'closed', 'recycled', 'auto_released']);
const NON_RETENTION_OWNERSHIP_VETOES = new Set([
  'borrowed',
  'unowned',
  'reused',
  'ownership_transferred',
  'unsupervised',
]);
const RETENTION_OWNERSHIP_VETOES = new Set(['retained', 'kept_open']);

export function deriveWindowState(workerInfo) {
  if (!workerInfo || typeof workerInfo !== 'object') {
    return 'unknown';
  }
  const termState =
    typeof workerInfo.terminalState === 'string' ? workerInfo.terminalState.trim().toLowerCase() : '';
  if (termState === 'released' || termState === 'already_released' || termState === 'closed') {
    return 'released';
  }
  if (termState === 'retained' || termState === 'kept_open') {
    return 'retained';
  }
  if (termState === 'recycled' || termState === 'auto_released') {
    return 'recycled';
  }
  const protectedWorker = workerInfo.keptOpen === true || workerInfo.retained === true;
  if (protectedWorker && termState === 'reclaimable') {
    return 'retained';
  }
  if (
    termState === 'active' ||
    termState === 'open' ||
    termState === 'reclaimable' ||
    termState === 'release_pending' ||
    termState === 'running' ||
    termState === 'ready'
  ) {
    return 'open';
  }
  if (termState === 'release_unknown' || termState === 'unknown') {
    return 'unknown';
  }
  if (workerInfo.keptOpen === true) {
    return 'retained';
  }
  return 'unknown';
}

export function isWorkerProvenEnded(workerInfo) {
  if (!workerInfo || typeof workerInfo !== 'object') {
    return false;
  }
  const liveness = typeof workerInfo.liveness === 'string' ? workerInfo.liveness.trim().toLowerCase() : '';
  const termState =
    typeof workerInfo.terminalState === 'string' ? workerInfo.terminalState.trim().toLowerCase() : '';
  const rawWindow = typeof workerInfo.window === 'string' ? workerInfo.window.trim().toLowerCase() : '';
  if (
    workerInfo.keptOpen === true ||
    rawWindow === 'open' ||
    rawWindow === 'retained' ||
    LIVE_TERMINAL_STATES.has(termState) ||
    RETAINED_TERMINAL_STATES.has(termState)
  ) {
    return false;
  }
  if (
    LIVE_LIVENESS_STATES.has(liveness) || liveness === 'unverifiable' || liveness === 'unknown' ||
    hasWorkerOwnershipVeto(workerInfo)
  ) {
    return false;
  }
  const endedLiveness = ENDED_LIVENESS_STATES.has(liveness);
  const endedTerminal = ENDED_TERMINAL_STATES.has(termState);
  if (workerInfo.observation?.exactWorker === false) {
    return endedLiveness && (endedTerminal || termState === 'reclaimable');
  }
  return endedLiveness || endedTerminal;
}

export function isStepSettledForWindow(status) {
  return SETTLED_STEP_STATUSES.has(status);
}

export function isBorrowedOrUnownedWorker(workerInfo) {
  if (!workerInfo || typeof workerInfo !== 'object') {
    return false;
  }
  return workerInfo.observation?.exactWorker === false || hasWorkerOwnershipVeto(workerInfo);
}

function hasOwnershipVeto(workerInfo, { allowRetained = false } = {}) {
  if (
    workerInfo.owned === false ||
    workerInfo.borrowed === true ||
    (!allowRetained && (workerInfo.retained === true || workerInfo.keptOpen === true))
  ) {
    return true;
  }
  const identities = [workerInfo.reason, workerInfo.mode, workerInfo.state];
  return identities.some((value) => {
    if (typeof value !== 'string') {
      return false;
    }
    const normalized = value.trim().toLowerCase();
    return NON_RETENTION_OWNERSHIP_VETOES.has(normalized) ||
      (!allowRetained && RETENTION_OWNERSHIP_VETOES.has(normalized));
  });
}

function hasWorkerOwnershipVeto(workerInfo) {
  return hasOwnershipVeto(workerInfo);
}

export function canReleaseRetainedWorker(workerInfo) {
  if (!workerInfo || typeof workerInfo !== 'object') {
    return false;
  }
  if (workerInfo.observation?.exactWorker === false || hasOwnershipVeto(workerInfo, { allowRetained: true })) {
    return false;
  }
  const liveness = typeof workerInfo.liveness === 'string' ? workerInfo.liveness.trim().toLowerCase() : '';
  const termState =
    typeof workerInfo.terminalState === 'string' ? workerInfo.terminalState.trim().toLowerCase() : '';
  const workerState = typeof workerInfo.state === 'string' ? workerInfo.state.trim().toLowerCase() : '';
  const rawWindow = typeof workerInfo.window === 'string' ? workerInfo.window.trim().toLowerCase() : '';
  const retained =
    workerInfo.keptOpen === true ||
    workerInfo.retained === true ||
    RETAINED_TERMINAL_STATES.has(termState) ||
    rawWindow === 'retained';
  if (!retained) {
    return false;
  }
  if (
    rawWindow === 'open' ||
    rawWindow === 'unknown' ||
    LIVE_TERMINAL_STATES.has(termState) ||
    (termState.length > 0 && !RETAINED_TERMINAL_STATES.has(termState) && termState !== 'reclaimable')
  ) {
    return false;
  }
  return ENDED_LIVENESS_STATES.has(liveness) && SETTLED_WORKER_STATES.has(workerState);
}

function matchesExpectedFollowUpChain(proof, workerInfo, expectedFollowUpChain) {
  const proofIsFollowUp =
    proof.followUpOf !== undefined ||
    proof.originDispatchId !== undefined ||
    proof.priorOwnerDispatchIds !== undefined ||
    proof.handedOnTo !== undefined;
  if (expectedFollowUpChain === null) {
    return !proofIsFollowUp;
  }
  const expectedPrior = expectedFollowUpChain.priorOwnerDispatchIds;
  const actualPrior = proof.priorOwnerDispatchIds;
  return Boolean(
    proofIsFollowUp &&
    proof.handedOnTo === null &&
    isNonEmptyId(expectedFollowUpChain.followUpOf) &&
    proof.followUpOf === expectedFollowUpChain.followUpOf &&
    isNonEmptyId(expectedFollowUpChain.originDispatchId) &&
    proof.originDispatchId === expectedFollowUpChain.originDispatchId &&
    isNonEmptyId(expectedFollowUpChain.terminal) &&
    workerInfo.terminal === expectedFollowUpChain.terminal &&
    Array.isArray(expectedPrior) &&
    expectedPrior.length > 0 &&
    Array.isArray(actualPrior) &&
    actualPrior.length === expectedPrior.length &&
    actualPrior.every((id, index) => isNonEmptyId(id) && id === expectedPrior[index]) &&
    !actualPrior.includes(workerInfo.dispatchId) &&
    proof.originDispatchId === actualPrior[0] &&
    proof.followUpOf === actualPrior[actualPrior.length - 1],
  );
}

function matchesAcceptedSettledRetainedWorker(
  workerInfo,
  proof,
  { expectedFollowUpChain = null, requireDoneActivity = true } = {},
) {
  if (!workerInfo || typeof workerInfo !== 'object' || !proof || typeof proof !== 'object') {
    return false;
  }
  if (workerInfo.observation?.exactWorker !== true || hasOwnershipVeto(workerInfo, { allowRetained: true })) {
    return false;
  }
  const termState =
    typeof workerInfo.terminalState === 'string' ? workerInfo.terminalState.trim().toLowerCase() : '';
  const liveness =
    typeof workerInfo.liveness === 'string' ? workerInfo.liveness.trim().toLowerCase() : '';
  const workerState =
    typeof workerInfo.state === 'string' ? workerInfo.state.trim().toLowerCase() : '';
  const stage = proof.projectionStage;
  const activityOk = requireDoneActivity
    ? stage?.activity === 'done'
    : typeof stage?.activity === 'string' && stage.activity.trim().length > 0 && stage.activity !== 'done';
  return (
    workerInfo.borrowed !== true &&
    workerInfo.owned !== false &&
    termState === 'retained' &&
    liveness === 'live' &&
    workerState === 'succeeded' &&
    proof.exactWorker === true &&
    proof.observationStatus === 'live' &&
    proof.agentWait === null &&
    proof.dispatchStatus === 'completed' &&
    typeof proof.completedAt === 'string' &&
    proof.completedAt.trim().length > 0 &&
    Number.isFinite(Date.parse(proof.completedAt)) &&
    typeof proof.capabilityRevokedAt === 'string' &&
    proof.capabilityRevokedAt.trim().length > 0 &&
    Number.isFinite(Date.parse(proof.capabilityRevokedAt)) &&
    proof.workerState === 'succeeded' &&
    proof.workerStage === 'settled' &&
    Boolean(stage && typeof stage === 'object') &&
    stage.worker === 'succeeded' &&
    stage.dispatch === 'completed' &&
    stage.detail === 'settled' &&
    activityOk &&
    proof.outcome === 'succeeded' &&
    proof.nextActionKind === 'none' &&
    proof.requiresAction === false &&
    proof.ownershipState === 'owned' &&
    proof.ownerDispatchId === workerInfo.dispatchId &&
    proof.releaseState === 'retained' &&
    proof.retainedReason === 'user_requested' &&
    matchesExpectedFollowUpChain(proof, workerInfo, expectedFollowUpChain)
  );
}

export function canReleaseAcceptedSettledRetainedWorker(workerInfo, { expectedFollowUpChain = null } = {}) {
  return matchesAcceptedSettledRetainedWorker(workerInfo, workerInfo?.settledRetained, {
    expectedFollowUpChain,
    requireDoneActivity: true,
  });
}

function isNonEmptyId(value) {
  return typeof value === 'string' && value.length > 0;
}

export function verifyWorkerIdentity(show, step, runId) {
  return Boolean(show && typeof show === 'object' && step && isNonEmptyId(step.dispatchId) &&
    isNonEmptyId(step.taskId) && isNonEmptyId(runId) && show.dispatchId === step.dispatchId &&
    show.taskId === step.taskId && show.runId === runId &&
    (!isNonEmptyId(step.terminal) || show.terminal === step.terminal));
}

async function isOperatorClosed(orca, step, show, window) {
  const liveness = typeof show.liveness === 'string' ? show.liveness.trim().toLowerCase() : '';
  if (liveness !== 'unverifiable' || !isNonEmptyId(step.terminal) || window !== 'unknown' ||
      show.terminalState || isBorrowedOrUnownedWorker(show) ||
      !['succeeded', 'failed', 'stopped'].includes(show.state)) {
    return false;
  }
  return (await checkTerminalStopped(orca, step.terminal)).operatorClosed === true;
}

function canStopWorker(show, step, { allowAutoKeptOpen = false } = {}) {
  const terminalState = show.terminalState?.trim().toLowerCase();
  const terminalAllowed = terminalState === undefined ||
    LIVE_TERMINAL_STATES.has(terminalState) ||
    (allowAutoKeptOpen && RETAINED_TERMINAL_STATES.has(terminalState));
  const showWindowAllowed = show.window === undefined ||
    show.window === 'open' ||
    (allowAutoKeptOpen && show.window === 'retained');
  const stepWindowAllowed = step.window !== 'retained' || allowAutoKeptOpen;
  return isNonEmptyId(step.terminal) && show.observation?.exactWorker === true &&
    LIVE_LIVENESS_STATES.has(show.liveness?.trim().toLowerCase()) &&
    terminalAllowed &&
    showWindowAllowed &&
    stepWindowAllowed &&
    !hasOwnershipVeto(show, { allowRetained: allowAutoKeptOpen });
}

export async function proveWorkerEnded(
  orca,
  step,
  runId,
  {
    forStop = false,
    allowAutoKeptOpen = false,
    allowReleaseRetained = false,
    allowAcceptedSettledRetained = false,
    expectedFollowUpChain = null,
  } = {},
) {
  const unproven = {
    ended: false,
    authorizedToStop: false,
    releasableRetained: false,
    window: undefined,
    liveness: undefined,
  };
  if (typeof orca?.workerShow !== 'function' || !isNonEmptyId(step?.dispatchId)) {
    return unproven;
  }
  try {
    const show = await orca.workerShow({
      dispatch: step.dispatchId,
      ...(forStop || allowReleaseRetained || allowAcceptedSettledRetained ? { full: true } : {}),
    });
    if (!verifyWorkerIdentity(show, step, runId)) {
      return unproven;
    }
    const window = deriveWindowState(show);
    const { liveness } = show;
    if (isWorkerProvenEnded(show)) {
      return { ...unproven, ended: true, window, liveness };
    }
    if (await isOperatorClosed(orca, step, show, window)) {
      return { ...unproven, ended: true, window: 'released', liveness };
    }
    const releasableRetained =
      (allowReleaseRetained && canReleaseRetainedWorker(show)) ||
      (allowAcceptedSettledRetained && !forStop &&
        canReleaseAcceptedSettledRetainedWorker(show, { expectedFollowUpChain }));
    const waitingForTurnEnd =
      allowAcceptedSettledRetained &&
      !forStop &&
      !releasableRetained &&
      matchesAcceptedSettledRetainedWorker(show, show.pendingTurnSettledRetained, {
        expectedFollowUpChain,
        requireDoneActivity: false,
      });
    return {
      ...unproven,
      authorizedToStop: forStop && canStopWorker(show, step, { allowAutoKeptOpen }),
      releasableRetained,
      ...(waitingForTurnEnd ? { waitingForTurnEnd: true } : {}),
      window,
      liveness,
    };
  } catch (error) {
    return { ...unproven, error: error?.message };
  }
}

export async function refreshStepsWindows(steps, orca) {
  if (!steps || typeof steps !== 'object' || !orca || typeof orca.workerShow !== 'function') {
    return steps;
  }
  const updated = {};
  for (const [stepId, entry] of Object.entries(steps)) {
    if (!entry || typeof entry !== 'object') {
      updated[stepId] = entry;
      continue;
    }
    const existingWindow =
      typeof entry.window === 'string' && WINDOW_STATES.includes(entry.window)
        ? entry.window
        : 'unknown';
    if (typeof entry.dispatchId !== 'string' || entry.dispatchId.length === 0) {
      updated[stepId] = { ...entry, window: existingWindow };
      continue;
    }
    try {
      const info = await orca.workerShow({ dispatch: entry.dispatchId });
      updated[stepId] = { ...entry, window: deriveWindowState(info) };
    } catch {
      updated[stepId] = { ...entry, window: existingWindow };
    }
  }
  return updated;
}
