import { refreshStepsWindows } from '../../coordinator/window.js';
import { createOrcaClient } from '../../orca/client.js';
import { resolveOrcaArgv } from '../../orca/command.js';
import {
  checkExistingWorkflow,
  failInvalidArgument,
  failWithError,
  formatStatusCommand,
  openStore,
  parsePositiveIntValue,
  readSnapshotSafe,
  requireFlagValue,
  statusFromSnapshot,
} from '../args.js';
import { EXIT_INPUT_ERROR, EXIT_OK, okResponse, writeJson } from '../output.js';

function parseResultArgs(args) {
  let workflowId = null;
  let version = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      continue;
    }
    if (arg === '--version') {
      const valueRes = requireFlagValue(args, i, '--version');
      if (valueRes.error) {
        return { error: valueRes.error };
      }
      const intRes = parsePositiveIntValue(valueRes.value, '--version');
      if (intRes.error) {
        return { error: intRes.error };
      }
      version = intRes.value;
      i = valueRes.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) {
      return { error: `Unknown option for result: ${arg}` };
    }
    if (workflowId !== null) {
      return { error: `Unexpected extra argument for result: ${arg}` };
    }
    workflowId = arg;
  }

  if (workflowId === null || workflowId.trim().length === 0) {
    return { error: 'Command result requires a <workflowId> argument.' };
  }

  return { workflowId, version };
}

function hasConfiguredOrca(env) {
  return Boolean(
    (typeof env?.ORCA_WORKFLOW_ORCA_ARGV === 'string' && env.ORCA_WORKFLOW_ORCA_ARGV.trim().length > 0) ||
      (typeof env?.ORCA_CLI_COMMAND === 'string' && env.ORCA_CLI_COMMAND.trim().length > 0),
  );
}

function hasAnyDispatchId(steps) {
  if (!steps || typeof steps !== 'object') {
    return false;
  }
  return Object.values(steps).some(
    (entry) => entry && typeof entry === 'object' && typeof entry.dispatchId === 'string' && entry.dispatchId.length > 0,
  );
}

async function withRefreshedWindows(result, env) {
  if (!result || typeof result !== 'object' || !hasConfiguredOrca(env) || !hasAnyDispatchId(result.steps)) {
    return result;
  }
  try {
    const orca = createOrcaClient({ argv: resolveOrcaArgv(env), env });
    const steps = await refreshStepsWindows(result.steps, orca);
    return { ...result, steps };
  } catch {
    return result;
  }
}

export async function resultCommand(args, env = process.env) {
  const parsed = parseResultArgs(args);
  if (parsed.error) {
    return failInvalidArgument(parsed.error);
  }

  const store = openStore(env);
  const existing = checkExistingWorkflow(store, parsed.workflowId);
  if (!existing.ok) {
    return failWithError(existing.code, existing.message, existing.exitCode, existing.data);
  }

  const { workflowId } = existing;
  if (parsed.version !== null) {
    const versioned = store.readResult(workflowId, parsed.version);
    if (versioned === null) {
      return failWithError(
        'RESULT_VERSION_NOT_FOUND',
        `Result version ${parsed.version} for workflow "${workflowId}" was not found.`,
        EXIT_INPUT_ERROR,
        { workflowId, version: parsed.version },
      );
    }
    const refreshed = await withRefreshedWindows(versioned, env);
    return writeJson(
      okResponse({
        workflowId,
        settled: true,
        result: refreshed,
      }),
      EXIT_OK,
    );
  }

  const latest = store.readLatestResult(workflowId);
  if (latest !== null) {
    const refreshed = await withRefreshedWindows(latest, env);
    return writeJson(
      okResponse({
        workflowId,
        settled: true,
        result: refreshed,
      }),
      EXIT_OK,
    );
  }

  const snapRes = readSnapshotSafe(store, workflowId);
  if (!snapRes.ok) {
    return failWithError(snapRes.code, snapRes.message, snapRes.exitCode, snapRes.data);
  }

  return writeJson(
    okResponse({
      workflowId,
      settled: false,
      status: statusFromSnapshot(snapRes.snapshot),
      result: null,
      nextAction: formatStatusCommand(workflowId),
    }),
    EXIT_OK,
  );
}
