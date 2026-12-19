import path from 'node:path';
import { resolveHome } from '../../state/home.js';
import { failInvalidArgument, failWithError, formatStatusCommand, requireFlagValue } from '../args.js';
import {
  EXIT_EXECUTION_FAILURE,
  EXIT_OK,
  okResponse,
  writeJson,
} from '../output.js';

function parseRunArgs(args) {
  let planPath = null;
  let workspace = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      continue;
    }
    if (arg === '--workspace') {
      const parsed = requireFlagValue(args, i, '--workspace');
      if (parsed.error) {
        return { error: parsed.error };
      }
      workspace = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) {
      return { error: `Unknown option for run: ${arg}` };
    }
    if (planPath !== null) {
      return { error: `Unexpected extra argument for run: ${arg}` };
    }
    planPath = arg;
  }

  if (planPath === null || planPath.trim().length === 0) {
    return { error: 'Command run requires a <planPath> argument.' };
  }

  return { planPath, workspace };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export async function runCommand(args, env = process.env) {
  const parsed = parseRunArgs(args);
  if (parsed.error) {
    return failInvalidArgument(parsed.error);
  }

  const planPath = path.resolve(parsed.planPath);
  const workspaceRoot = path.resolve(parsed.workspace ?? process.cwd());

  try {
    const home = resolveHome(env);
    const { submitWorkflow } = await import('../../coordinator/index.js');
    const result = await submitWorkflow({ planPath, workspaceRoot, env, home });
    return writeJson(
      okResponse({
        workflowId: result.workflowId,
        status: result.status,
        runId: result.runId,
        coordinatorTerminal: result.coordinatorTerminal,
        nextAction: formatStatusCommand(result.workflowId),
      }),
      EXIT_OK,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      typeof error?.code === 'string' &&
      error.code.length > 0 &&
      Number.isInteger(error?.exitCode)
    ) {
      const data = isPlainObject(error.details) ? error.details : null;
      return failWithError(error.code, message, error.exitCode, data);
    }
    return failWithError('INTERNAL_ERROR', message, EXIT_EXECUTION_FAILURE);
  }
}
