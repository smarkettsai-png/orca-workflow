import { checkTerminalStopped } from './takeover.js';

export const WINDOW_STATES = Object.freeze([
  'open',
  'retained',
  'released',
  'recycled',
  'unknown',
]);

const SETTLED_STEP_STATUSES = new Set(['accepted', 'failed', 'skipped', 'cancelled']);
const VETO_TERMINAL_STATES = new Set(['open', 'active', 'running', 'ready', 'retained', 'kept_open']);
const ENDED_LIVENESS_STATES = new Set(['exited', 'stopped', 'dead']);
const ENDED_TERMINAL_STATES = new Set(['released', 'already_released', 'closed', 'recycled', 'auto_released']);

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
    VETO_TERMINAL_STATES.has(termState)
  ) {
    return false;
  }
  if (
    liveness === 'alive' || liveness === 'running' || liveness === 'live' ||
    liveness === 'unverifiable' || liveness === 'unknown' || isBorrowedOrUnownedWorker(workerInfo)
  ) {
    return false;
  }
  if (ENDED_LIVENESS_STATES.has(liveness)) {
    return true;
  }
  if (ENDED_TERMINAL_STATES.has(termState)) {
    return true;
  }
  return false;
}

export function isStepSettledForWindow(status) {
  return SETTLED_STEP_STATUSES.has(status);
}

export function isBorrowedOrUnownedWorker(workerInfo) {
  if (!workerInfo || typeof workerInfo !== 'object') {
    return false;
  }
  const reason = typeof workerInfo.reason === 'string' ? workerInfo.reason.toLowerCase() : '';
  const mode = typeof workerInfo.mode === 'string' ? workerInfo.mode.toLowerCase() : '';
  const state = typeof workerInfo.state === 'string' ? workerInfo.state.toLowerCase() : '';
  if (reason === 'ownership_transferred' || reason === 'borrowed' || reason === 'reused') {
    return true;
  }
  if (mode === 'unsupervised' || state === 'unsupervised') {
    return true;
  }
  if (workerInfo.borrowed === true || workerInfo.retained === true || workerInfo.keptOpen === true) {
    return true;
  }
  return false;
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

export async function proveWorkerEnded(orca, step, runId) {
  const unproven = { ended: false, window: undefined, liveness: undefined };
  if (typeof orca?.workerShow !== 'function' || !isNonEmptyId(step?.dispatchId)) {
    return unproven;
  }
  try {
    const show = await orca.workerShow({ dispatch: step.dispatchId });
    if (!verifyWorkerIdentity(show, step, runId)) {
      return unproven;
    }
    const window = deriveWindowState(show);
    const { liveness } = show;
    if (isWorkerProvenEnded(show)) {
      return { ended: true, window, liveness };
    }
    if (await isOperatorClosed(orca, step, show, window)) {
      return { ended: true, window: 'released', liveness };
    }
    return { ended: false, window, liveness };
  } catch {
    return unproven;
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
