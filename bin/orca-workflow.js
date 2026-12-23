#!/usr/bin/env node
import fs from 'node:fs';
import {
  EXIT_ENV_MISSING,
  EXIT_EXECUTION_FAILURE,
  EXIT_INPUT_ERROR,
  EXIT_OK,
  errorResponse,
  okResponse,
  writeDiagnostic,
  writeJson,
} from '../src/cli/output.js';
import { inspectCommand } from '../src/cli/commands/inspect.js';
import { listCommand } from '../src/cli/commands/list.js';
import { pauseCommand } from '../src/cli/commands/pause.js';
import { removeCommand } from '../src/cli/commands/remove.js';
import { resultCommand } from '../src/cli/commands/result.js';
import { resumeCommand } from '../src/cli/commands/resume.js';
import { retryCommand } from '../src/cli/commands/retry.js';
import { runCommand } from '../src/cli/commands/run.js';
import { skipCommand } from '../src/cli/commands/skip.js';
import { statusCommand } from '../src/cli/commands/status.js';
import { stopCommand } from '../src/cli/commands/stop.js';
import { resolveOrcaArgv, runOrca } from '../src/orca/command.js';

const SUPPORTED_COMMANDS = [
  '--version',
  '--help',
  'doctor',
  'run',
  'list',
  'status',
  'result',
  'pause',
  'resume',
  'retry',
  'skip',
  'inspect',
  'stop',
  'remove',
];

const USAGE_LINES = [
  'orca-workflow --version',
  'orca-workflow doctor [--agent <name>] [--json]',
  'orca-workflow run <plan.json> [--workspace <dir>] [--json]',
  'orca-workflow list [--json]',
  'orca-workflow status <workflowId> [--json]',
  'orca-workflow result <workflowId> [--version <n>] [--json]',
  'orca-workflow pause <workflowId> --yes [--json]',
  'orca-workflow resume <workflowId> --yes [--json]',
  'orca-workflow retry <workflowId> <stepId> --yes [--json]',
  'orca-workflow skip <workflowId> <stepId> [--attempt <n>] --yes [--json]',
  'orca-workflow inspect <workflowId> <stepId> [--json]',
  'orca-workflow inspect <workflowId> <stepId> (--accept | --reject <reason> | --reply <text>) [--attempt <n>] --yes [--json]',
  'orca-workflow stop <workflowId> --yes [--json]',
  'orca-workflow remove <workflowId> --yes [--json]',
];

const DEFAULT_AGENT = 'antigravity';
const AGENT_CHECK_ARGS = [
  'agent',
  'installed',
  '--environment',
  'local',
  '--worktree',
  'current',
  '--json',
];

function readPackageVersion() {
  const pkgUrl = new URL('../package.json', import.meta.url);
  const pkg = JSON.parse(fs.readFileSync(pkgUrl, 'utf8'));
  return pkg.version;
}

function parseDoctorArgs(args) {
  let agent = DEFAULT_AGENT;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      continue;
    }
    if (arg === '--agent') {
      const value = args[i + 1];
      if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith('-')) {
        return { error: 'Flag --agent requires a non-empty agent name.' };
      }
      agent = value;
      i += 1;
      continue;
    }
    return { error: `Unknown option for doctor: ${arg}` };
  }

  return { agent };
}

function extractVerifiedAgents(json) {
  if (
    !json ||
    typeof json !== 'object' ||
    Array.isArray(json) ||
    !json.result ||
    typeof json.result !== 'object' ||
    Array.isArray(json.result) ||
    !Array.isArray(json.result.agents)
  ) {
    return null;
  }

  for (const entry of json.result.agents) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      typeof entry.id !== 'string'
    ) {
      return null;
    }
  }

  return json.result.agents;
}

