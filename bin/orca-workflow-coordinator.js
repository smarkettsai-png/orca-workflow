#!/usr/bin/env node
import path from 'node:path';
import { EXIT_EXECUTION_FAILURE, EXIT_OK, writeDiagnostic } from '../src/cli/output.js';
import { runCoordinator } from '../src/coordinator/index.js';
import { createOrcaClient } from '../src/orca/client.js';
import { resolveOrcaArgv } from '../src/orca/command.js';

function parseArgs(argv) {
  if (argv.length !== 3 || argv[1] !== '--home') {
    throw new Error('Usage: orca-workflow-coordinator <workflowId> --home <abs dir>');
  }
  const workflowId = argv[0];
  const home = argv[2];
  if (!workflowId || workflowId.trim().length === 0) {
    throw new Error('workflowId must be a non-empty string.');
  }
  if (!home || !path.isAbsolute(home)) {
    throw new Error('--home must be an absolute directory path.');
  }
  return { workflowId, home };
}

async function main() {
  const { workflowId, home } = parseArgs(process.argv.slice(2));
  await runCoordinator({ workflowId, home, env: process.env });
  process.exitCode = EXIT_OK;
  await closeOwnTerminal(process.env);
}

async function closeOwnTerminal(env) {
  const terminal = env.ORCA_TERMINAL_HANDLE?.trim();
  if (!terminal) {
    return;
  }
  try {
    await createOrcaClient({ argv: resolveOrcaArgv(env), env }).terminalClose({ terminal });
  } catch (error) {
    writeDiagnostic(`Could not close coordinator terminal: ${error.message}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  writeDiagnostic(message);
  process.exitCode = EXIT_EXECUTION_FAILURE;
});
