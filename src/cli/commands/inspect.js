import { describeStep, refreshStepForControl, submitControl } from '../../control/index.js';
import { checkOwnershipLive } from '../../coordinator/takeover.js';
import {
  deriveWindowState,
  isBorrowedOrUnownedWorker,
  isStepSettledForWindow,
  isWorkerProvenEnded,
} from '../../coordinator/window.js';
import { createOrcaClient } from '../../orca/client.js';
import { resolveOrcaArgv } from '../../orca/command.js';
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
  '--message-id',
  '--keep-open',
  '--release',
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
  let messageId = null;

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
    if (arg === '--message-id') {
      const valueRes = requireTextFlagValue(args, i, '--message-id');
      if (valueRes.error) {
        return { error: valueRes.error };
      }
      messageId = valueRes.value;
      i = valueRes.nextIndex;
      continue;
    }
    if (arg === '--accept') {
      if (action !== null) {
        return { error: 'Flags --accept, --reject, --reply, --keep-open and --release are mutually exclusive.' };
      }
      action = 'accept';
      params = {};
      continue;
    }
    if (arg === '--reject') {
      if (action !== null) {
        return { error: 'Flags --accept, --reject, --reply, --keep-open and --release are mutually exclusive.' };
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
        return { error: 'Flags --accept, --reject, --reply, --keep-open and --release are mutually exclusive.' };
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
    if (arg === '--keep-open') {
      if (action !== null) {
        return { error: 'Flags --accept, --reject, --reply, --keep-open and --release are mutually exclusive.' };
      }
      action = 'keep-open';
      params = {};
      continue;
    }
    if (arg === '--release') {
      if (action !== null) {
        return { error: 'Flags --accept, --reject, --reply, --keep-open and --release are mutually exclusive.' };
      }
      action = 'release';
      params = {};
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
    return { error: 'Flag --yes requires one of --accept, --reject, --reply, --keep-open or --release.' };
  }
  if (attempt !== null && (action === null || action === 'keep-open' || action === 'release')) {
    return { error: 'Flag --attempt requires one of --accept, --reject or --reply.' };
  }
  if (messageId !== null) {
    if (action !== 'reply') {
      return { error: 'Flag --message-id requires --reply.' };
    }
    params.messageId = messageId;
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
  if (action === 'keep-open') {
    return formatCliCommand(`inspect ${workflowId} ${stepId} --keep-open --yes --json`);
  }
  if (action === 'release') {
    return formatCliCommand(`inspect ${workflowId} ${stepId} --release --yes --json`);
  }
  const msgFlag = params.messageId ? ` --message-id ${quoteCliArg(params.messageId)}` : '';
  return formatCliCommand(
    `inspect ${workflowId} ${stepId} --reply ${quoteCliArg(params.text)}${msgFlag}${attemptFlag} --yes --json`,
  );
}

function buildFollowUpCommands(workflowId, stepId, actions, attempt, messageId = null) {
  const commands = {};
  const attemptFlag = ` --attempt ${attempt}`;
  const messageFlag =
    typeof messageId === 'string' && messageId.trim().length > 0
      ? ` --message-id ${quoteCliArg(messageId)}`
      : '';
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
        `inspect ${workflowId} ${stepId} --reply "<text>"${messageFlag}${attemptFlag} --yes --json`,
      );
    } else if (action === 'skip') {
      commands.skip = formatCliCommand(`skip ${workflowId} ${stepId}${attemptFlag} --yes --json`);
    } else if (action === 'retry') {
      commands.retry = formatCliCommand(`retry ${workflowId} ${stepId}${attemptFlag} --yes --json`);
    }
  }
  return commands;
}

function verifyDispatchIdentity(show, { dispatchId, taskId, runId }) {
  return (
    show.dispatchId === dispatchId &&
    (taskId === null || show.taskId === taskId) &&
    (runId === null || show.runId === runId)
  );
}

async function handleKeepOpen({ store, workflowId, stepId, snapshot, env }) {
  const stepSnap = snapshot?.steps?.[stepId] ?? null;
  const dispatchId = stepSnap?.dispatchId ?? null;
  const taskId = stepSnap?.taskId ?? null;
  const runId = snapshot?.runId ?? null;
  if (!dispatchId) {
    return failWithError(
      'IDENTITY_UNPROVEN',
      `Step "${stepId}" in workflow "${workflowId}" has no dispatchId to keep open.`,
      EXIT_STATE_CONFLICT,
      { workflowId, stepId },
    );
  }
  try {
    const orca = createOrcaClient({ argv: resolveOrcaArgv(env), env });
    const show = await orca.workerShow({ dispatch: dispatchId });
    if (!verifyDispatchIdentity(show, { dispatchId, taskId, runId })) {
      return failWithError(
        'IDENTITY_UNPROVEN',
        `Dispatch identity mismatch for step "${stepId}".`,
        EXIT_STATE_CONFLICT,
        { workflowId, stepId, dispatchId },
      );
    }
    if (isBorrowedOrUnownedWorker(show) && show.retained !== true && show.keptOpen !== true) {
      return failWithError(
        'WINDOW_PROTECTED',
        `Refusing to change window state for borrowed or unowned terminal of step "${stepId}".`,
        EXIT_STATE_CONFLICT,
        { workflowId, stepId, dispatchId },
      );
    }
    await orca.workerKeepOpen({ dispatchId });
    try {
      const ownership = store.readOwnership(workflowId);
      if (!checkOwnershipLive(ownership).live) {
        const nextSteps = {
          ...(snapshot?.steps ?? {}),
          [stepId]: {
            ...stepSnap,
            window: 'retained',
          },
        };
        store.writeSnapshot(workflowId, {
          ...snapshot,
          steps: nextSteps,
        });
      }
    } catch {
      undefined;
    }
    return writeJson(
      okResponse({
        workflowId,
        stepId,
        dispatchId,
        window: 'retained',
        nextAction: formatStatusCommand(workflowId),
      }),
      EXIT_OK,
    );
  } catch (error) {
    return failControlError(error, { workflowId, stepId, dispatchId });
  }
}

