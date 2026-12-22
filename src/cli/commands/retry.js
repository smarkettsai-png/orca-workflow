import {
  affectedDownstream,
  availableActions,
  refreshStepForControl,
  retryRefusalForUnprovenEnd,
  submitControl,
} from '../../control/index.js';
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
import {
  EXIT_OK,
  EXIT_STATE_CONFLICT,
  okResponse,
  writeDiagnostic,
  writeJson,
} from '../output.js';
import {
  buildControlQueuedData,
  checkExistingStep,
  failControlError,
  failStaleAttempt,
  formatStepConfirmCommand,
  parseStepControlArgs,
} from './control-helpers.js';

export async function retryCommand(args, env = process.env) {
  const parsed = parseStepControlArgs('retry', args, { allowAttempt: true });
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

  const currentAttempt = snapRes.snapshot?.steps?.[stepId]?.attempt ?? 0;
  const expectedAttempt = parsed.attempt ?? currentAttempt;
  if (parsed.yes && expectedAttempt !== currentAttempt) {
    return failStaleAttempt(workflowId, stepId, expectedAttempt, currentAttempt);
  }

  const effectiveSnapshot = await refreshStepForControl(snapRes.snapshot, stepId, { env });
  const status = statusFromSnapshot(effectiveSnapshot);
  const affected = affectedDownstream(stepCheck.plan, stepId);
  const stepDef = stepCheck.plan.steps.find((entry) => entry.id === stepId);
  const writePaths =
    stepDef?.access === 'write' && Array.isArray(stepDef.paths) ? [...stepDef.paths] : [];
  const stepSnapshot = effectiveSnapshot?.steps?.[stepId] ?? null;
  const failure = stepSnapshot?.reason ?? null;
  const allowed = availableActions(effectiveSnapshot, stepId);

  if (!allowed.includes('retry')) {
    const unproven = retryRefusalForUnprovenEnd({
      workflowId,
      stepId,
      snapshot: effectiveSnapshot,
    });
    if (unproven) {
      return failWithError(unproven.code, unproven.message, EXIT_STATE_CONFLICT, {
        ...unproven.details,
        affected,
        paths: writePaths,
        nextAction: formatStatusCommand(workflowId),
      });
    }
    const settled = TERMINAL_STATUSES.has(status) || status === 'unknown';
    const code = settled ? 'ALREADY_SETTLED' : 'ACTION_NOT_AVAILABLE';
    const message = settled
      ? `Workflow "${workflowId}" is already settled with status "${status}"; action "retry" is not allowed on step "${stepId}".`
      : `Action "retry" is not available for step "${stepId}" in status "${stepSnapshot?.status ?? 'pending'}" (workflow "${status}").`;
    return failWithError(code, message, EXIT_STATE_CONFLICT, {
      workflowId,
      stepId,
      status,
      affected,
      paths: writePaths,
      nextAction: formatStatusCommand(workflowId),
    });
  }

  const downstreamText = affected.length > 0 ? affected.join(', ') : 'none';
  const pathsText = writePaths.length > 0 ? writePaths.join(', ') : 'none';
  const failureText = failure ?? 'none recorded';

  if (!parsed.yes) {
    const message = `Retrying step "${stepId}" in workflow "${workflowId}" requires explicit confirmation with --yes. Previous failure: ${failureText}. Affected downstream: ${downstreamText}. Write paths: ${pathsText}.`;
    return failWithError(
      'CONFIRMATION_REQUIRED',
      message,
      EXIT_STATE_CONFLICT,
      {
        workflowId,
        stepId,
        status,
        failure,
        affected,
        paths: writePaths,
        nextAction: formatStepConfirmCommand('retry', workflowId, stepId, expectedAttempt),
      },
    );
  }

  writeDiagnostic(
    `Retrying step "${stepId}" (previous failure: ${failureText}; downstream: ${downstreamText}; write paths: ${pathsText}).`,
  );

  try {
    const submitted = await submitControl({
      store,
      workflowId,
      action: 'retry',
      stepId,
      expectedAttempt,
      env,
      home: store.root,
    });
    return writeJson(
      okResponse(buildControlQueuedData(workflowId, submitted, { affected, paths: writePaths, failure })),
      EXIT_OK,
    );
  } catch (error) {
    return failControlError(error, {
      workflowId,
      stepId,
      status,
      affected,
      paths: writePaths,
      nextAction: formatStatusCommand(workflowId),
    });
  }
}
