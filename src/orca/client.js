import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveOrcaArgv, runOrca } from './command.js';

export const ORCA_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'ORCA_INVALID_ARGUMENT',
  UNAVAILABLE: 'ORCA_UNAVAILABLE',
  TIMEOUT: 'ORCA_TIMEOUT',
  COMMAND_FAILED: 'ORCA_COMMAND_FAILED',
  INVALID_OUTPUT: 'ORCA_INVALID_OUTPUT',
});

const TRANSIENT_ORCA_CODES = new Set([
  'runtime_unavailable',
  'orca_restarting',
  'restarting',
  'relaunching',
  'not_ready',
  'service_unavailable',
  'econnrefused',
  'econnreset',
  'connection_refused',
]);
const TRANSIENT_SYSTEM_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'EAGAIN',
]);
const TRANSIENT_RESTART_MESSAGE_PATTERN =
  /\b(?:orca is (?:restarting|relaunching|not ready)|update or relaunch is in progress|(?:runtime|server) is restarting|connection refused|econnrefused)\b/i;

export function isTransientOrcaError(error) {
  if (!(error instanceof OrcaError)) {
    return false;
  }
  if (
    error.code === ORCA_ERROR_CODES.INVALID_ARGUMENT ||
    error.code === ORCA_ERROR_CODES.INVALID_OUTPUT ||
    error.code === ORCA_ERROR_CODES.TIMEOUT
  ) {
    return false;
  }
  if (error.code === ORCA_ERROR_CODES.UNAVAILABLE) {
    return true;
  }
  const orcaCode =
    typeof error.orcaCode === 'string' && error.orcaCode.trim().length > 0
      ? error.orcaCode.trim().toLowerCase()
      : null;
  if (orcaCode !== null) {
    return TRANSIENT_ORCA_CODES.has(orcaCode);
  }
  const causeCode =
    typeof error.cause?.code === 'string' ? error.cause.code.trim().toUpperCase() : null;
  if (causeCode !== null && TRANSIENT_SYSTEM_ERROR_CODES.has(causeCode)) {
    return true;
  }
  return TRANSIENT_RESTART_MESSAGE_PATTERN.test(error.message ?? '');
}

const VALID_WORKTREES = new Set(['current', 'new-child']);
const VALID_RELEASE_STATES = new Set(['released', 'already_released', 'retained', 'release_pending']);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_:.-]*$/;
const LINE_BREAK_PATTERN = /[\r\n]/;
const MAX_SUBJECT_LENGTH = 200;
const WORKER_START_STRING_FIELDS = [
  'dispatchId',
  'taskId',
  'runId',
  'state',
  'agent',
  'mode',
  'terminal',
  'workspace',
];
const SEND_REQUIRED_FIELDS = ['delivery', 'dispatchId'];
const WORKER_RELEASE_STRING_FIELDS = ['dispatchId', 'state', 'processAction'];
const WORKER_STOP_STRING_FIELDS = ['dispatchId', 'state', 'processAction'];
const WORKER_SHOW_REQUIRED_FIELDS = [
  'dispatchId',
  'taskId',
  'runId',
  'state',
  'terminal',
  'workspace',
];
const WORKER_SHOW_OPTIONAL_FIELDS = [
  'followUpOf',
  'stage',
  'liveness',
  'terminalState',
  'waitingOnHuman',
];
const WORKER_SHOW_OPTIONAL_RECORDS = new Set(['projection', 'observation', 'terminalResource']);
const CHECK_MESSAGE_OPTIONAL_STRING_FIELDS = ['from', 'subject', 'body', 'followUp'];
const CHECK_PROCESS_TIMEOUT_GRACE_MS = 15000;
const DEFAULT_COMMAND_TIMEOUT_MS = 120000;
const DEFAULT_WORKER_LAUNCH_TIMEOUT_MS = 600000;
const DEFAULT_TERMINAL_RENAME_TIMEOUT_MS = 5000;

