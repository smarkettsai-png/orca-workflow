import { affectedDownstream, submitControl } from '../../control/index.js';
import {
  checkExistingWorkflow,
  failInvalidArgument,
  failWithError,
  formatStatusCommand,
  openStore,
  readSnapshotSafe,
  statusFromSnapshot,
} from '../args.js';
import {
  EXIT_OK,
  EXIT_STATE_CONFLICT,
  okResponse,
  writeDiagnostic,
  writeJson,
} from '../output.js';
import {
  checkExistingStep,
  failControlError,
  failStaleAttempt,
  formatStepConfirmCommand,
  parseStepControlArgs,
} from './control-helpers.js';

export async function skipCommand(args, env = process.env) {
  const parsed = parseStepControlArgs('skip', args, { allowAttempt: true });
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

  const affected = affectedDownstream(stepCheck.plan, stepId);
  const snapRes = readSnapshotSafe(store, workflowId);
  if (!snapRes.ok) {
    return failWithError(snapRes.code, snapRes.message, snapRes.exitCode, snapRes.data);
  }

  const status = statusFromSnapshot(snapRes.snapshot);
  const currentAttempt = snapRes.snapshot?.steps?.[stepId]?.attempt ?? 0;
  const expectedAttempt = parsed.attempt ?? currentAttempt;
  if (parsed.yes && expectedAttempt !== currentAttempt) {
    return failStaleAttempt(workflowId, stepId, expectedAttempt, currentAttempt);
  }
  const affectedLabel = affected.length > 0 ? affected.join(', ') : 'none';
  writeDiagnostic(`Affected downstream steps that will stay blocked: ${affectedLabel}.`);

  if (!parsed.yes) {
    return failWithError(
      'CONFIRMATION_REQUIRED',
      `Skipping step "${stepId}" in workflow "${workflowId}" requires explicit confirmation with --yes.`,
      EXIT_STATE_CONFLICT,
      {
        workflowId,
        stepId,
        status,
        affected,
        nextAction: formatStepConfirmCommand('skip', workflowId, stepId, expectedAttempt),
      },
    );
  }

  try {
    const submitted = await submitControl({
      store,
      workflowId,
      action: 'skip',
      stepId,
      expectedAttempt,
    });
    return writeJson(
      okResponse({
        workflowId,
        requestId: submitted.requestId,
        status: 'pending',
        affected,
        nextAction: formatStatusCommand(workflowId),
      }),
      EXIT_OK,
    );
  } catch (error) {
    return failControlError(error, {
      workflowId,
      stepId,
      status,
      affected,
      nextAction: formatStatusCommand(workflowId),
    });
  }
}
