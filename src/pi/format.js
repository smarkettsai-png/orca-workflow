import { formatCliCommand } from '../cli/args.js';

const DONE_STATUSES = new Set(['accepted', 'skipped']);
const RUNNING_STATUSES = new Set(['dispatching', 'running', 'awaiting_acceptance']);
const ACTIVE_STATUSES = new Set(['dispatching', 'running']);

function formatEntry(entry) {
  return typeof entry === 'string' ? entry : JSON.stringify(entry);
}

export function summarizeSnapshot(snapshot) {
  const entries =
    snapshot && typeof snapshot.steps === 'object' && snapshot.steps !== null
      ? Object.entries(snapshot.steps)
      : [];
  let accepted = 0;
  let skipped = 0;
  let running = 0;
  let waitingHuman = 0;
  let awaitingAcceptance = 0;
  let failed = 0;
  const pendingHumanItems = [];

  for (const [stepId, step] of entries) {
    const status = step?.status;
    if (status === 'accepted') {
      accepted += 1;
    } else if (status === 'skipped') {
      skipped += 1;
    } else if (ACTIVE_STATUSES.has(status)) {
      running += 1;
    } else if (status === 'waiting_human') {
      waitingHuman += 1;
      const kind = step?.question && typeof step.question === 'object' ? 'question' : 'waiting';
      pendingHumanItems.push({ stepId, status, kind });
    } else if (status === 'awaiting_acceptance') {
      awaitingAcceptance += 1;
      pendingHumanItems.push({ stepId, status, kind: 'review' });
    } else if (status === 'failed') {
      failed += 1;
    }
  }

  return {
    total: entries.length,
    accepted,
    skipped,
    done: accepted + skipped,
    running,
    waitingHuman,
    awaitingAcceptance,
    pendingHuman: waitingHuman + awaitingAcceptance,
    failed,
    pendingHumanItems,
  };
}

export function formatWorkflowStatusLine(workflowId, snapshot) {
  const base = formatProgress(snapshot);
  const summary = summarizeSnapshot(snapshot);
  if (summary.pendingHumanItems.length === 0) {
    return `orca-workflow ${workflowId}: ${base}`;
  }
  const items = summary.pendingHumanItems.map((item) => `${item.stepId}(${item.kind})`);
  return `orca-workflow ${workflowId}: ${base} · 待處理: ${items.join(', ')}`;
}

export function formatProgress(snapshot) {
  const steps = snapshot && typeof snapshot.steps === 'object' && snapshot.steps !== null
    ? Object.values(snapshot.steps)
    : [];
  let done = 0;
  let running = 0;
  let waiting = 0;
  let failed = 0;

  for (const step of steps) {
    const status = step?.status;
    if (DONE_STATUSES.has(status)) {
      done += 1;
    } else if (RUNNING_STATUSES.has(status)) {
      running += 1;
    } else if (status === 'waiting_human') {
      waiting += 1;
    } else if (status === 'failed') {
      failed += 1;
    }
  }

  const parts = [`${done}/${steps.length} 完成`];
  if (running > 0) {
    parts.push(`${running} 執行中`);
  }
  if (waiting > 0) {
    parts.push(`${waiting} 等待人工`);
  }
  if (failed > 0) {
    parts.push(`${failed} 失敗`);
  }
  return parts.join(' · ');
}

export function formatResultMessage(workflowId, result) {
  const version = result?.version ?? 1;
  const status = result?.status ?? 'unknown';
  const lines = [`orca-workflow ${workflowId} (v${version}): ${status}`];

  const steps = result && typeof result.steps === 'object' && result.steps !== null
    ? Object.entries(result.steps)
    : [];
  for (const [stepId, step] of steps) {
    const verdict = step?.verdict ?? step?.status ?? 'unknown';
    lines.push(`step ${stepId}: ${verdict}`);
    if (Array.isArray(step?.reasons) && step.reasons.length > 0) {
      lines.push(`  reasons: ${step.reasons.join('; ')}`);
    }
    if (typeof step?.summary === 'string' && step.summary.trim().length > 0) {
      lines.push(`  summary: ${step.summary}`);
    }
    if (Array.isArray(step?.evidence)) {
      for (const entry of step.evidence) {
        lines.push(`  evidence: ${formatEntry(entry)}`);
      }
    }
  }

  if (Array.isArray(result?.reasons) && result.reasons.length > 0) {
    lines.push(`reasons: ${result.reasons.join('; ')}`);
  }

  if (Array.isArray(result?.pendingCleanup)) {
    for (const item of result.pendingCleanup) {
      if (typeof item === 'string') {
        lines.push(`pendingCleanup: ${item}`);
      } else if (item && typeof item === 'object') {
        const hint = typeof item.hint === 'string' ? item.hint : JSON.stringify(item);
        const dispatchSuffix = typeof item.dispatchId === 'string' && item.dispatchId.length > 0
          ? ` (${item.dispatchId})`
          : '';
        lines.push(`pendingCleanup${dispatchSuffix}: ${hint}`);
      }
    }
  }

  lines.push(`Full result: ${formatCliCommand(`result ${workflowId} --json`)}`);
  return lines.join('\n');
}
