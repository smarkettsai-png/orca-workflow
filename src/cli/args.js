import { fileURLToPath } from 'node:url';
import { resolveHome } from '../state/home.js';
import { createStore, isValidWorkflowId } from '../store/index.js';
import {
  EXIT_EXECUTION_FAILURE,
  EXIT_INPUT_ERROR,
  errorResponse,
  writeDiagnostic,
  writeJson,
} from './output.js';

export const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);

export function failInvalidArgument(message) {
  writeDiagnostic(message);
  return writeJson(errorResponse('INVALID_ARGUMENT', message), EXIT_INPUT_ERROR);
}

export function failWithError(code, message, exitCode, data = null) {
  writeDiagnostic(message);
  return writeJson(errorResponse(code, message, data), exitCode);
}

export function requireFlagValue(args, index, flag) {
  const value = args[index + 1];
  if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith('-')) {
    return { error: `Flag ${flag} requires a non-empty value.` };
  }
  return { value, nextIndex: index + 1 };
}

export function parsePositiveIntValue(raw, flag) {
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw)) {
    return { error: `Flag ${flag} requires a positive integer.` };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    return { error: `Flag ${flag} requires a safe positive integer.` };
  }
  return { value };
}

export function openStore(env = process.env) {
  const home = resolveHome(env);
  return createStore(home);
}

export function checkExistingWorkflow(store, workflowId) {
  if (!isValidWorkflowId(workflowId)) {
    return {
      ok: false,
      code: 'INVALID_WORKFLOW_ID',
      message: `Invalid workflowId: ${workflowId}`,
      exitCode: EXIT_INPUT_ERROR,
      data: { workflowId },
    };
  }

  const exists = store.listWorkflows().some((entry) => entry.workflowId === workflowId);
  if (!exists) {
    return {
      ok: false,
      code: 'WORKFLOW_NOT_FOUND',
      message: `Workflow "${workflowId}" was not found.`,
      exitCode: EXIT_INPUT_ERROR,
      data: { workflowId },
    };
  }

  return { ok: true, workflowId };
}

export function readSnapshotSafe(store, workflowId) {
  try {
    return { ok: true, snapshot: store.readSnapshot(workflowId) };
  } catch (error) {
    const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'INTERNAL_ERROR';
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code,
      message,
      exitCode: EXIT_EXECUTION_FAILURE,
      data: { workflowId },
    };
  }
}

export function statusFromSnapshot(snapshot) {
  if (snapshot === null) {
    return 'starting';
  }
  if (typeof snapshot.status === 'string' && snapshot.status.length > 0) {
    return snapshot.status;
  }
  return 'unknown';
}

const CLI_PATH = fileURLToPath(new URL('../../bin/orca-workflow.js', import.meta.url));

export function formatCliCommand(args) {
  return `node "${CLI_PATH}" ${args}`;
}

export function formatStatusCommand(workflowId) {
  return formatCliCommand(`status ${workflowId} --json`);
}

export function formatStopConfirmCommand(workflowId) {
  return formatCliCommand(`stop ${workflowId} --yes --json`);
}
