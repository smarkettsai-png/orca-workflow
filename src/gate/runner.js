import { spawn } from 'node:child_process';

const MAX_OUTPUT_BYTES = 64 * 1024;

export function resolveGateCommand(command, platform = process.platform) {
  if (isNonEmptyString(command)) {
    return command;
  }
  if (command && typeof command === 'object' && !Array.isArray(command)) {
    const key = platform === 'win32' ? 'windows' : 'unix';
    const platformCommand = Object.hasOwn(command, key) ? command[key] : undefined;
    if (isNonEmptyString(platformCommand)) {
      return platformCommand;
    }
    const error = new TypeError(`gate.command has no command for ${key}.`);
    error.code = 'GATE_PLATFORM_UNSUPPORTED';
    throw error;
  }
  throw new TypeError('gate.command must be a non-empty string or platform command object.');
}

function killProcessTree(child) {
  if (!child || typeof child.pid !== 'number') {
    return;
  }
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('error', () => {
        try {
          child.kill();
        } catch {
          // Process may have already exited.
        }
      });
      killer.unref();
      return;
    } catch {
      // Fall back to direct kill below.
    }
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
      return;
    } catch {
      // Fall back to direct kill below.
    }
  }
  try {
    child.kill();
  } catch {
    // Process may have already exited.
  }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function finishResult(result, command, stdout, stderr, timedOut, stdoutTruncated, stderrTruncated) {
  const exitCode = result.exitCode ?? null;
  return {
    passed: !timedOut && exitCode === 0,
    command,
    exitCode,
    stdout,
    stderr,
    ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
    ...(stderrTruncated ? { stderrTruncated: true } : {}),
    ...(timedOut ? { timedOut: true } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}

function appendOutput(state, chunk, maxBytes) {
  if (state.bytes >= maxBytes) {
    state.truncated = true;
    return;
  }
  const remaining = maxBytes - state.bytes;
  if (chunk.length > remaining) {
    state.chunks.push(chunk.subarray(0, remaining));
    state.bytes += remaining;
    state.truncated = true;
    return;
  }
  state.chunks.push(chunk);
  state.bytes += chunk.length;
}

export function runGate(gate, workspace, options = {}) {
  if (!gate || typeof gate !== 'object' || Array.isArray(gate)) {
    return Promise.reject(new TypeError('gate must be an object.'));
  }
  if (!isNonEmptyString(gate.command) &&
      !(gate.command && typeof gate.command === 'object' && !Array.isArray(gate.command))) {
    return Promise.reject(new TypeError('gate.command must be a non-empty string or platform command object.'));
  }
  if (!isNonEmptyString(workspace)) {
    return Promise.reject(new TypeError('workspace must be a non-empty string.'));
  }

  let command;
  try {
    command = resolveGateCommand(gate.command, options.platform ?? process.platform);
  } catch (error) {
    return Promise.reject(error);
  }

  const timeoutMs = gate.timeoutMs ?? options.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) {
    return Promise.reject(new TypeError('gate.timeoutMs must be a positive integer.'));
  }
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
    return Promise.reject(new TypeError('options.maxOutputBytes must be a positive integer.'));
  }

  return new Promise((resolve) => {
    const stdoutState = { chunks: [], bytes: 0, truncated: false };
    const stderrState = { chunks: [], bytes: 0, truncated: false };
    let settled = false;
    let timer = null;
    let timedOut = false;

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      resolve(
        finishResult(
          result,
          command,
          Buffer.concat(stdoutState.chunks).toString('utf8'),
          Buffer.concat(stderrState.chunks).toString('utf8'),
          timedOut,
          stdoutState.truncated,
          stderrState.truncated,
        ),
      );
    };

    let child;
    try {
      child = spawn(command, {
        cwd: workspace,
        env: options.env ?? process.env,
        shell: true,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ exitCode: null, error });
      return;
    }

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
        const error = new Error(`Gate command timed out after ${timeoutMs}ms.`);
        error.code = 'ETIMEDOUT';
        finish({ exitCode: null, error });
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, timeoutMs);
    }

    child.stdout.on('data', (chunk) => appendOutput(stdoutState, chunk, maxOutputBytes));
    child.stderr.on('data', (chunk) => appendOutput(stderrState, chunk, maxOutputBytes));
    child.once('error', (error) => finish({ exitCode: null, error }));
    child.once('close', (exitCode) => finish({ exitCode }));
  });
}
