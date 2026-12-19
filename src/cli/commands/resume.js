import { executeResume, planResumeAction } from '../../control/index.js';
import {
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
  const plan = planResumeAction({ store, workflowId, snapshot: snapRes.snapshot });

  if (plan.mode === 'refuse') {
    return failWithError(plan.code, plan.message, EXIT_STATE_CONFLICT, {
      workflowId,
      status,
      nextAction: formatStatusCommand(workflowId),
    });
  }

  if (!parsed.yes) {
    const verb = plan.mode === 'takeover' ? 'Taking over' : 'Resuming';
    return failWithError(
      'CONFIRMATION_REQUIRED',
      `${verb} workflow "${workflowId}" requires explicit confirmation with --yes.`,
      EXIT_STATE_CONFLICT,
      { workflowId, status, nextAction: formatWorkflowConfirmCommand('resume', workflowId) },
    );
  }

  try {
    const outcome = await executeResume({ store, workflowId, env, expectedMode: plan.mode });
    const result = outcome.takeover
      ? {
          status: outcome.status,
          runId: outcome.runId,
          coordinatorTerminal: outcome.coordinatorTerminal,
          takeover: true,
        }
      : { status: 'pending' };
    return writeJson(
      okResponse({
        workflowId,
        ...result,
        ...(outcome.requestId ? { requestId: outcome.requestId } : {}),
        nextAction: formatStatusCommand(workflowId),
      }),
      EXIT_OK,
    );
  } catch (error) {
    return failControlError(error, { workflowId, status, nextAction: formatStatusCommand(workflowId) });
  }
}
