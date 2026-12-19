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
  if (liveness === 'alive' || liveness === 'running' || liveness === 'live') {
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
