import { withRefreshedWindows } from '../../control/index.js';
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
  TERMINAL_STATUSES,
} from '../args.js';
import { EXIT_INPUT_ERROR, EXIT_OK, okResponse, writeJson } from '../output.js';

const SETTLED_STATUSES = new Set([...TERMINAL_STATUSES, 'unknown']);

async function refreshResultWindows(result, env) {
  if (!result || typeof result !== 'object' || !Object.hasOwn(result, 'steps')) {
    return result;
  }
  const runId = result.runId ?? result.settlement?.runId;
  const refreshed = await withRefreshedWindows({ ...result, runId }, env);
  return { ...result, steps: refreshed.steps };
}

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
    const refreshed = await refreshResultWindows(versioned, env);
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
  const latest = store.readLatestResult(workflowId);
  const status = snapRes.ok ? statusFromSnapshot(snapRes.snapshot) : null;
  const shouldReturnLatest =
    latest !== null && (!snapRes.ok || snapRes.snapshot === null || SETTLED_STATUSES.has(status));

  if (shouldReturnLatest) {
    const refreshed = await refreshResultWindows(latest, env);
    return writeJson(
      okResponse({
        workflowId,
        settled: true,
        result: refreshed,
      }),
      EXIT_OK,
    );
  }

  if (!snapRes.ok) {
    return failWithError(snapRes.code, snapRes.message, snapRes.exitCode, snapRes.data);
  }

  const data = {
    workflowId,
    settled: false,
    status,
    result: null,
    nextAction: formatStatusCommand(workflowId),
  };
  if (latest !== null) {
    data.previousVersion = latest.version;
  }

  return writeJson(okResponse(data), EXIT_OK);
}
