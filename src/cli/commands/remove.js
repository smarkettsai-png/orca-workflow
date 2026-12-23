import { isWorkerProvenEnded } from '../../coordinator/window.js';
import { checkOwnershipLive, checkTerminalStopped } from '../../coordinator/takeover.js';
import { createOrcaClient } from '../../orca/client.js';
import { resolveOrcaArgv } from '../../orca/command.js';
import { createWriteLockManager } from '../../store/index.js';
import {
  TERMINAL_STATUSES,
  checkExistingWorkflow,
  failInvalidArgument,
  failWithError,
  openStore,
  statusFromSnapshot,
} from '../args.js';
import { EXIT_OK, EXIT_STATE_CONFLICT, okResponse, writeJson } from '../output.js';
import { failControlError, formatWorkflowConfirmCommand, parseWorkflowControlArgs } from './control-helpers.js';

function isRemovable(status) {
  return TERMINAL_STATUSES.has(status) || status === 'unknown';
}

async function isWorkerStopped(orca, dispatch, terminal) {
  if (terminal && (await checkTerminalStopped(orca, terminal)).stopped) {
    return true;
  }
  try {
    return isWorkerProvenEnded(await orca.workerShow({ dispatch, full: true }));
  } catch {
    return false;
  }
}

async function findUnstoppedWorkers({ store, workflowId, runId, orca }) {
  const terminals = new Map();
  const listed = runId ? await orca.workerList({ run: runId }) : [];
  for (const entry of [...store.readEvents(workflowId).events, ...listed]) {
    const dispatchId = entry.dispatchId ?? entry.payload?.dispatchId;
    if (dispatchId) {
      terminals.set(dispatchId, entry.payload?.terminal ?? entry.terminal ?? terminals.get(dispatchId) ?? null);
    }
  }
  const unstopped = [];
  for (const [dispatchId, terminal] of terminals) {
    if (!(await isWorkerStopped(orca, dispatchId, terminal))) {
      unstopped.push({ dispatchId, terminal });
    }
  }
  return unstopped;
}

function releaseWorkflowLocks(store, workflowId) {
  const manager = createWriteLockManager(store.root);
  const held = () => manager.listAll().filter((lock) => lock.workflowId === workflowId);
  for (const { stepId, workspaceRoot, attempt, dispatchId } of held()) {
    manager.release({ workflowId, stepId, workspaceRoot, attempt, dispatchId });
  }
  return held().map((lock) => lock.stepId);
}

export async function removeCommand(args, env = process.env) {
  const parsed = parseWorkflowControlArgs('remove', args);
  if (parsed.error) {
    return failInvalidArgument(parsed.error);
  }
  const store = openStore(env);
  const existing = checkExistingWorkflow(store, parsed.workflowId);
  if (!existing.ok) {
    return failWithError(existing.code, existing.message, existing.exitCode, existing.data);
  }
  const { workflowId } = existing;

  let token = null;
  try {
    const ownership = store.readOwnership(workflowId);
    const status = statusFromSnapshot(store.readSnapshot(workflowId));
    if (!isRemovable(status)) {
      return failWithError('WORKFLOW_NOT_SETTLED', `Refusing to remove workflow "${workflowId}" in status "${status}". Stop it first.`,
        EXIT_STATE_CONFLICT, { workflowId, status, nextAction: formatWorkflowConfirmCommand('stop', workflowId) });
    }
    if (!parsed.yes) {
      return failWithError('CONFIRMATION_REQUIRED', `Removing workflow "${workflowId}" requires explicit confirmation with --yes.`,
        EXIT_STATE_CONFLICT, { workflowId, status, nextAction: formatWorkflowConfirmCommand('remove', workflowId) });
    }
    const owner = checkOwnershipLive(ownership);
    if (owner.live) {
      return failWithError('COORDINATOR_LIVE', `Refusing to remove workflow "${workflowId}": ${owner.reason}.`,
        EXIT_STATE_CONFLICT, { workflowId, status });
    }
    token = store.takeoverOwnership(workflowId, {
      owner: `remove:${process.pid}`,
      pid: process.pid,
      expectedGeneration: ownership?.generation ?? null,
    });

    const snapshot = store.readSnapshot(workflowId);
    const orca = createOrcaClient({ argv: resolveOrcaArgv(env), env });
    const workers = await findUnstoppedWorkers({ store, workflowId, runId: snapshot?.runId, orca });
    if (!isRemovable(statusFromSnapshot(snapshot)) || workers.length > 0) {
      return failWithError('WORKER_NOT_ENDED', `Refusing to remove workflow "${workflowId}": a worker is not proven stopped. Close its terminal first.`,
        EXIT_STATE_CONFLICT, { workflowId, status, workers });
    }
    const lockedSteps = releaseWorkflowLocks(store, workflowId);
    if (lockedSteps.length > 0) {
      return failWithError('LOCK_NOT_RELEASED', `Refusing to remove workflow "${workflowId}": its write lock could not be released.`,
        EXIT_STATE_CONFLICT, { workflowId, status, lockedSteps });
    }
    const removedTo = store.archiveWorkflow(workflowId);
    token = null;
    return writeJson(okResponse({ workflowId, status, removedTo }), EXIT_OK);
  } catch (error) {
    return failControlError(error, { workflowId });
  } finally {
    if (token) {
      store.releaseOwnership(workflowId, token);
    }
  }
}
