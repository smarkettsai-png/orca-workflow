import { outcomeFromReceipt, withRefreshedWindows } from '../../control/index.js';
import {
  checkExistingWorkflow,
  failInvalidArgument,
  failWithError,
  openStore,
  readSnapshotSafe,
  statusFromSnapshot,
} from '../args.js';
import { EXIT_OK, okResponse, writeDiagnostic, writeJson } from '../output.js';

function parseStatusArgs(args) {
  let workflowId = null;

  for (const arg of args) {
    if (arg === '--json') {
      continue;
    }
    if (arg.startsWith('-')) {
      return { error: `Unknown option for status: ${arg}` };
    }
    if (workflowId !== null) {
      return { error: `Unexpected extra argument for status: ${arg}` };
    }
    workflowId = arg;
  }

  if (workflowId === null || workflowId.trim().length === 0) {
    return { error: 'Command status requires a <workflowId> argument.' };
  }

  return { workflowId };
}

function buildControls(requests, receipts) {
  const receiptByRequestId = new Map();
  for (const receipt of receipts) {
    if (receipt && typeof receipt.requestId === 'string') {
      receiptByRequestId.set(receipt.requestId, receipt);
    }
  }

  return requests.map((request) => {
    const receipt = receiptByRequestId.get(request.requestId) ?? null;
    const { state, reason } = outcomeFromReceipt(receipt);
    return {
      requestId: request.requestId,
      action: request.action,
      stepId: request.stepId ?? null,
      state,
      reason,
    };
  });
}

export async function statusCommand(args, env = process.env) {
  const parsed = parseStatusArgs(args);
  if (parsed.error) {
    return failInvalidArgument(parsed.error);
  }

  const store = openStore(env);
  const existing = checkExistingWorkflow(store, parsed.workflowId);
  if (!existing.ok) {
    return failWithError(existing.code, existing.message, existing.exitCode, existing.data);
  }

  const { workflowId } = existing;
  const snapRes = readSnapshotSafe(store, workflowId);
  if (!snapRes.ok) {
    return failWithError(snapRes.code, snapRes.message, snapRes.exitCode, snapRes.data);
  }

  const snapshot = snapRes.snapshot;
  const requestsResult = store.readControlRequests(workflowId);
  const receiptsResult = store.readControlReceipts(workflowId);

  if (requestsResult.tailCorrupt) {
    writeDiagnostic(`Control requests journal for workflow "${workflowId}" has a corrupt trailing line.`);
  }
  if (receiptsResult.tailCorrupt) {
    writeDiagnostic(`Control receipts journal for workflow "${workflowId}" has a corrupt trailing line.`);
  }

  const steps = (await withRefreshedWindows(snapshot, env))?.steps ?? {};

  return writeJson(
    okResponse({
      workflowId,
      status: statusFromSnapshot(snapshot),
      startedAt: snapshot?.startedAt ?? null,
      runId: snapshot?.runId ?? null,
      coordinatorTerminal: snapshot?.coordinatorTerminal ?? null,
      steps,
      lastSeq: snapshot?.lastSeq ?? 0,
      updatedAt: snapshot?.updatedAt ?? null,
      controls: buildControls(requestsResult.requests, receiptsResult.receipts),
    }),
    EXIT_OK,
  );
}
