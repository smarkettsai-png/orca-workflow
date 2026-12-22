import { submitControl } from '../../control/index.js';
import {
  checkExistingWorkflow,
  failInvalidArgument,
  failWithError,
  formatCliCommand,
  formatStatusCommand,
  openStore,
  readSnapshotSafe,
  requireFlagValue,
  statusFromSnapshot,
} from '../args.js';
import {
  EXIT_EXECUTION_FAILURE,
  EXIT_INPUT_ERROR,
  EXIT_OK,
  EXIT_STATE_CONFLICT,
  okResponse,
  writeDiagnostic,
  writeJson,
} from '../output.js';

export function parseWorkflowControlArgs(command, args) {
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
      return { error: `Unknown option for ${command}: ${arg}` };
    }
    if (workflowId !== null) {
      return { error: `Unexpected extra argument for ${command}: ${arg}` };
    }
    workflowId = arg;
  }

  if (workflowId === null || workflowId.trim().length === 0) {
    return { error: `Command ${command} requires a <workflowId> argument.` };
  }

  return { workflowId, yes };
}

export function parseNonNegativeIntValue(raw, flag) {
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]*)$/.test(raw)) {
    return { error: `Flag ${flag} requires a non-negative integer.` };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    return { error: `Flag ${flag} requires a safe non-negative integer.` };
  }
  return { value };
}

export function parseStepControlArgs(command, args, { allowAttempt = false } = {}) {
  let workflowId = null;
  let stepId = null;
  let yes = false;
  let attempt = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      continue;
    }
    if (arg === '--yes') {
      yes = true;
      continue;
    }
    if (allowAttempt && arg === '--attempt') {
      const valueRes = requireFlagValue(args, i, '--attempt');
      if (valueRes.error) {
        return { error: valueRes.error };
      }
      const intRes = parseNonNegativeIntValue(valueRes.value, '--attempt');
      if (intRes.error) {
        return { error: intRes.error };
      }
      attempt = intRes.value;
      i = valueRes.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) {
      return { error: `Unknown option for ${command}: ${arg}` };
    }
    if (workflowId === null) {
      workflowId = arg;
      continue;
    }
    if (stepId === null) {
      stepId = arg;
      continue;
    }
    return { error: `Unexpected extra argument for ${command}: ${arg}` };
  }

  if (workflowId === null || workflowId.trim().length === 0) {
    return { error: `Command ${command} requires <workflowId> and <stepId> arguments.` };
  }
  if (stepId === null || stepId.trim().length === 0) {
    return { error: `Command ${command} requires a <stepId> argument.` };
  }

  return { workflowId, stepId, yes, attempt };
}

export function formatStepConfirmCommand(command, workflowId, stepId, attempt = null) {
  const attemptFlag = attempt === null ? '' : ` --attempt ${attempt}`;
  return formatCliCommand(`${command} ${quoteCliArg(workflowId)} ${quoteCliArg(stepId)}${attemptFlag} --yes --json`);
}

export function failStaleAttempt(workflowId, stepId, expectedAttempt, currentAttempt) {
  return failWithError('STALE_ATTEMPT', 'Step attempt changed. Inspect the step and confirm again.', EXIT_STATE_CONFLICT, {
    workflowId, stepId, expectedAttempt, currentAttempt,
  });
}

export function formatWorkflowConfirmCommand(command, workflowId) {
  return formatCliCommand(`${command} ${workflowId} --yes --json`);
}

export function quoteCliArg(value) {
  if (/^[A-Za-z0-9_.:/@-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function checkExistingStep(store, workflowId, stepId) {
  let plan;
  try {
    plan = store.readPlan(workflowId);
  } catch (error) {
    const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'INTERNAL_ERROR';
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code,
      message,
      exitCode: EXIT_EXECUTION_FAILURE,
      data: { workflowId, stepId },
    };
  }

  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const found = steps.some((step) => step && typeof step === 'object' && step.id === stepId);
  if (!found) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      message: `Step "${stepId}" was not found in workflow "${workflowId}".`,
      exitCode: EXIT_INPUT_ERROR,
      data: { workflowId, stepId },
    };
  }

  return { ok: true, plan };
}

export function buildControlQueuedData(workflowId, submitted, extra = {}) {
  const coordinatorGone = submitted.coordinatorLive === false;
  if (coordinatorGone) {
    const message = `Coordinator for workflow "${workflowId}" is not running. Request queued; run resume to take over and process it.`;
    writeDiagnostic(message);
    return {
      workflowId,
      requestId: submitted.requestId,
      status: 'pending',
      ...extra,
      coordinatorLive: false,
      message,
      nextAction: formatWorkflowConfirmCommand('resume', workflowId),
    };
  }
  return {
    workflowId,
    requestId: submitted.requestId,
    status: 'pending',
    ...extra,
    nextAction: formatStatusCommand(workflowId),
  };
}

export function failControlError(error, contextData = {}) {
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'INTERNAL_ERROR';
  const exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : EXIT_EXECUTION_FAILURE;
  const message = error instanceof Error ? error.message : String(error);
  const details =
    error?.details && typeof error.details === 'object' && !Array.isArray(error.details)
      ? error.details
      : {};
  return failWithError(code, message, exitCode, { ...details, ...contextData });
}

export async function runWorkflowControl({
  command,
  action,
  args,
  env = process.env,
  confirmationMessage,
  confirmCommand,
}) {
  const parsed = parseWorkflowControlArgs(command, args);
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
  if (!parsed.yes) {
    return failWithError(
      'CONFIRMATION_REQUIRED',
      confirmationMessage(workflowId),
      EXIT_STATE_CONFLICT,
      {
        workflowId,
        status,
        nextAction: confirmCommand(workflowId),
      },
    );
  }

  try {
    const submitted = await submitControl({
      store,
      workflowId,
      action,
    });
    return writeJson(
      okResponse(buildControlQueuedData(workflowId, submitted)),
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
