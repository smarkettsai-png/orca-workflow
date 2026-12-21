import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT_ENV_MISSING,
  EXIT_EXECUTION_FAILURE,
  EXIT_INPUT_ERROR,
} from '../cli/output.js';
import { createOrcaClient } from '../orca/client.js';
import { resolveOrcaArgv } from '../orca/command.js';
import { checkWritePaths, validatePlan } from '../plan/index.js';
import { resolveHome } from '../state/home.js';
import { createStore, newWorkflowId } from '../store/index.js';
import { buildCoordinatorCommand } from './command.js';
import { createCoordinatorError } from './errors.js';

const COORDINATOR_SCRIPT_PATH = fileURLToPath(
  new URL('../../bin/orca-workflow-coordinator.js', import.meta.url),
);
const READY_POLL_INTERVAL_MS = 200;

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function resolveWorkspaceRoot(workspaceRoot) {
  const target = workspaceRoot ?? process.cwd();
  if (typeof target !== 'string' || target.trim().length === 0) {
    throw createCoordinatorError(
      'WORKSPACE_INVALID',
      EXIT_INPUT_ERROR,
      'workspaceRoot must be a non-empty directory path.',
      { workspaceRoot: target ?? null },
    );
  }
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (cause) {
    throw createCoordinatorError(
      'WORKSPACE_INVALID',
      EXIT_INPUT_ERROR,
      `Workspace directory "${target}" does not exist or cannot be accessed.`,
      { workspaceRoot: target },
      cause,
    );
  }
  if (!stat.isDirectory()) {
    throw createCoordinatorError(
      'WORKSPACE_INVALID',
      EXIT_INPUT_ERROR,
      `Workspace path "${target}" is not a directory.`,
      { workspaceRoot: target },
    );
  }
  try {
    return fs.realpathSync(target);
  } catch (cause) {
    throw createCoordinatorError(
      'WORKSPACE_INVALID',
      EXIT_INPUT_ERROR,
      `Cannot resolve real path of workspace "${target}".`,
      { workspaceRoot: target },
      cause,
    );
  }
}

