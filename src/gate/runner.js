import { spawn } from 'node:child_process';

const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_KILL_TIMEOUT_MS = 5000;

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

function safeDirectKill(child) {
  try {
    child.kill();
  } catch {}
}

function killProcessTree(
  child,
  {
    platform = process.platform,
    spawnImpl = spawn,
    processKill = (pid, signal) => process.kill(pid, signal),
    killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
  } = {},
) {
  if (!child || typeof child.pid !== 'number') {
    return Promise.resolve();
  }
  if (platform === 'win32') {
    return new Promise((resolve) => {
      let settled = false;
      let killTimer = null;
      let killer = null;

      const done = (fallbackDirectKill, forceStopKiller) => {
        if (settled) {
          return;
        }
        settled = true;
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (fallbackDirectKill) {
          safeDirectKill(child);
        }
        if (forceStopKiller && killer) {
          try {
            killer.kill?.();
          } catch {}
          try {
            killer.unref?.();
          } catch {}
        }
        resolve();
      };

      try {
        killer = spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch {
        done(true, false);
        return;
      }

      if (!killer || typeof killer.once !== 'function') {
        done(true, false);
        return;
      }

      killTimer = setTimeout(() => done(true, true), killTimeoutMs);
      killer.once('error', () => done(true, false));
      killer.once('close', (code, signal) => {
        done(code !== 0 || signal !== null, false);
      });
    });
  }

  try {
    processKill(-child.pid, 'SIGTERM');
  } catch {
    safeDirectKill(child);
  }
  return Promise.resolve();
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

  const platform = options.platform ?? process.platform;
  let command;
  try {
    command = resolveGateCommand(gate.command, platform);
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
  const killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
  if (!Number.isSafeInteger(killTimeoutMs) || killTimeoutMs < 1) {
    return Promise.reject(new TypeError('options.killTimeoutMs must be a positive integer.'));
  }
  const spawnImpl = options.spawn ?? spawn;
  const processKill = options.processKill ?? ((pid, signal) => process.kill(pid, signal));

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
      child = spawnImpl(command, {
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
        if (settled) {
          return;
        }
        timedOut = true;
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {}
        killProcessTree(child, {
          platform,
          spawnImpl,
          processKill,
          killTimeoutMs,
        }).finally(() => {
          const error = new Error(`Gate command timed out after ${timeoutMs}ms.`);
          error.code = 'ETIMEDOUT';
          finish({ exitCode: null, error });
        });
      }, timeoutMs);
    }

    child.stdout?.on('data', (chunk) => appendOutput(stdoutState, chunk, maxOutputBytes));
    child.stdout?.on('error', () => {});
    child.stderr?.on('data', (chunk) => appendOutput(stderrState, chunk, maxOutputBytes));
    child.stderr?.on('error', () => {});
    child.once('error', (error) => {
      if (!timedOut) {
        finish({ exitCode: null, error });
      }
    });
    child.once('close', (exitCode) => {
      if (!timedOut) {
        finish({ exitCode });
      }
    });
  });
}