export class OrcaError extends Error {
  constructor({ code, message, exitCode = null, stderr = '', orcaCode = null, orcaData = null, result, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'OrcaError';
    this.code = code;
    this.exitCode = exitCode;
    this.stderr = typeof stderr === 'string' ? stderr : '';
    this.orcaCode = orcaCode ?? null;
    this.orcaData = orcaData ?? null;
    if (result !== undefined) {
      this.result = result;
    }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isTimestampString(value) {
  return isNonEmptyString(value) && Number.isFinite(Date.parse(value));
}

function hasValidPriorOwnerChain(originDispatchId, priorOwnerDispatchIds, followUpOf, currentDispatchId) {
  if (
    !isNonEmptyString(originDispatchId) ||
    originDispatchId === currentDispatchId ||
    !Array.isArray(priorOwnerDispatchIds) ||
    priorOwnerDispatchIds.length === 0
  ) {
    return false;
  }
  const seen = new Set();
  for (const owner of priorOwnerDispatchIds) {
    if (!isNonEmptyString(owner) || owner === currentDispatchId || seen.has(owner)) {
      return false;
    }
    seen.add(owner);
  }
  return (
    priorOwnerDispatchIds[0] === originDispatchId &&
    priorOwnerDispatchIds[priorOwnerDispatchIds.length - 1] === followUpOf
  );
}

function readFollowUpChain(raw, dispatch, worker, projection, terminalResource, identity) {
  const followUpValues = [raw.followUpOf, dispatch.followUpOf, worker.followUpOf]
    .filter((value) => value !== undefined);
  let followUpOf = null;
  if (followUpValues.some((value) => value === null)) {
    if (followUpValues.some((value) => value !== null)) {
      return { valid: false };
    }
  } else if (followUpValues.length > 0) {
    if (
      followUpValues.some((value) => !isNonEmptyString(value) || value !== followUpValues[0]) ||
      followUpValues[0] === identity.dispatchId
    ) {
      return { valid: false };
    }
    followUpOf = followUpValues[0];
  }

  if (followUpOf === null) {
    const validRootTransfer =
      (raw.handedOnTo === undefined || raw.handedOnTo === null) &&
      (terminalResource.originDispatchId === undefined || terminalResource.originDispatchId === identity.dispatchId) &&
      (terminalResource.priorOwnerDispatchIds === undefined ||
        (Array.isArray(terminalResource.priorOwnerDispatchIds) && terminalResource.priorOwnerDispatchIds.length === 0));
    return { valid: validRootTransfer, followUp: null };
  }

  const effectsSafe = worker.effects === undefined || (
    Array.isArray(worker.effects) &&
    worker.effects.every((effect) => isPlainObject(effect) && (
      effect.kind !== 'terminal' ||
      (effect.action === 'reused' && effect.id === identity.terminal)
    ))
  );
  const residualSafe = worker.residualResources === undefined ||
    (Array.isArray(worker.residualResources) && worker.residualResources.length === 0);
  const validFollowUp =
    raw.handedOnTo === null &&
    hasValidPriorOwnerChain(
      terminalResource.originDispatchId,
      terminalResource.priorOwnerDispatchIds,
      followUpOf,
      identity.dispatchId,
    ) &&
    isPlainObject(projection.resource) &&
    isNonEmptyString(worker.worktreeId) &&
    terminalResource.worktreeId === worker.worktreeId &&
    isNonEmptyString(dispatch.processIncarnation) &&
    terminalResource.endpointIncarnation === dispatch.processIncarnation &&
    (dispatch.retryOfDispatchId === undefined || dispatch.retryOfDispatchId === null) &&
    effectsSafe &&
    residualSafe;
  if (!validFollowUp) {
    return { valid: false };
  }
  return {
    valid: true,
    followUp: {
      followUpOf,
      handedOnTo: null,
      originDispatchId: terminalResource.originDispatchId,
      priorOwnerDispatchIds: [...terminalResource.priorOwnerDispatchIds],
    },
  };
}

function readAcceptedSettledRetainedEvidence(
  raw,
  normalized,
  identity,
  terminalState,
  { allowUnfinishedActivity = false } = {},
) {
  const { dispatch, worker, projection, observation, terminalResource } = raw;
  if (!dispatch || !worker || !projection || !observation || !terminalResource) {
    return null;
  }
  if (raw.terminal !== undefined && !isPlainObject(raw.terminal)) {
    return null;
  }
  const agentWaitValues = [
    raw.agentWait,
    dispatch.agentWait,
    worker.agentWait,
    projection.agentWait,
    raw.terminal?.agentWait,
  ];
  const hasNullAgentWait = observation.agentWait === null &&
    agentWaitValues.every((value) => value === undefined || value === null);
  const noPendingRelease = [
    raw.autoReleaseAt,
    terminalResource.releaseRequestedAt,
    terminalResource.releaseCompletedAt,
    terminalResource.releaseError,
    terminalResource.autoReleaseAt,
  ].every((value) => value === undefined || value === null);
  const terminalMetaSafe = raw.terminal === undefined || (
    (raw.terminal.orphaned === undefined || raw.terminal.orphaned === false) &&
    (raw.terminal.worktreeId === undefined || raw.terminal.worktreeId === worker.worktreeId)
  );
  const resourceMatches = projection.resource === undefined || (
    isPlainObject(projection.resource) &&
    projection.resource.state === 'owned' &&
    projection.resource.ownerDispatchId === identity.dispatchId &&
    projection.resource.releaseState === 'retained' &&
    projection.resource.terminalState === 'retained' &&
    (projection.resource.id === undefined || terminalResource.id === undefined ||
      (isNonEmptyString(projection.resource.id) && projection.resource.id === terminalResource.id))
  );
  const worktreeMatches = terminalResource.worktreeId === undefined ||
    terminalResource.worktreeId === worker.worktreeId;
  const endpointMatches = terminalResource.endpointId === undefined ||
    worker.runtimeEpoch === undefined ||
    (isNonEmptyString(terminalResource.endpointId) && terminalResource.endpointId === worker.runtimeEpoch);
  const startTerminalMatches = worker.startOptions?.terminal === undefined ||
    worker.startOptions?.terminal === null ||
    worker.startOptions.terminal === identity.terminal;
  const expectedIncarnation = isNonEmptyString(raw.terminal?.ptyId) && isNonEmptyString(raw.terminal?.incarnationId)
    ? `${raw.terminal.ptyId}:${raw.terminal.incarnationId}`
    : null;
  const incarnationMatches =
    (dispatch.processIncarnation === undefined || terminalResource.endpointIncarnation === undefined ||
      (isNonEmptyString(dispatch.processIncarnation) && dispatch.processIncarnation === terminalResource.endpointIncarnation)) &&
    (expectedIncarnation === null || (
      (dispatch.processIncarnation === undefined || dispatch.processIncarnation === expectedIncarnation) &&
      (terminalResource.endpointIncarnation === undefined || terminalResource.endpointIncarnation === expectedIncarnation)
    ));
  const followUpChain = readFollowUpChain(raw, dispatch, worker, projection, terminalResource, identity);
  const stage = projection.stage;
  const attention = projection.attention;
  const nextAction = projection.nextAction;
  if (
    normalized.owned === false ||
    normalized.borrowed === true ||
    normalized.retained === false ||
    normalized.keptOpen === false ||
    terminalResource.ownershipState !== 'owned' ||
    terminalResource.ownerDispatchId !== identity.dispatchId ||
    terminalState !== 'retained' ||
    terminalResource.retainedReason !== 'user_requested' ||
    (raw.retainedReason !== undefined && raw.retainedReason !== 'user_requested') ||
    (raw.waitingOnHuman !== undefined && raw.waitingOnHuman !== null) ||
    !followUpChain.valid ||
    !noPendingRelease ||
    !terminalMetaSafe ||
    !resourceMatches ||
    !worktreeMatches ||
    !endpointMatches ||
    !startTerminalMatches ||
    !incarnationMatches ||
    (raw.stage !== undefined && raw.stage !== 'settled') ||
    (raw.window !== undefined && raw.window !== 'retained') ||
    observation.exactWorker !== true ||
    observation.status !== 'live' ||
    projection.liveness?.verdict !== 'live' ||
    !hasNullAgentWait ||
    dispatch.status !== 'completed' ||
    !isTimestampString(dispatch.completedAt) ||
    !isTimestampString(dispatch.capabilityRevokedAt) ||
    worker.state !== 'succeeded' ||
    worker.stage !== 'settled' ||
    !isPlainObject(stage) ||
    stage.worker !== 'succeeded' ||
    stage.dispatch !== 'completed' ||
    stage.detail !== 'settled' ||
    (!allowUnfinishedActivity && stage.activity !== 'done') ||
    (allowUnfinishedActivity && !isNonEmptyString(stage.activity)) ||
    projection.outcome !== 'succeeded' ||
    !isPlainObject(nextAction) ||
    nextAction.kind !== 'none' ||
    !isPlainObject(attention) ||
    attention.requiresAction !== false
  ) {
    return null;
  }
  return {
    observationStatus: observation.status,
    exactWorker: observation.exactWorker,
    agentWait: null,
    dispatchStatus: dispatch.status,
    completedAt: dispatch.completedAt,
    capabilityRevokedAt: dispatch.capabilityRevokedAt,
    workerState: worker.state,
    workerStage: worker.stage,
    projectionStage: {
      worker: stage.worker,
      dispatch: stage.dispatch,
      detail: stage.detail,
      activity: stage.activity,
    },
    outcome: projection.outcome,
    nextActionKind: nextAction.kind,
    requiresAction: attention.requiresAction,
    ownershipState: terminalResource.ownershipState,
    ownerDispatchId: terminalResource.ownerDispatchId,
    releaseState: terminalState,
    retainedReason: terminalResource.retainedReason,
    ...(followUpChain.followUp ?? {}),
  };
}

function invalidArg(message) {
  return new OrcaError({
    code: ORCA_ERROR_CODES.INVALID_ARGUMENT,
    message,
  });
}

function invalidOutput(message, runResult, result) {
  return new OrcaError({
    code: ORCA_ERROR_CODES.INVALID_OUTPUT,
    message,
    exitCode: runResult.exitCode,
    stderr: runResult.stderr,
    orcaCode: null,
    result,
  });
}

function requireNonEmptyString(value, fieldName) {
  if (!isNonEmptyString(value)) {
    throw invalidArg(`${fieldName} must be a non-empty string.`);
  }
  return value;
}

function requireIdentifier(value, fieldName) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw invalidArg(`${fieldName} must match ${ID_PATTERN}.`);
  }
  return value;
}

function validateOptionalIdentifier(value, fieldName) {
  if (value === undefined || value === null) {
    return null;
  }
  return requireIdentifier(value, fieldName);
}

function requireSubject(value) {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > MAX_SUBJECT_LENGTH ||
    value.trim().length === 0 ||
    LINE_BREAK_PATTERN.test(value) ||
    value.startsWith('-')
  ) {
    throw invalidArg(
      `subject must be 1-${MAX_SUBJECT_LENGTH} characters, non-blank, single-line, and not start with "-".`,
    );
  }
  return value;
}

