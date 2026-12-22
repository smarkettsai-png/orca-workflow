import { spawn } from 'node:child_process';

const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 90 * 60 * 1000;
const DEFAULT_KILL_TIMEOUT_MS = 5000;
const GROUP_PROBE_INTERVAL_MS = 20;
const GROUP_KILL_GRACE_MS = 250;
const EXIT_CLOSE_GRACE_MS = 250;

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

async function waitForProcessGroupEnd(groupPid, processKill, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    try {
      processKill(groupPid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') {
        return true;
      }
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, GROUP_PROBE_INTERVAL_MS)));
  }
}

async function killProcessTree(
  child,
  {
    platform = process.platform,
    spawnImpl = spawn,
    processKill = (pid, signal) => process.kill(pid, signal),
    killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
  } = {},
) {
  if (!child || typeof child.pid !== 'number') {
    return false;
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
        resolve(!fallbackDirectKill);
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

  const groupPid = -child.pid;
  try {
    processKill(groupPid, 'SIGTERM');
  } catch (error) {
    if (error.code === 'ESRCH') {
      return true;
    }
    safeDirectKill(child);
  }
  if (await waitForProcessGroupEnd(groupPid, processKill, killTimeoutMs)) {
    return true;
  }

  try {
    processKill(groupPid, 'SIGKILL');
  } catch (error) {
    if (error.code === 'ESRCH') {
      return true;
    }
  }
  return waitForProcessGroupEnd(groupPid, processKill, GROUP_KILL_GRACE_MS);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function finishResult(result, command, stdout, stderr, timedOut, aborted, stdoutTruncated, stderrTruncated) {
  const exitCode = result.exitCode ?? null;
  return {
    passed: !timedOut && !aborted && exitCode === 0,
    command,
    exitCode,
    stdout,
    stderr,
    ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
    ...(stderrTruncated ? { stderrTruncated: true } : {}),
    ...(timedOut ? { timedOut: true } : {}),
    ...(aborted ? { aborted: true } : {}),
    ...(result.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}

function createAbortError() {
  const error = new Error('Gate command aborted.');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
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

  const timeoutMs = gate.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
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
  const signal = options.signal;

  return new Promise((resolve) => {
    const stdoutState = { chunks: [], bytes: 0, truncated: false };
    const stderrState = { chunks: [], bytes: 0, truncated: false };
    let settled = false;
    let timer = null;
    let closeGraceTimer = null;
    let abortListener = null;
    let exited = false;
    let exitedCode = null;
    let timedOut = false;
    let aborted = false;

    const removeAbortListener = () => {
      if (signal && abortListener !== null) {
        signal.removeEventListener('abort', abortListener);
        abortListener = null;
      }
    };

    const clearTimers = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (closeGraceTimer !== null) {
        clearTimeout(closeGraceTimer);
        closeGraceTimer = null;
      }
      removeAbortListener();
    };

    const destroyPipes = () => {
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {}
    };

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      resolve(
        finishResult(
          result,
          command,
          Buffer.concat(stdoutState.chunks).toString('utf8'),
          Buffer.concat(stderrState.chunks).toString('utf8'),
          timedOut,
          aborted,
          stdoutState.truncated,
          stderrState.truncated,
        ),
      );
    };

    if (signal?.aborted) {
      aborted = true;
      finish({ exitCode: null, error: createAbortError() });
      return;
    }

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

    const onAbort = () => {
      if (settled || exited || timedOut || aborted) {
        return;
      }
      aborted = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      removeAbortListener();
      destroyPipes();
      killProcessTree(child, {
        platform,
        spawnImpl,
        processKill,
        killTimeoutMs,
      }).then((treeEnded) => {
        finish({ exitCode: null, error: createAbortError(), terminationUnconfirmed: !treeEnded });
      });
    };

    timer = setTimeout(() => {
      if (settled || exited || aborted) {
        return;
      }
      timedOut = true;
      removeAbortListener();
      destroyPipes();
      killProcessTree(child, {
        platform,
        spawnImpl,
        processKill,
        killTimeoutMs,
      }).then((treeEnded) => {
        const error = new Error(`Gate command timed out after ${timeoutMs}ms.`);
        error.code = 'ETIMEDOUT';
        finish({ exitCode: null, error, terminationUnconfirmed: !treeEnded });
      });
    }, timeoutMs);

    if (signal) {
      abortListener = onAbort;
      signal.addEventListener('abort', abortListener, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    }

    child.stdout?.on('data', (chunk) => appendOutput(stdoutState, chunk, maxOutputBytes));
    child.stdout?.on('error', () => {});
    child.stderr?.on('data', (chunk) => appendOutput(stderrState, chunk, maxOutputBytes));
    child.stderr?.on('error', () => {});
    child.once('error', (error) => {
      if (!timedOut && !aborted) {
        finish({ exitCode: null, error });
      }
    });
    child.once('exit', (exitCode) => {
      if (settled || timedOut || aborted) {
        return;
      }
      exited = true;
      exitedCode = exitCode ?? null;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      removeAbortListener();
      closeGraceTimer = setTimeout(() => {
        destroyPipes();
        finish({ exitCode: exitedCode });
      }, EXIT_CLOSE_GRACE_MS);
    });
    child.once('close', (exitCode) => {
      if (!timedOut && !aborted) {
        finish({ exitCode: exited ? exitedCode : exitCode });
      }
    });
  });
}
