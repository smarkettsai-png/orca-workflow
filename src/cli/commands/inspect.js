import { describeStep, submitControl } from '../../control/index.js';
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
import { EXIT_OK, EXIT_STATE_CONFLICT, okResponse, writeJson } from '../output.js';
import {
  checkExistingStep,
  failControlError,
  parseNonNegativeIntValue,
  quoteCliArg,
} from './control-helpers.js';

const KNOWN_INSPECT_FLAGS = new Set([
  '--json',
  '--yes',
  '--accept',
  '--reject',
  '--reply',
  '--attempt',
]);

function requireTextFlagValue(args, index, flag) {
  const value = args[index + 1];
  if (typeof value !== 'string' || value.trim().length === 0 || KNOWN_INSPECT_FLAGS.has(value)) {
    return { error: `Flag ${flag} requires a non-empty value.` };
  }
  return { value, nextIndex: index + 1 };
}

function parseInspectArgs(args) {
  let workflowId = null;
  let stepId = null;
  let yes = false;
  let action = null;
  let params = {};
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
    if (arg === '--attempt') {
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
    if (arg === '--accept') {
      if (action !== null) {
        return { error: 'Flags --accept, --reject and --reply are mutually exclusive.' };
      }
      action = 'accept';
      params = {};
      continue;
    }
    if (arg === '--reject') {
      if (action !== null) {
        return { error: 'Flags --accept, --reject and --reply are mutually exclusive.' };
      }
      const valueRes = requireTextFlagValue(args, i, '--reject');
      if (valueRes.error) {
        return { error: valueRes.error };
      }
      action = 'reject';
      params = { reason: valueRes.value };
      i = valueRes.nextIndex;
      continue;
    }
    if (arg === '--reply') {
      if (action !== null) {
        return { error: 'Flags --accept, --reject and --reply are mutually exclusive.' };
      }
      const valueRes = requireTextFlagValue(args, i, '--reply');
      if (valueRes.error) {
        return { error: valueRes.error };
      }
      action = 'reply';
      params = { text: valueRes.value };
      i = valueRes.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) {
      return { error: `Unknown option for inspect: ${arg}` };
    }
    if (workflowId === null) {
      workflowId = arg;
      continue;
    }
    if (stepId === null) {
      stepId = arg;
      continue;
    }
    return { error: `Unexpected extra argument for inspect: ${arg}` };
  }

  if (workflowId === null || workflowId.trim().length === 0) {
    return { error: 'Command inspect requires <workflowId> and <stepId> arguments.' };
  }
  if (stepId === null || stepId.trim().length === 0) {
    return { error: 'Command inspect requires a <stepId> argument.' };
  }
  if (yes && action === null) {
    return { error: 'Flag --yes requires one of --accept, --reject or --reply.' };
  }
  if (attempt !== null && action === null) {
    return { error: 'Flag --attempt requires one of --accept, --reject or --reply.' };
  }

  return { workflowId, stepId, yes, action, params, attempt };
}

function formatInspectConfirmCommand(workflowId, stepId, action, params, attempt = null) {
  const attemptFlag = attempt === null ? '' : ` --attempt ${attempt}`;
  if (action === 'accept') {
    return formatCliCommand(`inspect ${workflowId} ${stepId} --accept${attemptFlag} --yes --json`);
  }
  if (action === 'reject') {
    return formatCliCommand(
      `inspect ${workflowId} ${stepId} --reject ${quoteCliArg(params.reason)}${attemptFlag} --yes --json`,
    );
  }
  return formatCliCommand(
    `inspect ${workflowId} ${stepId} --reply ${quoteCliArg(params.text)}${attemptFlag} --yes --json`,
  );
}

function buildFollowUpCommands(workflowId, stepId, actions, attempt) {
  const commands = {};
  const attemptFlag = ` --attempt ${attempt}`;
  for (const action of actions) {
    if (action === 'accept') {
      commands.accept = formatCliCommand(
        `inspect ${workflowId} ${stepId} --accept${attemptFlag} --yes --json`,
      );
    } else if (action === 'reject') {
      commands.reject = formatCliCommand(
        `inspect ${workflowId} ${stepId} --reject "<reason>"${attemptFlag} --yes --json`,
      );
    } else if (action === 'reply') {
      commands.reply = formatCliCommand(
        `inspect ${workflowId} ${stepId} --reply "<text>"${attemptFlag} --yes --json`,
      );
    } else if (action === 'skip') {
      commands.skip = formatCliCommand(`skip ${workflowId} ${stepId}${attemptFlag} --yes --json`);
    }
  }
  return commands;
}

export async function inspectCommand(args, env = process.env) {
  const parsed = parseInspectArgs(args);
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

  if (parsed.action === null) {
    try {
      const description = describeStep({ store, workflowId, stepId });
      const attempt = description.snapshot?.attempt ?? 0;
      const commands = buildFollowUpCommands(
        workflowId,
        stepId,
        description.availableActions,
        attempt,
      );
      return writeJson(
        okResponse({
          ...description,
          commands,
        }),
        EXIT_OK,
      );
    } catch (error) {
      return failControlError(error, { workflowId, stepId });
    }
  }

  const snapRes = readSnapshotSafe(store, workflowId);
  if (!snapRes.ok) {
    return failWithError(snapRes.code, snapRes.message, snapRes.exitCode, snapRes.data);
  }

  const status = statusFromSnapshot(snapRes.snapshot);
  if (!parsed.yes) {
    return failWithError(
      'CONFIRMATION_REQUIRED',
      `Action "${parsed.action}" on step "${stepId}" in workflow "${workflowId}" requires explicit confirmation with --yes.`,
      EXIT_STATE_CONFLICT,
      {
        workflowId,
        stepId,
        status,
        nextAction: formatInspectConfirmCommand(
          workflowId,
          stepId,
          parsed.action,
          parsed.params,
          parsed.attempt,
        ),
      },
    );
  }

  try {
    const submitted = submitControl({
      store,
      workflowId,
      action: parsed.action,
      stepId,
      params: parsed.params,
      expectedAttempt: parsed.attempt ?? undefined,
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