async function runDoctor(args) {
  const parsed = parseDoctorArgs(args);
  if (parsed.error) {
    writeDiagnostic(parsed.error);
    return writeJson(errorResponse('INVALID_ARGUMENT', parsed.error), EXIT_INPUT_ERROR);
  }

  const { agent } = parsed;
  let orcaArgv;
  try {
    orcaArgv = resolveOrcaArgv(process.env);
  } catch (error) {
    writeDiagnostic(error.message);
    return writeJson(
      errorResponse(error.code ?? 'INVALID_ORCA_ARGV', error.message),
      EXIT_INPUT_ERROR,
    );
  }

  const versionRes = await runOrca(orcaArgv, ['--version'], { env: process.env });
  if (versionRes.error || versionRes.exitCode !== 0) {
    const detail = (versionRes.stderr || versionRes.error?.message || '').trim();
    if (detail.length > 0) {
      writeDiagnostic(`orca --version failed: ${detail}`);
    } else {
      writeDiagnostic(`orca --version exited with code ${versionRes.exitCode}`);
    }
    const hint =
      'Install the Orca CLI and ensure it is on PATH, or set ORCA_CLI_COMMAND / ORCA_WORKFLOW_ORCA_ARGV.';
    return writeJson(
      errorResponse(
        'ORCA_UNAVAILABLE',
        `Orca CLI is missing or failed to run. ${hint}`,
        {
          orcaVersion: null,
          agent,
          installed: false,
          missing: ['orca'],
          hints: [hint],
        },
      ),
      EXIT_ENV_MISSING,
    );
  }

  const orcaVersion = versionRes.stdout.trim() || null;

  const agentRes = await runOrca(orcaArgv, AGENT_CHECK_ARGS, { env: process.env });
  if (agentRes.error || agentRes.exitCode !== 0) {
    const detail = (agentRes.stderr || agentRes.error?.message || '').trim();
    if (detail.length > 0) {
      writeDiagnostic(`orca agent installed check failed: ${detail}`);
    } else {
      writeDiagnostic(`orca agent installed exited with code ${agentRes.exitCode}`);
    }
    const hint =
      'Verify Orca is healthy and supports: agent installed --environment local --worktree current --json';
    return writeJson(
      errorResponse(
        'ORCA_CHECK_FAILED',
        `Orca failed while checking installed agents. ${hint}`,
        {
          orcaVersion,
          agent,
          installed: false,
          missing: ['orca'],
          hints: [hint],
        },
      ),
      EXIT_ENV_MISSING,
    );
  }

  const agents = agentRes.json === null ? null : extractVerifiedAgents(agentRes.json);
  if (agents === null) {
    const reason =
      agentRes.json === null
        ? 'Orca returned invalid JSON for installed agents check.'
        : 'Orca returned an unexpected JSON shape for installed agents check.';
    writeDiagnostic(reason);
    const hint =
      'Ensure the configured Orca CLI outputs result.agents[] with string id for: agent installed --environment local --worktree current --json';
    return writeJson(
      errorResponse(
        'ORCA_INVALID_OUTPUT',
        `${reason} ${hint}`,
        {
          orcaVersion,
          agent,
          installed: false,
          missing: ['orca'],
          hints: [hint],
        },
      ),
      EXIT_ENV_MISSING,
    );
  }

  const installed = agents.some((entry) => entry.id === agent);
  if (!installed) {
    const hint = `Install the "${agent}" CLI and verify it appears in: agent installed --environment local --worktree current --json`;
    return writeJson(
      errorResponse(
        'AGENT_NOT_INSTALLED',
        `Agent "${agent}" is not installed. ${hint}`,
        {
          orcaVersion,
          agent,
          installed: false,
          missing: [agent],
          hints: [hint],
        },
      ),
      EXIT_ENV_MISSING,
    );
  }

  return writeJson(
    okResponse({
      orcaVersion,
      agent,
      installed: true,
      missing: [],
      hints: [],
    }),
    EXIT_OK,
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    const message =
      `Missing command. Supported commands: ${SUPPORTED_COMMANDS.join(', ')}.`;
    writeDiagnostic(message);
    process.exitCode = writeJson(
      errorResponse('MISSING_COMMAND', message),
      EXIT_INPUT_ERROR,
    );
    return;
  }

  const [command, ...rest] = argv;
  if (command === '--version' && rest.length === 0) {
    process.stdout.write(`${readPackageVersion()}\n`);
    process.exitCode = EXIT_OK;
    return;
  }

  if ((command === '--help' || command === '-h') && rest.length === 0) {
    process.exitCode = writeJson(
      okResponse({
        commands: SUPPORTED_COMMANDS,
        usage: USAGE_LINES,
      }),
      EXIT_OK,
    );
    return;
  }

  if (command === 'doctor') {
    process.exitCode = await runDoctor(rest);
    return;
  }

  if (command === 'run') {
    process.exitCode = await runCommand(rest, process.env);
    return;
  }

  if (command === 'list') {
    process.exitCode = await listCommand(rest, process.env);
    return;
  }

  if (command === 'status') {
    process.exitCode = await statusCommand(rest, process.env);
    return;
  }

  if (command === 'result') {
    process.exitCode = await resultCommand(rest, process.env);
    return;
  }

  if (command === 'pause') {
    process.exitCode = await pauseCommand(rest, process.env);
    return;
  }

  if (command === 'resume') {
    process.exitCode = await resumeCommand(rest, process.env);
    return;
  }

  if (command === 'retry') {
    process.exitCode = await retryCommand(rest, process.env);
    return;
  }

  if (command === 'skip') {
    process.exitCode = await skipCommand(rest, process.env);
    return;
  }

  if (command === 'inspect') {
    process.exitCode = await inspectCommand(rest, process.env);
    return;
  }

  if (command === 'stop') {
    process.exitCode = await stopCommand(rest, process.env);
    return;
  }

  if (command === 'remove') {
    process.exitCode = await removeCommand(rest, process.env);
    return;
  }

  const message = `Unknown command: ${command}`;
  writeDiagnostic(message);
  process.exitCode = writeJson(
    errorResponse('UNKNOWN_COMMAND', message),
    EXIT_INPUT_ERROR,
  );
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  writeDiagnostic(message);
  process.exitCode = writeJson(
    errorResponse('INTERNAL_ERROR', message),
    EXIT_EXECUTION_FAILURE,
  );
});
