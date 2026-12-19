import crypto from 'node:crypto';
import {
  TERMINAL_STATUSES,
  checkExistingWorkflow,
  failInvalidArgument,
  failWithError,
  formatStatusCommand,
  formatStopConfirmCommand,
  openStore,
  readSnapshotSafe,
  statusFromSnapshot,
} from '../args.js';
import { EXIT_OK, EXIT_STATE_CONFLICT, okResponse, writeJson } from '../output.js';

function parseStopArgs(args) {
  let workflowId = null;
  let yes = false;

  for (const arg of args) {
    if (arg === '--json') {
      continue;
    }
    if (arg === '--yes') {
      yes = true;
      continue;
    }
    if (arg.startsWith('-')) {
      return { error: `Unknown option for stop: ${arg}` };
    }
    if (workflowId !== null) {
      return { error: `Unexpected extra argument for stop: ${arg}` };
    }
    workflowId = arg;
  }

  if (workflowId === null || workflowId.trim().length === 0) {
    return { error: 'Command stop requires a <workflowId> argument.' };
  }

  return { workflowId, yes };
}

export async function stopCommand(args, env = process.env) {
  const parsed = parseStopArgs(args);
  if (parsed.error) {
    return failInvalidArgument(parsed.error);
  }

  const store = openStore(env);
  const existing = checkExistingWorkflow(store, parsed.workflowId);
  if (!existing.ok) {
    return failWithError(existing.code, existing.message, existing.exitCode, existing.data);
  }

  const { workflowId } = existing;
  const snapRes = readSnapshotSafe(store, workflowId);
  if (!snapRes.ok) {
    return failWithError(snapRes.code, snapRes.message, snapRes.exitCode, snapRes.data);
  }

  const snapshot = snapRes.snapshot;
  const status = statusFromSnapshot(snapshot);

  if (!parsed.yes) {
    return failWithError(
      'CONFIRMATION_REQUIRED',
      `Stopping workflow "${workflowId}" requires explicit confirmation with --yes.`,
      EXIT_STATE_CONFLICT,
      {
        workflowId,
        status,
        nextAction: formatStopConfirmCommand(workflowId),
      },
    );
  }

  if (TERMINAL_STATUSES.has(status)) {
    return failWithError(
      'ALREADY_SETTLED',
      `Workflow "${workflowId}" is already settled with status "${status}".`,
      EXIT_STATE_CONFLICT,
      {
        workflowId,
        status,
        nextAction: formatStatusCommand(workflowId),
      },
    );
  }

  const requestId = `req_${crypto.randomUUID()}`;
  store.appendControlRequest(workflowId, {
    requestId,
    action: 'stop',
    stepId: null,
    expectedAttempt: null,
    snapshotSeq: snapshot?.lastSeq ?? 0,
  });

  return writeJson(
    okResponse({
      workflowId,
      requestId,
      status: 'pending',
      nextAction: formatStatusCommand(workflowId),
    }),
    EXIT_OK,
  );
}
