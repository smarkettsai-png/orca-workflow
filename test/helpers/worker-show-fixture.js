import fs from 'node:fs';

const fixture = JSON.parse(fs.readFileSync(new URL('../fixtures/orca-worker-show-real.json', import.meta.url), 'utf8'));

function replaceIdentity(value, identities, parentKey) {
  if (Array.isArray(value)) return value.map((item) => replaceIdentity(item, identities));
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'dispatchId' || key === 'dispatch_id' || key === 'ownerDispatchId') {
      result[key] = identities.dispatchId;
    } else if (key === 'taskId' || key === 'task_id') {
      result[key] = identities.taskId;
    } else if (key === 'runId' || key === 'run_id') {
      result[key] = identities.runId;
    } else if (key === 'terminal' || key === 'assigneeHandle' || key === 'assignee_handle' ||
        key === 'agentTerminalHandle' || key === 'terminalHandle' ||
        (key === 'handle' && parentKey === 'terminalResource')) {
      result[key] = identities.terminal;
    } else if (key === 'id' && parentKey === 'dispatch') {
      result[key] = identities.dispatchId;
    } else {
      result[key] = replaceIdentity(child, identities, key);
    }
  }
  return result;
}

export function realWorkerShow({ dispatchId, runId, taskId, terminal, ended }) {
  const result = replaceIdentity(structuredClone(fixture.result), {
    dispatchId,
    runId,
    taskId,
    terminal,
  });
  Object.assign(result, ended ? {
    state: 'completed',
    liveness: 'ended',
    terminalState: 'released',
    owned: false,
    retained: false,
    keptOpen: false,
    observation: { exactWorker: true },
  } : {
    state: 'running',
    liveness: 'running',
    terminalState: 'open',
    owned: true,
    retained: false,
    keptOpen: false,
    observation: { exactWorker: true },
  });
  result.worker.state = ended ? 'completed' : 'running';
  result.projection.liveness.verdict = ended ? 'ended' : 'running';
  result.terminalResource.releaseState = ended ? 'released' : 'open';
  result.terminalResource.ownershipState = ended ? 'released' : 'owned';
  return result;
}