function validateOptionalTimeout(value, fieldName) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw invalidArg(`${fieldName} must be a positive safe integer.`);
  }
  return value;
}

function validateTypes(types) {
  if (types === undefined || types === null) {
    return null;
  }
  if (typeof types === 'string') {
    if (!isNonEmptyString(types)) {
      throw invalidArg('types must be a non-empty string or non-empty array of strings.');
    }
    return types;
  }
  if (Array.isArray(types) && types.length > 0 && types.every((item) => isNonEmptyString(item))) {
    return types.join(',');
  }
  throw invalidArg('types must be a non-empty string or non-empty array of strings.');
}

function validateArgv(argv, env) {
  if (argv === undefined) {
    try {
      return resolveOrcaArgv(env);
    } catch (error) {
      throw new OrcaError({
        code: ORCA_ERROR_CODES.INVALID_ARGUMENT,
        message: error.message,
        cause: error,
      });
    }
  }
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    !argv.every((item) => typeof item === 'string') ||
    !isNonEmptyString(argv[0])
  ) {
    throw invalidArg('argv must be a non-empty array of strings with a non-empty executable.');
  }
  return [...argv];
}

function assertNonEmptyStringFields(obj, fields, label, runResult, errorResult) {
  for (const field of fields) {
    if (!isNonEmptyString(obj[field])) {
      throw invalidOutput(
        `Orca returned unexpected shape for ${label}: missing string field "${field}".`,
        runResult,
        errorResult,
      );
    }
  }
}

function throwForProcessFailure(runResult, label) {
  if (runResult.timedOut || runResult.error?.code === 'ETIMEDOUT') {
    throw new OrcaError({
      code: ORCA_ERROR_CODES.TIMEOUT,
      message: runResult.error?.message ?? `Orca command timed out during ${label}.`,
      exitCode: runResult.exitCode,
      stderr: runResult.stderr,
      orcaCode: null,
      cause: runResult.error,
    });
  }
  if (runResult.error) {
    throw new OrcaError({
      code: ORCA_ERROR_CODES.UNAVAILABLE,
      message: runResult.error.message || `Failed to run Orca CLI for ${label}.`,
      exitCode: runResult.exitCode,
      stderr: runResult.stderr,
      orcaCode: null,
      cause: runResult.error,
    });
  }
}

function throwForErrorEnvelopeOrExit(runResult, label) {
  const json = runResult.json;
  if (isPlainObject(json) && json.ok === false) {
    if (
      isPlainObject(json.error) &&
      isNonEmptyString(json.error.code) &&
      typeof json.error.message === 'string'
    ) {
      throw new OrcaError({
        code: ORCA_ERROR_CODES.COMMAND_FAILED,
        message: json.error.message || `Orca command ${label} failed.`,
        exitCode: runResult.exitCode,
        stderr: runResult.stderr,
        orcaCode: json.error.code,
        orcaData: isPlainObject(json.error.data) ? { ...json.error.data } : null,
      });
    }
    if (runResult.exitCode === 0) {
      throw invalidOutput(
        `Orca returned malformed error envelope for ${label}.`,
        runResult,
      );
    }
  }

  if (runResult.exitCode !== 0) {
    const detail = runResult.stderr.trim();
    throw new OrcaError({
      code: ORCA_ERROR_CODES.COMMAND_FAILED,
      message: detail
        ? `Orca ${label} failed (exit ${runResult.exitCode}): ${detail}`
        : `Orca ${label} exited with code ${runResult.exitCode}.`,
      exitCode: runResult.exitCode,
      stderr: runResult.stderr,
      orcaCode: null,
      result: label === 'worker-start' && json?.ok === true ? json.result : undefined,
    });
  }
}

function parseJsonResult(runResult, label) {
  throwForProcessFailure(runResult, label);
  throwForErrorEnvelopeOrExit(runResult, label);

  const json = runResult.json;
  if (!isPlainObject(json)) {
    throw invalidOutput(`Orca returned non-JSON or non-object output for ${label}.`, runResult);
  }
  if (json.ok !== true || !isPlainObject(json.result)) {
    throw invalidOutput(`Orca returned unexpected JSON envelope for ${label}.`, runResult);
  }
  return json.result;
}

