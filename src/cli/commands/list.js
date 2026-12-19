import { failInvalidArgument, openStore, readSnapshotSafe, statusFromSnapshot } from '../args.js';
import { EXIT_OK, okResponse, writeDiagnostic, writeJson } from '../output.js';

function parseListArgs(args) {
  for (const arg of args) {
    if (arg === '--json') {
      continue;
    }
    if (arg.startsWith('-')) {
      return { error: `Unknown option for list: ${arg}` };
    }
    return { error: `Unexpected argument for list: ${arg}` };
  }
  return {};
}

export async function listCommand(args, env = process.env) {
  const parsed = parseListArgs(args);
  if (parsed.error) {
    return failInvalidArgument(parsed.error);
  }

  const store = openStore(env);
  const entries = store.listWorkflows();
  const workflows = entries.map((entry) => {
    const snapRes = readSnapshotSafe(store, entry.workflowId);
    if (!snapRes.ok) {
      writeDiagnostic(snapRes.message);
      return {
        workflowId: entry.workflowId,
        createdAt: entry.createdAt,
        status: 'unknown',
      };
    }
    return {
      workflowId: entry.workflowId,
      createdAt: entry.createdAt,
      status: statusFromSnapshot(snapRes.snapshot),
    };
  });

  return writeJson(okResponse({ workflows }), EXIT_OK);
}
