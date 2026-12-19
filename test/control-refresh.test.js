import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { availableActions, refreshStepForControl, submitControl } from '../src/control/index.js';
import { createStore } from '../src/store/index.js';
import { makeFakeOrca, makeTempHome } from './helpers/index.js';

const workflowId = 'wf-refresh';
const stepId = 'write';
const step = { status: 'failed', attempt: 1, dispatchId: 'ctx_test', taskId: 't_test', window: 'open' };
const snapshot = { status: 'running', runId: 'run_test', steps: { write: step } };
const ended = {
  dispatchId: step.dispatchId,
  taskId: step.taskId,
  runId: snapshot.runId,
  state: 'failed',
  terminal: 'term_test',
  workspace: 'ws_test',
  terminalState: 'released',
  liveness: 'exited',
};

function seed(t) {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  const store = createStore(temp.home);
  store.initWorkflow(workflowId, {
    plan: { version: 1, steps: [{ id: stepId, access: 'write', paths: ['app.js'] }] },
    source: { submittedBy: 'test' },
  });
  store.writeSnapshot(workflowId, snapshot);
  return store;
}

test('retry resolves orca through PATH and requires fresh matching end evidence', async (t) => {
  const store = seed(t);
  const fake = makeFakeOrca([{ match: ['orchestration', 'worker-show'], stdout: { ok: true, result: ended } }]);
  t.after(fake.cleanup);
  const env = { ...fake.env };
  const [node, script] = JSON.parse(env.ORCA_WORKFLOW_ORCA_ARGV);
  delete env.ORCA_WORKFLOW_ORCA_ARGV;
  delete env.ORCA_CLI_COMMAND;
  const spawn = childProcess.spawn;
  const commands = [];
  const mock = t.mock.method(childProcess, 'spawn', (cmd, args, options) => {
    commands.push(cmd);
    return spawn(node, [script, ...args], options);
  });
  syncBuiltinESMExports();
  try {
    await submitControl({ store, workflowId, stepId, action: 'retry', env });
    assert.deepEqual(commands, ['orca']);
    assert.equal(store.readControlRequests(workflowId).requests.length, 1);
    assert.equal(store.readSnapshot(workflowId).steps.write.window, 'open');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('retry refuses failed probes, unknown or live workers, wrong identity and changes during lookup', async (t) => {
  const store = seed(t);
  const released = { ...step, window: 'released' };
  store.writeSnapshot(workflowId, { ...snapshot, steps: { write: released } });
  for (const workerShow of [
    async () => { throw new Error('offline'); },
    async () => ({ ...ended, liveness: 'unknown', terminalState: 'unknown' }),
    async () => ({ ...ended, liveness: 'alive' }),
    async () => ({ ...ended, dispatchId: 'other' }),
    async () => ({ ...ended, runId: 'other' }),
    async () => ({ ...ended, taskId: 'other' }),
    async () => {
      store.writeSnapshot(workflowId, { ...snapshot, steps: { write: { ...step, attempt: 2, dispatchId: 'new' } } });
      return ended;
    },
  ]) {
    await assert.rejects(submitControl({ store, workflowId, stepId, action: 'retry', orca: { workerShow } }));
  }
  assert.equal(store.readControlRequests(workflowId).requests.length, 0);
});

const recorded = { ...step, terminal: ended.terminal, window: 'released', liveness: 'exited' };
const closed = { handle: ended.terminal, state: 'closed', orphaned: true, connected: false, writable: false,
  exitCause: { kind: 'operator_close' } };

for (const [label, overrides, terminalStatus, expected] of [
  ['exited and reclaimable', { terminalState: 'reclaimable' }, null, true],
  ['unverifiable with operator close', { liveness: 'unverifiable', terminalState: undefined }, closed, true],
  ['unverifiable with release alone', { liveness: 'unverifiable' }, null, false],
  ['unknown with release alone', { liveness: 'unknown' }, null, false],
  ['borrowed', { borrowed: true }, null, false],
  ['retained', { retained: true }, null, false],
  ['live', { liveness: 'alive' }, null, false],
  ['wrong Dispatch', { dispatchId: 'ctx_other' }, null, false],
  ['wrong Task', { taskId: 'task_other' }, null, false],
  ['wrong Run', { runId: 'run_other' }, null, false],
  ['wrong worker terminal', { terminal: 'term_other' }, null, false],
  ['wrong closed terminal', { liveness: 'unverifiable', terminalState: undefined }, { ...closed, handle: 'term_other' }, false],
  ['borrowed operator-close', { liveness: 'unverifiable', terminalState: undefined, mode: 'unsupervised' }, closed, false],
]) {
  test(`retry shares fresh termination evidence for ${label}`, async (t) => {
    const store = seed(t);
    const raw = { ...snapshot, steps: { [stepId]: recorded } };
    store.writeSnapshot(workflowId, raw);
    const orca = {
      workerShow: async () => ({ ...ended, ...overrides }),
      terminalShow: async ({ terminal }) => {
        assert.equal(terminal, recorded.terminal);
        assert.notEqual(terminalStatus, null);
        return { terminal: terminalStatus };
      },
    };
    const refreshed = await refreshStepForControl(raw, stepId, { orca });
    assert.equal(refreshed.steps[stepId].ended, expected);
    assert.equal(availableActions(refreshed, stepId).includes('retry'), expected);
    const submitted = submitControl({ store, workflowId, stepId, action: 'retry', orca });
    if (expected) await submitted;
    else await assert.rejects(submitted, { code: 'ACTION_NOT_AVAILABLE' });
    assert.equal(store.readControlRequests(workflowId).requests.length, Number(expected));
  });
}

test('availableActions ignores persisted end hints and clears a prior proof when lookup fails', async () => {
  const raw = { ...snapshot, steps: { [stepId]: { ...recorded, window: 'open' } } };
  assert.equal(availableActions(raw, stepId).includes('retry'), false);
  const fresh = await refreshStepForControl(raw, stepId, { orca: { workerShow: async () => ended } });
  assert.equal(availableActions(fresh, stepId).includes('retry'), true);
  const lost = await refreshStepForControl(fresh, stepId, { orca: {
    workerShow: async () => { throw new Error('offline'); },
  } });
  assert.equal(lost.steps[stepId].ended, false);
  assert.equal(lost.steps[stepId].liveness, null);
  assert.equal(availableActions(lost, stepId).includes('retry'), false);
});
