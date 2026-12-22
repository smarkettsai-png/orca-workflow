import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_EXECUTION_FAILURE, EXIT_INPUT_ERROR, EXIT_STATE_CONFLICT } from '../cli/output.js';
import { OrcaError, createOrcaClient } from '../orca/client.js';
import { resolveOrcaArgv } from '../orca/command.js';
import { resolveHome } from '../state/home.js';
import { createStore, isPidAlive } from '../store/index.js';
import { buildCoordinatorCommand } from './command.js';
import { createCoordinatorError } from './errors.js';

const COORDINATOR_SCRIPT_PATH = fileURLToPath(
  new URL('../../bin/orca-workflow-coordinator.js', import.meta.url),
);
const READY_POLL_INTERVAL_MS = 100;
const STOPPED_TERMINAL_STATES = new Set(['closed', 'exited', 'dead']);
const NOT_FOUND_ORCA_CODES = new Set([
  'terminal_not_found',
  'unknown_terminal',
  'no_such_terminal',
]);
const STALE_HANDLE_ORCA_CODE = 'terminal_handle_stale';

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parsePidFromOwner(owner) {
  if (typeof owner !== 'string') {
    return null;
  }
  const match = /^coordinator:(\d+)@/.exec(owner);
  if (!match) {
    return null;
  }
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function checkOwnershipLive(ownership) {
  if (!ownership) {
    return { live: false, reason: 'no ownership record' };
  }
  const pid = typeof ownership.pid === 'number' ? ownership.pid : parsePidFromOwner(ownership.owner);
  if (pid === null) {
    return {
      live: true,
      reason: `ownership held by "${ownership.owner}" without a provably stopped pid`,
    };
  }
  if (isPidAlive(pid)) {
    return {
      live: true,
      reason: `ownership pid ${pid} (${ownership.owner}) is still alive`,
    };
  }
  return {
    live: false,
    reason: `ownership pid ${pid} is not running`,
  };
}

export async function checkTerminalStopped(orca, terminal) {
  if (typeof terminal !== 'string' || terminal.trim().length === 0) {
    return { stopped: true, reason: 'no coordinator terminal recorded' };
  }
  try {
    const info = await orca.terminalShow({ terminal });
    if (!info || typeof info !== 'object') {
      return { stopped: false, reason: `terminal "${terminal}" returned no status` };
    }
    const nested = info.terminal && typeof info.terminal === 'object' ? info.terminal : info;
    const states = [nested.state, nested.status, nested.liveness]
      .filter((value) => value != null)
      .map((value) => typeof value === 'string' ? value.trim().toLowerCase() : '');
    const [state] = states;
    if (
      (nested.handle !== undefined && nested.handle !== terminal) || nested.alive === true ||
      nested.connected === true || nested.writable === true ||
      states.some((value) => ['live', 'alive', 'running', 'active', 'open'].includes(value))
    ) {
      return { stopped: false, reason: `terminal "${terminal}" has conflicting identity or liveness` };
    }
    if (
      nested.handle === terminal && nested.orphaned === true && nested.connected === false &&
      nested.writable === false && nested.exitCause?.kind === 'operator_close'
    ) {
      return { stopped: true, reason: `terminal "${terminal}" was closed by its operator`, operatorClosed: true };
    }
    if (nested.alive === false || STOPPED_TERMINAL_STATES.has(state)) {
      return { stopped: true, reason: `terminal "${terminal}" is ${state || 'not alive'}` };
    }
    return { stopped: false, reason: `terminal "${terminal}" is still active (${state || 'unknown'})` };
  } catch (error) {
    const code = typeof error?.orcaCode === 'string' ? error.orcaCode.trim().toLowerCase() : '';
    if (error instanceof OrcaError && error.code === 'ORCA_COMMAND_FAILED') {
      const reportedHandle = error.orcaData?.terminalHandle;
      if (reportedHandle !== undefined && reportedHandle !== terminal) {
        return { stopped: false, reason: `Orca returned ${code} for another terminal` };
      }
      if (NOT_FOUND_ORCA_CODES.has(code)) {
        return { stopped: true, reason: `terminal "${terminal}" is not found in Orca (${code})` };
      }
      if (code === STALE_HANDLE_ORCA_CODE && reportedHandle === terminal) {
        return {
          stopped: true,
          reason: `terminal "${terminal}" is stale on this local Orca runtime (${code})`,
        };
      }
    }
    return { stopped: false, reason: `could not prove terminal "${terminal}" stopped: ${error.message}` };
  }
}

export async function startTakeoverCoordinator({
  workflowId,
  home,
  env = process.env,
  readyTimeoutMs = 60000,
  awaitControl = false,
} = {}) {
  const resolvedHome = path.resolve(home ?? resolveHome(env));
  const store = createStore(resolvedHome);
  const plan = store.readPlan(workflowId);
  if (!plan) {
    throw createCoordinatorError(
      'WORKFLOW_NOT_FOUND',
      EXIT_INPUT_ERROR,
      `Workflow "${workflowId}" was not found.`,
      { workflowId },
    );
  }
  const source = store.readSource(workflowId);
  const snapshot = store.readSnapshot(workflowId);
  let ownership;
  try {
    ownership = store.readOwnership(workflowId);
  } catch (cause) {
    throw createCoordinatorError(
      'TAKEOVER_REFUSED',
      EXIT_STATE_CONFLICT,
      `Cannot take over workflow "${workflowId}": ${cause.message}`,
      { workflowId },
      cause,
    );
  }

  const ownerCheck = checkOwnershipLive(ownership);
  if (ownerCheck.live) {
    throw createCoordinatorError(
      'TAKEOVER_REFUSED',
      EXIT_STATE_CONFLICT,
      `Refusing takeover for workflow "${workflowId}": ${ownerCheck.reason}.`,
      { workflowId, reason: ownerCheck.reason },
    );
  }

  let orca;
  try {
    const argv = resolveOrcaArgv(env);
    orca = createOrcaClient({ argv, cwd: source?.workspaceRoot, env });
  } catch (cause) {
    throw createCoordinatorError(
      'ORCA_UNAVAILABLE',
      EXIT_EXECUTION_FAILURE,
      `Orca CLI configuration is unavailable: ${cause.message}`,
      { workflowId },
      cause,
    );
  }

  const oldTerminal = snapshot?.coordinatorTerminal ?? ownership?.terminal ?? null;
  for (const terminal of new Set([oldTerminal, ownership?.terminal].filter(Boolean))) {
    const termCheck = await checkTerminalStopped(orca, terminal);
    if (!termCheck.stopped) {
      throw createCoordinatorError(
        'TAKEOVER_REFUSED',
        EXIT_STATE_CONFLICT,
        `Refusing takeover for workflow "${workflowId}": ${termCheck.reason}.`,
        { workflowId, coordinatorTerminal: terminal, reason: termCheck.reason },
      );
    }
  }

  let token;
  try {
    token = store.takeoverOwnership(workflowId, {
      owner: `takeover:${process.pid}`,
      pid: process.pid,
      expectedGeneration: ownership?.generation ?? null,
    });
  } catch (cause) {
    throw createCoordinatorError(
      'TAKEOVER_REFUSED',
      EXIT_STATE_CONFLICT,
      `Refusing takeover for workflow "${workflowId}": ${cause.message}`,
      { workflowId },
      cause,
    );
  }

  const quarantine = store.quarantineEventsTail(workflowId, { ownership: token });
  if (quarantine.quarantined) {
    store.appendEvent(workflowId, {
      type: 'tail_quarantined',
      ...(snapshot?.runId ? { runId: snapshot.runId } : {}),
      payload: {
        file: quarantine.file,
        bytes: quarantine.bytes,
        validEvents: quarantine.validEvents,
      },
    }, { ownership: token });
  }

  store.appendEvent(workflowId, {
    type: 'takeover_initiated',
    ...(snapshot?.runId ? { runId: snapshot.runId } : {}),
    payload: {
      previousOwner: ownership?.owner ?? null,
      previousTerminal: oldTerminal,
      generation: token.generation,
      awaitControl,
    },
  }, { ownership: token });

  const command = buildCoordinatorCommand({
    nodePath: process.execPath,
    scriptPath: COORDINATOR_SCRIPT_PATH,
    workflowId,
    home: resolvedHome,
    platform: process.platform,
    takeover: true,
    generation: token.generation,
    awaitControl,
  });

  let created;
  try {
    const createParams = {
      worktree: `path:${source?.workspaceRoot ?? process.cwd()}`,
      title: typeof plan.title === 'string' && plan.title.trim().length > 0 ? plan.title.trim() : 'Untitled',
      command,
    };
    if (process.platform === 'win32') {
      createParams.shell = 'cmd.exe';
    }
    created = await orca.terminalCreate(createParams);
  } catch (cause) {
    try {
      store.releaseOwnership(workflowId, token);
    } catch (error) {
      process.stderr.write(`Could not release takeover ownership for ${workflowId}: ${error.message}\n`);
    }
    store.appendEvent(workflowId, {
      type: 'takeover_start_failed',
      ...(snapshot?.runId ? { runId: snapshot.runId } : {}),
      payload: { message: cause.message, code: cause.code ?? null },
    });
    throw createCoordinatorError(
      'COORDINATOR_START_FAILED',
      EXIT_EXECUTION_FAILURE,
      `Failed to create takeover coordinator terminal for workflow "${workflowId}": ${cause.message}`,
      { workflowId },
      cause,
    );
  }

  const coordinatorTerminal = created.handle;
  try {
    store.updateOwnershipTerminal(workflowId, token, coordinatorTerminal);
  } catch (error) {
    let current = null;
    if (error?.code === 'OWNERSHIP_MISMATCH') {
      try {
        current = store.readOwnership(workflowId);
      } catch {
        current = null;
      }
    }
    const ownershipWasReplaced =
      current !== null &&
      current.generation !== token.generation &&
      current.terminal === coordinatorTerminal;
    if (!ownershipWasReplaced) {
      process.stderr.write(`Could not record takeover terminal for ${workflowId}: ${error.message}\n`);
    }
  }
  try {
    store.appendEvent(workflowId, {
      type: 'coordinator_terminal_created',
      ...(snapshot?.runId ? { runId: snapshot.runId } : {}),
      payload: { coordinatorTerminal, takeover: true },
    }, { ownership: token });
  } catch (error) {
    if (!['OWNERSHIP_MISMATCH', 'OWNERSHIP_NOT_HELD'].includes(error.code)) throw error;
  }

  async function cleanupFailedTakeover() {
    try {
      await orca.terminalClose({ terminal: coordinatorTerminal });
    } catch (error) {
      process.stderr.write(`Could not close takeover terminal for ${workflowId}: ${error.message}\n`);
    }
    try {
      store.releaseOwnership(workflowId, token);
    } catch (error) {
      process.stderr.write(`Could not release takeover ownership for ${workflowId}: ${error.message}\n`);
    }
  }

  const deadline = Date.now() + Math.max(0, readyTimeoutMs);
  while (true) {
    const currentSnapshot = store.readSnapshot(workflowId);
    const { events } = store.readEvents(workflowId);
    const takenOver = events.some(
      (ev) =>
        (ev.type === 'run_taken_over' || ev.type === 'settlement_recovered') &&
        ev.payload?.coordinatorTerminal === coordinatorTerminal,
    );
    const settledAfterTakeover = events.some(
      (ev) =>
        ev.type === 'settled' &&
        events.some(
          (t) =>
            t.type === 'run_taken_over' &&
            t.payload?.coordinatorTerminal === coordinatorTerminal &&
            t.seq < ev.seq,
        ),
    );
    if (takenOver || settledAfterTakeover) {
      return {
        workflowId,
        status: currentSnapshot?.status ?? 'running',
        runId: currentSnapshot?.runId ?? snapshot?.runId ?? null,
        coordinatorTerminal,
        previousPaused: snapshot?.paused === true || snapshot?.status === 'paused',
      };
    }

    const takeoverFailed = events.find(
      (ev) =>
        (ev.type === 'takeover_failed' || ev.type === 'replay_gap') &&
        events.some(
          (init) =>
            init.type === 'takeover_initiated' &&
            init.payload?.generation === token.generation &&
            init.seq < ev.seq,
        ),
    );
    if (takeoverFailed) {
      await cleanupFailedTakeover();
      throw createCoordinatorError(
        'TAKEOVER_FAILED',
        EXIT_EXECUTION_FAILURE,
        `Takeover coordinator for workflow "${workflowId}" failed: ${takeoverFailed.payload?.reason ?? 'unknown error'}.`,
        { workflowId, coordinatorTerminal },
      );
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      await cleanupFailedTakeover();
      throw createCoordinatorError(
        'COORDINATOR_NOT_READY',
        EXIT_EXECUTION_FAILURE,
        `Takeover coordinator for workflow "${workflowId}" did not bind within ${readyTimeoutMs}ms.`,
        { workflowId, coordinatorTerminal },
      );
    }
    await sleep(Math.min(READY_POLL_INTERVAL_MS, remainingMs));
  }
}