function parseInstalledAgents(result, runResult) {
  if (!Array.isArray(result.agents)) {
    throw invalidOutput(
      'Orca returned unexpected shape for agent installed: result.agents must be an array.',
      runResult,
    );
  }
  return result.agents.map((entry, index) => {
    if (
      !isPlainObject(entry) ||
      !isNonEmptyString(entry.id) ||
      !isNonEmptyString(entry.name) ||
      typeof entry.default !== 'boolean'
    ) {
      throw invalidOutput(
        `Orca returned unexpected shape for agent installed: invalid agent entry at index ${index}.`,
        runResult,
      );
    }
    return {
      id: entry.id,
      name: entry.name,
      default: entry.default,
    };
  });
}

function parseWorkerStart(result, runResult) {
  assertNonEmptyStringFields(result, WORKER_START_STRING_FIELDS, 'worker-start', runResult, result);
  if (result.keptOpen !== undefined && typeof result.keptOpen !== 'boolean') {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-start: keptOpen must be a boolean.',
      runResult,
      result,
    );
  }
  if (result.next !== undefined && typeof result.next !== 'string') {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-start: next must be a string.',
      runResult,
      result,
    );
  }
  return { ...result };
}

function isValidCheckMessage(message) {
  if (!isPlainObject(message)) {
    return false;
  }
  if (!isNonEmptyString(message.id) || !isNonEmptyString(message.type)) {
    return false;
  }
  for (const field of CHECK_MESSAGE_OPTIONAL_STRING_FIELDS) {
    if (message[field] !== undefined && message[field] !== null && typeof message[field] !== 'string') {
      return false;
    }
  }
  if (message.payload !== undefined && message.payload !== null && !isPlainObject(message.payload)) {
    return false;
  }
  return true;
}

function parseSend(result, runResult) {
  assertNonEmptyStringFields(result, SEND_REQUIRED_FIELDS, 'send', runResult, result);
  return { ...result };
}

function readWorkerResult(result, runResult, command, requestedDispatch) {
  function reject(field) {
    throw invalidOutput(`Orca returned invalid or conflicting ${command} field "${field}".`, runResult, result);
  }
  const allowNullOptional = command === 'worker-show';
  const { dispatch, worker, projection, observation, terminalResource } = result;
  for (const field of ['dispatch', 'worker', 'projection', 'observation', 'terminalResource']) {
    const value = result[field];
    if (value === undefined) continue;
    if (allowNullOptional && WORKER_SHOW_OPTIONAL_RECORDS.has(field) && value === null) continue;
    if (!isPlainObject(value)) reject(field);
  }
  function agree(field, values, valid = isNonEmptyString) {
    const present = values.filter((value) => value !== undefined);
    if (present.some((value) => !valid(value) || value !== present[0])) reject(field);
    return present[0];
  }
  const records = [result, dispatch, worker, projection, observation, terminalResource];
  const values = (...fields) => records.flatMap((record) => fields.map((field) => record?.[field]));
  const dispatchId = agree('dispatchId', [...values('dispatchId', 'dispatch_id'), dispatch?.id]);
  if (dispatchId !== requestedDispatch) reject('dispatchId');
  const terminalSources = records.flatMap((record) => ['terminal', 'assigneeHandle', 'assignee_handle', 'agentTerminalHandle', 'terminalHandle']
    .map((field) => ({ field, value: record?.[field] })));
  const terminalValues = terminalSources.flatMap(({ field, value }) => {
    if (value === undefined) return [];
    if (allowNullOptional && field === 'terminal' && value === null) return [];
    if (typeof value === 'string') return [value];
    if (field === 'terminal' && isPlainObject(value) && value.handle === undefined) return [];
    if (field === 'terminal' && isPlainObject(value)) return [value.handle];
    reject('terminal');
    return [];
  });
  const identity = {
    dispatchId,
    taskId: agree('taskId', values('taskId', 'task_id')),
    runId: agree('runId', values('runId', 'run_id')),
    terminal: agree('terminal', [...terminalValues, terminalResource?.handle]),
  };
  return { identity, agree, values, reject };
}

function parseWorkerShow(result, runResult, requestedDispatch) {
  const raw = result;
  const { identity, agree, values, reject } = readWorkerResult(result, runResult, 'worker-show', requestedDispatch);
  const { dispatch, worker, projection, observation, terminalResource } = result;
  agree('ownerDispatchId', [identity.dispatchId, terminalResource?.ownerDispatchId]);
  const terminalState = agree('terminalState', [result.terminalState, terminalResource?.releaseState]);
  if (dispatch || worker) {
    if (dispatch?.id !== identity.dispatchId || worker?.dispatchId !== identity.dispatchId ||
        !isNonEmptyString(dispatch.assigneeHandle) || worker.agentTerminalHandle !== identity.terminal ||
        !isNonEmptyString(dispatch.taskId) || !isNonEmptyString(dispatch.runId)) {
      reject('dispatch/worker identity');
    }
    result = {
      ...identity,
      state: agree('state', [result.state, worker.state]),
      workspace: agree('workspace', [result.workspace, worker.worktreeId]),
      liveness: agree('liveness', [result.liveness, projection?.liveness?.verdict]),
      observation: observation?.exactWorker === true ? observation : undefined,
    };
  } else {
    result = { ...result };
    for (const field of WORKER_SHOW_OPTIONAL_RECORDS) {
      if (result[field] === null) delete result[field];
    }
  }
  if (terminalState !== undefined) result.terminalState = terminalState;
  if (observation?.exactWorker === false) result.observation = { exactWorker: false };
  const owned = agree('owned', values('owned'), (value) => typeof value === 'boolean');
  const ownership = terminalResource?.ownershipState;
  if (ownership !== undefined && ownership !== 'owned' && !(ownership === 'released' && terminalState === 'released')) {
    result.owned = false;
  } else if (owned !== undefined) {
    result.owned = owned;
  }
  for (const field of ['borrowed', 'retained', 'keptOpen']) {
    const flags = values(field).filter((value) => value !== undefined);
    if (flags.some((value) => typeof value !== 'boolean')) reject(field);
    if (flags.length) result[field] = flags.includes(true);
  }
  for (const field of ['mode', 'reason']) {
    const value = agree(field, values(field));
    if (value !== undefined) result[field] = value;
  }
  assertNonEmptyStringFields(result, WORKER_SHOW_REQUIRED_FIELDS, 'worker-show', runResult);
  for (const field of WORKER_SHOW_OPTIONAL_FIELDS) {
    if (result[field] !== undefined && typeof result[field] !== 'string') {
      throw invalidOutput(
        `Orca returned unexpected shape for worker-show: "${field}" must be a string.`,
        runResult,
      );
    }
  }
  const settledRetained = dispatch && worker
    ? readAcceptedSettledRetainedEvidence(raw, result, identity, terminalState, {
        allowUnfinishedActivity: true,
      })
    : null;
  if (settledRetained !== null) {
    if (settledRetained.projectionStage.activity === 'done') {
      result.settledRetained = settledRetained;
    } else {
      result.pendingTurnSettledRetained = settledRetained;
    }
  }
  return { ...result };
}

