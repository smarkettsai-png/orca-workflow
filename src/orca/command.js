import { spawn } from 'node:child_process';
import { EXIT_INPUT_ERROR } from '../cli/output.js';

function createInputError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.exitCode = EXIT_INPUT_ERROR;
  return error;
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function resolveOrcaArgv(env = process.env) {
  if (nonEmpty(env?.ORCA_WORKFLOW_ORCA_ARGV)) {
    let parsed;
    try {
      parsed = JSON.parse(env.ORCA_WORKFLOW_ORCA_ARGV);
    } catch (cause) {
      throw createInputError(
        'INVALID_ORCA_ARGV',
        `ORCA_WORKFLOW_ORCA_ARGV must be valid JSON array of strings: ${cause.message}`,
      );
    }

    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      !parsed.every((item) => typeof item === 'string') ||
      parsed[0].trim().length === 0
    ) {
      throw createInputError(
        'INVALID_ORCA_ARGV',
        'ORCA_WORKFLOW_ORCA_ARGV must be a non-empty JSON array of strings with a non-empty executable.',
      );
    }

    return [...parsed];
  }

  if (nonEmpty(env?.ORCA_CLI_COMMAND)) {
    return [env.ORCA_CLI_COMMAND];
  }

  return ['orca'];
}

function parseJsonOrNull(stdout) {
  if (stdout.trim().length === 0) {
    return null;
  }
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

export function runOrca(argvPrefix, args = [], options = {}) {
  if (
    !Array.isArray(argvPrefix) ||
    argvPrefix.length === 0 ||
    !argvPrefix.every((item) => typeof item === 'string') ||
    argvPrefix[0].trim().length === 0
  ) {
    return Promise.reject(
      createInputError(
        'INVALID_ORCA_ARGV',
        'argvPrefix must be a non-empty array of strings.',
      ),
    );
  }

  if (!Array.isArray(args) || !args.every((item) => typeof item === 'string')) {
    return Promise.reject(
      createInputError('INVALID_ORCA_ARGS', 'args must be an array of strings.'),
    );
  }

  const [command, ...prefixRest] = argvPrefix;
  const fullArgs = [...prefixRest, ...args];
  const { cwd, env, timeoutMs } = options;

  return new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timer = null;
    let timedOut = false;

    function finish(result) {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      resolve({
        exitCode: result.exitCode,
        stdout,
        stderr: result.stderrOverride ?? stderr,
        json: result.error ? null : parseJsonOrNull(stdout),
        ...(result.error ? { error: result.error } : {}),
        ...(timedOut ? { timedOut: true } : {}),
      });
    }

    let child;
    try {
      child = spawn(command, fullArgs, {
        cwd,
        env: env ?? process.env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({
        exitCode: null,
        error,
        stderrOverride: error.message,
      });
      return;
    }

    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill();
        const timeoutError = new Error(
          `Orca command timed out after ${timeoutMs}ms.`,
        );
        timeoutError.code = 'ETIMEDOUT';
        finish({
          exitCode: null,
          error: timeoutError,
        });
      }, timeoutMs);
    }

    child.stdout.on('data', (chunk) => {
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk);
    });

    child.once('error', (error) => {
      finish({
        exitCode: null,
        error,
        stderrOverride: Buffer.concat(stderrChunks).toString('utf8') || error.message,
      });
    });

    child.once('close', (code) => {
      finish({
        exitCode: code,
      });
    });
  });
}
