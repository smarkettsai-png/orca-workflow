import { describeStep, refreshStepForControl, submitControl } from '../../control/index.js';
import {
  buildRetainedWorkerProofOptions,
  deriveWindowState,
  isBorrowedOrUnownedWorker,
  isRetainedWorkerReleasable,
  isStepSettledForWindow,
  isWorkerProvenEnded,
} from '../../coordinator/window.js';
import { createOrcaClient } from '../../orca/client.js';
import { resolveOrcaArgv } from '../../orca/command.js';
import { createWriteLockManager } from '../../store/index.js';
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
  buildControlQueuedData,
  checkExistingStep,
  failControlError,
  failStaleAttempt,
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
  if (attempt !== null && action === null) {
    return { error: 'Flag --attempt requires one of --accept, --reject, --reply, --keep-open or --release.' };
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
  const target = `${quoteCliArg(workflowId)} ${quoteCliArg(stepId)}`;
  const attemptFlag = attempt === null ? '' : ` --attempt ${attempt}`;
  if (action === 'accept') {
    return formatCliCommand(`inspect ${target} --accept${attemptFlag} --yes --json`);
  }
  if (action === 'reject') {
    return formatCliCommand(
      `inspect ${target} --reject ${quoteCliArg(params.reason)}${attemptFlag} --yes --json`,
    );
  }
  if (action === 'keep-open') {
    return formatCliCommand(`inspect ${target} --keep-open${attemptFlag} --yes --json`);
  }
  if (action === 'release') {
    return formatCliCommand(`inspect ${target} --release${attemptFlag} --yes --json`);
  }
  const msgFlag = params.messageId ? ` --message-id ${quoteCliArg(params.messageId)}` : '';
  return formatCliCommand(
    `inspect ${target} --reply ${quoteCliArg(params.text)}${msgFlag}${attemptFlag} --yes --json`,
  );
}

function buildFollowUpCommands(workflowId, stepId, actions, attempt, messageId = null) {
  const target = `${quoteCliArg(workflowId)} ${quoteCliArg(stepId)}`;
  const commands = {};
  const attemptFlag = ` --attempt ${attempt}`;
  const messageFlag =
    typeof messageId === 'string' && messageId.trim().length > 0
      ? ` --message-id ${quoteCliArg(messageId)}`
      : '';
  for (const action of actions) {
    if (action === 'accept') {
      commands.accept = formatCliCommand(
        `inspect ${target} --accept${attemptFlag} --yes --json`,
      );
    } else if (action === 'reject') {
      commands.reject = formatCliCommand(
        `inspect ${target} --reject "<reason>"${attemptFlag} --yes --json`,
      );
    } else if (action === 'reply') {
      commands.reply = formatCliCommand(
        `inspect ${target} --reply "<text>"${messageFlag}${attemptFlag} --yes --json`,
      );
    } else if (action === 'skip') {
      commands.skip = formatCliCommand(`skip ${target}${attemptFlag} --yes --json`);
    } else if (action === 'retry') {
      commands.retry = formatCliCommand(`retry ${target}${attemptFlag} --yes --json`);
    }
  }
  return commands;
}

function verifyDispatchIdentity(show, snapshot, step) {
  return Object.entries({
    dispatchId: step?.dispatchId,
    taskId: step?.taskId,
    runId: snapshot?.runId,
    terminal: step?.terminal,
  }).every(([key, value]) => typeof value === 'string' && value.trim().length > 0 && show[key] === value) &&
    step.terminal !== snapshot.coordinatorTerminal;
}

function windowProtected(show, { allowClosedRelease = false } = {}) {
  const closedAndEnded = allowClosedRelease &&
    deriveWindowState(show) === 'released' &&
    isWorkerProvenEnded(show);
  return ['unknown', 'unverifiable'].includes(show.liveness?.toLowerCase()) ||
    (!closedAndEnded && isBorrowedOrUnownedWorker({ ...show, retained: false, keptOpen: false }));
}