function parseRunCreate(result, runResult) {
  if (!isNonEmptyString(result.runId)) {
    throw invalidOutput(
      'Orca returned unexpected shape for run-create: missing string field "runId".',
      runResult,
      result,
    );
  }
  return { runId: result.runId };
}

function parseRunCurrent(result, runResult) {
  if (!isNonEmptyString(result.runId)) {
    throw invalidOutput(
      'Orca returned unexpected shape for run-current: missing string field "runId".',
      runResult,
    );
  }
  return { runId: result.runId };
}

function parseTerminalCreate(result, runResult) {
  if (!isPlainObject(result.terminal) || !isNonEmptyString(result.terminal.handle)) {
    throw invalidOutput(
      'Orca returned unexpected shape for terminal create: missing string field "terminal.handle".',
      runResult,
      result,
    );
  }
  return { handle: result.terminal.handle };
}

function parseWorkerStop(result, runResult, requestedDispatch) {
  const { identity, agree } = readWorkerResult(result, runResult, 'worker-stop', requestedDispatch);
  const stopped = {
    dispatchId: identity.dispatchId,
    state: agree('state', [result.state, result.worker?.state]),
    processAction: agree('processAction', [result.processAction, result.worker?.processAction]),
  };
  assertNonEmptyStringFields(stopped, WORKER_STOP_STRING_FIELDS, 'worker-stop', runResult, result);
  return stopped;
}

function parseWorkerRelease(result, runResult) {
  assertNonEmptyStringFields(
    result,
    WORKER_RELEASE_STRING_FIELDS,
    'worker-release',
    runResult,
    result,
  );
  if (!VALID_RELEASE_STATES.has(result.state)) {
    throw invalidOutput(
      `Orca returned unexpected shape for worker-release: invalid state "${result.state}".`,
      runResult,
      result,
    );
  }
  if (result.state === 'retained' && !isNonEmptyString(result.reason)) {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-release: retained result requires string "reason".',
      runResult,
      result,
    );
  }
  if (result.archive !== undefined && result.archive !== null && !isNonEmptyString(result.archive)) {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-release: archive must be a non-empty string.',
      runResult,
      result,
    );
  }
  if (result.reason !== undefined && !isNonEmptyString(result.reason)) {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-release: reason must be a non-empty string.',
      runResult,
      result,
    );
  }
  return result.state === 'already_released'
    ? { ...result, state: 'released' }
    : { ...result };
}

function validateOptionalPositiveInt(value, fieldName) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw invalidArg(`${fieldName} must be a positive safe integer.`);
  }
  return value;
}

function tailUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return text;
  }
  let start = buf.length - maxBytes;
  while ((buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

function parseWorkerRead(result, runResult, maxBytes) {
  let text = null;
  if (result.source === 'terminal' || (result.source === undefined && result.terminal !== undefined)) {
    if (
      !isPlainObject(result.terminal) ||
      !Array.isArray(result.terminal.tail) ||
      !result.terminal.tail.every((line) => typeof line === 'string')
    ) {
      throw invalidOutput(
        'Orca returned unexpected shape for worker-read: terminal.tail must be an array of strings.',
        runResult,
        result,
      );
    }
    text = result.terminal.tail.join('\n');
  } else if (typeof result.text === 'string') {
    text = result.text;
  } else if (typeof result.output === 'string') {
    text = result.output;
  } else if (Array.isArray(result.lines)) {
    if (!result.lines.every((line) => typeof line === 'string')) {
      throw invalidOutput(
        'Orca returned unexpected shape for worker-read: lines must contain only strings.',
        runResult,
        result,
      );
    }
    text = result.lines.join('\n');
  } else if (Array.isArray(result.rows)) {
    text = result.rows
      .map((row) => (typeof row === 'string' ? row : typeof row?.text === 'string' ? row.text : JSON.stringify(row)))
      .join('\n');
  }
  if (text === null) {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-read: missing text field.',
      runResult,
      result,
    );
  }
  if (maxBytes !== undefined) {
    text = tailUtf8(text, maxBytes);
  }
  return { text };
}

function parseRunUse(result, runResult) {
  if (!isNonEmptyString(result.runId)) {
    throw invalidOutput(
      'Orca returned unexpected shape for run-use: missing string field "runId".',
      runResult,
      result,
    );
  }
  return { ...result, runId: result.runId };
}

function normalizeInboxPayload(rawPayload) {
  if (rawPayload === undefined || rawPayload === null) {
    return { ok: true, payload: null };
  }
  if (isPlainObject(rawPayload)) {
    return { ok: true, payload: { ...rawPayload } };
  }
  if (typeof rawPayload === 'string') {
    if (rawPayload.trim().length === 0) {
      return { ok: true, payload: null };
    }
    try {
      const parsed = JSON.parse(rawPayload);
      if (isPlainObject(parsed)) {
        return { ok: true, payload: parsed };
      }
      return { ok: false, payload: null };
    } catch {
      return { ok: false, payload: null };
    }
  }
  return { ok: false, payload: null };
}

const MESSAGE_IDENTITY_FIELDS = [
  ['dispatchId', 'dispatch_id'],
  ['taskId', 'task_id'],
  ['runId', 'run_id'],
];

function pickAlias(record, camel, snake) {
  const values = [record[camel], record[snake]].filter((value) => value !== undefined);
  if (values.some((value) => !isNonEmptyString(value) || value !== values[0])) {
    return { ok: false };
  }
  return { ok: true, value: values[0] };
}

function normalizeMessage(message, keepMissingPayload) {
  if (!isPlainObject(message)) {
    return { malformed: true, raw: message };
  }
  const decoded = normalizeInboxPayload(message.payload);
  const malformed = { malformed: true, raw: message };
  if (!decoded.ok || !isValidCheckMessage({ ...message, payload: decoded.payload })) {
    return malformed;
  }
  const picked = {};
  for (const [camel, snake] of [['runId', 'run_id'], ['from', 'from_handle'], ['to', 'to_handle']]) {
    const alias = pickAlias(message, camel, snake);
    if (!alias.ok) {
      return malformed;
    }
    picked[camel] = alias.value;
  }
  const payload = decoded.payload === null ? null : { ...decoded.payload };
  for (const [camel, snake] of MESSAGE_IDENTITY_FIELDS) {
    const inner = payload === null ? { ok: true } : pickAlias(payload, camel, snake);
    const outer = pickAlias(message, camel, snake);
    if (!inner.ok || !outer.ok || (inner.value !== undefined && outer.value !== undefined && inner.value !== outer.value)) {
      return malformed;
    }
    if (inner.value !== undefined) {
      payload[camel] = inner.value;
    }
  }
  const sender = picked.from?.startsWith('dispatch:') ? picked.from.slice('dispatch:'.length) : undefined;
  if (sender !== undefined && payload?.dispatchId !== undefined && payload.dispatchId !== sender) {
    return malformed;
  }
  return {
    ...message,
    ...Object.fromEntries(Object.entries(picked).filter(([, value]) => value !== undefined)),
    ...(payload !== null || keepMissingPayload || Object.hasOwn(message, 'payload') ? { payload } : {}),
  };
}

function parseMessages(result, runResult, command, keepMissingPayload) {
  if (!Array.isArray(result.messages)) {
    throw invalidOutput(
      `Orca returned unexpected shape for ${command}: result.messages must be an array.`,
      runResult,
      result,
    );
  }
  return result.messages.map((message) => normalizeMessage(message, keepMissingPayload));
}

function parseInbox(result, runResult) {
  return parseMessages(result, runResult, 'inbox', true);
}

function parseCheck(result, runResult) {
  return parseMessages(result, runResult, 'check', false);
}

function conflictingFields(record, first, second) {
  return Object.hasOwn(record, first) && Object.hasOwn(record, second) && record[first] !== record[second];
}

function parseDispatchShow(result, runResult) {
  const source = isPlainObject(result.dispatch) ? result.dispatch : result;
  if (conflictingFields(source, 'id', 'dispatchId') || conflictingFields(source, 'task_id', 'taskId') ||
      conflictingFields(source, 'run_id', 'runId') || conflictingFields(source, 'terminal', 'assignee_handle') ||
      conflictingFields(source, 'retry_of_dispatch_id', 'retryOfDispatchId')) {
    throw invalidOutput('Conflicting dispatch-show identity.', runResult);
  }
  const dispatchId = isNonEmptyString(source.id)
    ? source.id
    : isNonEmptyString(source.dispatchId)
      ? source.dispatchId
      : null;
  const taskId = isNonEmptyString(source.task_id)
    ? source.task_id
    : isNonEmptyString(source.taskId)
      ? source.taskId
      : null;
  if (dispatchId === null || taskId === null) {
    throw invalidOutput(
      'Orca returned unexpected shape for dispatch-show: missing dispatch id or task id.',
      runResult,
      result,
    );
  }
  const runId = isNonEmptyString(source.run_id)
    ? source.run_id
    : isNonEmptyString(source.runId)
      ? source.runId
      : null;
  const terminal = isNonEmptyString(source.assignee_handle)
    ? source.assignee_handle
    : isNonEmptyString(source.terminal)
      ? source.terminal
      : null;
  const retryOfDispatchId = isNonEmptyString(source.retry_of_dispatch_id)
    ? source.retry_of_dispatch_id
    : isNonEmptyString(source.retryOfDispatchId)
      ? source.retryOfDispatchId
      : null;
  const status = isNonEmptyString(source.status)
    ? source.status
    : isNonEmptyString(source.state)
      ? source.state
      : null;
  return {
    ...result,
    dispatchId,
    taskId,
    runId,
    terminal,
    retryOfDispatchId,
    status,
  };
}

function parseWorkerListPage(result, runResult) {
  if (!Array.isArray(result.workers)) {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-list: result.workers must be an array.',
      runResult,
      result,
    );
  }
  const workers = result.workers.map((entry) => (isPlainObject(entry) ? { ...entry } : entry));
  const nextCursor =
    typeof result.nextCursor === 'string' && result.nextCursor.length > 0
      ? result.nextCursor
      : null;
  return { workers, nextCursor };
}

function writeTempBodyFile(text) {
  const filePath = path.join(os.tmpdir(), `orca-wf-reply-${process.pid}-${crypto.randomBytes(6).toString('hex')}.txt`);
  fs.writeFileSync(filePath, text, { encoding: 'utf8', mode: 0o600 });
  return filePath;
}

function removeTempBodyFileQuietly(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    return;
  }
}

