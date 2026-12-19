export const WINDOW_STATES = Object.freeze([
  'open',
  'retained',
  'released',
  'recycled',
  'unknown',
]);

const ENDED_STATES = new Set(['succeeded', 'failed', 'stopped', 'cancelled', 'settled', 'exited', 'dead']);
const SETTLED_STEP_STATUSES = new Set(['accepted', 'failed', 'skipped', 'cancelled']);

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
  const state = typeof workerInfo.state === 'string' ? workerInfo.state.trim().toLowerCase() : '';
  const stage = typeof workerInfo.stage === 'string' ? workerInfo.stage.trim().toLowerCase() : '';
  if (liveness === 'exited' || liveness === 'stopped' || liveness === 'dead') {
    return true;
  }
  if (stage === 'settled' && (ENDED_STATES.has(state) || liveness !== 'alive')) {
    return true;
  }
  if (state === 'succeeded' || state === 'failed' || state === 'stopped' || state === 'cancelled') {
    return liveness !== 'alive' && liveness !== 'running';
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
