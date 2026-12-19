import { submitControl } from '../../control/index.js';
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
  checkExistingStep,
  failControlError,
  formatStepConfirmCommand,
  parseStepControlArgs,
} from './control-helpers.js';

export async function retryCommand(args, env = process.env) {
  const parsed = parseStepControlArgs('retry', args);
  if (parsed.error) {
    return failInvalidArgument(parsed.error);
  }

  const store = openStore(env);
  const existing = checkExistingWorkflow(store, parsed.workflowId);
  if (!existing.ok) {
    return failWithError(existing.code, existing.message, existing.exitCode, existing.data);
  }

  const { workflowId } = existing;
  const { stepId } = parsed;
  const stepCheck = checkExistingStep(store, workflowId, stepId);
  if (!stepCheck.ok) {
    return failWithError(stepCheck.code, stepCheck.message, stepCheck.exitCode, stepCheck.data);
  }

  const snapRes = readSnapshotSafe(store, workflowId);
  if (!snapRes.ok) {
    return failWithError(snapRes.code, snapRes.message, snapRes.exitCode, snapRes.data);
  }

  const status = statusFromSnapshot(snapRes.snapshot);
  if (!parsed.yes) {
    return failWithError(
      'CONFIRMATION_REQUIRED',
      `Retrying step "${stepId}" in workflow "${workflowId}" requires explicit confirmation with --yes.`,
      EXIT_STATE_CONFLICT,
      {
        workflowId,
        stepId,
        status,
        nextAction: formatStepConfirmCommand('retry', workflowId, stepId),
      },
    );
  }

  try {
    const submitted = submitControl({
      store,
      workflowId,
      action: 'retry',
      stepId,
    });
    return writeJson(
      okResponse({
        workflowId,
        requestId: submitted.requestId,
        status: 'pending',
        nextAction: formatStatusCommand(workflowId),
      }),
      EXIT_OK,
    );
  } catch (error) {
    return failControlError(error, {
      workflowId,
      stepId,
      status,
      nextAction: formatStatusCommand(workflowId),
    });
  }
}