async function handleRelease({ workflowId, stepId, snapshot, env }) {
  const stepSnap = snapshot?.steps?.[stepId] ?? null;
  const stepStatus = stepSnap?.status ?? 'pending';
  const dispatchId = stepSnap?.dispatchId ?? null;
  const taskId = stepSnap?.taskId ?? null;
  const runId = snapshot?.runId ?? null;

  if (!isStepSettledForWindow(stepStatus)) {
    return failWithError(
      'STEP_NOT_SETTLED',
      `Refusing to release unsettled step "${stepId}" in status "${stepStatus}".`,
      EXIT_STATE_CONFLICT,
      { workflowId, stepId, stepStatus },
    );
  }

  if (!dispatchId) {
    return failWithError(
      'IDENTITY_UNPROVEN',
      `Refusing to release step "${stepId}" without a dispatchId.`,
      EXIT_STATE_CONFLICT,
      { workflowId, stepId, stepStatus },
    );
  }

  if (stepSnap?.window === 'retained') {
    return failWithError(
      'WINDOW_PROTECTED',
      `Refusing to release retained terminal for step "${stepId}".`,
      EXIT_STATE_CONFLICT,
      { workflowId, stepId, dispatchId, window: 'retained' },
    );
  }

  try {
    const orca = createOrcaClient({ argv: resolveOrcaArgv(env), env });
    const show = await orca.workerShow({ dispatch: dispatchId });
    if (!verifyDispatchIdentity(show, { dispatchId, taskId, runId })) {
      return failWithError(
        'IDENTITY_UNPROVEN',
        `Dispatch identity mismatch for step "${stepId}".`,
        EXIT_STATE_CONFLICT,
        { workflowId, stepId, dispatchId },
      );
    }
    if (!isWorkerProvenEnded(show)) {
      return failWithError(
        'STEP_NOT_ENDED',
        `Refusing to release step "${stepId}": worker is not proven ended.`,
        EXIT_STATE_CONFLICT,
        { workflowId, stepId, dispatchId, liveness: show.liveness ?? null },
      );
    }
    const currentWindow = deriveWindowState(show);
    if (currentWindow === 'retained' || currentWindow === 'unknown' || isBorrowedOrUnownedWorker(show)) {
      return failWithError(
        'WINDOW_PROTECTED',
        `Refusing to release protected or unknown terminal (${currentWindow}) for step "${stepId}".`,
        EXIT_STATE_CONFLICT,
        { workflowId, stepId, dispatchId, window: currentWindow },
      );
    }
    const released = await orca.workerRelease({ dispatch: dispatchId });
    const nextWindow = ['retained', 'released'].includes(released.state) ? released.state : currentWindow;
    return writeJson(
      okResponse({
        workflowId,
        stepId,
        dispatchId,
        state: released.state,
        window: nextWindow,
        nextAction: formatStatusCommand(workflowId),
      }),
      EXIT_OK,
    );
  } catch (error) {
    return failControlError(error, { workflowId, stepId, dispatchId });
  }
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
      const snapshot = await refreshStepForControl(store.readSnapshot(workflowId), stepId, { env });
      const description = describeStep({ store, workflowId, stepId, snapshot });
      const attempt = description.snapshot?.attempt ?? 0;
      const commands = buildFollowUpCommands(
        workflowId,
        stepId,
        description.availableActions,
        attempt,
        description.snapshot?.question?.messageId ?? null,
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
  const step = snapRes.snapshot?.steps?.[stepId];
  if (parsed.action === 'reply') {
    const messageId = step?.question?.messageId;
    if (!messageId || (parsed.params.messageId && parsed.params.messageId !== messageId)) {
      return failWithError('STALE_QUESTION', 'Inspect the current question before replying.', EXIT_STATE_CONFLICT, {
        workflowId, stepId, status,
      });
    }
    parsed.params.messageId = messageId;
    parsed.attempt ??= step.attempt;
  }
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

  if (parsed.action === 'keep-open') {
    return handleKeepOpen({ store, workflowId, stepId, snapshot: snapRes.snapshot, env });
  }

  if (parsed.action === 'release') {
    return handleRelease({ workflowId, stepId, snapshot: snapRes.snapshot, env });
  }

  try {
    const submitted = await submitControl({
      store,
      workflowId,
      action: parsed.action,
      stepId,
      params: parsed.params,
      expectedAttempt: parsed.attempt ?? undefined,
      env,
      home: store.root,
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
