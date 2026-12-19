import { submitControl } from '../../control/index.js';
import {
  checkOwnershipLive,
  startTakeoverCoordinator,
} from '../../coordinator/takeover.js';
import {
  TERMINAL_STATUSES,
  checkExistingWorkflow,
  failInvalidArgument,
  failWithError,
  formatStatusCommand,
  openStore,
  readSnapshotSafe,
  statusFromSnapshot,
} from '../args.js';
import { EXIT_OK, EXIT_STATE_CONFLICT, okResponse, writeJson } from '../output.js';
import {
  failControlError,
  formatWorkflowConfirmCommand,
  parseWorkflowControlArgs,
  runWorkflowControl,
} from './control-helpers.js';

export async function resumeCommand(args, env = process.env) {
  const parsed = parseWorkflowControlArgs('resume', args);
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

  const status = statusFromSnapshot(snapRes.snapshot);

  let ownership = null;
  let ownershipCorrupt = false;
  try {
    ownership = store.readOwnership(workflowId);
  } catch (error) {
    ownershipCorrupt = true;
    return failWithError(
      'OWNERSHIP_CORRUPT',
      `Cannot resume workflow "${workflowId}": ${error.message}`,
      EXIT_STATE_CONFLICT,
      {
        workflowId,
        status,
        nextAction: formatStatusCommand(workflowId),
      },
    );
  }

  const ownerLive = ownershipCorrupt ? { live: true } : checkOwnershipLive(ownership);
  const hasBoundRun = (() => {
    try {
      const { events } = store.readEvents(workflowId);
      return events.some((ev) => ev.type === 'run_bound' || ev.type === 'run_taken_over');
    } catch {
      return false;
    }
  })();

  if (!TERMINAL_STATUSES.has(status) && !ownerLive.live) {
    if (!hasBoundRun) {
      if (ownership !== null || status === 'starting') {
        return failWithError(
          'TAKEOVER_UNAVAILABLE',
          `Cannot take over workflow "${workflowId}": no bound Run was found.`,
          EXIT_STATE_CONFLICT,
          {
            workflowId,
            status,
            nextAction: formatStatusCommand(workflowId),
          },
        );
      }
      return runWorkflowControl({
        command: 'resume',
        action: 'resume',
        args,
        env,
        confirmationMessage: (id) =>
          `Resuming workflow "${id}" requires explicit confirmation with --yes.`,
        confirmCommand: (id) => formatWorkflowConfirmCommand('resume', id),
      });
    }

    if (!parsed.yes) {
      return failWithError(
        'CONFIRMATION_REQUIRED',
        `Taking over workflow "${workflowId}" requires explicit confirmation with --yes.`,
        EXIT_STATE_CONFLICT,
        {
          workflowId,
          status,
          nextAction: formatWorkflowConfirmCommand('resume', workflowId),
        },
      );
    }

    try {
      const takenOver = await startTakeoverCoordinator({
        workflowId,
        home: store.root,
        env,
      });
      let resumeRequestId = null;
      if (takenOver.previousPaused) {
        const currentSnap = store.readSnapshot(workflowId);
        if (currentSnap?.status === 'paused' || currentSnap?.paused === true) {
          const submitted = await submitControl({
            store,
            workflowId,
            action: 'resume',
            env,
            home: store.root,
          });
          resumeRequestId = submitted.requestId;
        }
      }
      return writeJson(
        okResponse({
          workflowId,
          status: takenOver.status,
          runId: takenOver.runId,
          coordinatorTerminal: takenOver.coordinatorTerminal,
          takeover: true,
          ...(resumeRequestId !== null ? { requestId: resumeRequestId } : {}),
          nextAction: formatStatusCommand(workflowId),
        }),
        EXIT_OK,
      );
    } catch (error) {
      return failControlError(error, {
        workflowId,
        status,
        nextAction: formatStatusCommand(workflowId),
      });
    }
  }

  return runWorkflowControl({
    command: 'resume',
    action: 'resume',
    args,
    env,
    confirmationMessage: (id) =>
      `Resuming workflow "${id}" requires explicit confirmation with --yes.`,
    confirmCommand: (id) => formatWorkflowConfirmCommand('resume', id),
  });
}
