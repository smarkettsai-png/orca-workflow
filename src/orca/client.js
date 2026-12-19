import { resolveOrcaArgv, runOrca } from './command.js';

/**
 * Error codes produced by {@link OrcaError}.
 */
export const ORCA_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'ORCA_INVALID_ARGUMENT',
  UNAVAILABLE: 'ORCA_UNAVAILABLE',
  TIMEOUT: 'ORCA_TIMEOUT',
  COMMAND_FAILED: 'ORCA_COMMAND_FAILED',
  INVALID_OUTPUT: 'ORCA_INVALID_OUTPUT',
});

const VALID_WORKTREES = new Set(['current', 'new-child']);
const VALID_RELEASE_STATES = new Set(['released', 'retained']);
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
const SEND_STRING_FIELDS = [
  'delivery',
  'dispatchId',
  'taskId',
  'runId',
  'state',
  'terminal',
  'workspace',
];
const WORKER_RELEASE_STRING_FIELDS = ['dispatchId', 'state', 'processAction', 'archive'];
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
const CHECK_PROCESS_TIMEOUT_GRACE_MS = 15000;

/**
 * Structured error thrown by Orca client methods on validation, spawn, timeout,
 * error-envelope, or invalid-output failures.
 */
export class OrcaError extends Error {
  /**
   * @param {object} details
   * @param {string} details.code Client error code from ORCA_ERROR_CODES.
   * @param {string} details.message Human-readable error description.
   * @param {number|null} [details.exitCode=null] Child exit code when available.
   * @param {string} [details.stderr=''] Captured stderr text.
   * @param {string|null} [details.orcaCode=null] Orca error envelope code when returned.
   * @param {unknown} [details.cause] Underlying error cause when available.
   */
  constructor({ code, message, exitCode = null, stderr = '', orcaCode = null, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'OrcaError';
    this.code = code;
    this.exitCode = exitCode;
    this.stderr = typeof stderr === 'string' ? stderr : '';
    this.orcaCode = orcaCode ?? null;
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

function invalidOutput(message, runResult) {
  return new OrcaError({
    code: ORCA_ERROR_CODES.INVALID_OUTPUT,
    message,
    exitCode: runResult.exitCode,
    stderr: runResult.stderr,
    orcaCode: null,
  });
}

function requireNonEmptyString(value, fieldName) {
  if (!isNonEmptyString(value)) {
    throw invalidArg(`${fieldName} must be a non-empty string.`);
  }
  return value;
}

function validateOptionalString(value, fieldName) {
  if (value === undefined || value === null) {
    return null;
  }
  return requireNonEmptyString(value, fieldName);
}

function validateOptionalTimeout(value, fieldName) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw invalidArg(`${fieldName} must be a positive finite number.`);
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

function assertNonEmptyStringFields(obj, fields, label, runResult) {
  for (const field of fields) {
    if (!isNonEmptyString(obj[field])) {
      throw invalidOutput(
        `Orca returned unexpected shape for ${label}: missing string field "${field}".`,
        runResult,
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
  assertNonEmptyStringFields(result, WORKER_START_STRING_FIELDS, 'worker-start', runResult);
  if (typeof result.keptOpen !== 'boolean') {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-start: keptOpen must be a boolean.',
      runResult,
    );
  }
  if (result.next !== undefined && typeof result.next !== 'string') {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-start: next must be a string.',
      runResult,
    );
  }
  return { ...result };
}

function parseCheck(result, runResult) {
  if (!Array.isArray(result.messages)) {
    throw invalidOutput(
      'Orca returned unexpected shape for check: result.messages must be an array.',
      runResult,
    );
  }
  return result.messages.map((message, index) => {
    if (
      !isPlainObject(message) ||
      !isNonEmptyString(message.id) ||
      !isNonEmptyString(message.type) ||
      !isNonEmptyString(message.from) ||
      typeof message.subject !== 'string' ||
      typeof message.body !== 'string'
    ) {
      throw invalidOutput(
        `Orca returned unexpected shape for check: invalid message entry at index ${index}.`,
        runResult,
      );
    }
    if (message.followUp !== undefined && message.followUp !== null && typeof message.followUp !== 'string') {
      throw invalidOutput(
        `Orca returned unexpected shape for check: invalid followUp at index ${index}.`,
        runResult,
      );
    }
    if (message.payload !== undefined && message.payload !== null && !isPlainObject(message.payload)) {
      throw invalidOutput(
        `Orca returned unexpected shape for check: invalid payload at index ${index}.`,
        runResult,
      );
    }
    return { ...message };
  });
}

function parseSend(result, runResult) {
  assertNonEmptyStringFields(result, SEND_STRING_FIELDS, 'send', runResult);
  if (result.delivery === 'follow_up' && !isNonEmptyString(result.followUpOf)) {
    throw invalidOutput(
      'Orca returned unexpected shape for send: missing string field "followUpOf".',
      runResult,
    );
  }
  if (result.followUpOf !== undefined && !isNonEmptyString(result.followUpOf)) {
    throw invalidOutput(
      'Orca returned unexpected shape for send: followUpOf must be a non-empty string.',
      runResult,
    );
  }
  if (result.next !== undefined && typeof result.next !== 'string') {
    throw invalidOutput(
      'Orca returned unexpected shape for send: next must be a string.',
      runResult,
    );
  }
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

function parseWorkerRelease(result, runResult) {
  assertNonEmptyStringFields(result, WORKER_RELEASE_STRING_FIELDS, 'worker-release', runResult);
  if (!VALID_RELEASE_STATES.has(result.state)) {
    throw invalidOutput(
      `Orca returned unexpected shape for worker-release: invalid state "${result.state}".`,
      runResult,
    );
  }
  if (result.state === 'retained' && !isNonEmptyString(result.reason)) {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-release: retained result requires string "reason".',
      runResult,
    );
  }
  if (result.reason !== undefined && !isNonEmptyString(result.reason)) {
    throw invalidOutput(
      'Orca returned unexpected shape for worker-release: reason must be a non-empty string.',
      runResult,
    );
  }
  return { ...result };
}

/**
 * Create a client wrapping verified public Orca CLI commands.
 *
 * Unverified commands (stop, takeover, history, focus, run-create) are
 * intentionally omitted.
 *
 * @param {object} [options]
 * @param {string[]} [options.argv] Orca executable argv prefix; defaults to resolveOrcaArgv(env).
 * @param {string} [options.cwd] Working directory passed to child processes.
 * @param {NodeJS.ProcessEnv} [options.env] Environment passed to child processes.
 * @param {number} [options.timeoutMs] Default timeout in milliseconds for each CLI call.
 */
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
    /**
     * Read the Orca CLI version string from `orca --version`.
     * @returns {Promise<string>}
     */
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

    /**
     * List installed agents for the current local worktree.
     * @returns {Promise<Array<{ id: string, name: string, default: boolean }>>}
     */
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

    /**
     * Start a worker using a specification file (never inline text).
     * @param {object} params
     * @param {string} params.agent Agent ID (e.g. "antigravity").
     * @param {string} params.specFile Path to the task specification file.
     * @param {'current'|'new-child'} params.worktree Target worktree mode.
     * @param {string} [params.name] Worktree name (required when worktree is "new-child").
     * @param {string} [params.run] Target run ID.
     * @param {boolean} [params.keepOpen] Whether to keep the worker terminal open.
     * @returns {Promise<object>} Parsed worker-start receipt.
     */
    async workerStart(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('workerStart params must be an object.');
      }
      const agent = requireNonEmptyString(params.agent, 'agent');
      const specFile = requireNonEmptyString(params.specFile, 'specFile');
      const worktree = params.worktree;
      if (!VALID_WORKTREES.has(worktree)) {
        throw invalidArg('worktree must be "current" or "new-child".');
      }
      const name = validateOptionalString(params.name, 'name');
      if (worktree === 'new-child' && name === null) {
        throw invalidArg('name is required when worktree is "new-child".');
      }
      const run = validateOptionalString(params.run, 'run');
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
      if (params.keepOpen === true) {
        args.push('--keep-open');
      }
      args.push('--json');

      const res = await exec(args);
      const result = parseJsonResult(res, 'worker-start');
      return parseWorkerStart(result, res);
    },

    /**
     * Check orchestration messages for the specified run and/or terminal.
     * @param {object} params
     * @param {string} [params.run] Run ID.
     * @param {string} [params.terminal] Terminal ID.
     * @param {boolean} [params.wait] Wait for incoming messages (--wait).
     * @param {string|string[]} [params.types] Optional wake-up message type filter.
     * @param {number} [params.timeoutMs] Orca --timeout-ms wait limit; runOrca gets timeoutMs + 15000ms.
     * @returns {Promise<Array<object>>} Parsed messages array.
     */
    async check(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('check params must be an object.');
      }
      const run = validateOptionalString(params.run, 'run');
      const terminal = validateOptionalString(params.terminal, 'terminal');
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

    /**
     * Send a message to a dispatch using a body file (never inline text).
     * @param {object} params
     * @param {string} params.dispatch Target dispatch ID.
     * @param {string} params.subject Message subject.
     * @param {string} params.bodyFile Path to the message body file.
     * @returns {Promise<object>} Parsed send receipt.
     */
    async send(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('send params must be an object.');
      }
      const dispatch = requireNonEmptyString(params.dispatch, 'dispatch');
      const subject = requireNonEmptyString(params.subject, 'subject');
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

    /**
     * Inspect a worker dispatch record.
     * @param {object} params
     * @param {string} params.dispatch Target dispatch ID.
     * @returns {Promise<object>} Parsed worker record.
     */
    async workerShow(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('workerShow params must be an object.');
      }
      const dispatch = requireNonEmptyString(params.dispatch, 'dispatch');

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

    /**
     * Release a settled worker dispatch terminal.
     * @param {object} params
     * @param {string} params.dispatch Target dispatch ID.
     * @returns {Promise<object>} Parsed worker-release receipt.
     */
    async workerRelease(params = {}) {
      if (!isPlainObject(params)) {
        throw invalidArg('workerRelease params must be an object.');
      }
      const dispatch = requireNonEmptyString(params.dispatch, 'dispatch');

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
  };
}