async function handleWindowAction({ action, store, workflowId, stepId, snapshot, expectedAttempt, env }) {
  const step = snapshot?.steps?.[stepId];
  const stepStatus = step?.status ?? 'pending';
  const dispatchId = step?.dispatchId ?? null;
  const context = { workflowId, stepId, dispatchId };
  const release = action === 'release';
  if (release && !isStepSettledForWindow(stepStatus)) {
    return failWithError('STEP_NOT_SETTLED', `Refusing to release unsettled step "${stepId}" in status "${stepStatus}".`,
      EXIT_STATE_CONFLICT, { ...context, stepStatus });
  }
  if (!dispatchId) {
    return failWithError('IDENTITY_UNPROVEN', 'No recorded dispatch for this step.', EXIT_STATE_CONFLICT, context);
  }
  try {
    const orca = createOrcaClient({ argv: resolveOrcaArgv(env), env });
    const show = await orca.workerShow({ dispatch: dispatchId, full: true });
    const current = store.readSnapshot(workflowId);
    const latest = current?.steps?.[stepId];
    if ((latest?.attempt ?? 0) !== expectedAttempt) {
      return failStaleAttempt(workflowId, stepId, expectedAttempt, latest?.attempt ?? 0);
    }
    if (!verifyDispatchIdentity(show, snapshot, step) || !verifyDispatchIdentity(show, current, latest)) {
      return failWithError('IDENTITY_UNPROVEN', 'Worker identity does not match the recorded Run, Dispatch, Task and terminal.',
        EXIT_STATE_CONFLICT, context);
    }
    const window = deriveWindowState(show);
    if (windowProtected(show, { allowClosedRelease: release }) || window === 'unknown') {
      return failWithError('WINDOW_PROTECTED', 'Refusing to change a protected or unverified terminal.',
        EXIT_STATE_CONFLICT, { ...context, window });
    }
    const isRetained = release && (latest.window === 'retained' || window === 'retained' || show.retained || show.keptOpen);
    if (isRetained) {
      const plan = store.readPlan(workflowId);
      const planStep = plan?.steps?.find((entry) => entry.id === stepId) ?? null;
      const { events, tailCorrupt } = store.readEvents(workflowId);
      const userKept = store.isWindowKeptOpen(workflowId, latest.terminal);
      const proofOptions = buildRetainedWorkerProofOptions({
        step: planStep,
        events,
        stepId,
        st: latest,
        runId: current.runId,
        tailCorrupt,
        userKept,
      });
      if (!isStepSettledForWindow(latest.status) || !proofOptions.allowReleaseRetained ||
          (!isRetainedWorkerReleasable(show, proofOptions) && !isWorkerProvenEnded(show))) {
        return failWithError('WINDOW_PROTECTED', 'Refusing to change a protected or unverified terminal.',
          EXIT_STATE_CONFLICT, { ...context, window });
      }
    } else if (release && (!isStepSettledForWindow(latest.status) || !isWorkerProvenEnded(show))) {
      return failWithError('STEP_NOT_ENDED', 'Refusing to release a worker that is not proven ended.',
        EXIT_STATE_CONFLICT, { ...context, liveness: show.liveness ?? null });
    }

    const nextAction = formatStatusCommand(workflowId);
    if (!release) {
      store.keepWindowOpen(workflowId, latest.terminal);
      await orca.workerKeepOpen({ dispatchId });
      return writeJson(okResponse({ ...context, window: 'retained', nextAction }), EXIT_OK);
    }
    const released = await orca.workerRelease({ dispatch: dispatchId });
    const nextWindow = ['retained', 'released'].includes(released.state) ? released.state : window;
    if (released.state === 'released' || released.state === 'already_released') {
      const source = store.readSource(workflowId);
      if (source?.workspaceRoot) {
        createWriteLockManager(store.root).release({
          workflowId,
          stepId,
          workspaceRoot: source.workspaceRoot,
          attempt: latest.attempt,
          dispatchId,
        });
      }
    }
    return writeJson(okResponse({ ...context, state: released.state, window: nextWindow, nextAction }), EXIT_OK);
  } catch (error) {
    return failControlError(error, context);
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
  const currentAttempt = step?.attempt ?? 0;
  const expectedAttempt = parsed.attempt ?? currentAttempt;
  if (parsed.yes && expectedAttempt !== currentAttempt) {
    return failStaleAttempt(workflowId, stepId, expectedAttempt, currentAttempt);
  }
  if (parsed.action === 'reply') {
    const messageId = step?.question?.messageId;
    if (!messageId || (parsed.params.messageId && parsed.params.messageId !== messageId)) {
      return failWithError('STALE_QUESTION', 'Inspect the current question before replying.', EXIT_STATE_CONFLICT, {
        workflowId, stepId, status,
      });
    }
    parsed.params.messageId = messageId;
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
          expectedAttempt,
        ),
      },
    );
  }

  if (parsed.action === 'keep-open' || parsed.action === 'release') {
    return handleWindowAction({ action: parsed.action, store, workflowId, stepId, snapshot: snapRes.snapshot, expectedAttempt, env });
  }

  try {
    const submitted = await submitControl({
      store,
      workflowId,
      action: parsed.action,
      stepId,
      params: parsed.params,
      expectedAttempt,
      env,
      home: store.root,
    });
    return writeJson(
      okResponse(buildControlQueuedData(workflowId, submitted)),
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