export function createOrcaClient(options = {}) {
  if (!isPlainObject(options)) {
    throw invalidArg('options must be an object.');
  }

  const env = options.env;
  const cwd = options.cwd;
  const defaultTimeoutMs = validateOptionalTimeout(options.timeoutMs, 'timeoutMs');
  const argvPrefix = validateArgv(options.argv, env ?? process.env);

  async function exec(args, timeoutOverride) {
    const runOptions = {};
    if (cwd !== undefined) {
      runOptions.cwd = cwd;
    }
    if (env !== undefined) {
      runOptions.env = env;
    }
    const effectiveTimeout =
      timeoutOverride === null
        ? defaultTimeoutMs
        : timeoutOverride !== undefined
          ? timeoutOverride
          : (defaultTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);
    if (effectiveTimeout !== undefined) {
      runOptions.timeoutMs = effectiveTimeout;
    }
    return runOrca(argvPrefix, args, runOptions);
  }

  return {
    async version() {
      const res = await exec(['--version']);
      throwForProcessFailure(res, '--version');
      throwForErrorEnvelopeOrExit(res, '--version');
      const version = res.stdout.trim();
      if (!version) {
        throw invalidOutput('Orca --version returned empty output.', res);
      }
      return version;
    },

    async installedAgents() {
      const res = await exec([
        'agent',
        'installed',
        '--environment',
        'local',
        '--worktree',
        'current',
        '--json',
      ]);
      const result = parseJsonResult(res, 'agent installed');
      return parseInstalledAgents(result, res);
    },

    async workerStart(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('workerStart params must be an object.');
      }
      const agent = requireIdentifier(params.agent, 'agent');
      const worktree = params.worktree;
      if (!VALID_WORKTREES.has(worktree)) {
        throw invalidArg('worktree must be "current" or "new-child".');
      }
      const name = validateOptionalIdentifier(params.name, 'name');
      if (worktree === 'new-child' && name === null) {
        throw invalidArg('name is required when worktree is "new-child".');
      }
      if (worktree === 'current' && name !== null) {
        throw invalidArg('name applies only when worktree is "new-child".');
      }
      const run = validateOptionalIdentifier(params.run, 'run');
      const retryOf = validateOptionalIdentifier(params.retryOf, 'retryOf');
      const task = validateOptionalIdentifier(params.task, 'task');
      const taskTitle =
        params.taskTitle !== undefined && params.taskTitle !== null
          ? requireNonEmptyString(params.taskTitle, 'taskTitle')
          : null;
      const hasSpecFile = params.specFile !== undefined && params.specFile !== null;
      if (retryOf !== null) {
        if (task === null) {
          throw invalidArg('task is required when retryOf is provided.');
        }
        if (hasSpecFile) {
          throw invalidArg('specFile must not be provided when retryOf is used.');
        }
      } else {
        if (task !== null) {
          throw invalidArg('task requires retryOf.');
        }
        requireNonEmptyString(params.specFile, 'specFile');
      }
      if (params.keepOpen !== undefined && typeof params.keepOpen !== 'boolean') {
        throw invalidArg('keepOpen must be a boolean.');
      }

      const args = [
        'orchestration',
        'worker-start',
        '--environment',
        'local',
        '--worktree',
        worktree,
        '--agent',
        agent,
      ];
      if (retryOf !== null) {
        args.push('--task', task, '--retry-of', retryOf);
      } else {
        args.push('--spec-file', params.specFile);
        if (taskTitle !== null) {
          args.push('--task-title', taskTitle);
        }
      }
      if (name !== null) {
        args.push('--name', name);
      }
      if (run !== null) {
        args.push('--run', run);
      }
      if (params.keepOpen === true) {
        args.push('--keep-open');
      }
      args.push('--json');

      const res = await exec(args, defaultTimeoutMs ?? DEFAULT_WORKER_LAUNCH_TIMEOUT_MS);
      const result = parseJsonResult(res, 'worker-start');
      if (result.state === 'failed' || result.state === 'outcome_unknown') {
        throw new OrcaError({
          code: ORCA_ERROR_CODES.COMMAND_FAILED,
          message: `Orca worker-start returned ${result.state}.`,
          result,
        });
      }
      return parseWorkerStart(result, res);
    },

    async check(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('check params must be an object.');
      }
      const run = validateOptionalIdentifier(params.run, 'run');
      const terminal = validateOptionalIdentifier(params.terminal, 'terminal');
      if (run === null && terminal === null) {
        throw invalidArg('check requires at least one of "run" or "terminal".');
      }
      if (params.wait !== undefined && typeof params.wait !== 'boolean') {
        throw invalidArg('wait must be a boolean.');
      }
      const types = validateTypes(params.types);
      const timeoutMs = validateOptionalTimeout(params.timeoutMs, 'timeoutMs');

      const args = ['orchestration', 'check', '--environment', 'local'];
      if (run !== null) {
        args.push('--run', run);
      }
      if (terminal !== null) {
        args.push('--terminal', terminal);
      }
      if (params.wait === true) {
        args.push('--wait');
      }
      if (types !== null) {
        args.push('--types', types);
      }
      if (timeoutMs !== undefined) {
        args.push('--timeout-ms', String(timeoutMs));
      }
      args.push('--json');

      const processTimeout =
        timeoutMs !== undefined
          ? timeoutMs + CHECK_PROCESS_TIMEOUT_GRACE_MS
          : params.wait === true
            ? null
            : undefined;
      const res = await exec(args, processTimeout);
      const result = parseJsonResult(res, 'check');
      return parseCheck(result, res);
    },

    async send(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('send params must be an object.');
      }
      const dispatch = requireIdentifier(params.dispatch, 'dispatch');
      const subject = requireSubject(params.subject);
      const bodyFile = requireNonEmptyString(params.bodyFile, 'bodyFile');

      const args = [
        'orchestration',
        'send',
        '--subject',
        subject,
        '--to',
        `dispatch:${dispatch}`,
        '--body-file',
        bodyFile,
        '--environment',
        'local',
        '--json',
      ];

      const res = await exec(args, defaultTimeoutMs ?? DEFAULT_WORKER_LAUNCH_TIMEOUT_MS);
      const result = parseJsonResult(res, 'send');
      return parseSend(result, res);
    },

    async workerShow(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('workerShow params must be an object.');
      }
      const dispatch = requireIdentifier(params.dispatch, 'dispatch');

      const res = await exec([
        'orchestration',
        'worker-show',
        '--environment',
        'local',
        '--dispatch',
        dispatch,
        ...(params.full === true ? ['--full'] : []),
        '--json',
      ]);
      const result = parseJsonResult(res, 'worker-show');
      return parseWorkerShow(result, res, dispatch);
    },

    async workerRelease(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('workerRelease params must be an object.');
      }
      const dispatch = requireIdentifier(params.dispatch, 'dispatch');

      const res = await exec([
        'orchestration',
        'worker-release',
        '--environment',
        'local',
        '--dispatch',
        dispatch,
        '--json',
      ]);
      const result = parseJsonResult(res, 'worker-release');
      return parseWorkerRelease(result, res);
    },

    async runCreate(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('runCreate params must be an object.');
      }
      const objective = requireNonEmptyString(params.objective, 'objective');

      const res = await exec([
        'orchestration',
        'run-create',
        '--environment',
        'local',
        '--objective',
        objective,
        '--json',
      ]);
      const result = parseJsonResult(res, 'run-create');
      return parseRunCreate(result, res);
    },

    async runCurrent() {
      const res = await exec([
        'orchestration',
        'run-current',
        '--environment',
        'local',
        '--json',
      ]);
      const result = parseJsonResult(res, 'run-current');
      return parseRunCurrent(result, res);
    },

    async terminalCreate(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('terminalCreate params must be an object.');
      }
      const worktree = requireNonEmptyString(params.worktree, 'worktree');
      const title = requireNonEmptyString(params.title, 'title');
      const command = requireNonEmptyString(params.command, 'command');
      let shell = null;
      if (params.shell !== undefined && params.shell !== null) {
        shell = requireNonEmptyString(params.shell, 'shell');
      }

      const args = [
        'terminal',
        'create',
        '--environment',
        'local',
        '--worktree',
        worktree,
        '--title',
        title,
        '--command',
        command,
      ];
      if (shell !== null) {
        args.push('--shell', shell);
      }
      args.push('--json');

      const res = await exec(args);
      const result = parseJsonResult(res, 'terminal create');
      return parseTerminalCreate(result, res);
    },

    async terminalRename(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('terminalRename params must be an object.');
      }
      const terminal = requireIdentifier(params.terminal, 'terminal');
      const title = requireNonEmptyString(params.title, 'title');
      const timeoutMs = validateOptionalTimeout(params.timeoutMs, 'timeoutMs') ?? DEFAULT_TERMINAL_RENAME_TIMEOUT_MS;
      const res = await exec([
        'terminal',
        'rename',
        '--environment',
        'local',
        '--terminal',
        terminal,
        '--title',
        title,
        '--json',
      ], timeoutMs);
      const result = parseJsonResult(res, 'terminal rename');
      return { ...result };
    },

    async compact(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('compact params must be an object.');
      }
      const terminal = requireIdentifier(params.terminal, 'terminal');
      const timeoutMs = validateOptionalTimeout(params.timeoutMs, 'timeoutMs') ?? 1000;
      const waitSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
      const res = await exec([
        'terminal',
        'send',
        '--environment',
        'local',
        '--terminal',
        terminal,
        '--text',
        '/compact',
        '--enter',
        '--wait-submit',
        String(waitSeconds),
        '--json',
      ], timeoutMs);
      const result = parseJsonResult(res, 'terminal send compact');
      return { ...result };
    },

    async workerStop(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('workerStop params must be an object.');
      }
      const dispatch = requireIdentifier(params.dispatch, 'dispatch');

      const res = await exec([
        'orchestration',
        'worker-stop',
        '--environment',
        'local',
        '--dispatch',
        dispatch,
        '--json',
      ]);
      const result = parseJsonResult(res, 'worker-stop');
      return parseWorkerStop(result, res, dispatch);
    },

    async terminalClose(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('terminalClose params must be an object.');
      }
      const terminal = requireIdentifier(params.terminal, 'terminal');

      const res = await exec([
        'terminal',
        'close',
        '--environment',
        'local',
        '--terminal',
        terminal,
        '--tab',
        '--json',
      ]);
      parseJsonResult(res, 'terminal close');
    },

    async terminalSwitch(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('terminalSwitch params must be an object.');
      }
      const terminal = requireIdentifier(params.terminal, 'terminal');

      const res = await exec([
        'terminal',
        'switch',
        '--environment',
        'local',
        '--terminal',
        terminal,
        '--json',
      ]);
      const result = parseJsonResult(res, 'terminal switch');
      return { ...result };
    },

    async terminalShow(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('terminalShow params must be an object.');
      }
      const terminal = requireIdentifier(params.terminal, 'terminal');

      const res = await exec([
        'terminal',
        'show',
        '--environment',
        'local',
        '--terminal',
        terminal,
        '--json',
      ]);
      const result = parseJsonResult(res, 'terminal show');
      return { ...result };
    },

    async workerRead(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('workerRead params must be an object.');
      }
      const dispatchId = requireIdentifier(params.dispatchId, 'dispatchId');
      const maxBytes = validateOptionalPositiveInt(params.maxBytes, 'maxBytes');

      const res = await exec([
        'orchestration',
        'worker-read',
        '--environment',
        'local',
        '--dispatch',
        dispatchId,
        '--json',
      ]);
      const result = parseJsonResult(res, 'worker-read');
      return parseWorkerRead(result, res, maxBytes);
    },

    async workerKeepOpen(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('workerKeepOpen params must be an object.');
      }
      const dispatchId = requireIdentifier(params.dispatchId, 'dispatchId');

      const res = await exec([
        'orchestration',
        'worker-keep-open',
        '--environment',
        'local',
        '--dispatch',
        dispatchId,
        '--json',
      ]);
      const result = parseJsonResult(res, 'worker-keep-open');
      return { ...result };
    },

    async runUse(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('runUse params must be an object.');
      }
      const runId = requireIdentifier(params.runId, 'runId');

      const res = await exec([
        'orchestration',
        'run-use',
        '--environment',
        'local',
        '--id',
        runId,
        '--json',
      ]);
      const result = parseJsonResult(res, 'run-use');
      return parseRunUse(result, res);
    },

    async reply(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('reply params must be an object.');
      }
      const messageId = requireIdentifier(params.messageId, 'messageId');
      const text = requireNonEmptyString(params.text, 'text');
      const run = validateOptionalIdentifier(params.run, 'run');

      const bodyFile = writeTempBodyFile(text);
      try {
        const args = [
          'orchestration',
          'reply',
          '--environment',
          'local',
          '--id',
          messageId,
          '--body-file',
          bodyFile,
        ];
        if (run !== null) {
          args.push('--run', run);
        }
        args.push('--json');
        const res = await exec(args);
        const result = parseJsonResult(res, 'reply');
        return { ...result };
      } finally {
        removeTempBodyFileQuietly(bodyFile);
      }
    },

    async inbox(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('inbox params must be an object.');
      }
      const run = validateOptionalIdentifier(params.run, 'run');
      const terminal = validateOptionalIdentifier(params.terminal, 'terminal');
      const limit = validateOptionalPositiveInt(params.limit, 'limit');

      const args = ['orchestration', 'inbox', '--environment', 'local'];
      if (run !== null) {
        args.push('--run', run);
      }
      if (terminal !== null) {
        args.push('--terminal', terminal);
      }
      if (limit !== undefined) {
        args.push('--limit', String(limit));
      }
      args.push('--full', '--json');
      const res = await exec(args);
      const result = parseJsonResult(res, 'inbox');
      return parseInbox(result, res);
    },

    async dispatchShow(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('dispatchShow params must be an object.');
      }
      const taskId = requireIdentifier(params.taskId, 'taskId');

      const res = await exec([
        'orchestration',
        'dispatch-show',
        '--environment',
        'local',
        '--task',
        taskId,
        '--json',
      ]);
      const result = parseJsonResult(res, 'dispatch-show');
      return parseDispatchShow(result, res);
    },

    async workerList(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('workerList params must be an object.');
      }
      const run = validateOptionalIdentifier(params.run, 'run');
      const workers = [];
      const seenCursors = new Set();
      let cursor = null;

      while (true) {
        const args = ['orchestration', 'worker-list', '--environment', 'local'];
        if (run !== null) {
          args.push('--run', run);
        }
        if (cursor !== null) {
          args.push('--cursor', cursor);
        }
        args.push('--json');
        const res = await exec(args);
        const result = parseJsonResult(res, 'worker-list');
        const page = parseWorkerListPage(result, res);
        workers.push(...page.workers);
        if (page.nextCursor === null || seenCursors.has(page.nextCursor)) {
          break;
        }
        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
      }

      return workers;
    },
  };
}