function loadAndValidatePlan(planPath, realWorkspaceRoot) {
  if (typeof planPath !== 'string' || planPath.trim().length === 0) {
    throw createCoordinatorError(
      'PLAN_FILE_UNREADABLE',
      EXIT_INPUT_ERROR,
      'planPath must be a non-empty file path.',
      { planPath: planPath ?? null },
    );
  }

  let raw;
  try {
    raw = fs.readFileSync(planPath, 'utf8');
  } catch (cause) {
    throw createCoordinatorError(
      'PLAN_FILE_UNREADABLE',
      EXIT_INPUT_ERROR,
      `Failed to read plan file "${planPath}": ${cause.message}`,
      { planPath },
      cause,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw createCoordinatorError(
      'PLAN_INVALID',
      EXIT_INPUT_ERROR,
      `Plan file "${planPath}" is not valid JSON: ${cause.message}`,
      {
        planPath,
        diagnostics: [
          {
            code: 'INVALID_JSON',
            stepId: null,
            field: '',
            message: cause.message,
          },
        ],
      },
      cause,
    );
  }

  const validated = validatePlan(parsed);
  if (!validated.ok) {
    throw createCoordinatorError(
      'PLAN_INVALID',
      EXIT_INPUT_ERROR,
      'Plan validation failed.',
      { diagnostics: validated.diagnostics },
    );
  }

  const pathDiagnostics = checkWritePaths(validated.plan, realWorkspaceRoot);
  if (pathDiagnostics.length > 0) {
    throw createCoordinatorError(
      'PLAN_INVALID',
      EXIT_INPUT_ERROR,
      'Plan write path validation failed.',
      { diagnostics: pathDiagnostics },
    );
  }

  return validated.plan;
}

function normalizeHandle(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

export async function submitWorkflow({
  planPath,
  workspaceRoot,
  env = process.env,
  home,
  readyTimeoutMs = 60000,
  origin = null,
} = {}) {
  const realWorkspaceRoot = resolveWorkspaceRoot(workspaceRoot);
  const plan = loadAndValidatePlan(planPath, realWorkspaceRoot);
  const resolvedHome = path.resolve(home ?? resolveHome(env));

  let orca;
  try {
    const argv = resolveOrcaArgv(env);
    orca = createOrcaClient({ argv, cwd: realWorkspaceRoot, env });
  } catch (cause) {
    throw createCoordinatorError(
      'ORCA_UNAVAILABLE',
      EXIT_ENV_MISSING,
      `Orca CLI configuration is unavailable: ${cause.message}`,
      { causeCode: cause.code ?? null },
      cause,
    );
  }

  let agents;
  try {
    agents = await orca.installedAgents();
  } catch (cause) {
    throw createCoordinatorError(
      'ORCA_UNAVAILABLE',
      EXIT_ENV_MISSING,
      `Failed to query installed Orca agents: ${cause.message}`,
      { causeCode: cause.code ?? null, orcaCode: cause.orcaCode ?? null },
      cause,
    );
  }

  const installedIds = new Set(agents.map((entry) => entry.id));
  for (const agent of new Set(plan.steps.map((step) => step.agent))) {
    if (!installedIds.has(agent)) {
      throw createCoordinatorError(
        'AGENT_NOT_INSTALLED',
        EXIT_ENV_MISSING,
        `Agent "${agent}" is not installed in Orca.`,
        { agent },
      );
    }
  }

  const id = newWorkflowId();
  const submitterTerminal = normalizeHandle(env?.ORCA_TERMINAL_HANDLE);
  const host = origin?.host ?? 'cli';
  const storedOrigin = origin
    ? {
        sessionId: origin.sessionId ?? null,
        sessionFile: origin.sessionFile ?? null,
      }
    : null;
  const store = createStore(resolvedHome);

  const submittedAt = new Date().toISOString();
  const initialSteps = {};
  for (const step of plan.steps) {
    initialSteps[step.id] = {
      status: 'pending',
      attempt: 0,
      dispatchId: null,
      taskId: null,
      reason: null,
      verdict: null,
      summary: null,
      evidence: [],
      specFile: null,
      startedAt: null,
      endedAt: null,
      lastActivityAt: null,
      stalled: false,
      question: null,
      window: 'unknown',
      attempts: [],
      terminal: null,
    };
  }

  store.initWorkflow(id, {
    plan,
    source: {
      submittedAt,
      workspaceRoot: realWorkspaceRoot,
      submitterTerminal,
      host,
      origin: storedOrigin,
    },
  });
  store.appendEvent(id, {
    type: 'submitted',
    payload: {
      host,
      workspaceRoot: realWorkspaceRoot,
      submitterTerminal,
    },
  });
  store.writeSnapshot(id, {
    status: 'starting',
    startedAt: submittedAt,
    runId: null,
    coordinatorTerminal: null,
    paused: false,
    steps: initialSteps,
  });

  const command = buildCoordinatorCommand({
    nodePath: process.execPath,
    scriptPath: COORDINATOR_SCRIPT_PATH,
    workflowId: id,
    home: resolvedHome,
    platform: process.platform,
  });

  let created;
  try {
    const createParams = {
      worktree: `path:${realWorkspaceRoot}`,
      title: `orca-workflow ${id}`,
      command,
    };
    if (process.platform === 'win32') {
      createParams.shell = 'cmd.exe';
    }
    created = await orca.terminalCreate(createParams);
  } catch (cause) {
    store.appendEvent(id, {
      type: 'coordinator_start_failed',
      payload: {
        message: cause.message,
        code: cause.code ?? null,
      },
    });
    throw createCoordinatorError(
      'COORDINATOR_START_FAILED',
      EXIT_EXECUTION_FAILURE,
      `Failed to create coordinator terminal for workflow "${id}": ${cause.message}`,
      { workflowId: id },
      cause,
    );
  }

  const coordinatorTerminal = created.handle;
  try {
    store.appendEvent(id, {
      type: 'coordinator_terminal_created',
      payload: { coordinatorTerminal },
    });
  } catch (error) {
    if (error.code !== 'OWNERSHIP_MISMATCH') throw error;
  }

  const deadline = Date.now() + Math.max(0, readyTimeoutMs);
  while (true) {
    const snapshot = store.readSnapshot(id);
    if (snapshot !== null && snapshot.status !== 'starting') {
      if (snapshot.status === 'failed') {
        throw createCoordinatorError(
          'COORDINATOR_START_FAILED',
          EXIT_EXECUTION_FAILURE,
          `Coordinator for workflow "${id}" failed before becoming ready.`,
          {
            workflowId: id,
            status: snapshot.status,
            runId: snapshot.runId ?? null,
            coordinatorTerminal: snapshot.coordinatorTerminal ?? coordinatorTerminal,
          },
        );
      }
      return {
        workflowId: id,
        status: snapshot.status,
        runId: snapshot.runId ?? null,
        coordinatorTerminal: snapshot.coordinatorTerminal ?? coordinatorTerminal,
      };
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw createCoordinatorError(
        'COORDINATOR_NOT_READY',
        EXIT_EXECUTION_FAILURE,
        `Coordinator for workflow "${id}" did not become ready within ${readyTimeoutMs}ms.`,
        {
          workflowId: id,
          coordinatorTerminal,
        },
      );
    }

    await sleep(Math.min(READY_POLL_INTERVAL_MS, remainingMs));
  }
}
