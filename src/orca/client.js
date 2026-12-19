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

const VALID_WORKTREES = new Set(['current', 'new-child']);
const VALID_RELEASE_STATES = new Set(['released', 'retained']);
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
const WORKER_RELEASE_STRING_FIELDS = ['dispatchId', 'state', 'processAction', 'archive'];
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
const CHECK_MESSAGE_OPTIONAL_STRING_FIELDS = ['from', 'subject', 'body', 'followUp'];
const CHECK_PROCESS_TIMEOUT_GRACE_MS = 15000;

export class OrcaError extends Error {
  constructor({ code, message, exitCode = null, stderr = '', orcaCode = null, result, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'OrcaError';
    this.code = code;
    this.exitCode = exitCode;
    this.stderr = typeof stderr === 'string' ? stderr : '';
    this.orcaCode = orcaCode ?? null;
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

function parseCheck(result, runResult) {
  if (!Array.isArray(result.messages)) {
    throw invalidOutput(
      'Orca returned unexpected shape for check: result.messages must be an array.',
      runResult,
    );
  }
  return result.messages.map((message) => {
    if (!isValidCheckMessage(message)) {
      return { malformed: true, raw: message };
    }
    return { ...message };
  });
}

function parseSend(result, runResult) {
  assertNonEmptyStringFields(result, SEND_REQUIRED_FIELDS, 'send', runResult, result);
  return { ...result };
}

function parseWorkerShow(result, runResult) {
  assertNonEmptyStringFields(result, WORKER_SHOW_REQUIRED_FIELDS, 'worker-show', runResult);
  for (const field of WORKER_SHOW_OPTIONAL_FIELDS) {
    if (result[field] !== undefined && typeof result[field] !== 'string') {
      throw invalidOutput(
        `Orca returned unexpected shape for worker-show: "${field}" must be a string.`,
        runResult,
      );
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

function parseWorkerStop(result, runResult) {
  assertNonEmptyStringFields(
    result,
    WORKER_STOP_STRING_FIELDS,
    'worker-stop',
    runResult,
    result,
  );
  return {
    dispatchId: result.dispatchId,
    state: result.state,
    processAction: result.processAction,
  };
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
  if (result.reason !== undefined && !isNonEmptyString(result.reason)) {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-release: reason must be a non-empty string.',
      runResult,
      result,
    );
  }
  return { ...result };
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

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return text;
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

function parseWorkerRead(result, runResult, maxBytes) {
  let text = null;
  if (typeof result.text === 'string') {
    text = result.text;
  } else if (typeof result.output === 'string') {
    text = result.output;
  } else if (Array.isArray(result.lines)) {
    text = result.lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n');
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
    text = truncateUtf8(text, maxBytes);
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

function parseInbox(result, runResult) {
  if (!Array.isArray(result.messages)) {
    throw invalidOutput(
      'Orca returned unexpected shape for inbox: result.messages must be an array.',
      runResult,
      result,
    );
  }
  return result.messages.map((message) => (isPlainObject(message) ? { ...message } : { malformed: true, raw: message }));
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
    const effectiveTimeout = timeoutOverride !== undefined ? timeoutOverride : defaultTimeoutMs;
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
      const specFile = requireNonEmptyString(params.specFile, 'specFile');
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
        '--spec-file',
        specFile,
      ];
      if (name !== null) {
        args.push('--name', name);
      }
      if (run !== null) {
        args.push('--run', run);
      }
      if (retryOf !== null) {
        args.push('--retry-of', retryOf);
      }
      if (params.keepOpen === true) {
        args.push('--keep-open');
      }
      args.push('--json');

      const res = await exec(args);
      const result = parseJsonResult(res, 'worker-start');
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
        timeoutMs !== undefined ? timeoutMs + CHECK_PROCESS_TIMEOUT_GRACE_MS : undefined;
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

      const res = await exec(args);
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
        '--json',
      ]);
      const result = parseJsonResult(res, 'worker-show');
      return parseWorkerShow(result, res);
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
      return parseWorkerStop(result, res);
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
      return { ...result };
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
